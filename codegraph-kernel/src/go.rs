//! Go extraction — a faithful Rust port of `TreeSitterExtractor`'s Go paths
//! (src/extraction/tree-sitter.ts) plus languages/go.ts.
//!
//! Go's shape quirks, mirrored exactly: methods are top-level with a receiver
//! (qualifiedName override `Recv::name` + a contains edge to the FIRST
//! earlier-in-file struct of that name), structs/interfaces arrive as
//! `type_spec` and classify via the inner type node (struct and interface
//! embedding → extends; interface method_elems become method nodes), composite literals
//! (`pkga.Widget{}`) keep their package qualifier as `instantiates` refs,
//! top-level var/const specs walk their initializers ATTRIBUTED to the
//! declared symbol (#693), 2-hop field chains (`t.conn.Exec`) keep the chain
//! (#1276), and `New().Method()` re-encodes as `New().Method` (#645/#608)
//! only for bare-identifier factories. A file whose tree has an error is read
//! from its UTF-16 tree, the reference's own (tree.rs, policy `All`), and the
//! walker is the reference's text on such trees: every absent, empty or
//! MISSING child is taken as the reference takes it
//! (docs/design/kernel-error-trees.md, Go's table).
//!
//! Reference quirks kept: the receiver pattern's `\w` is ASCII, so it stops at
//! a receiver's first letter outside ASCII (`func (sé *Foo) M()` is `s::M`,
//! `func (s *Fooé) N()` is `Foo::N`); a return type or a 2-hop chain with such
//! a letter is none.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_EXPORTED, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::preceding_go_doc_comment;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use crate::tree::{Node, Parser};

const MAX_VALUE_REF_NODES: usize = 20_000;

// The reference's patterns are JavaScript's: `\w` is ASCII and `\s` is
// JavaScript's whitespace (U+FEFF yes, U+0085 no). The `regex` crate's are
// Unicode, so both are spelled out (a Go identifier is routinely a letter
// outside ASCII: `func (sé *Foo)` named `s` the receiver).
fn receiver_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let s = util::JS_SPACE_CLASS;
        Regex::new(&format!(r"\({s}*(?:[A-Za-z_][A-Za-z0-9_]*{s}+)?\*?{s}*([A-Za-z_][A-Za-z0-9_]*)")).unwrap()
    })
}
fn simple_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap())
}
fn go_two_hop_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$").unwrap())
}

/// `text.replace(/\s+/g, '')` with JavaScript's `\s`.
fn strip_js_space(text: &str) -> String {
    text.chars().filter(|c| !util::is_js_space(*c)).collect()
}
fn generic_angle_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]*>").unwrap())
}
fn bracket_args_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[[^\]]*\]").unwrap())
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    is_exported: Option<bool>,
    return_type: Option<String>,
    qualified_name: Option<String>,
}

struct ValueScope<'t> {
    row: u32,
    node: Node<'t>,
    name: String,
}

struct Cand<'t> {
    from: u32,
    name: String,
    /// FnRefCandidate.skipGate: a member value (`c.store.Fetch`) keeps its
    /// receiver and passes the name gate.
    skip_gate: bool,
    line: u32,
    column_byte: usize,
    row: usize,
    /// The value container the candidate came from: the flush reads its
    /// scope from there when the function shadows the name (#2596).
    node: Node<'t>,
}

