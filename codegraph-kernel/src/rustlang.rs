//! Rust-language extraction — a faithful port of `TreeSitterExtractor`'s rust
//! paths (src/extraction/tree-sitter.ts) plus languages/rust.ts. ("rustlang"
//! because `rust` alone collides with the kernel's own implementation
//! language.) Survey artifact: docs/design/rust-lang-kernel-port-checklist.md.
//!
//! Rust's shape quirks, mirrored exactly (bug-for-bug, all verified against
//! the TS reference):
//! - `isAsync` is dead code upstream: it scans DIRECT children for an `async`
//!   token, but the grammar nests it inside `function_modifiers` — every rust
//!   fn/method carries isAsync **false** (present-false, never absent).
//! - impl blocks push NO scope: members re-dispatch at file scope, so an impl
//!   associated `const` becomes a FILE-level `variable`, and the method↔owner
//!   `contains` edge is a source-order name scan (an impl ABOVE its struct
//!   gets no edge). The receiver (method QN prefix, `contains` owner,
//!   `implements` source) is the impl_item's `type` field via
//!   impl_type_name — both sides moved to the grammar's trait:/type: fields
//!   together in #1588 (the earlier positional scan qualified every
//!   parameterized impl's methods by the TRAIT).
//! - `const_item`/`static_item` ride the generic extractVariable fallback:
//!   kind is always `variable`, no signature, and EVERY direct `identifier`
//!   child mints a node (`const MAX: u32 = OTHER;` → two nodes, `MAX` + the
//!   phantom `OTHER`). Top-level initializer values are never body-walked.
//! - `mod_item` mints no module node and adds no QN prefix.
//! - Chained-call re-encode is scoped_identifier-gated (`Foo::new().bar()` →
//!   `Foo::new().bar`); a call through a field of the enclosing type keeps
//!   the owner-field shape (`self.inner.run()` → `self.inner.run`, #1585);
//!   a longer chain of fields and method calls on `self` or a name keeps
//!   that chain, calls as `name()` (`self.services.store.put()` →
//!   `self.services.store.put`, `self.store().put()` → `self.store().put`,
//!   #2836); other instance chains, parens, `?`, `.await`, and longer
//!   path-rooted chains collapse to the bare method name. A bare `self`
//!   receiver keeps `self.` (#1861). Turbofish callees drop their type
//!   arguments (`helper::<T>` → `helper`).
//! - `use` emits an import node named by the ROOT module (`crate`/`self`/…),
//!   one root `imports` ref, then one FULL-path `imports` ref per binding;
//!   `use x::*` (use_wildcard) emits nothing at all.
//! - Trait supertraits come only from `trait_bounds`; a scoped supertrait
//!   (`fmt::Debug`) matches no case and is silently dropped.
//! - Rocket `routes!`/`catchers!` are extracted ONLY inside function bodies,
//!   and only when the macro name is a bare identifier.
//! - A rust type alias emits NO ref to its aliased type (the shared code
//!   reads a `value` field; rust's field is `type`).
//! - An `attribute_item` between a doc comment and its item breaks the
//!   docstring sibling chain (`#[derive(..)]` kills the docstring).
//!
//! Trees with errors (docs/design/kernel-error-trees.md): `rust` is on policy
//! `Ascii` (tree-sitter-rust's scanner asks the platform about characters),
//! so an all-ASCII file whose tree has an error is parsed again as UTF-16,
//! the reference's own tree, and walked here; one with a character outside
//! ASCII still defers. Where the reference asks a question of a TEXT the
//! walker asks it of the text too: an empty receiver (`impl` of a zero-width
//! MISSING type) is no receiver, an empty nested name is no name, and the
//! reference's `\s`, `trim()` and `split('::')` are JavaScript's.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_EXPORTED, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use crate::tree::{Node, Parser};

const MAX_VALUE_REF_NODES: usize = 20_000;

/// JS `/<[^>]*>/g` — the non-nested generic strip (breaks on nested generics
/// by design: `Result<Vec<Foo>, E>` → `Result, E>` → returnType undefined).
fn generic_angle_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]*>").unwrap())
}
/// JS `/^[A-Za-z_]\w*$/` (ASCII \w — the regex crate's \w is Unicode).
fn simple_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]*$").unwrap())
}
/// extractStaticMemberRef's capitalized-receiver test.
fn capitalized_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z][A-Za-z0-9_]*$").unwrap())
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    decorators: Option<String>,
    signature: Option<String>,
    return_type: Option<String>,
    qualified_name: Option<String>,
    visibility: Option<u8>,
    is_exported: Option<bool>,
    is_async: Option<bool>,
}

struct ValueScope<'t> {
    row: u32,
    node: Node<'t>,
    name: String,
}

struct Cand {
    from: u32,
    name: String,
    line: u32,
    column_byte: usize,
    row: usize,
}