/// Per-node metadata for the receiver-method owner lookup (mirrors the TS
/// side's scan over `this.nodes` — FIRST match wins, earlier-in-file only).
struct NodeMeta {
    kind: &'static str,
    name: String,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    nodes_meta: Vec<NodeMeta>,
    node_ids: Vec<String>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand<'t>>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("go").ok_or("no go grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(go) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "go")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        nodes_meta: Vec::new(),
        node_ids: Vec::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        value_scopes: Vec::new(),
    };

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, false);
    let file_id = w.arena.put(&ids::file_node_id(file_path));
    let name_ref = w.arena.put(base_name);
    let qn_ref = w.arena.put(file_path);
    w.tables.push_node(&NodeRow {
        kind: node_kind_index("file").unwrap(),
        visibility: 0,
        flags,
        start_line: 1,
        end_line: line_count,
        start_column: 0,
        end_column: 0,
        name: name_ref,
        qualified_name: qn_ref,
        id: file_id,
        docstring: NONE_STR,
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    w.nodes_meta.push(NodeMeta { kind: "file", name: base_name.to_string() });
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit_node(tree.root_node());
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (an import node too); Go has no re-export imports to discount.
    let errors = if tree.root_node().has_error() && w.node_ids.len() <= 1 {
        w.arena.put(&crate::tree::no_symbols_warning(file_path))
    } else {
        NONE_STR
    };
    let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let meta = build_meta(&w.tables, w.arena.len(), errors, duration_ms);
    Ok(EmitOut {
        meta,
        nodes: w.tables.nodes,
        edges: w.tables.edges,
        refs: w.tables.refs,
        arena: w.arena.into_vec(),
    })
}

impl<'t> Walker<'t> {
    fn text(&self, node: Node) -> &'t str {
        &self.src[node.byte_range()]
    }
    fn line_of(&self, node: Node) -> u32 {
        node.start_position().row as u32 + 1
    }
    fn col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.start_position().row, node.start_byte())
    }
    fn end_col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.end_position().row, node.end_byte())
    }
    fn top_row(&self) -> u32 {
        self.stack.last().map(|s| s.row).unwrap_or(0)
    }
    fn inside_class_like(&self) -> bool {
        self.stack
            .last()
            .map(|s| matches!(s.kind, "class" | "struct" | "interface" | "trait" | "enum" | "module"))
            .unwrap_or(false)
    }

    fn push_ref_at(&mut self, from_row: u32, name: &str, kind_code: u8, node: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: kind_code,
            line: self.line_of(node),
            column: self.col_of(node),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
        if kind_code == edge_kind_index("imports").unwrap() {
            if util::simple_name().is_match(name) {
                self.imported_names.insert(name.to_string());
            } else if let Some(c) = util::qualified_import().captures(name) {
                self.imported_names.insert(c[1].to_string());
            }
        }
    }

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let end_line = node.end_position().row as u32 + 1;

        let qualified = extra.qualified_name.unwrap_or_else(|| {
            let mut parts: Vec<&str> = Vec::new();
            for s in &self.stack {
                if s.kind != "file" {
                    parts.push(&s.name);
                }
            }
            let mut qn = parts.join("::");
            if !qn.is_empty() {
                qn.push_str("::");
            }
            qn.push_str(name);
            qn
        });

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
        let ret_ref = opt_str(&mut self.arena, extra.return_type.as_deref());
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags,
            start_line,
            end_line,
            start_column: self.col_of(node),
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring: doc_ref,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: ret_ref,
            extra_json: NONE_STR,
        });
        self.nodes_meta.push(NodeMeta { kind, name: name.to_string() });
        self.node_ids.push(id);

        let parent_row = self.top_row();
        self.tables.push_edge(&EdgeRow {
            source_idx: parent_row,
            target_idx: row,
            kind: edge_kind_index("contains").unwrap(),
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: NONE_STR,
            source_id_str: NONE_STR,
            target_id_str: NONE_STR,
        });

        if kind == "function" || kind == "method" {
            self.defined_fn_names.insert(name.to_string());
        }
        let target_kind_ok = kind == "constant" || kind == "variable";
        if target_kind_ok
            && util::utf16_len(name) >= 3
            && util::has_upper_or_underscore().is_match(name)
        {
            let parent_ok = self
                .stack
                .last()
                .map(|s| matches!(s.kind, "file" | "class" | "module" | "struct" | "enum"))
                .unwrap_or(false);
            if parent_ok {
                self.fs_values.insert(name.to_string(), row);
                *self.fs_value_counts.entry(name.to_string()).or_insert(0) += 1;
            }
        }
        if matches!(kind, "function" | "method" | "constant" | "variable") {
            self.value_scopes.push(ValueScope { row, node, name: name.to_string() });
        }
        Some(row)
    }

    fn extract_name(&self, node: Node) -> String {
        if let Some(name_node) = node.child_by_field_name("name") {
            return self.text(name_node).to_string();
        }
        for c in node.named_children(&mut node.walk()) {
            if matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant") {
                return self.text(c).to_string();
            }
        }
        "<anonymous>".to_string()
    }

    /// goExtractor.getSignature: params + ' ' + result.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let mut sig = self.text(params).to_string();
        if let Some(result) = node.child_by_field_name("result") {
            sig.push(' ');
            sig.push_str(self.text(result));
        }
        Some(sig)
    }

    /// goExtractor.isExported: uppercase first letter of the name field (a
    /// var_spec / const_spec's first name included).
    fn is_exported(&self, node: Node) -> bool {
        if let Some(name_node) = node.child_by_field_name("name") {
            let text = self.text(name_node);
            return text.as_bytes().first().map(|b| b.is_ascii_uppercase()).unwrap_or(false);
        }
        false
    }

    /// extractGoReturnType (languages/go.ts).
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut result = node.child_by_field_name("result")?;
        if result.kind() == "parameter_list" {
            let first = (0..result.named_child_count())
                .filter_map(|i| result.named_child(i))
                .find(|c| c.kind() == "parameter_declaration")?;
            result = first.child_by_field_name("type").unwrap_or(first);
        }
        if result.kind() == "pointer_type" {
            result = (0..result.named_child_count())
                .filter_map(|i| result.named_child(i))
                .find(|c| matches!(c.kind(), "type_identifier" | "qualified_type" | "generic_type"))
                .unwrap_or(result);
        }
        // JavaScript's `trim()`, both times.
        let text = util::js_trim(self.text(result));
        let text = text.strip_prefix('*').unwrap_or(text);
        let text = generic_angle_re().replace_all(text, "");
        let text = bracket_args_re().replace_all(&text, "");
        let last = util::js_trim(text.rsplit('.').next().unwrap_or("")).to_string();
        if last.is_empty() || !simple_ident_re().is_match(&last) {
            return None;
        }
        Some(last)
    }

    /// goExtractor.getReceiverType: the regex over the receiver's text.
    fn receiver_type_of(&self, node: Node) -> Option<String> {
        let receiver = node.child_by_field_name("receiver")?;
        let text = self.text(receiver);
        receiver_re().captures(text).map(|c| c[1].to_string())
    }

    /// goExtractor.getDeclarationWrapper: a type declared on its own, `type
    /// Foo struct{…}`, is a `type_declaration` holding one spec, and its doc
    /// comment comes before the declaration, outside the spec. A member of a
    /// `type ( … )` group has its comment beside it, and the comment above the
    /// group is the group's. A group of one is that type's declaration, as go
    /// doc reads it, unless its member has a comment of its own.
    fn declaration_wrapper(&self, node: Node<'t>) -> Option<Node<'t>> {
        let parent = node.parent()?;
        if parent.kind() != "type_declaration" || parent.named_child(0)? != node {
            return None;
        }
        let specs = (0..parent.named_child_count())
            .filter_map(|i| parent.named_child(i))
            .filter(|c| matches!(c.kind(), "type_spec" | "type_alias"))
            .count();
        (specs == 1).then_some(parent)
    }

    /// docstringFor (tree-sitter.ts) — the preceding comment run, looked up
    /// from the declaration wrapper when there is one, without the comments
    /// that trail the code above it (docstringSkipsTrailingComments) or that
    /// don't end on the line right above it, past a blank line
    /// (docstringSkipsDetachedComments), and without directives like
    /// `//go:embed` in its text (docstringSkipsDirectives).
    fn docstring_of(&self, node: Node<'t>) -> Option<String> {
        preceding_go_doc_comment(self.declaration_wrapper(node).unwrap_or(node), self.src)
    }

    // --- visitNode ------------------------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "function_declaration" {
            self.extract_function(node);
            skip_children = true;
        } else if kind == "method_declaration" {
            self.extract_method(node);
            skip_children = true;
        } else if kind == "type_spec" || kind == "type_alias" {
            skip_children = self.extract_type_alias(node);
        } else if matches!(kind, "var_declaration" | "short_var_declaration" | "const_declaration")
            && !self.inside_class_like()
        {
            // The initializers extract_variable walked under their specs'
            // symbols took their own candidates; the scan covers the rest.
            let walked = self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0, &walked.into_iter().collect());
            skip_children = true;
        } else if kind == "import_declaration" {
            self.extract_import(node);
        } else if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "composite_literal" {
            self.extract_instantiation(node);
        }

        if !skip_children {
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
        }
    }

    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "composite_literal" {
            self.extract_instantiation(node);
        }

        if kind == "function_declaration" {
            // `nestedName && nestedName !== '<anonymous>'`: an empty name (a
            // zero-width MISSING identifier) is no name, and the declaration
            // is walked as any other node, its calls the enclosing scope's.
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                self.extract_function(node);
                return;
            }
        }

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- extractors --------------------------------------------------------------

    fn extract_function(&mut self, node: Node<'t>) {
        stack_guard!();
        // (getReceiverType only matches method_declaration's receiver field —
        // function_declaration has none, so no reroute happens here)
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_function_body(body);
            }
            return;
        }
        let extra = Extra {
            docstring: self.docstring_of(node),
            signature: self.signature_of(node),
            is_exported: Some(self.is_exported(node)),
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        self.extract_type_annotations(node, row);
        self.stack.push(Scope { row, kind: "function", name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>) {
        // methodsAreTopLevel: always a method. Receiver-qualified name +
        // a contains edge from the FIRST earlier struct/class/enum/trait
        // node of the receiver's name (mirrors the this.nodes.find scan).
        let receiver_type = self.receiver_type_of(node);
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: self.docstring_of(node),
            signature: self.signature_of(node),
            return_type: self.return_type_of(node),
            qualified_name: receiver_type.as_ref().map(|r| format!("{r}::{name}")),
            // methodsAreTopLevel: a Go method is a top-level declaration, so
            // extractMethod gives it the function's exportedness (name case).
            is_exported: Some(self.is_exported(node)),
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };

        if let Some(receiver_type) = &receiver_type {
            if !self.inside_class_like() {
                let owner_row = self
                    .nodes_meta
                    .iter()
                    .position(|m| {
                        m.name == *receiver_type
                            && matches!(m.kind, "struct" | "class" | "enum" | "trait")
                    })
                    .map(|i| i as u32);
                if let Some(owner_row) = owner_row {
                    self.tables.push_edge(&EdgeRow {
                        source_idx: owner_row,
                        target_idx: row,
                        kind: edge_kind_index("contains").unwrap(),
                        provenance: 0,
                        line: NONE,
                        column: NONE,
                        metadata_json: NONE_STR,
                        source_id_str: NONE_STR,
                        target_id_str: NONE_STR,
                    });
                }
            }
        }

        self.extract_type_annotations(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    /// extractTypeAlias for Go: type_spec (`type A B`) and type_alias
    /// (`type A = B`) → struct / interface / plain alias.
    fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let docstring = self.docstring_of(node);
        let is_exported = Some(self.is_exported(node));
        let type_child = node.child_by_field_name("type");
        let resolved = type_child.map(|t| t.kind());

        if resolved == Some("struct_type") {
            let Some(row) = self.create_node(
                "struct",
                &name,
                node,
                Extra { docstring, is_exported, ..Extra::default() },
            ) else {
                return true;
            };
            self.stack.push(Scope { row, kind: "struct", name });
            if let Some(type_child) = type_child {
                // Struct embedding → extends (field_declaration without a
                // field_identifier), reached via the inheritance recursion.
                self.extract_inheritance(type_child, row);
                // The types its fields are declared with are the struct's
                // references: Go fields mint no nodes.
                let references = edge_kind_index("references").unwrap();
                for ty in self.struct_field_type_names(node) {
                    let text = self.text(ty).to_string();
                    self.push_ref_at(row, &text, references, ty);
                }
                let body = type_child.child_by_field_name("body").unwrap_or(type_child);
                for c in body.named_children(&mut body.walk()) {
                    self.visit_node(c);
                }
            }
            self.stack.pop();
            return true;
        }

        if resolved == Some("interface_type") {
            let Some(row) = self.create_node(
                "interface",
                &name,
                node,
                Extra { docstring, is_exported, ..Extra::default() },
            ) else {
                return true;
            };
            if let Some(type_child) = type_child {
                self.extract_inheritance(type_child, row);
                self.extract_go_interface_methods(type_child, row, &name, node);
            }
            return true;
        }

        let row = self.create_node(
            "type_alias",
            &name,
            node,
            Extra { docstring, is_exported, ..Extra::default() },
        );
        // (go has no `value` field — no TS-style type-ref walk or member
        // extraction.) An alias and a defined type (`type_spec`) alike
        // reference what their `type` field names.
        if let Some(row) = row {
            let references = edge_kind_index("references").unwrap();
            for ty in self.alias_type_names(node) {
                let text = self.text(ty).to_string();
                self.push_ref_at(row, &text, references, ty);
            }
        }
        false
    }

    /// extractGoInterfaceMethods: method_elem/method_spec → method nodes, each
    /// referencing the types its signature names (`decl` declares the
    /// interface).
    fn extract_go_interface_methods(&mut self, interface_type: Node<'t>, iface_row: u32, iface_name: &str, decl: Node<'t>) {
        self.stack.push(Scope { row: iface_row, kind: "interface", name: iface_name.to_string() });
        let references = edge_kind_index("references").unwrap();
        for m in interface_type.named_children(&mut interface_type.walk()) {
            if !matches!(m.kind(), "method_elem" | "method_spec") {
                continue;
            }
            let name_node = m.child_by_field_name("name").or_else(|| m.named_child(0));
            let Some(name_node) = name_node else { continue };
            let mname = self.text(name_node).to_string();
            if !mname.is_empty() {
                let signature = self.signature_of(m);
                let Some(row) = self.create_node("method", &mname, m, Extra { signature, ..Extra::default() }) else { continue };
                for ty in self.interface_method_type_names(m, decl) {
                    let text = self.text(ty).to_string();
                    self.push_ref_at(row, &text, references, ty);
                }
            }
        }
        self.stack.pop();
    }

    /// goInterfaceMethodTypeNames (languages/go.ts): the name nodes of the
    /// types an interface method's parameters and results name, but the
    /// predeclared types and the interface's own type parameters.
    fn interface_method_type_names(&self, method: Node<'t>, decl: Node<'t>) -> Vec<Node<'t>> {
        let mut names = Vec::new();
        let params = self.type_parameter_names(decl);
        for field in ["parameters", "result"] {
            if let Some(part) = method.child_by_field_name(field) {
                self.collect_type_names(part, &params, false, &mut names);
            }
        }
        names
    }

    /// extractVariable's Go branch: var/const specs + short_var_declaration.
    /// Returns the initializers it walked under their specs' symbols, for the
    /// declaration scan to skip.
    fn extract_variable(&mut self, node: Node<'t>) -> Vec<usize> {
        let mut walked = Vec::new();
        let docstring = self.docstring_of(node);
        let is_const_decl = node.kind() == "const_declaration";

        // A `var ( … )` group wraps its specs in a `var_spec_list`; a
        // `const ( … )` group holds them directly.
        let mut specs: Vec<Node<'t>> = Vec::new();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "var_spec_list" {
                specs.extend((0..child.named_child_count()).filter_map(|j| child.named_child(j)));
            } else {
                specs.push(child);
            }
        }
        for spec in specs {
            if !matches!(spec.kind(), "var_spec" | "const_spec") {
                continue;
            }
            // A spec can declare several names on one line:
            // `const Pending, Running, Done = "p", "r", "d"` or `var Typed, second int`.
            // Its leading identifier children are the declared names (the
            // `type` / `value` fields follow them); each is its own node,
            // exported by its own name's case.
            let mut name_nodes: Vec<Node> = Vec::new();
            for i in 0..spec.named_child_count() {
                match spec.named_child(i) {
                    Some(child) if child.kind() == "identifier" => name_nodes.push(child),
                    _ => break,
                }
            }
            let mut var_row: Option<u32> = None;
            if !name_nodes.is_empty() {
                let value_node = if spec.named_child_count() > 1 {
                    spec.named_child(spec.named_child_count() - 1)
                } else {
                    None
                };
                let signature = value_node.and_then(|v| util::init_signature(self.text(v)));
                // A member of a `const ( … )` or `var ( … )` group has its
                // own doc comment beside it in the parentheses; one without
                // keeps the group's.
                let doc = self.docstring_of(spec).or_else(|| docstring.clone());
                for name_node in name_nodes {
                    let name = self.text(name_node).to_string();
                    let is_exported = Some(name.as_bytes().first().map(|b| b.is_ascii_uppercase()).unwrap_or(false));
                    let row = self.create_node(
                        if is_const_decl { "constant" } else { "variable" },
                        &name,
                        spec,
                        Extra { docstring: doc.clone(), signature: signature.clone(), is_exported, ..Extra::default() },
                    );
                    if var_row.is_none() {
                        var_row = row;
                    }
                }
            }
            // Walk the initializer ATTRIBUTED to the declared symbol (#693).
            if let Some(value_field) = spec.child_by_field_name("value") {
                if let Some(row) = var_row {
                    let name = self.nodes_meta[row as usize].name.clone();
                    self.stack.push(Scope { row, kind: "variable", name });
                    self.visit_function_body(value_field);
                    self.stack.pop();
                    walked.push(value_field.id());
                } else {
                    self.visit_function_body(value_field);
                }
            }
        }

        if node.kind() == "short_var_declaration" {
            let left = node.child_by_field_name("left");
            let right = node.child_by_field_name("right");
            if let Some(left) = left {
                let identifiers: Vec<Node> = if left.kind() == "expression_list" {
                    (0..left.named_child_count())
                        .filter_map(|i| left.named_child(i))
                        .filter(|c| c.kind() == "identifier")
                        .collect()
                } else {
                    vec![left]
                };
                for id in identifiers {
                    let name = self.text(id).to_string();
                    let signature = right.and_then(|r| util::init_signature(self.text(r)));
                    self.create_node(
                        "variable",
                        &name,
                        node,
                        Extra { docstring: docstring.clone(), signature, ..Extra::default() },
                    );
                }
            }
        }
        walked
    }

    /// extractImport's Go branch: one import node + ref per import_spec.
    fn extract_import(&mut self, node: Node<'t>) {
        let parent = self.top_row();
        let imports_kind = edge_kind_index("imports").unwrap();
        let handle_spec = |w: &mut Self, spec: Node<'t>| {
            let lit = (0..spec.named_child_count())
                .filter_map(|i| spec.named_child(i))
                .find(|c| c.kind() == "interpreted_string_literal");
            let Some(lit) = lit else { return };
            let import_path: String = w
                .text(lit)
                .chars()
                .filter(|c| *c != '\'' && *c != '"')
                .collect();
            if import_path.is_empty() {
                return;
            }
            let signature = util::js_trim(w.text(spec)).to_string();
            w.create_node(
                "import",
                &import_path,
                spec,
                Extra { signature: Some(signature), ..Extra::default() },
            );
            w.push_ref_at(parent, &import_path, imports_kind, spec);
        };

        let spec_list = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "import_spec_list");
        if let Some(list) = spec_list {
            for spec in list.named_children(&mut list.walk()) {
                if spec.kind() == "import_spec" {
                    handle_spec(self, spec);
                }
            }
        } else {
            let spec = (0..node.named_child_count())
                .filter_map(|i| node.named_child(i))
                .find(|c| c.kind() == "import_spec");
            if let Some(spec) = spec {
                handle_spec(self, spec);
            }
        }
    }

    /// extractCall — Go's generic-tail paths (selector_expression callees).
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        let mut callee_name = String::new();

        if let Some(func) = func {
            // (The reference's other member shapes, `member_expression`,
            // `attribute`, `navigation_expression` and `field_expression`, are
            // no kind of tree-sitter-go.)
            if func.kind() == "selector_expression" {
                // `property || field`, else the second named child.
                let property = func
                    .child_by_field_name("property")
                    .or_else(|| func.child_by_field_name("field"))
                    .or_else(|| func.named_child(1));
                if let Some(property) = property {
                    let method_name = self.text(property);
                    let receiver = func
                        .child_by_field_name("object")
                        .or_else(|| func.child_by_field_name("operand"))
                        .or_else(|| func.child_by_field_name("argument"))
                        .or_else(|| func.named_child(0));
                    if let Some(r) = receiver {
                        if is_literal_receiver(r.kind()) {
                            return;
                        }
                    }
                    if let Some(r) = receiver {
                        match r.kind() {
                            "identifier" | "simple_identifier" | "field_identifier" => {
                                let receiver_name = self.text(r);
                                if !matches!(receiver_name, "self" | "this" | "cls" | "super") {
                                    callee_name = format!("{receiver_name}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "call_expression" => {
                                // Bare package-level factory chain `New().Method()`
                                // re-encodes; instance chains keep the bare name.
                                let inner_fn = r.child_by_field_name("function");
                                let builtin = inner_fn
                                    .filter(|f| f.kind() == "identifier")
                                    .map(|f| self.text(f))
                                    .filter(|t| matches!(*t, "new" | "make" | "append"));
                                if let Some(builtin) = builtin {
                                    // A call on what a builtin hands back (#3237):
                                    // `new` and `make` keep the named type they
                                    // write (`new(Route).Host`); any other keeps the
                                    // bare name, read at the call by the resolver.
                                    // Mirrors goBuiltinNamedType (tree-sitter.ts).
                                    // `replace(/\s+/g, '')`: JavaScript's `\s`.
                                    let written = if builtin == "append" {
                                        None
                                    } else {
                                        r.child_by_field_name("arguments")
                                            .and_then(|a| a.named_child(0))
                                            .filter(|t| {
                                                matches!(
                                                    t.kind(),
                                                    "type_identifier" | "qualified_type" | "generic_type"
                                                )
                                            })
                                            .map(|t| strip_js_space(self.text(t)))
                                    };
                                    // `written ? … : methodName`: an empty text
                                    // (a zero-width MISSING type) is falsy.
                                    callee_name = match written.filter(|t| !t.is_empty()) {
                                        Some(t) => format!("{builtin}({t}).{method_name}"),
                                        None => method_name.to_string(),
                                    };
                                } else if let Some(inner_fn) = inner_fn.filter(|f| f.kind() == "identifier") {
                                    let inner = strip_js_space(&self.text(inner_fn).replace("->", "."));
                                    callee_name = format!("{inner}().{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "selector_expression" => {
                                // 2-hop field chain `t.conn.Exec` (#1276),
                                // JavaScript's `\s` stripped and ASCII `\w`.
                                let chain = strip_js_space(self.text(r));
                                if go_two_hop_re().is_match(&chain) {
                                    callee_name = format!("{chain}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            _ => {
                                callee_name = method_name.to_string();
                            }
                        }
                    } else {
                        callee_name = method_name.to_string();
                    }
                }
            } else {
                callee_name = self.text(func).to_string();
            }
        }

        if !callee_name.is_empty() {
            // `(*T)(x)` conversions normalize to `T`.
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            let from = self.top_row();
            self.push_ref_at(from, &callee_name.clone(), edge_kind_index("calls").unwrap(), node);
        }
    }

    /// extractInstantiation's composite_literal branch: named struct types
    /// only; the package qualifier is KEPT.
    fn extract_instantiation(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };
        if !matches!(ctor.kind(), "type_identifier" | "qualified_type") {
            return;
        }
        // JavaScript's `trim()`, both times.
        let mut go_type = util::js_trim(self.text(ctor)).to_string();
        if let Some(br) = go_type.find('[') {
            if br > 0 {
                go_type.truncate(br);
                go_type = util::js_trim(&go_type).to_string();
            }
        }
        if !go_type.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, &go_type, edge_kind_index("instantiates").unwrap(), node);
        }
    }

    /// goEmbeddedTypeName (languages/go.ts): the name node of the type an
    /// embedding names — `T`, `*T` (the `*` is a sibling token), `pkg.T` and
    /// `T[X]` all embed `T`. A qualified type yields its name; resolution reads
    /// the package back from the source at that position. None for any other
    /// type and for a predeclared one but `error`, an interface with a method.
    fn embedded_type_name(&self, ty: Option<Node<'t>>) -> Option<Node<'t>> {
        let mut ty = ty?;
        if ty.kind() == "generic_type" {
            ty = ty.child_by_field_name("type")?;
        }
        match ty.kind() {
            "qualified_type" => ty.child_by_field_name("name"),
            "type_identifier" => {
                let name = self.text(ty);
                (name == "error" || !is_go_predeclared_type(name)).then_some(ty)
            }
            _ => None,
        }
    }

    /// goDeclaredNames (languages/go.ts): what a type name written bare
    /// inside a type declaration can mean without naming another type — the
    /// declaration's own type parameters, and its own name, which in a
    /// recursive type is the declaration itself.
    fn declared_names(&self, decl: Node<'t>) -> HashSet<&'t str> {
        let mut names = self.type_parameter_names(decl);
        if let Some(name) = decl.child_by_field_name("name") {
            names.insert(self.text(name));
        }
        names
    }

    /// goTypeParameterNames (languages/go.ts): the type parameters a type
    /// declaration declares.
    fn type_parameter_names(&self, decl: Node<'t>) -> HashSet<&'t str> {
        let mut names = HashSet::new();
        if let Some(list) = decl.child_by_field_name("type_parameters") {
            for param in (0..list.named_child_count()).filter_map(|i| list.named_child(i)) {
                for c in (0..param.named_child_count()).filter_map(|j| param.named_child(j)) {
                    if c.kind() == "identifier" {
                        names.insert(self.text(c));
                    }
                }
            }
        }
        names
    }

    /// goAliasTypeNames (languages/go.ts): the name nodes of the types an
    /// alias's or a defined type's `type` field names, in source order, but
    /// its own type parameters, the predeclared types and its own name written
    /// bare (a recursive type's, `type stateFn func(*Lexer) stateFn`). A
    /// generic alias, which tree-sitter-go 0.23 parses as a `type_spec`
    /// around an error, never reaches the kernel (its file defers to wasm).
    fn alias_type_names(&self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut names = Vec::new();
        if let Some(ty) = node.child_by_field_name("type") {
            self.collect_type_names(ty, &self.declared_names(node), false, &mut names);
        }
        names
    }

    /// goStructFieldTypeNames (languages/go.ts): the name nodes of the types a
    /// struct's fields are declared with, in source order, skipped as in
    /// alias_type_names. An embedded field's type is a supertype
    /// (embedded_type_name), but the types it is instantiated with are not
    /// (`Pod` in client-go's `listers.ResourceIndexer[*v1.Pod]`).
    fn struct_field_type_names(&self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut names = Vec::new();
        let fields = node.child_by_field_name("type").and_then(|ty| {
            (0..ty.named_child_count())
                .filter_map(|i| ty.named_child(i))
                .find(|c| c.kind() == "field_declaration_list")
        });
        let Some(fields) = fields else { return names };
        let declared = self.declared_names(node);
        for field in (0..fields.named_child_count()).filter_map(|i| fields.named_child(i)) {
            if field.kind() != "field_declaration" {
                continue;
            }
            let mut ty = field.child_by_field_name("type");
            // Embedded: no field name (extract_inheritance's test).
            let embedded = !(0..field.named_child_count())
                .filter_map(|j| field.named_child(j))
                .any(|c| c.kind() == "field_identifier");
            if embedded {
                ty = ty
                    .filter(|t| t.kind() == "generic_type")
                    .and_then(|t| t.child_by_field_name("type_arguments"));
            }
            if let Some(ty) = ty {
                self.collect_type_names(ty, &declared, false, &mut names);
            }
        }
        names
    }

    /// collectGoTypeNames (languages/go.ts). `qualified`: the name of a
    /// `pkg.Name`, which is that package's whatever this one declares.
    fn collect_type_names(&self, node: Node<'t>, declared: &HashSet<&str>, qualified: bool, out: &mut Vec<Node<'t>>) {
        stack_guard!();
        if node.kind() == "type_identifier" {
            let text = self.text(node);
            if !is_go_predeclared_type(text) && (qualified || !declared.contains(text)) {
                out.push(node);
            }
            return;
        }
        let qualified = node.kind() == "qualified_type";
        for c in node.named_children(&mut node.walk()) {
            self.collect_type_names(c, declared, qualified, out);
        }
    }

    /// extractInheritance — the Go branches: interface embedding (a type_elem
    /// holding one named type; a union, `~T` or basic type is a constraint)
    /// and struct embedding (field_declaration without a field_identifier),
    /// plus the field_declaration_list recursion.
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        stack_guard!();
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            match child.kind() {
                "type_elem" => {
                    let mut terms = (0..child.named_child_count())
                        .filter_map(|j| child.named_child(j))
                        .filter(|c| c.kind() != "comment");
                    let only = match (terms.next(), terms.next()) {
                        (Some(term), None) => Some(term),
                        _ => None,
                    };
                    if let Some(type_id) = self.embedded_type_name(only) {
                        let name = self.text(type_id).to_string();
                        self.push_ref_at(class_row, &name, extends_kind, type_id);
                    }
                }
                "field_declaration" => {
                    let has_field_identifier = (0..child.named_child_count())
                        .filter_map(|j| child.named_child(j))
                        .any(|c| c.kind() == "field_identifier");
                    if !has_field_identifier {
                        if let Some(type_id) = self.embedded_type_name(child.child_by_field_name("type")) {
                            let name = self.text(type_id).to_string();
                            self.push_ref_at(class_row, &name, extends_kind, type_id);
                        }
                    }
                }
                "field_declaration_list" | "class_heritage" => {
                    self.extract_inheritance(child, class_row);
                }
                _ => {}
            }
        }
    }

    /// extractTypeAnnotations — Go's returnField is `result`.
    fn extract_type_annotations(&mut self, node: Node<'t>, from_row: u32) {
        if let Some(params) = node.child_by_field_name("parameters") {
            self.extract_type_refs_from_subtree(params, from_row);
        }
        if let Some(ret) = node.child_by_field_name("result") {
            self.extract_type_refs_from_subtree(ret, from_row);
        }
        let type_annotation = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "type_annotation");
        if let Some(ta) = type_annotation {
            self.extract_type_refs_from_subtree(ta, from_row);
        }
    }

    fn extract_type_refs_from_subtree(&mut self, node: Node<'t>, from_row: u32) {
        stack_guard!();
        if node.kind() == "type_identifier" {
            let type_name = self.text(node).to_string();
            if !type_name.is_empty() && !is_builtin_type(&type_name) {
                self.push_ref_at(from_row, &type_name, edge_kind_index("references").unwrap(), node);
            }
            return;
        }
        for c in node.named_children(&mut node.walk()) {
            self.extract_type_refs_from_subtree(c, from_row);
        }
    }

    // --- fn refs (GO_SPEC, with the literal_element/expression_list layers) --------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        let (mode, field): (&str, &str) = match node.kind() {
            "argument_list" => ("args", ""),
            "assignment_statement" => ("rhs", "right"),
            "short_var_declaration" => ("rhs", "right"),
            "var_spec" => ("varinit", "value"),
            "keyed_element" => ("value", ""), // value = LAST named child
            "literal_value" => ("list", ""),
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();

        let mut values: Vec<Node> = Vec::new();
        match mode {
            "args" | "list" => {
                for c in node.named_children(&mut node.walk()) {
                    values.push(c);
                }
            }
            "rhs" => {
                if let Some(rhs) = node.child_by_field_name(field) {
                    // `left ?? lhs ?? target ?? (two named children or more ?
                    // the first : null)`.
                    let lhs = node
                        .child_by_field_name("left")
                        .or_else(|| node.child_by_field_name("lhs"))
                        .or_else(|| node.child_by_field_name("target"))
                        .or_else(|| if node.named_child_count() >= 2 { node.named_child(0) } else { None });
                    let lhs_text = lhs.map(|l| self.text(l)).unwrap_or("");
                    let lhs_last = util::lhs_last_name()
                        .captures(lhs_text)
                        .and_then(|c| c.get(1))
                        .map(|m| m.as_str());
                    if !(lhs_last.is_some() && lhs_last == Some(util::js_trim(self.text(rhs)))) {
                        values.push(rhs);
                    }
                }
            }
            "value" => {
                // GO_SPEC's keyed_element rule names no field: the value is
                // the LAST named child (the first is the key).
                let v = if node.named_child_count() > 0 {
                    node.named_child(node.named_child_count() - 1)
                } else {
                    None
                };
                if let Some(v) = v {
                    values.push(v);
                }
            }
            _ => {
                // varinit — Go var_spec names are plain identifiers (no
                // destructuring patterns to skip).
                if let Some(v) = node.child_by_field_name(field) {
                    values.push(v);
                }
            }
        }

        for v in values {
            self.normalize_fn_ref_value(v, from, 0, node);
        }
    }

    /// normalizeValue with GO_SPEC's transparent layers (literal_element,
    /// expression_list — both fan out to named children).
    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, depth: u32, container: Node<'t>) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            "identifier" => {
                let name = self.text(v).to_string();
                if name.is_empty() || is_stoplisted(&name) {
                    return;
                }
                self.push_fn_ref_cand(from, name, false, v, container);
            }
            // #1820: preserve the receiver of a method value. The name is
            // rebuilt from operand and field, as normalizeSpecial does, so a
            // comment or line break beside the dot keeps the candidate.
            // NAME_STOPLIST applies to the whole name and holds no dotted
            // word, so it never drops one: `raft.None` is a candidate even
            // though a bare `None` is not.
            "selector_expression" => {
                let Some(field) = v.child_by_field_name("field") else {
                    // No `field` (Swift's and Objective-C's shape in the
                    // reference, which a Go tree reaches only if error
                    // recovery leaves the field out): the first named child,
                    // an identifier by its name, else its trimmed text.
                    let Some(inner) = v.named_child(0) else { return };
                    let name = if matches!(inner.kind(), "identifier" | "simple_identifier") {
                        self.text(inner).to_string()
                    } else {
                        // lastNamedOfType(simple_identifier): no kind of tree-sitter-go.
                        util::js_trim(self.text(inner)).to_string()
                    };
                    if name.is_empty() || is_stoplisted(&name) {
                        return;
                    }
                    self.push_fn_ref_cand(from, name, false, inner, container);
                    return;
                };
                let name = match v.child_by_field_name("operand") {
                    Some(operand) => format!("{}.{}", self.text(operand), self.text(field)),
                    None => return, // `''` fails the pattern
                };
                // `/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/`, an ASCII `\w`.
                if !name.split('.').all(|part| {
                    !part.is_empty() && part.chars().enumerate().all(|(i, c)| {
                        c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit())
                    })
                }) { return; }
                if is_stoplisted(&name) {
                    return;
                }
                self.push_fn_ref_cand(from, name, true, field, container);
            }
            "literal_element" | "expression_list" => {
                for c in v.named_children(&mut v.walk()) {
                    self.normalize_fn_ref_value(c, from, depth + 1, container);
                }
            }
            _ => {}
        }
    }

    /// One candidate at `at` (its line and UTF-16 column), from `container`.
    fn push_fn_ref_cand(&mut self, from: u32, name: String, skip_gate: bool, at: Node<'t>, container: Node<'t>) {
        let p = at.start_position();
        self.fn_ref_cands.push(Cand {
            from,
            name,
            skip_gate,
            line: p.row as u32 + 1,
            column_byte: at.start_byte(),
            row: p.row,
            node: container,
        });
    }

    fn scan_fn_ref_subtree(&mut self, node: Node<'t>, depth: u32, walked: &HashSet<usize>) {
        stack_guard!();
        if depth > 12 {
            return;
        }
        // Subtrees the body walker has already been through. A set: looked up
        // for every node of the subtree, the list of a `const (…)` block of some
        // thousand names was read through each time.
        if walked.contains(&node.id()) {
            return;
        }
        if depth > 0
            && matches!(
                node.kind(),
                "function_declaration" | "arrow_function" | "function_expression"
                    | "lambda_literal" | "lambda_expression"
            )
        {
            return;
        }
        self.maybe_capture_fn_refs(node);
        for c in node.named_children(&mut node.walk()) {
            self.scan_fn_ref_subtree(c, depth + 1, walked);
        }
    }

    fn flush_fn_ref_candidates(&mut self) {
        let cands = std::mem::take(&mut self.fn_ref_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        // The gate: `this.` and `::` names always pass, a member value
        // (skipGate) too; any other name must be a function or method of this
        // file or an imported name.
        let survivors: Vec<Cand<'t>> = cands
            .into_iter()
            .filter(|c| {
                c.name.starts_with("this.")
                    || c.name.contains("::")
                    || c.skip_gate
                    || self.defined_fn_names.contains(&c.name)
                    || self.imported_names.contains(&c.name)
            })
            .collect();
        // One reference per function and name, at its first use; one per
        // scope where the function binds the name itself (#2596). Mirrors
        // flushFnRefCandidates / goScopedFnRefScopes, keys spelled as the
        // reference spells them (`<from>|<name>`, `<from>|<name>|<scope>`).
        let scopes = go_scoped_fn_ref_scopes(&survivors, &self.node_ids, self.src);
        let mut seen: HashSet<String> = HashSet::new();
        for (i, c) in survivors.into_iter().enumerate() {
            let from_id = &self.node_ids[c.from as usize];
            let key = match scopes.get(&i) {
                None => format!("{from_id}|{}", c.name),
                Some(&usize::MAX) => format!("{from_id}|{}|-1", c.name),
                Some(scope) => format!("{from_id}|{}|{scope}", c.name),
            };
            if !seen.insert(key) {
                continue;
            }
            let column = util::col16(self.src, &self.line_starts, c.row, c.column_byte);
            let name_ref = self.arena.put(&c.name);
            self.tables.push_ref(&RefRow {
                from_idx: c.from,
                kind: FUNCTION_REF_CODE,
                line: c.line,
                column,
                reference_name: name_ref,
                candidates: NONE_STR,
                from_id_str: NONE_STR,
            });
        }
    }

    // --- value refs -------------------------------------------------------------------

    fn flush_value_refs(&mut self, root: Node<'t>) {
        let scopes = std::mem::take(&mut self.value_scopes);
        let mut targets = std::mem::take(&mut self.fs_values);
        let counts = std::mem::take(&mut self.fs_value_counts);
        if std::env::var("CODEGRAPH_VALUE_REFS").as_deref() == Ok("0") {
            return;
        }
        if targets.is_empty() || scopes.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }

        // Shadow prune — Go declarator shapes: const_spec/var_spec (name =
        // first child) and short_var_declaration (left / expression_list).
        let mut decl_counts: HashMap<&str, u32> = HashMap::new();
        let bump = |decl_counts: &mut HashMap<&'t str, u32>, name_node: Option<Node<'t>>, src: &'t str, targets: &HashMap<String, u32>| {
            if let Some(n) = name_node {
                if matches!(n.kind(), "identifier" | "simple_identifier") {
                    let nm = &src[n.byte_range()];
                    if targets.contains_key(nm) {
                        *decl_counts.entry(nm).or_insert(0) += 1;
                    }
                }
            }
        };
        let mut dstack: Vec<Node> = vec![root];
        let mut dvisited = 0usize;
        while let Some(n) = dstack.pop() {
            if dvisited >= MAX_VALUE_REF_NODES {
                break;
            }
            dvisited += 1;
            match n.kind() {
                "const_spec" | "var_spec" => {
                    for i in 0..n.named_child_count() {
                        match n.named_child(i) {
                            Some(child) if child.kind() == "identifier" => bump(&mut decl_counts, Some(child), self.src, &targets),
                            _ => break,
                        }
                    }
                }
                "short_var_declaration" => {
                    let left = n
                        .child_by_field_name("left")
                        .or_else(|| n.child_by_field_name("pattern"))
                        .or_else(|| n.named_child(0));
                    if let Some(left) = left {
                        if left.kind() == "identifier" {
                            bump(&mut decl_counts, Some(left), self.src, &targets);
                        } else {
                            for i in 0..left.named_child_count() {
                                bump(&mut decl_counts, left.named_child(i), self.src, &targets);
                            }
                        }
                    }
                }
                _ => {}
            }
            for c in n.named_children(&mut n.walk()) {
                dstack.push(c);
            }
        }
        let shadowed: Vec<String> = decl_counts
            .iter()
            .filter(|(nm, c)| **c > counts.get(**nm).copied().unwrap_or(1))
            .map(|(nm, _)| nm.to_string())
            .collect();
        for nm in shadowed {
            targets.remove(&nm);
        }
        if targets.is_empty() {
            return;
        }

        let refs_kind = edge_kind_index("references").unwrap();
        for scope in &scopes {
            let mut seen: HashSet<&str> = HashSet::new();
            let mut stack: Vec<Node> = vec![scope.node];
            // flushValueRefs takes in the scope node's next named sibling
            // when it is a `block` or a `function_body` (Dart's and Pascal's
            // bodies). tree-sitter-go accepts statements at file level, so a
            // `{ … }` block right after a function, a method or a `:=` there
            // is such a sibling, on a clean tree as on a broken one; walked
            // first (the stack pops it first).
            if let Some(sib) = scope.node.next_named_sibling() {
                if matches!(sib.kind(), "function_body" | "block") {
                    stack.push(sib);
                }
            }
            let mut visited = 0usize;
            while let Some(n) = stack.pop() {
                if visited >= MAX_VALUE_REF_NODES {
                    break;
                }
                visited += 1;
                if matches!(n.kind(), "identifier" | "constant" | "name" | "simple_identifier") {
                    let ref_name = self.text(n);
                    if let Some(&target_row) = targets.get(ref_name) {
                        let target_id = self.node_ids[target_row as usize].as_str();
                        if target_id != self.node_ids[scope.row as usize]
                            && ref_name != scope.name
                            && !seen.contains(&target_id)
                        {
                            seen.insert(target_id);
                            let meta = self.arena.put(r#"{"valueRef":true}"#);
                            self.tables.push_edge(&EdgeRow {
                                source_idx: scope.row,
                                target_idx: target_row,
                                kind: refs_kind,
                                provenance: 0,
                                line: NONE,
                                column: NONE,
                                metadata_json: meta,
                                source_id_str: NONE_STR,
                                target_id_str: NONE_STR,
                            });
                        }
                    }
                }
                for c in n.named_children(&mut n.walk()) {
                    stack.push(c);
                }
            }
        }
    }
}

fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

fn is_literal_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "string" | "string_literal" | "interpreted_string_literal" | "raw_string_literal"
            | "template_string" | "concatenated_string" | "formatted_string" | "f_string"
            | "line_string_literal" | "string_content" | "heredoc_body"
            | "number" | "number_literal" | "integer" | "integer_literal" | "float"
            | "float_literal" | "int_literal" | "decimal_integer_literal" | "real_literal"
            | "char_literal" | "character_literal" | "rune_literal" | "regex" | "regex_literal"
            | "true" | "false" | "boolean_literal" | "bool_literal" | "none" | "null" | "nil"
            | "nil_literal" | "null_literal" | "undefined"
            | "list" | "list_literal" | "array" | "array_literal" | "array_creation_expression"
            | "dictionary" | "dict_literal" | "object" | "tuple" | "set"
    )
}

/// BUILTIN_TYPES (shared table).
fn is_builtin_type(name: &str) -> bool {
    matches!(
        name,
        "string" | "number" | "boolean" | "void" | "null" | "undefined" | "never" | "any"
            | "unknown" | "object" | "symbol" | "bigint" | "true" | "false"
            | "str" | "bool" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize"
            | "u8" | "u16" | "u32" | "u64" | "u128" | "usize" | "f32" | "f64" | "char"
            | "int" | "long" | "short" | "byte" | "float" | "double"
            | "int8" | "int16" | "int32" | "int64" | "uint8" | "uint16" | "uint32" | "uint64"
            | "float32" | "float64" | "complex64" | "complex128" | "rune" | "error"
            | "Int" | "Long" | "Short" | "Byte" | "Float" | "Double" | "Boolean" | "Char"
            | "Unit" | "String" | "Any" | "AnyRef" | "AnyVal" | "Nothing" | "Null"
    )
}