/// Per-node metadata for the receiver-method owner lookup and
/// findNodeByName (mirrors the TS scans over `this.nodes` — FIRST match
/// wins, earlier-in-file only).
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
    fn_ref_cands: Vec<Cand>,
    /// Function values read from macro tokens (#3484): they join fn_ref_cands
    /// behind the syntax tree's own at the flush (rustMacroFnRefCandidates).
    macro_fn_ref_cands: Vec<Cand>,
    /// The macros the file declares to take Rust code (rustDeclaredExpressionMacros).
    declared_macros: HashMap<String, bool>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("rust").ok_or("no rust grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(rust) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "rust")?;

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
        macro_fn_ref_cands: Vec::new(),
        declared_macros: if source.contains("macro_rules!") {
            rust_declared_expression_macros(tree.root_node(), source)
        } else {
            HashMap::new()
        },
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        value_scopes: Vec::new(),
    };

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = crate::jspath::basename_utf8(file_path);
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
    // a symbol (an import node too); Rust has no re-export imports to discount.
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
    /// isInsideClassLikeNode — stack TOP only, file doesn't count. The
    /// reference's list holds `enum_member` too (a Java / Kotlin enum constant
    /// with a body of its own); a Rust enum member is never pushed.
    fn inside_class_like(&self) -> bool {
        self.stack
            .last()
            .map(|s| matches!(s.kind, "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member"))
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
                // `::`-separated rust paths match NEITHER regex (separators are
                // `.`/`\`), so multi-segment use-imports contribute nothing to
                // the fn-ref gate — the rust gate is effectively same-file-only.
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
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
        let decorators_ref = opt_str(&mut self.arena, extra.decorators.as_deref());
        let ret_ref = opt_str(&mut self.arena, extra.return_type.as_deref());
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: extra.visibility.unwrap_or(0),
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
            decorators: decorators_ref,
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
        // captureValueRefScope: rust consts are kind `variable` — still targets.
        let target_kind_ok = kind == "constant" || kind == "variable";
        if target_kind_ok
            && util::utf16_len(name) >= 3
            && util::has_upper_or_underscore().is_match(name)
        {
            // The parent's id starts `file:`, `class:`, `module:`, `struct:` or
            // `enum:` (no `union:`, as the C walker found).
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

    /// extractName — nameField `name`, else the identifier-like child scan.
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

    /// rustExtractor.getSignature: raw params text + ` -> ` + raw return type.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let mut sig = self.text(params).to_string();
        if let Some(rt) = node.child_by_field_name("return_type") {
            sig.push_str(" -> ");
            sig.push_str(self.text(rt));
        }
        Some(sig)
    }

    /// rustExtractor.getVisibility: direct `visibility_modifier` child whose
    /// text contains `pub` → public, else private; none → private.
    fn visibility_of(&self, node: Node) -> u8 {
        for c in node.children(&mut node.walk()) {
            if c.kind() == "visibility_modifier" {
                return if self.text(c).contains("pub") { 1 } else { 2 };
            }
        }
        2 // private — Rust defaults to private
    }

    /// extractRustReturnType (languages/rust.ts:14).
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut rt = node.child_by_field_name("return_type")?;
        if rt.kind() == "reference_type" {
            rt = (0..rt.named_child_count())
                .filter_map(|i| rt.named_child(i))
                .find(|c| matches!(c.kind(), "type_identifier" | "scoped_type_identifier" | "generic_type"))
                .unwrap_or(rt);
        }
        if matches!(rt.kind(), "primitive_type" | "unit_type" | "tuple_type") {
            return None;
        }
        // JavaScript's `trim()` and `split('::').pop()` (left to right: `a:::B`
        // leaves `:B`, where a split from the right would leave `B`).
        let text = util::js_trim(self.text(rt));
        let stripped = generic_angle_re().replace_all(text, "");
        let last = util::js_trim(stripped.split("::").last().unwrap_or(""));
        if last.is_empty() || !simple_ident_re().is_match(last) {
            return None;
        }
        Some(if last == "Self" { "self".to_string() } else { last.to_string() })
    }

    /// rustImplTypeName (languages/rust.ts) — the implementing type's simple
    /// name for an impl block, from the grammar's `type` field (#1588):
    /// `impl<T> Tr for G<T>` / `impl<'a> Iterator for Parents<'a>` /
    /// `impl Tr for &Foo` / `impl Tr for m::Foo` → `G` / `Parents` / `Foo` /
    /// `Foo`. Shapes naming no single type (tuple, `dyn Tr`, pointer,
    /// primitive, fn type…) → None. Mirrored byte-for-byte — change both.
    fn impl_type_name(&self, ty: Option<Node>) -> Option<String> {
        let ty = ty?;
        match ty.kind() {
            "type_identifier" | "identifier" => Some(self.text(ty).to_string()),
            "generic_type" => self.impl_type_name(ty.child_by_field_name("type")),
            "scoped_type_identifier" | "scoped_identifier" => {
                self.impl_type_name(ty.child_by_field_name("name"))
            }
            "reference_type" => self.impl_type_name(ty.child_by_field_name("type")),
            _ => None,
        }
    }

    /// rustExtractor.getReceiverType: parent-walk to the nearest impl_item and
    /// read its `type` field (impl_type_name). The pre-#1588 rule took the
    /// LAST direct type_identifier child, which for `impl Trait for Generic<T>`
    /// was the TRAIT — so every parameterized impl's methods were qualified by
    /// the trait.
    fn receiver_type_of(&self, node: Node) -> Option<String> {
        let mut parent = node.parent();
        while let Some(p) = parent {
            if p.kind() == "impl_item" {
                return self.impl_type_name(p.child_by_field_name("type"));
            }
            parent = p.parent();
        }
        None
    }

    /// rustImplItemOwner (languages/rust.ts) — the type an item written
    /// directly in an impl block belongs to: `ValueHint` for the `type Err`
    /// of `impl FromStr for ValueHint`, then `ValueHint::Err`, as the impl's
    /// methods are. A type no single name stands for (`()`, `(A, B)`, `[u8]`,
    /// `u32`) is written as the impl writes it. Mirrored byte-for-byte —
    /// change both.
    fn impl_item_owner(&self, node: Node) -> Option<String> {
        let list = node.parent().filter(|p| p.kind() == "declaration_list")?;
        let imp = list.parent().filter(|p| p.kind() == "impl_item")?;
        let mut ty = imp.child_by_field_name("type")?;
        while ty.kind() == "reference_type" {
            ty = ty.child_by_field_name("type")?;
        }
        self.impl_type_name(Some(ty)).or_else(|| {
            let words: Vec<&str> =
                self.text(ty).split([' ', '\t', '\r', '\n']).filter(|w| !w.is_empty()).collect();
            Some(words.join(" "))
        })
    }

    // --- visitNode ------------------------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if matches!(kind, "function_item" | "function_signature_item") {
            // functionTypes: inside a class-like scope (a trait) extractMethod,
            // else extractFunction.
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node);
            }
            skip_children = true;
        } else if kind == "trait_item" {
            self.extract_interface(node);
            skip_children = true;
        } else if kind == "struct_item" {
            self.extract_aggregate(node, "struct");
            skip_children = true;
        } else if kind == "union_item" {
            self.extract_aggregate(node, "union");
            skip_children = true;
        } else if kind == "enum_item" {
            self.extract_enum(node);
            skip_children = true;
        } else if kind == "type_item" {
            self.extract_type_alias(node);
            // extractTypeAlias returns false for rust (plain alias) — children
            // are visited (nothing in them has a branch).
        } else if matches!(kind, "let_declaration" | "const_item" | "static_item")
            && !self.inside_class_like()
        {
            // Inside a class-like scope the gate fails and the else-ladder
            // falls through with children VISITED — a trait const's value
            // expression emits calls refs from the trait node.
            // The initializer extract_variable walked under the declared
            // symbol took its own candidates; the scan covers the rest.
            let walked = self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0, &walked.into_iter().collect());
            skip_children = true;
        } else if kind == "use_declaration" {
            self.extract_import(node);
            // importTypes branch never sets skipChildren.
        } else if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "struct_expression" {
            self.extract_instantiation(node);
        } else if kind == "impl_item" {
            // Emits the implements back-reference; skipChildren stays false so
            // the declaration_list is visited at FILE scope (impl pushes
            // nothing on the stack).
            self.extract_rust_impl_item(node);
        }

        if !skip_children {
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
        }
    }

    // --- extractors --------------------------------------------------------------

    /// extractFunction: reached from the dispatcher outside a class-like scope
    /// and from the body walker (a nested named fn). A fn with a receiver (in
    /// an impl, a NESTED fn inside an impl method's body too, whose parent walk
    /// passes through the outer fn) is extractMethod's. The receiver is
    /// `getReceiverType`'s TEXT, and an empty one (an impl of a zero-width
    /// MISSING type) is falsy there: no receiver.
    fn extract_function(&mut self, node: Node<'t>) {
        let receiver = self.receiver_type_of(node);
        self.extract_function_with(node, receiver);
    }

    fn extract_function_with(&mut self, node: Node<'t>, receiver: Option<String>) {
        stack_guard!();
        if receiver.as_deref().is_some_and(|r| !r.is_empty()) {
            self.extract_method_with(node, receiver);
            return;
        }
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            // No node for it, but its body is walked (resolveBody is absent:
            // the `body` field).
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_function_body(body);
            }
            return;
        }
        self.emit_function(node, name, "function", None);
    }

    /// extractMethod: inside a class-like scope (a trait's members) or with a
    /// receiver; otherwise extractFunction. Unlike extractFunction it makes a
    /// node of a name the extractor gave as `<anonymous>` (createNode refuses
    /// only an empty one).
    fn extract_method(&mut self, node: Node<'t>) {
        let receiver = self.receiver_type_of(node);
        self.extract_method_with(node, receiver);
    }

    fn extract_method_with(&mut self, node: Node<'t>, receiver: Option<String>) {
        stack_guard!();
        let receiver = receiver.filter(|r| !r.is_empty());
        if !self.inside_class_like() && receiver.is_none() {
            self.extract_function_with(node, None);
            return;
        }
        let name = self.extract_name(node);
        self.emit_function(node, name, "method", receiver);
    }

    /// The node of a function or a method and the walk of its body: the shared
    /// tail of extractFunction and extractMethod. `receiver` (methods only) is
    /// non-empty.
    fn emit_function(&mut self, node: Node<'t>, name: String, kind: &'static str, receiver: Option<String>) {
        // extractDecoratorsFor: Rust outer attributes are siblings, not
        // children of the function; Tauri's command attribute is kept. Its
        // whitespace strip is JavaScript's `\s`.
        let mut decorators = None;
        if node.kind() == "function_item" {
            let mut sibling = node.prev_named_sibling();
            while let Some(item) = sibling {
                match item.kind() {
                    "line_comment" | "block_comment" => {},
                    "attribute_item" => {
                        let name = item.named_child(0).and_then(|a| a.named_child(0));
                        if let Some(name) = name {
                            let text: String = self.src[name.byte_range()].chars()
                                .filter(|c| !util::is_js_space(*c)).collect();
                            if text == "tauri::command" {
                                decorators = Some("tauri::command".to_string());
                                break;
                            }
                        }
                    },
                    _ => break,
                }
                sibling = item.prev_named_sibling();
            }
        }
        let extra = Extra {
            decorators,
            docstring: preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)),
            return_type: self.return_type_of(node),
            qualified_name: receiver.as_ref().map(|r| format!("{r}::{name}")),
            ..Extra::default() // isExported hook absent → flag not set
        };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };

        // Contains edge from the owner: receiver present AND not class-like —
        // FIRST earlier-in-file struct/class/enum/trait of the receiver's name.
        if !self.inside_class_like() {
            if let Some(receiver) = &receiver {
                let owner_row = self
                    .nodes_meta
                    .iter()
                    .position(|m| {
                        m.name == *receiver
                            && matches!(m.kind, "struct" | "union" | "class" | "enum" | "trait")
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
        self.stack.push(Scope { row, kind, name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    /// rustExtractor.isAsync: an `async` token among the DIRECT children. The
    /// grammar nests it in `function_modifiers`, so every fn is present-false
    /// (dead code upstream), but this is the reference's text.
    fn is_async(&self, node: Node) -> bool {
        node.children(&mut node.walk()).any(|c| c.kind() == "async")
    }

    /// extractInterface — kind `trait` (interfaceKind), inheritance from
    /// trait_bounds, body children visited with the trait pushed.
    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default() // no visibility/isExported on the interface path
        };
        let Some(row) = self.create_node("trait", &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        self.stack.push(Scope { row, kind: "trait", name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// Extract a Rust struct or union — the body field is OPTIONAL. A unit
    /// struct (`struct U;`) has no body and is still a complete definition,
    /// so it mints a node with no members; tuple structs' ordered_field_declaration_list
    /// is a body. Mirrors the TS reference's `allowBodilessStruct`.
    fn extract_aggregate(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        // Unit structs have no body to walk — the node itself is the whole
        // definition.
        let Some(body) = node.child_by_field_name("body") else { return };

        self.stack.push(Scope { row, kind, name });
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractEnum — body required; enum_variant children → enum_member nodes
    /// (name field only, payloads never walked); other children re-dispatched.
    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = node.child_by_field_name("body") else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        self.stack.push(Scope { row, kind: "enum", name });
        for c in body.named_children(&mut body.walk()) {
            if c.kind() == "enum_variant" {
                // extractEnumMembers: the `name` field; else each identifier-like
                // child; else the member's own text when it has no named child.
                // (The grammar requires the field: a MISSING node keeps it.)
                if let Some(name_node) = c.child_by_field_name("name") {
                    let vname = self.text(name_node).to_string();
                    self.create_node("enum_member", &vname, c, Extra::default());
                } else {
                    let mut found = false;
                    for m in c.named_children(&mut c.walk()) {
                        if matches!(m.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                            let vname = self.text(m).to_string();
                            self.create_node("enum_member", &vname, m, Extra::default());
                            found = true;
                        }
                    }
                    if !found && c.named_child_count() == 0 {
                        let vname = self.text(c).to_string();
                        self.create_node("enum_member", &vname, c, Extra::default());
                    }
                }
            } else {
                self.visit_node(c);
            }
        }
        self.stack.pop();
    }

    /// extractTypeAlias — plain `type_alias` node. QUIRK: the alias-value ref
    /// walk reads a `value` field; rust type_item's field is `type` → no ref
    /// to the aliased type. Returns children-visited (false) like the TS.
    fn extract_type_alias(&mut self, node: Node<'t>) {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            // Private unless `pub` (any form), as the wasm walker reads it:
            // the resolver keeps a private alias to its own module.
            visibility: Some(self.visibility_of(node)),
            // An impl's associated type is its type's (`ValueHint::Err`),
            // named only through a path, never bare.
            qualified_name: self.impl_item_owner(node).map(|o| format!("{o}::{name}")),
            ..Extra::default()
        };
        self.create_node("type_alias", &name, node, extra);
    }

    /// extractVariable's generic fallback: kind is ALWAYS `variable` (no
    /// isConst hook), every direct `identifier` child mints a node positioned
    /// at the CHILD, docstring shared, isExported present-false, no signature.
    /// The initializer is walked under the declared symbol (#693), and returned
    /// then for the declaration scan to skip.
    fn extract_variable(&mut self, node: Node<'t>) -> Vec<usize> {
        let docstring = preceding_docstring(node, self.src);
        let name_field = node.child_by_field_name("name");
        // An impl's associated const is its type's (`Limits::MAX`), as its methods are.
        let owner = self.impl_item_owner(node);
        let mut declared: Option<(u32, String)> = None;
        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "identifier" {
                continue;
            }
            let name = self.text(child).to_string();
            if !name.is_empty() {
                let row = self.create_node(
                    "variable",
                    &name,
                    child,
                    Extra {
                        docstring: docstring.clone(),
                        is_exported: Some(false),
                        qualified_name: owner.as_ref().map(|o| format!("{o}::{name}")),
                        ..Extra::default()
                    },
                );
                if let (Some(row), Some(nf)) = (row, name_field) {
                    if child.start_byte() == nf.start_byte() {
                        declared = Some((row, name));
                    }
                }
            }
        }
        // Walk the initializer ATTRIBUTED to the declared symbol (#693):
        // `const N: usize = compute()` and
        // `static REGISTRY: Lazy<T> = Lazy::new(|| build())` dropped every call
        // inside the initializer, so a handler table or a lazily-built
        // singleton linked to nothing.
        let mut walked = Vec::new();
        if let Some(value) = node.child_by_field_name("value") {
            match declared {
                Some((row, name)) => {
                    self.stack.push(Scope { row, kind: "variable", name });
                    self.visit_function_body(value);
                    self.stack.pop();
                    walked.push(value.id());
                }
                None => self.visit_function_body(value),
            }
        }
        walked
    }

    /// extractImport via the rust hook: import node named by the ROOT module +
    /// one generic root `imports` ref + per-binding FULL-path refs.
    /// `use x::*;` (use_wildcard) → hook returns null → nothing at all.
    fn extract_import(&mut self, node: Node<'t>) {
        let use_arg = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| matches!(c.kind(), "scoped_use_list" | "scoped_identifier" | "use_list" | "identifier"));
        let Some(use_arg) = use_arg else { return };

        let module_name = self.root_module(use_arg);
        let signature = util::js_trim(self.text(node)).to_string();
        self.create_node(
            "import",
            &module_name.clone(),
            node,
            Extra { signature: Some(signature), ..Extra::default() },
        );
        let parent = self.top_row();
        let imports_kind = edge_kind_index("imports").unwrap();
        if !module_name.is_empty() {
            self.push_ref_at(parent, &module_name, imports_kind, node);
        }
        self.emit_use_binding_refs(node, parent);
    }

    /// getRootModule (languages/rust.ts:124).
    fn root_module(&self, n: Node) -> String {
        stack_guard!();
        let Some(first) = n.named_child(0) else {
            return self.text(n).to_string();
        };
        match first.kind() {
            "identifier" | "crate" | "super" | "self" => self.text(first).to_string(),
            "scoped_identifier" => self.root_module(first),
            _ => self.text(first).to_string(),
        }
    }

    /// emitRustUseBindingRefs (tree-sitter.ts:3451) — one FULL-path `imports`
    /// ref per binding; `Path as Alias` links the source path; leaves that are
    /// only `self`/`super`/`crate`/`*` are skipped.
    fn emit_use_binding_refs(&mut self, node: Node<'t>, from_row: u32) {
        let mut paths: Vec<(String, Node)> = Vec::new();
        fn join(prefix: &str, seg: &str) -> String {
            if prefix.is_empty() { seg.to_string() } else { format!("{prefix}::{seg}") }
        }
        fn collect<'t>(w: &Walker<'t>, n: Node<'t>, prefix: &str, paths: &mut Vec<(String, Node<'t>)>) {
            stack_guard!();
            match n.kind() {
                "identifier" => paths.push((join(prefix, w.text(n)), n)),
                "scoped_identifier" => {
                    let full = util::js_trim(w.text(n));
                    paths.push((
                        if prefix.is_empty() { full.to_string() } else { format!("{prefix}::{full}") },
                        n,
                    ));
                }
                "scoped_use_list" => {
                    let seg = n
                        .child_by_field_name("path")
                        .map(|p| util::js_trim(w.text(p)).to_string())
                        .unwrap_or_default();
                    let new_prefix = if seg.is_empty() { prefix.to_string() } else { join(prefix, &seg) };
                    let list = n.child_by_field_name("list").or_else(|| {
                        (0..n.named_child_count())
                            .filter_map(|i| n.named_child(i))
                            .find(|c| c.kind() == "use_list")
                    });
                    if let Some(list) = list {
                        collect(w, list, &new_prefix, paths);
                    }
                }
                "use_list" => {
                    for c in n.named_children(&mut n.walk()) {
                        collect(w, c, prefix, paths);
                    }
                }
                "use_as_clause" => {
                    let p = n.child_by_field_name("path").or_else(|| n.named_child(0));
                    if let Some(p) = p {
                        collect(w, p, prefix, paths);
                    }
                }
                _ => {} // visibility_modifier, use_wildcard, bare crate/self/super
            }
        }
        for c in node.named_children(&mut node.walk()) {
            collect(self, c, "", &mut paths);
        }
        let imports_kind = edge_kind_index("imports").unwrap();
        for (text, n) in paths {
            // `split('::').pop()`: split left to right, as JavaScript does.
            let leaf = text.split("::").last().unwrap_or("");
            if leaf.is_empty() || matches!(leaf, "self" | "super" | "crate" | "*") {
                continue;
            }
            self.push_ref_at(from_row, &text, imports_kind, n);
        }
    }

    /// extractCall — the rust paths of the generic else-branch (4312+).
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        // A turbofish — `s.get::<u32>()`, `helper::<u8>()`,
        // `Store::with_capacity::<u8>(1)` — calls the function it wraps: its
        // type arguments are no part of the callee's name. Mirrors
        // TreeSitterExtractor.extractCall.
        let func = func.map(unwrap_generic_function);
        let mut callee_name = String::new();

        if let Some(func) = func {
            if func.kind() == "field_expression" {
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
                            return; // emit NOTHING (#1230)
                        }
                    }
                    if let Some(r) = receiver {
                        match r.kind() {
                            // rust `self` is node kind `self`, NOT `identifier` —
                            // it dodges this branch and falls to the bare-name
                            // fallthrough (same net effect as SKIP_RECEIVERS).
                            "identifier" | "simple_identifier" | "field_identifier" => {
                                let receiver_name = self.text(r);
                                if !matches!(receiver_name, "self" | "this" | "cls" | "super") {
                                    callee_name = format!("{receiver_name}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "call_expression" => {
                                // Chained-call re-encode: an associated-
                                // function chain (`Foo::new().bar()`, inner
                                // callee a scoped_identifier). A chain of
                                // fields and method calls on `self` or a name
                                // (`self.store().put()`, #2836) keeps that
                                // chain; any other instance chain the bare
                                // method name.
                                let inner_fn = r.child_by_field_name("function").map(unwrap_generic_function);
                                let reencode =
                                    inner_fn.map(|f| f.kind() == "scoped_identifier").unwrap_or(false);
                                if reencode {
                                    // `.replace(/->/g, '.').replace(/\s+/g, '')`:
                                    // JavaScript's `\s`.
                                    let inner: String = self
                                        .text(inner_fn.unwrap())
                                        .replace("->", ".")
                                        .chars()
                                        .filter(|c| !util::is_js_space(*c))
                                        .collect();
                                    let inner = strip_turbofish(&inner);
                                    callee_name = format!("{inner}().{method_name}");
                                } else if let Some(chain) = receiver_chain(r, self.src) {
                                    callee_name = format!("{chain}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "field_expression" => {
                                // `self.<field>.<method>()` — a call through a
                                // field of the enclosing type (#1585): keep the
                                // `self.` prefix so the resolver can type the
                                // field from the owner struct's declaration
                                // (or leave it unresolved). A longer chain of
                                // fields and method calls on `self` or a name
                                // (`self.services.store.put()`, `vis.map.get()`,
                                // #2836) keeps that chain; any other
                                // field_expression receiver the bare name.
                                let base = r.child_by_field_name("value");
                                let field = r.child_by_field_name("field");
                                match (base, field) {
                                    (Some(b), Some(f))
                                        if b.kind() == "self" && f.kind() == "field_identifier" =>
                                    {
                                        let field_name = self.text(f);
                                        callee_name = format!("self.{field_name}.{method_name}");
                                    }
                                    _ => {
                                        callee_name = match receiver_chain(r, self.src) {
                                            Some(chain) => format!("{chain}.{method_name}"),
                                            None => method_name.to_string(),
                                        }
                                    }
                                }
                            }
                            // `self.method()` — keep the `self.` prefix so the
                            // resolver can read the owner off the calling
                            // method's qualified name and resolve the method on
                            // THAT type, instead of matching a bare name by file
                            // proximity (#1861). Mirrors the wasm extractor.
                            "self" => {
                                callee_name = format!("self.{method_name}");
                            }
                            _ => {
                                // parenthesized, await_expression — bare method
                                // name.
                                callee_name = method_name.to_string();
                            }
                        }
                    } else {
                        callee_name = method_name.to_string();
                    }
                }
            } else if matches!(func.kind(), "scoped_identifier" | "scoped_call_expression") {
                // A path's turbofish is no part of the name either
                // (`Vec::<u8>::with_capacity` → `Vec::with_capacity`).
                callee_name = strip_turbofish(self.text(func));
            } else {
                // identifier (a turbofish was unwrapped above).
                callee_name = self.text(func).to_string();
            }
        }

        if !callee_name.is_empty() {
            // Parenthesized-callee normalization — `(f)(x)` → `f`.
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            let from = self.top_row();
            self.push_ref_at(from, &callee_name.clone(), edge_kind_index("calls").unwrap(), node);
        }
    }

    /// extractInstantiation — struct_expression via the GENERIC path: strip
    /// from the first `<`, keep the trailing `::`/`.` segment (JS slice
    /// semantics: slice(lastDot+1) after a `::` leaves one `:`, then ONE
    /// leading `[:.]` is stripped).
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

        let mut class_name = self.text(ctor).to_string();
        if let Some(lt) = class_name.find('<') {
            if lt > 0 {
                class_name.truncate(lt);
            }
        }
        let last_dot = class_name.rfind('.').map(|i| i as i64).unwrap_or(-1);
        let last_colon = class_name.rfind("::").map(|i| i as i64).unwrap_or(-1);
        let last = last_dot.max(last_colon);
        if last >= 0 {
            class_name = class_name[(last + 1) as usize..].to_string();
            if let Some(rest) = class_name.strip_prefix(&[':', '.'][..]) {
                class_name = rest.to_string();
            }
        }
        let class_name = util::js_trim(&class_name).to_string();

        if !class_name.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, &class_name, edge_kind_index("instantiates").unwrap(), node);
        }
    }

    /// extractRustMacroCalls (#3251): the calls and variant paths in the
    /// arguments of an expression macro (`format!`, `assert_eq!`, `vec!`,
    /// `write!`, `matches!`, `json!`), read from its token tree as the call
    /// extractor names them (rust_macro_arg_refs), and the functions those
    /// arguments pass as values (#3484), which join the file's other
    /// candidates, behind them, for the gate at its end. A macro the file
    /// declares to take Rust code is read like the listed ones. Mirrors
    /// rust-macro-calls.ts byte-for-byte — change both.
    fn extract_rust_macro_refs(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let refs = rust_macro_arg_refs(node, self.src, &self.declared_macros);
        if refs.is_empty() {
            return;
        }
        let from = self.top_row();
        for r in refs {
            if r.kind == "function_ref" {
                let p = r.at.start_position();
                self.macro_fn_ref_cands.push(Cand {
                    from,
                    name: r.name,
                    line: p.row as u32 + 1,
                    column_byte: r.at.start_byte(),
                    row: p.row,
                });
                continue;
            }
            let kind = edge_kind_index(r.kind).unwrap();
            self.push_ref_at(from, &r.name, kind, r.at);
        }
    }

    /// extractRustRouteMacro — body-walker-only; bare `routes`/`catchers`
    /// identifiers only (`rocket::routes![…]` is skipped); identifier runs in
    /// the token tree join with `::`, flushed on `,` and at end.
    fn extract_rust_route_macro(&mut self, node: Node<'t>) {
        let Some(macro_name) = node.named_child(0) else { return };
        let name = self.text(macro_name);
        if name != "routes" && name != "catchers" {
            return;
        }
        let token_tree = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "token_tree");
        let Some(token_tree) = token_tree else { return };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();
        let refs_kind = edge_kind_index("references").unwrap();

        let mut parts: Vec<&str> = Vec::new();
        let mut line = 0u32;
        let mut column_byte = 0usize;
        let mut row = 0usize;
        macro_rules! flush {
            () => {
                if !parts.is_empty() {
                    let joined = parts.join("::");
                    let column = util::col16(self.src, &self.line_starts, row, column_byte);
                    let name_ref = self.arena.put(&joined);
                    self.tables.push_ref(&RefRow {
                        from_idx: from,
                        kind: refs_kind,
                        line,
                        column,
                        reference_name: name_ref,
                        candidates: NONE_STR,
                        from_id_str: NONE_STR,
                    });
                    parts.clear();
                }
            };
        }
        for t in token_tree.children(&mut token_tree.walk()) {
            if t.kind() == "identifier" {
                if parts.is_empty() {
                    line = t.start_position().row as u32 + 1;
                    column_byte = t.start_byte();
                    row = t.start_position().row;
                }
                parts.push(self.text(t));
            } else if t.kind() == "," {
                flush!();
            }
        }
        flush!();
    }

    /// extractInheritance — the rust-reachable cases: trait_bounds
    /// (supertraits; a scoped `fmt::Debug` bound matches NO case and is
    /// dropped) and the field_declaration_list recursion. The TS Go-embedding
    /// check on field_declaration is gated to Go (and was inert here anyway —
    /// every rust field has a field_identifier).
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        stack_guard!();
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            match child.kind() {
                "trait_bounds" => {
                    for bound in child.named_children(&mut child.walk()) {
                        let type_node: Option<Node> = match bound.kind() {
                            "type_identifier" => Some(bound),
                            "generic_type" => (0..bound.named_child_count())
                                .filter_map(|k| bound.named_child(k))
                                .find(|c| c.kind() == "type_identifier"),
                            "higher_ranked_trait_bound" => {
                                let generic = (0..bound.named_child_count())
                                    .filter_map(|k| bound.named_child(k))
                                    .find(|c| c.kind() == "generic_type");
                                generic
                                    .and_then(|g| {
                                        (0..g.named_child_count())
                                            .filter_map(|k| g.named_child(k))
                                            .find(|c| c.kind() == "type_identifier")
                                    })
                                    .or_else(|| {
                                        (0..bound.named_child_count())
                                            .filter_map(|k| bound.named_child(k))
                                            .find(|c| c.kind() == "type_identifier")
                                    })
                            }
                            _ => None, // scoped_type_identifier: dropped (quirk)
                        };
                        // `if (typeName && posNode)`: an empty name (a
                        // zero-width MISSING type_identifier) is falsy there.
                        if let Some(tn) = type_node {
                            let name = self.text(tn).to_string();
                            if !name.is_empty() {
                                self.push_ref_at(class_row, &name, extends_kind, tn);
                            }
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

    /// extractRustImplItem — `impl Trait for Type` back-reference from the
    /// grammar's `trait` / `type` fields (#1588; an inherent impl has no
    /// `trait` field and emits nothing). Target = FIRST earlier node of kind
    /// struct/union/enum/class (never trait) named by impl_type_name; ref FROM
    /// the type's node, named by the trait's full text (scoped path / generic
    /// args kept), at the trait node's position.
    fn extract_rust_impl_item(&mut self, node: Node<'t>) {
        let Some(trait_node) = node.child_by_field_name("trait") else {
            return;
        };
        let trait_name = self.text(trait_node).to_string();
        let Some(type_name) = self.impl_type_name(node.child_by_field_name("type")) else {
            return;
        };

        let target_row = self
            .nodes_meta
            .iter()
            .position(|m| m.name == type_name && matches!(m.kind, "struct" | "union" | "enum" | "class"))
            .map(|i| i as u32);
        if let Some(target_row) = target_row {
            self.push_ref_at(target_row, &trait_name, edge_kind_index("implements").unwrap(), trait_node);
        }
    }

    /// extractTypeAnnotations — parameters + return_type subtrees, one
    /// `references` ref per type_identifier leaf not in BUILTIN_TYPES. The
    /// trailing `type_annotation` child lookup is included for fidelity (the
    /// rust grammar has no such node — always a no-op).
    fn extract_type_annotations(&mut self, node: Node<'t>, from_row: u32) {
        if let Some(params) = node.child_by_field_name("parameters") {
            self.extract_type_refs_from_subtree(params, from_row);
        }
        if let Some(ret) = node.child_by_field_name("return_type") {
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

    // --- visitFunctionBody -----------------------------------------------------

    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body, None);
    }

    /// `parent` is `node`'s parent, handed down by the walk (None at a body's
    /// root): `Node::parent()` walks down from the tree's root on every call.
    fn visit_for_calls_and_structure(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        // Rocket route macros: handler paths live in a raw token tree.
        if kind == "macro_invocation" {
            self.extract_rust_route_macro(node);
            self.extract_rust_macro_refs(node);
        }

        if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "struct_expression" {
            self.extract_instantiation(node);
        }
        self.extract_static_member_ref(node, parent);

        // Nested NAMED fns become their own nodes, through extractFunction (a
        // nested fn inside an impl method walks up to the impl and indexes as
        // a METHOD). `nestedName && nestedName !== '<anonymous>'`: an empty
        // name (a zero-width MISSING identifier) is no name, and the fn is
        // walked as any node, its calls the enclosing function's.
        if matches!(kind, "function_item" | "function_signature_item") {
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                self.extract_function(node);
                return;
            }
        }

        // findAnonymousClassBody (a `class_body` or `declaration_list` child of
        // a `struct_expression`) finds none: the grammar's struct_expression is
        // a name and a `field_initializer_list`, and error recovery puts no
        // other named node but an ERROR there.

        // Structural nodes inside bodies.
        if kind == "struct_item" {
            self.extract_aggregate(node, "struct");
            return;
        }
        if kind == "union_item" {
            self.extract_aggregate(node, "union");
            return;
        }
        if kind == "enum_item" {
            self.extract_enum(node);
            return;
        }
        if kind == "trait_item" {
            self.extract_interface(node);
            return;
        }

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c, Some(node));
        }
    }

    /// extractStaticMemberRef — the rust branch (#2328): an enum variant
    /// written as a path (`Mode::A`, `mode::Mode::B`, a `Mode::C(x)` /
    /// `Mode::D { .. }` pattern, `Self::A` in an impl) references the receiver
    /// — the segment before the member, at the place it is written; the
    /// resolver keeps it only on an enum that declares the member. A lowercase
    /// receiver (module) or member (fn), a call's callee or a struct literal's
    /// name (both already linked to their member), a path's prefix and a `use`
    /// tree emit nothing. Mirrored byte-for-byte — change both.
    fn extract_static_member_ref(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        let kind = node.kind();
        if (kind != "scoped_identifier" && kind != "scoped_type_identifier") || self.stack.is_empty() {
            return;
        }
        // Looked up only at a body's root (a `const X: M = M::A;` value).
        let Some(parent) = parent.or_else(|| node.parent()) else { return };
        let member_path = if kind == "scoped_identifier" {
            !matches!(
                parent.kind(),
                "scoped_identifier"
                    | "scoped_type_identifier"
                    | "use_declaration"
                    | "use_list"
                    | "scoped_use_list"
                    | "use_as_clause"
                    | "use_wildcard"
            )
        } else {
            parent.kind() == "struct_pattern"
        };
        if !member_path {
            return;
        }
        if parent.kind() == "call_expression"
            && parent.child_by_field_name("function").map(|f| f.start_byte()) == Some(node.start_byte())
        {
            return;
        }
        let Some(member) = node.child_by_field_name("name") else { return };
        let mut recv = node.child_by_field_name("path");
        if let Some(r) = recv {
            if r.kind() == "scoped_identifier" {
                recv = r.child_by_field_name("name");
            }
        }
        let Some(recv) = recv else { return };
        if recv.kind() != "identifier" || !self.text(member).starts_with(|c: char| c.is_ascii_uppercase()) {
            return;
        }
        let mut text = self.text(recv).to_string();
        if text == "Self" {
            text = self.receiver_type_of(node).unwrap_or_default();
        }
        if capitalized_re().is_match(&text) {
            let owner = self.top_row();
            self.push_ref_at(owner, &text, edge_kind_index("references").unwrap(), recv);
        }
    }

    // --- fn refs (RUST_SPEC) ----------------------------------------------------

    /// maybeCaptureFnRefs with RUST_SPEC's dispatch: arguments→args,
    /// assignment_expression→rhs(right), field_initializer→value(value),
    /// array_expression→list, static_item/let_declaration→varinit(value).
    /// No layers/unwrap/special — only bare identifiers qualify (`&handler`
    /// captures nothing). QUIRK: const_item is NOT in the dispatch.
    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        enum Mode {
            Args,
            Rhs,
            Value,
            List,
            Varinit,
        }
        let mode = match node.kind() {
            "arguments" => Mode::Args,
            "assignment_expression" => Mode::Rhs,
            "field_initializer" => Mode::Value,
            "array_expression" => Mode::List,
            "static_item" | "let_declaration" => Mode::Varinit,
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();

        let mut values: Vec<Node> = Vec::new();
        match mode {
            Mode::Args | Mode::List => {
                for c in node.named_children(&mut node.walk()) {
                    values.push(c);
                }
            }
            Mode::Rhs => {
                if let Some(rhs) = node.child_by_field_name("right") {
                    // Param-storage skip: `o.cb = cb`. The left side is `left`
                    // ?? `lhs` ?? `target` ?? the first of two named children
                    // (the grammar's `left` is required: a MISSING node keeps
                    // it present).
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
            Mode::Value => {
                let v = node.child_by_field_name("value").or_else(|| {
                    if node.named_child_count() > 0 {
                        node.named_child(node.named_child_count() - 1)
                    } else {
                        None
                    }
                });
                if let Some(v) = v {
                    values.push(v);
                }
            }
            Mode::Varinit => {
                // Destructuring skip: a tuple/struct pattern LHS extracts data,
                // never a function alias (static_item's name is an identifier,
                // let_declaration's `pattern` field can be a pattern).
                let name_node = node
                    .child_by_field_name("name")
                    .or_else(|| node.child_by_field_name("pattern"));
                if let Some(nn) = name_node {
                    if matches!(
                        nn.kind(),
                        "object_pattern" | "array_pattern" | "tuple_pattern" | "struct_pattern"
                    ) {
                        return;
                    }
                }
                if let Some(v) = node.child_by_field_name("value") {
                    values.push(v);
                }
            }
        }

        for v in values {
            // normalizeValue: idTypes = {identifier}, special = {scoped_identifier}; no layers/unwrap.
            if v.kind() == "identifier" {
                let name = self.text(v).to_string();
                if name.is_empty() || is_stoplisted(&name) {
                    continue;
                }
                let p = v.start_position();
                self.fn_ref_cands.push(Cand {
                    from,
                    name,
                    line: p.row as u32 + 1,
                    column_byte: v.start_byte(),
                    row: p.row,
                });
            } else if v.kind() == "scoped_identifier" {
                // normalizeSpecial's scoped_identifier (#3254): a function passed
                // through its path, `g.map(Graph::counts)`, `Self::helper`,
                // `fs::default_sep`, kept whole and placed at its last segment.
                // Only a function-like last segment, `/^(?:r#)?[a-z_]/`; a
                // generic path or one with a comment in it is left alone.
                // Mirrored byte-for-byte — change both.
                let Some(name_node) = v.child_by_field_name("name") else { continue };
                if name_node.kind() != "identifier" {
                    continue;
                }
                if !starts_function_like(self.text(name_node)) {
                    continue;
                }
                let name: String = self.text(v).chars().filter(|c| !is_js_space(*c)).collect();
                if !is_path_value_text(&name) || is_stoplisted(&name) {
                    continue;
                }
                let p = name_node.start_position();
                self.fn_ref_cands.push(Cand {
                    from,
                    name,
                    line: p.row as u32 + 1,
                    column_byte: name_node.start_byte(),
                    row: p.row,
                });
            }
        }
    }

    fn scan_fn_ref_subtree(&mut self, node: Node<'t>, depth: u32, walked: &HashSet<usize>) {
        stack_guard!();
        if depth > 12 {
            return;
        }
        // Subtrees the body walker has already been through.
        if walked.contains(&node.id()) {
            return;
        }
        if depth > 0
            && matches!(
                node.kind(),
                "function_item" | "function_signature_item" | "arrow_function"
                    | "function_expression" | "lambda_literal" | "lambda_expression"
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
        let mut cands = std::mem::take(&mut self.fn_ref_cands);
        cands.append(&mut self.macro_fn_ref_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for c in cands {
            if !c.name.starts_with("this.")
                && !c.name.contains("::")
                && !self.defined_fn_names.contains(&c.name)
                && !self.imported_names.contains(&c.name)
            {
                continue;
            }
            if !seen.insert((self.node_ids[c.from as usize].clone(), c.name.clone())) {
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

    // --- value refs -------------------------------------------------------------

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

        // Shadow prune — rust declarator shapes: const_item/static_item (name
        // field) and let_declaration (the shadow source: `pattern` field; a
        // tuple pattern bumps every named child).
        let mut decl_counts: HashMap<&str, u32> = HashMap::new();
        let mut bump = |decl_counts: &mut HashMap<&'t str, u32>, name_node: Option<Node<'t>>, src: &'t str, targets: &HashMap<String, u32>| {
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
                "const_item" | "static_item" => {
                    bump(&mut decl_counts, n.child_by_field_name("name"), self.src, &targets)
                }
                "let_declaration" => {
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
            // bodies). In Rust that is the value block of a `let X = { … };`
            // or a `const X = { … };` (the scope node of a variable is its
            // identifier; the grammar takes a `let` at file level), on a clean
            // tree as on a broken one, and a block an ERROR holds right after
            // a fn; walked first (the stack pops it first). A scope node is
            // never zero-width (an empty
            // name makes no node), so tree-sitter's sibling is exact.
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

/// The function a turbofish wraps: `s.get::<u32>` → `s.get`,
/// `helper::<u8>` → `helper`; any other callee as is.
fn unwrap_generic_function(func: Node<'_>) -> Node<'_> {
    if func.kind() == "generic_function" {
        func.child_by_field_name("function").unwrap_or(func)
    } else {
        func
    }
}

/// The most links a receiver chain is kept with (receiver_chain).
const RECEIVER_CHAIN_MAX_LINKS: usize = 16;

fn is_rust_ident(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `/^(?:r#)?[a-z_]/`: a path value's last segment written like a function's.
/// The `r#` is optional and `r` is itself a lowercase letter, so the pattern
/// holds exactly when the first character is `[a-z_]`: `r#Foo` passes, as
/// in the reference.
fn starts_function_like(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
}

/// A path value's text as normalizeSpecial accepts it: `/^[A-Za-z_][\w:#]*$/`.
fn is_path_value_text(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '#')
}

/// JS `\s` (WhiteSpace ∪ LineTerminator), which `.replace(/\s+/g, '')` strips:
/// unlike Rust's `char::is_whitespace`, U+FEFF yes and U+0085 no.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}

/// The receiver chain a method call is written on, when it is fields and
/// method calls on `self` or on a name: `self.services.store`,
/// `self.store()`, `vis.map`, `self.0`, `x.get::<u8>(1)` — each field by its
/// name or index, each call as `name()`, its arguments and turbofish
/// dropped. None for any other receiver (a path's call, a literal,
/// parentheses, `?`, `.await`, an index, a macro), and past
/// RECEIVER_CHAIN_MAX_LINKS links. Mirrors rustReceiverChain in
/// TreeSitterExtractor (#2836): both emit the same bytes.
fn receiver_chain(node: Node<'_>, src: &str) -> Option<String> {
    let mut links: Vec<String> = Vec::new();
    let mut cur = node;
    while links.len() <= RECEIVER_CHAIN_MAX_LINKS {
        if cur.kind() == "self" || cur.kind() == "identifier" {
            let root = &src[cur.byte_range()];
            if links.is_empty() || !is_rust_ident(root) {
                return None;
            }
            links.reverse();
            let mut out = root.to_string();
            for link in &links {
                out.push('.');
                out.push_str(link);
            }
            return Some(out);
        }
        let call = cur.kind() == "call_expression";
        let field_of = if call {
            unwrap_generic_function(cur.child_by_field_name("function")?)
        } else {
            cur
        };
        if field_of.kind() != "field_expression" {
            return None;
        }
        let name = field_of.child_by_field_name("field").map(|f| &src[f.byte_range()]).unwrap_or("");
        let ok = if call {
            is_rust_ident(name)
        } else {
            is_rust_ident(name) || (!name.is_empty() && name.chars().all(|c| c.is_ascii_digit()))
        };
        if !ok {
            return None;
        }
        links.push(if call { format!("{name}()") } else { name.to_string() });
        cur = field_of.child_by_field_name("value")?;
    }
    None
}

/// A callee path without its turbofish type arguments: `Vec::<u8>::new` →
/// `Vec::new`. The brackets nest (`::<Vec<u8>>`), and the `>` of a `->` is
/// no closing one (`::<fn() -> u8>`). Mirrors stripRustTurbofish in
/// TreeSitterExtractor: both emit the same bytes.
fn strip_turbofish(text: &str) -> String {
    if !text.contains("::<") {
        return text.to_string();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == ':' && i + 2 < chars.len() && chars[i + 1] == ':' && chars[i + 2] == '<' {
            let mut depth = 0i32;
            let mut j = i + 2;
            while j < chars.len() {
                let c = chars[j];
                if c == '<' {
                    depth += 1;
                } else if c == '>' && chars[j - 1] != '-' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                j += 1;
            }
            i = j + 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// LITERAL_RECEIVER_TYPES (shared table).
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

/// BUILTIN_TYPES (shared table — port the WHOLE set: a rust `String`
/// type_identifier IS suppressed via the Scala row).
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

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

// --- expression macros (#3251, #3484) ----------------------------------------
//
// rust-macro-calls.ts, mirrored byte-for-byte — change both.

/// Macros whose arguments are Rust expressions (RUST_EXPRESSION_MACROS).
const RUST_EXPRESSION_MACROS: &[&str] = &[
    "format", "format_args", "print", "println", "eprint", "eprintln", "write", "writeln", "panic",
    "assert", "assert_eq", "assert_ne", "debug_assert", "debug_assert_eq", "debug_assert_ne",
    "vec", "matches", "dbg", "todo", "unimplemented", "unreachable", "json",
];

/// Macros whose arguments are code written down, not run (RUST_QUOTING_MACROS).
const RUST_QUOTING_MACROS: &[&str] = &["quote", "quote_spanned", "parse_quote", "parse_quote_spanned", "stringify"];

/// Macros whose arguments are written in braces and are code (CODE_IN_BRACES).
const MACRO_CODE_IN_BRACES: &[&str] = &["select"];

/// Keywords a token tree writes as an `identifier` (KEYWORDS).
const MACRO_ARG_KEYWORDS: &[&str] = &[
    "as", "async", "await", "box", "break", "const", "continue", "dyn", "else", "enum", "extern", "false", "fn",
    "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "static",
    "struct", "trait", "true", "type", "unsafe", "use", "where", "while", "yield",
];

/// Contextual keywords a token tree writes as tokens of their own (CONTEXTUAL_NAMES).
const MACRO_ARG_CONTEXTUAL: &[&str] = &["default", "union", "gen"];

/// isName: an identifier that is no keyword, or a contextual keyword's token.
fn macro_is_name(t: Option<&Node>, src: &str) -> bool {
    match t {
        None => false,
        Some(t) => {
            if t.kind() == "identifier" {
                !MACRO_ARG_KEYWORDS.contains(&macro_tok_text(*t, src))
            } else {
                MACRO_ARG_CONTEXTUAL.contains(&t.kind())
            }
        }
    }
}

/// Literal tokens (LITERALS).
const MACRO_ARG_LITERALS: &[&str] =
    &["string_literal", "raw_string_literal", "char_literal", "integer_literal", "float_literal", "boolean_literal"];

/// One reference a macro's arguments make (RustMacroRef). A `function_ref`
/// is a candidate function value, still to pass the file's gate.
struct MacroRef<'t> {
    name: String,
    kind: &'static str,
    at: Node<'t>,
}

/// The expression shapes the scan tells apart (Expr).
enum MExpr {
    Lit,
    Name(String),
    SelfE,
    Path(String),
    Call(Box<MExpr>),
    Field(Box<MExpr>, String),
    Method(Box<MExpr>, String),
    Other,
}

fn macro_tok_text<'s>(t: Node, src: &'s str) -> &'s str {
    &src[t.byte_range()]
}

/// `/^(?:[A-Za-z_]\w*|\d+)$/`.
fn is_field_text(s: &str) -> bool {
    is_rust_ident(s) || (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
}

/// `/^[A-Z][A-Za-z0-9_]*$/`.
fn is_type_name_text(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_uppercase()) && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// receiverChain.
fn macro_receiver_chain(e: &MExpr) -> Option<String> {
    let mut links: Vec<String> = Vec::new();
    let mut cur = e;
    while links.len() <= RECEIVER_CHAIN_MAX_LINKS {
        match cur {
            MExpr::SelfE | MExpr::Name(_) => {
                let root = match cur {
                    MExpr::Name(n) => n.as_str(),
                    _ => "self",
                };
                if links.is_empty() || !is_rust_ident(root) {
                    return None;
                }
                links.reverse();
                let mut s = root.to_string();
                for l in links {
                    s.push('.');
                    s.push_str(&l);
                }
                return Some(s);
            }
            MExpr::Method(b, n) => {
                if !is_rust_ident(n) {
                    return None;
                }
                links.push(format!("{n}()"));
                cur = &**b;
            }
            MExpr::Field(b, n) => {
                if !is_field_text(n) {
                    return None;
                }
                links.push(n.clone());
                cur = &**b;
            }
            _ => return None,
        }
    }
    None
}

/// methodCallName.
fn macro_method_call_name(base: &MExpr, method: &str) -> Option<String> {
    match base {
        MExpr::Lit => return None,
        MExpr::Name(n) => {
            return Some(if n == "this" || n == "cls" || n == "super" { method.to_string() } else { format!("{n}.{method}") });
        }
        MExpr::SelfE => return Some(format!("self.{method}")),
        MExpr::Field(b, n) => {
            if matches!(**b, MExpr::SelfE) && is_rust_ident(n) {
                return Some(format!("self.{n}.{method}"));
            }
        }
        MExpr::Call(c) => {
            if let MExpr::Path(t) = &**c {
                return Some(format!("{t}().{method}"));
            }
        }
        MExpr::Method(..) => {}
        _ => return Some(method.to_string()),
    }
    Some(match macro_receiver_chain(base) {
        Some(chain) => format!("{chain}.{method}"),
        None => method.to_string(),
    })
}

/// rustMacroArgRefs: all of them for one of RUST_EXPRESSION_MACROS, or one of
/// `declared`, the file's own that take code, written bare or through
/// `crate::` or `self::`; none for the file's others and for
/// RUST_QUOTING_MACROS; the calls alone for any other.
fn rust_macro_arg_refs<'t>(mac: Node<'t>, src: &'t str, declared: &HashMap<String, bool>) -> Vec<MacroRef<'t>> {
    let mut out = Vec::new();
    let name_node = mac.named_child(0);
    let tree = (0..mac.named_child_count()).filter_map(|i| mac.named_child(i)).find(|c| c.kind() == "token_tree");
    let (Some(name_node), Some(tree)) = (name_node, tree) else { return out };
    let segments: Vec<&str> = macro_tok_text(name_node, src).split("::").map(util::js_trim).collect();
    macro_read(tree, &segments, macro_is_own_path(&segments), src, declared, &mut out);
    out
}

/// readMacro: read the macro a path names, `own` when the path can name one the file declares.
fn macro_read<'t>(tree: Node<'t>, segments: &[&str], own: bool, src: &'t str, declared: &HashMap<String, bool>, out: &mut Vec<MacroRef<'t>>) {
    let name = segments[segments.len() - 1];
    let is_code = if own { declared.get(name).copied() } else { None };
    if RUST_EXPRESSION_MACROS.contains(&name) || is_code == Some(true) {
        macro_scan_macro(tree, name, src, declared, out);
    } else if is_code.is_none()
        && !RUST_QUOTING_MACROS.contains(&name)
        && (tree.child(0).map(|c| c.kind()) != Some("{") || MACRO_CODE_IN_BRACES.contains(&name))
    {
        let mut read = Vec::new();
        macro_scan_group(tree, false, false, src, declared, &mut read);
        out.extend(read.into_iter().filter(|r| r.kind == "calls"));
    }
}

/// isOwnMacroPath: `wrap`, `crate::wrap`, `self::wrap`.
fn macro_is_own_path(segments: &[&str]) -> bool {
    segments.len() == 1 || (segments.len() == 2 && (segments[0] == "crate" || segments[0] == "self"))
}

/// scanMacro: `vec!`'s arguments are a list of values, `matches!`'s a value and a pattern.
fn macro_scan_macro<'t>(tree: Node<'t>, name: &str, src: &'t str, declared: &HashMap<String, bool>, out: &mut Vec<MacroRef<'t>>) {
    if name == "vec" {
        macro_capture_values(&macro_group_tokens(tree), true, src, out);
    }
    macro_scan_group(tree, name == "matches", false, src, declared, out);
}

/// captureValues: the function values among a call's arguments or a list's
/// elements. A list (`list`) ends at the `;` of `[f; 3]`: what follows is its
/// length.
fn macro_capture_values<'t>(tokens: &[Node<'t>], list: bool, src: &'t str, out: &mut Vec<MacroRef<'t>>) {
    let mut from = 0usize;
    for i in 0..=tokens.len() {
        let ty = if i < tokens.len() { tokens[i].kind() } else { "," };
        let length = list && ty == ";";
        if ty != "," && !length {
            continue;
        }
        macro_capture_value(tokens, from, i, src, out);
        if length {
            break;
        }
        from = i + 1;
    }
}

/// captureFieldValues: each `field: value` entry of a struct literal.
fn macro_capture_field_values<'t>(tokens: &[Node<'t>], src: &'t str, out: &mut Vec<MacroRef<'t>>) {
    let mut from = 0usize;
    for i in 0..=tokens.len() {
        if i < tokens.len() && tokens[i].kind() != "," {
            continue;
        }
        if i >= from + 3 && tokens[from + 1].kind() == ":" {
            let field = tokens[from];
            if macro_is_name(Some(&field), src) || field.kind() == "integer_literal" {
                macro_capture_value(tokens, from + 2, i, src, out);
            }
        }
        from = i + 1;
    }
}

/// captureValue: `tokens[from..to)` as a function value — an identifier
/// alone, or a path alone whose last segment is written like a function's
/// and none of whose segments is generic, placed at that last segment.
fn macro_capture_value<'t>(tokens: &[Node<'t>], from: usize, to: usize, src: &'t str, out: &mut Vec<MacroRef<'t>>) {
    if to <= from {
        return;
    }
    let n = to - from;
    if n == 1 {
        let t = tokens[from];
        if !macro_is_name(Some(&t), src) {
            return;
        }
        let name = macro_tok_text(t, src);
        if !name.is_empty() && !is_stoplisted(name) {
            out.push(MacroRef { name: name.to_string(), kind: "function_ref", at: t });
        }
        return;
    }
    if n < 3 || n % 2 == 0 {
        return;
    }
    let mut text = String::new();
    for i in from..to {
        let t = tokens[i];
        if (i - from) % 2 == 1 {
            if t.kind() != "::" {
                return;
            }
            text.push_str("::");
        } else {
            let ok = if i == to - 1 { macro_is_name(Some(&t), src) } else { macro_is_segment(Some(&t), src) };
            if !ok {
                return;
            }
            text.push_str(macro_tok_text(t, src));
        }
    }
    let last = tokens[to - 1];
    if !starts_function_like(macro_tok_text(last, src)) || !is_path_value_text(&text) || is_stoplisted(&text) {
        return;
    }
    out.push(MacroRef { name: text, kind: "function_ref", at: last });
}

/// Fragments rustc itself parses as Rust code where a macro is called (CODE_FRAGMENTS).
const MACRO_CODE_FRAGMENTS: &[&str] = &["expr", "expr_2021", "literal", "block", "stmt"];

/// rustDeclaredExpressionMacros: the macros the file declares with
/// `macro_rules!` whose arguments are Rust code by their own rules (#3484).
/// Every rule of every declaration of the name must bind its arguments only
/// as `expr`, `literal`, `block` or `stmt` fragments, or as `tt` fragments it
/// writes back as code (never drops, nor hands to another macro). The
/// declarations are found by their keyword in the text.
fn rust_declared_expression_macros(root: Node, src: &str) -> HashMap<String, bool> {
    let mut verdict: HashMap<&str, bool> = HashMap::new();
    for (at, _) in src.match_indices("macro_rules!") {
        let Some(keyword) = root.descendant_for_byte_range(at, at + 1) else { continue };
        if keyword.kind() != "macro_rules!" {
            continue;
        }
        let Some(def) = keyword.parent() else { continue };
        if def.kind() != "macro_definition" {
            continue;
        }
        let Some(name_node) = def.child_by_field_name("name") else { continue };
        let name = macro_tok_text(name_node, src);
        let ok = verdict.get(name) != Some(&false) && macro_declares_code_arguments(def, src);
        verdict.insert(name, ok);
    }
    verdict.into_iter().map(|(name, ok)| (name.to_string(), ok)).collect()
}

/// declaresCodeArguments: whether every rule of a `macro_definition` takes Rust code.
fn macro_declares_code_arguments(def: Node, src: &str) -> bool {
    let mut rules = 0;
    for i in 0..def.named_child_count() {
        let Some(rule) = def.named_child(i) else { continue };
        if rule.kind() != "macro_rule" {
            continue;
        }
        let (Some(left), Some(right)) = (rule.child_by_field_name("left"), rule.child_by_field_name("right")) else {
            return false;
        };
        let mut tts: HashSet<&str> = HashSet::new();
        if !macro_binds_code(left, src, &mut tts, 0) {
            return false;
        }
        if !tts.is_empty() {
            let mut written: HashSet<&str> = HashSet::new();
            if !macro_writes_back_as_code(right, &tts, src, &mut written, 0) || written.len() < tts.len() {
                return false;
            }
        }
        rules += 1;
    }
    rules > 0
}

/// bindsCode: whether a rule's matcher binds only code fragments; its `tt` bindings go into `tts`.
fn macro_binds_code<'s>(pattern: Node, src: &'s str, tts: &mut HashSet<&'s str>, depth: u32) -> bool {
    if depth > 32 {
        return false;
    }
    for i in 0..pattern.child_count() {
        let Some(t) = pattern.child(i) else { continue };
        match t.kind() {
            "token_binding_pattern" => {
                let (Some(name), Some(fragment)) = (t.child_by_field_name("name"), t.child_by_field_name("type")) else {
                    return false;
                };
                let kind = macro_tok_text(fragment, src);
                if kind == "tt" {
                    tts.insert(macro_tok_text(name, src));
                } else if !MACRO_CODE_FRAGMENTS.contains(&kind) {
                    return false;
                }
            }
            "token_tree_pattern" | "token_repetition_pattern" => {
                if !macro_binds_code(t, src, tts, depth + 1) {
                    return false;
                }
            }
            // A binding with no fragment written: not one this reads.
            "metavariable" => return false,
            _ => {}
        }
    }
    true
}

/// writesBackAsCode: whether a rule's expansion writes none of `tts` in the
/// arguments of a macro other than an expression macro. Those it writes as
/// code go into `written`.
fn macro_writes_back_as_code<'s>(group: Node, tts: &HashSet<&'s str>, src: &'s str, written: &mut HashSet<&'s str>, depth: u32) -> bool {
    if depth > 32 {
        return false;
    }
    for i in 0..group.child_count() {
        let Some(t) = group.child(i) else { continue };
        if t.kind() == "metavariable" {
            let name = macro_tok_text(t, src);
            if tts.contains(name) {
                written.insert(name);
            }
        } else if t.kind() == "token_repetition" {
            if !macro_writes_back_as_code(t, tts, src, written, depth + 1) {
                return false;
            }
        } else if t.kind() == "token_tree" {
            let bang = if i >= 2 { group.child(i - 1) } else { None };
            let invoked = match bang {
                Some(b) if b.kind() == "!" => group.child(i - 2),
                _ => None,
            };
            let other = match invoked {
                Some(n) => {
                    (n.kind() == "identifier" || MACRO_ARG_CONTEXTUAL.contains(&n.kind()))
                        && !RUST_EXPRESSION_MACROS.contains(&macro_tok_text(n, src))
                }
                None => false,
            };
            if other {
                if macro_uses_any(t, tts, src, depth + 1) {
                    return false;
                }
            } else if !macro_writes_back_as_code(t, tts, src, written, depth + 1) {
                return false;
            }
        }
    }
    true
}

/// usesAny: whether any of the metavariables `tts` is written under `node`.
fn macro_uses_any(node: Node, tts: &HashSet<&str>, src: &str, depth: u32) -> bool {
    if depth > 32 {
        return true;
    }
    for i in 0..node.child_count() {
        let Some(t) = node.child(i) else { continue };
        if t.kind() == "metavariable" {
            if tts.contains(macro_tok_text(t, src)) {
                return true;
            }
        } else if t.child_count() > 0 && macro_uses_any(t, tts, src, depth + 1) {
            return true;
        }
    }
    false
}

/// groupTokens: a group's tokens, its delimiters left out.
fn macro_group_tokens<'t>(group: Node<'t>) -> Vec<Node<'t>> {
    let n = group.child_count();
    let mut tokens = Vec::new();
    let mut i = 1;
    while i + 1 < n {
        if let Some(t) = group.child(i) {
            tokens.push(t);
        }
        i += 1;
    }
    tokens
}