/// GO_PREDECLARED_TYPES (languages/go.ts): never a node in the graph, and as
/// the lone term of an interface a basic type is a constraint, not an embedding.
fn is_go_predeclared_type(name: &str) -> bool {
    matches!(
        name,
        "any" | "bool" | "byte" | "comparable" | "complex64" | "complex128" | "error" | "float32"
            | "float64" | "int" | "int8" | "int16" | "int32" | "int64" | "rune" | "string" | "uint"
            | "uint8" | "uint16" | "uint32" | "uint64" | "uintptr"
    )
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

// --- a local that shadows the function a value names (#2596) ---------------------

/// Go nodes that open a scope a local can be declared in: a block, the
/// implicit block of an `if` / `for` / `switch` / `select` statement, and each
/// clause of a `switch` or `select`. Mirrors GO_SCOPE_TYPES (function-ref.ts).
const GO_SCOPE_TYPES: [&str; 10] = [
    "block",
    "if_statement",
    "for_statement",
    "expression_switch_statement",
    "type_switch_statement",
    "select_statement",
    "expression_case",
    "default_case",
    "type_case",
    "communication_case",
];

/// Where a function-value candidate sits: the innermost scope node's id
/// (usize::MAX when there is none) and the unit it is written in: the
/// function or method declaration, or for a func literal at file scope the
/// outermost literal, else None. Mirrors goFnRefSite.
fn go_fn_ref_site<'t>(node: Node<'t>) -> (usize, Option<Node<'t>>) {
    let mut scope = usize::MAX;
    let mut literal: Option<Node<'t>> = None;
    let mut cur = Some(node);
    while let Some(n) = cur {
        if scope == usize::MAX && GO_SCOPE_TYPES.contains(&n.kind()) {
            scope = n.id();
        }
        if matches!(n.kind(), "function_declaration" | "method_declaration") {
            return (scope, Some(n));
        }
        if n.kind() == "func_literal" {
            literal = Some(n);
        }
        cur = n.parent();
    }
    (scope, literal)
}

/// The names among `names` that a function binds itself, as (unit id, name):
/// its func literals' parameters, `:=`, `var` and `const`, range and
/// type-switch variables, and a select case's received value. A name the
/// function's own receiver, parameters or results bind is left out: those
/// cover its whole body. Mirrors goLocalBindings.
fn go_local_bindings<'t>(units: &[Node<'t>], names: &HashSet<&str>, src: &str) -> HashSet<(usize, String)> {
    let mut out: HashSet<(usize, String)> = HashSet::new();
    for unit in units {
        let mut bind = |id: Option<Node<'t>>| {
            if let Some(id) = id {
                if id.kind() == "identifier" {
                    let name = &src[id.start_byte()..id.end_byte()];
                    if names.contains(name) {
                        out.insert((unit.id(), name.to_string()));
                    }
                }
            }
        };
        let declares = |n: Node<'t>| {
            (0..n.child_count()).any(|i| n.child(i).is_some_and(|c| !c.is_named() && c.kind() == ":="))
        };
        let mut stack: Vec<Node<'t>> = vec![*unit];
        while let Some(n) = stack.pop() {
            let list = match n.kind() {
                "short_var_declaration" => n.child_by_field_name("left"),
                "range_clause" | "receive_statement" if declares(n) => n.child_by_field_name("left"),
                "type_switch_statement" => n.child_by_field_name("alias"),
                _ => None,
            };
            if let Some(list) = list {
                for i in 0..list.named_child_count() {
                    bind(list.named_child(i));
                }
            }
            if matches!(n.kind(), "var_spec" | "const_spec" | "parameter_declaration" | "variadic_parameter_declaration") {
                let mut cursor = n.walk();
                for c in n.children_by_field_name("name", &mut cursor) {
                    bind(Some(c));
                }
            }
            for i in (0..n.named_child_count()).rev() {
                if let Some(c) = n.named_child(i) {
                    stack.push(c);
                }
            }
        }
        for field in ["receiver", "parameters", "result"] {
            let Some(list) = unit.child_by_field_name(field) else { continue };
            if list.kind() != "parameter_list" {
                continue;
            }
            for p in list.named_children(&mut list.walk()) {
                if !matches!(p.kind(), "parameter_declaration" | "variadic_parameter_declaration") {
                    continue;
                }
                let mut cursor = p.walk();
                for c in p.children_by_field_name("name", &mut cursor) {
                    if c.kind() == "identifier" {
                        out.remove(&(unit.id(), src[c.start_byte()..c.end_byte()].to_string()));
                    }
                }
            }
        }
    }
    out
}