/// delimiter: `(`, `[` or `{`.
fn macro_group_delim(group: Node) -> &'static str {
    group.child(0).map(|c| c.kind()).unwrap_or("")
}

/// scanGroup.
fn macro_scan_group<'t>(group: Node<'t>, matches_args: bool, pattern: bool, src: &'t str, declared: &HashMap<String, bool>, out: &mut Vec<MacroRef<'t>>) {
    stack_guard!();
    let tokens = macro_group_tokens(group);
    let mut in_pattern = pattern;
    let mut comma_seen = false;
    let mut i = 0usize;
    while i < tokens.len() {
        let t = tokens[i];
        if matches_args && t.kind() == "," && !comma_seen {
            comma_seen = true;
            in_pattern = true;
            i += 1;
            continue;
        }
        if in_pattern && t.kind() == "if" {
            in_pattern = false;
            i += 1;
            continue;
        }
        let next = macro_parse_chain(&tokens, i, in_pattern, src, declared, out);
        i = if next > i { next } else { i + 1 };
    }
}

/// startsExpr.
fn macro_starts_expr(tokens: &[Node], i: usize, src: &str) -> bool {
    let t = tokens[i];
    match t.kind() {
        "self" | "crate" | "super" | "::" | "token_tree" => true,
        "primitive_type" => tokens.get(i + 1).map(|n| n.kind() == "::").unwrap_or(false),
        k => macro_is_name(Some(&t), src) || MACRO_ARG_LITERALS.contains(&k),
    }
}