/// The candidates, by index, that get one reference per scope instead of
/// one per function, each with the id of the scope it sits in: names a
/// function uses at least twice and binds itself. Only those candidates'
/// positions are read from the tree. Mirrors goScopedFnRefScopes.
fn go_scoped_fn_ref_scopes<'t>(cands: &[Cand<'t>], node_ids: &[String], src: &str) -> HashMap<usize, usize> {
    // Grouped by `<from>|<name>`, the reference's key. (Only the groups'
    // contents reach the output, never their order.)
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, c) in cands.iter().enumerate() {
        if c.name.contains('.') {
            continue;
        }
        groups.entry(format!("{}|{}", node_ids[c.from as usize], c.name)).or_default().push(i);
    }
    let mut sites: Vec<(usize, usize, Node<'t>)> = Vec::new();
    let mut units: Vec<Node<'t>> = Vec::new();
    let mut unit_ids: HashSet<usize> = HashSet::new();
    let mut names: HashSet<&str> = HashSet::new();
    for members in groups.values() {
        if members.len() < 2 {
            continue;
        }
        for &i in members {
            let (scope, unit) = go_fn_ref_site(cands[i].node);
            let Some(unit) = unit else { continue };
            sites.push((i, scope, unit));
            if unit_ids.insert(unit.id()) {
                units.push(unit);
            }
            names.insert(cands[i].name.as_str());
        }
    }
    let mut out: HashMap<usize, usize> = HashMap::new();
    if units.is_empty() {
        return out;
    }
    let bound = go_local_bindings(&units, &names, src);
    for (i, scope, unit) in sites {
        if bound.contains(&(unit.id(), cands[i].name.clone())) {
            out.insert(i, scope);
        }
    }
    out
}