/// skipAngles: past a turbofish's `<…>` that starts at `i`, or None.
fn macro_skip_angles(tokens: &[Node], i: usize) -> Option<usize> {
    let mut depth: i32 = 0;
    for (j, t) in tokens.iter().enumerate().skip(i) {
        let ty = t.kind();
        if ty == "<" {
            depth += 1;
        } else if ty == "<<" {
            depth += 2;
        } else if ty == ">" {
            depth -= 1;
        } else if ty == ">>" {
            depth -= 2;
        } else if ty == ";" || (ty == "token_tree" && macro_group_delim(*t) == "{") {
            return None;
        }
        if depth <= 0 {
            return if depth == 0 { Some(j + 1) } else { None };
        }
    }
    None
}

/// isSegment.
fn macro_is_segment(t: Option<&Node>, src: &str) -> bool {
    match t {
        None => false,
        Some(n) => macro_is_name(t, src) || matches!(n.kind(), "self" | "super" | "crate" | "primitive_type"),
    }
}

/// parseChain: the expression that starts at `i`; returns the index past it.
fn macro_parse_chain<'t>(tokens: &[Node<'t>], mut i: usize, in_pattern: bool, src: &'t str, declared: &HashMap<String, bool>, out: &mut Vec<MacroRef<'t>>) -> usize {
    stack_guard!();
    if !macro_starts_expr(tokens, i, src) {
        return i;
    }
    let start = tokens[i];
    let mut expr: MExpr;
    let mut segs: Vec<(&'t str, Node<'t>)> = Vec::new();
    if MACRO_ARG_LITERALS.contains(&start.kind()) {
        expr = MExpr::Lit;
        i += 1;
    } else if start.kind() == "token_tree" {
        // An array's elements are values; a pattern's (`[first, rest]`) are not.
        if !in_pattern && macro_group_delim(start) == "[" {
            macro_capture_values(&macro_group_tokens(start), true, src, out);
        }
        macro_scan_group(start, false, in_pattern, src, declared, out);
        expr = MExpr::Other;
        i += 1;
    } else {
        let leading = start.kind() == "::";
        if leading {
            i += 1;
        }
        if !macro_is_segment(tokens.get(i), src) {
            return i;
        }
        loop {
            segs.push((macro_tok_text(tokens[i], src), tokens[i]));
            i += 1;
            if tokens.get(i).map(|t| t.kind()) != Some("::") {
                break;
            }
            if tokens.get(i + 1).map(|t| t.kind()) == Some("<") {
                let Some(past) = macro_skip_angles(tokens, i + 1) else { break };
                i = past;
                if tokens.get(i).map(|t| t.kind()) == Some("::") && macro_is_segment(tokens.get(i + 1), src) {
                    i += 1;
                    continue;
                }
                break;
            }
            if !macro_is_segment(tokens.get(i + 1), src) {
                break;
            }
            i += 1;
        }
        if tokens.get(i).map(|t| t.kind()) == Some("!") && tokens.get(i + 1).map(|t| t.kind()) == Some("token_tree") {
            let path: Vec<&str> = segs.iter().map(|s| s.0).collect();
            macro_read(tokens[i + 1], &path, !leading && macro_is_own_path(&path), src, declared, out);
            expr = MExpr::Other;
            i += 2;
        } else if segs.len() == 1 && !leading {
            let only = segs[0].0;
            expr = if only == "self" {
                MExpr::SelfE
            } else if macro_is_name(Some(&start), src) {
                MExpr::Name(only.to_string())
            } else {
                MExpr::Other
            };
        } else {
            let joined: Vec<&str> = segs.iter().map(|s| s.0).collect();
            expr = MExpr::Path(format!("{}{}", if leading { "::" } else { "" }, joined.join("::")));
        }
    }
    if matches!(expr, MExpr::Path(_)) {
        let following = tokens.get(i);
        let is_struct = following.map(|f| f.kind() == "token_tree" && macro_group_delim(*f) == "{").unwrap_or(false);
        let called = following.map(|f| f.kind() == "token_tree" && macro_group_delim(*f) == "(").unwrap_or(false);
        if (in_pattern || (!called && !is_struct)) && segs.len() >= 2 {
            let member = segs[segs.len() - 1].0;
            let (recv_text, recv_node) = segs[segs.len() - 2];
            if member.starts_with(|c: char| c.is_ascii_uppercase())
                && recv_text != "Self"
                && is_type_name_text(recv_text)
                && recv_node.kind() == "identifier"
            {
                out.push(MacroRef { name: recv_text.to_string(), kind: "references", at: recv_node });
            }
        }
    }
    loop {
        let Some(&t) = tokens.get(i) else { break };
        if t.kind() == "token_tree" && macro_group_delim(t) == "(" {
            if !in_pattern {
                match &expr {
                    MExpr::Name(n) => out.push(MacroRef { name: n.clone(), kind: "calls", at: start }),
                    MExpr::Path(p) => out.push(MacroRef { name: p.clone(), kind: "calls", at: start }),
                    _ => {}
                }
                macro_capture_values(&macro_group_tokens(t), false, src, out);
            }
            macro_scan_group(t, false, in_pattern, src, declared, out);
            expr = MExpr::Call(Box::new(std::mem::replace(&mut expr, MExpr::Other)));
            i += 1;
            continue;
        }
        if t.kind() == "token_tree" && macro_group_delim(t) == "[" {
            macro_scan_group(t, false, false, src, declared, out);
            expr = MExpr::Other;
            i += 1;
            continue;
        }
        if t.kind() == "token_tree" && macro_group_delim(t) == "{" {
            if !in_pattern && matches!(expr, MExpr::Name(_) | MExpr::Path(_)) {
                macro_capture_field_values(&macro_group_tokens(t), src, out);
            }
            macro_scan_group(t, false, in_pattern, src, declared, out);
            expr = MExpr::Other;
            i += 1;
            continue;
        }
        if t.kind() == "?" {
            expr = MExpr::Other;
            i += 1;
            continue;
        }
        if t.kind() != "." {
            break;
        }
        let Some(&n) = tokens.get(i + 1) else { break };
        if n.kind() == "await" {
            expr = MExpr::Other;
            i += 2;
            continue;
        }
        if n.kind() == "integer_literal" {
            let name = macro_tok_text(n, src).to_string();
            expr = MExpr::Field(Box::new(std::mem::replace(&mut expr, MExpr::Other)), name);
            i += 2;
            continue;
        }
        if n.kind() != "identifier" && !MACRO_ARG_CONTEXTUAL.contains(&n.kind()) {
            break;
        }
        let member = macro_tok_text(n, src);
        let mut j = i + 2;
        if tokens.get(j).map(|t| t.kind()) == Some("::") && tokens.get(j + 1).map(|t| t.kind()) == Some("<") {
            let Some(past) = macro_skip_angles(tokens, j + 1) else { break };
            j = past;
        }
        if let Some(&args) = tokens.get(j) {
            if args.kind() == "token_tree" && macro_group_delim(args) == "(" {
                if !in_pattern {
                    if let Some(name) = macro_method_call_name(&expr, member) {
                        out.push(MacroRef { name, kind: "calls", at: start });
                    }
                    macro_capture_values(&macro_group_tokens(args), false, src, out);
                }
                macro_scan_group(args, false, false, src, declared, out);
                expr = MExpr::Method(Box::new(std::mem::replace(&mut expr, MExpr::Other)), member.to_string());
                i = j + 1;
                continue;
            }
        }
        expr = MExpr::Field(Box::new(std::mem::replace(&mut expr, MExpr::Other)), member.to_string());
        i = j;
    }
    i
}
