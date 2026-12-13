//! PHP extraction — a faithful Rust port of `TreeSitterExtractor`'s PHP paths
//! (src/extraction/tree-sitter.ts) plus languages/php.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/php-kernel-port-checklist.md —
//! including what this file preserves on purpose: the visitNode hook consumes
//! const_declaration (constants at ANY scope, values never walked) and
//! trait-`use` (implements refs WITH filePath — the v2 ref-flag wire slot,
//! shipped with ruby) before the ladder; the FIRST file-level namespace scopes
//! the whole walk (braced namespaces scope nothing); anonymous classes on the
//! v0.24.2 grammar mint NO anon-class node (top-level methods become file-level
//! functions, in-body methods vanish) and their instantiates ref is the whole
//! anon-class text run through the suffix logic; scoped calls are DOT-joined
//! (`UserModel.query`); `$this->prop->m()` emits `this->prop.m` (the #1251
//! machinery is resolution-side); nullsafe `?->` emits nothing; literal
//! receivers are not suppressed; interface multi-extends drops all but the
//! first base; property type-hints emit no refs from field nodes. Positions in
//! UTF-16 code units.
//!
//! A file whose tree has a parse error is read here too when its text is all
//! ASCII (policy `Ascii`, tree.rs: tree-sitter-php's scanner asks the platform
//! about characters, so its UTF-16 tree is the reference's on ASCII text
//! only); one with a character outside ASCII still defers. The text is the
//! one `phpBraceOffsetsAsBrackets` (the preParse) wrote: the route point runs
//! it and the reference reads the same text everywhere (PHP has no
//! `signatureAsWritten`). What a tree with an error reaches, transcribed from
//! the reference (docs/design/kernel-error-trees.md, PHP): an empty name is no
//! name (a nested function named by a MISSING node is walked as code, not
//! extracted); an empty type is no type in a field's signature; `trim()` is
//! JavaScript's; the parse warning when no symbol survived.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
    REF_FLAG_FILE_PATH,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use crate::tree::{Node, Parser};

const MAX_VALUE_REF_NODES: usize = 20_000;

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// PHP_NON_CLASS_RETURN (languages/php.ts:37).
fn is_php_non_class_return(lc: &str) -> bool {
    matches!(
        lc,
        "array" | "string" | "int" | "integer" | "float" | "double" | "bool" | "boolean"
            | "void" | "mixed" | "never" | "null" | "false" | "true" | "object" | "callable"
            | "iterable" | "resource"
    )
}

/// PHP_PSEUDO_TYPES (tree-sitter.ts:5760).
fn is_php_pseudo_type(name: &str) -> bool {
    matches!(
        name,
        "self" | "static" | "parent" | "mixed" | "object" | "iterable" | "callable" | "void"
            | "null" | "false" | "true" | "never" | "array" | "int" | "float" | "string" | "bool"
    )
}

/// PHP_TYPE_NODES (tree-sitter.ts:310).
fn is_php_type_node(kind: &str) -> bool {
    matches!(
        kind,
        "named_type" | "optional_type" | "nullable_type" | "union_type" | "intersection_type"
            | "disjunctive_normal_form_type" | "primitive_type"
    )
}

/// PHP_CALLABLE_HOFS (function-ref.ts:347).
fn is_php_callable_hof(name: &str) -> bool {
    matches!(
        name,
        "array_map" | "array_filter" | "array_walk" | "array_walk_recursive" | "array_reduce"
            | "usort" | "uasort" | "uksort"
            | "array_udiff" | "array_udiff_assoc" | "array_uintersect" | "array_uintersect_assoc"
            | "call_user_func" | "call_user_func_array"
            | "forward_static_call" | "forward_static_call_array"
            | "preg_replace_callback" | "preg_replace_callback_array"
            | "register_shutdown_function" | "register_tick_function"
            | "set_error_handler" | "set_exception_handler" | "spl_autoload_register"
            | "ob_start" | "iterator_apply" | "header_register_callback"
            | "is_callable"
    )
}

/// `/^[A-Za-z_]\w*$/` with JS's ASCII `\w`.
fn ascii_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]*$").unwrap())
}
/// String-callable simple-name shape (`/^[A-Za-z_][A-Za-z0-9_]*$/`).
fn simple_callable_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap())
}
/// String-callable qualified shape (`/^\w+::\w+$/`, JS ASCII `\w`).
fn qualified_callable_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9A-Za-z_]+::[0-9A-Za-z_]+$").unwrap())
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
    signature: Option<String>,
    visibility: Option<u8>,
    is_static: Option<bool>,
    return_type: Option<String>,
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
    skip_gate: bool,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    node_ids: Vec<String>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
    /// The file's root: phpShadowsDirname reads the whole file.
    root: Node<'t>,
    /// phpShadowsDirname's per-file memo (#3298).
    dirname_shadowed: Option<bool>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("php").ok_or("no php grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(php) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "php")?;

    let root = tree.root_node();
    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        node_ids: Vec::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        value_scopes: Vec::new(),
        root,
        dirname_shadowed: None,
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
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    // extractFilePackage: the FIRST namespace_definition among the root's
    // direct namedChildren; braced namespaces (a compound_statement /
    // declaration_list child) make NO node and scope NOTHING. The node stays
    // pushed for the whole walk — QNs become `App\Services::Name` and import
    // nodes/refs hang off it.
    let mut pkg_pushed = false;
    for child in root.named_children(&mut root.walk()) {
        if child.kind() != "namespace_definition" {
            continue;
        }
        let ns_name = (0..child.named_child_count())
            .filter_map(|j| child.named_child(j))
            .find(|c| c.kind() == "namespace_name");
        let has_body = (0..child.named_child_count())
            .filter_map(|j| child.named_child(j))
            .any(|c| matches!(c.kind(), "compound_statement" | "declaration_list"));
        if let Some(ns_name) = ns_name {
            if !has_body {
                let pkg = w.text(ns_name).to_string();
                if !pkg.is_empty() {
                    if let Some(row) = w.create_node("namespace", &pkg, child, Extra::default()) {
                        w.stack.push(Scope { row, kind: "namespace", name: pkg });
                        pkg_pushed = true;
                    }
                }
            }
        }
        break;
    }

    w.visit_node(root);
    w.flush_fn_ref_candidates();
    w.flush_value_refs();
    if pkg_pushed {
        w.stack.pop();
    }
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (the namespace and an import node too); PHP has no re-export
    // imports to discount.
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
    /// isInsideClassLikeNode. `union` and `enum_member` are the reference's
    /// too: PHP pushes neither (no union node; an enum case is never a scope).
    fn inside_class_like(&self) -> bool {
        self.stack
            .last()
            .map(|s| {
                matches!(
                    s.kind,
                    "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member"
                )
            })
            .unwrap_or(false)
    }

    fn push_ref(&mut self, from_row: u32, name: &str, kind_code: u8, line: u32, column: u32) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: kind_code,
            line,
            column,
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

    fn push_ref_at(&mut self, from_row: u32, name: &str, kind_code: u8, node: Node) {
        self.push_ref(from_row, name, kind_code, self.line_of(node), self.col_of(node));
    }

    // --- createNode ------------------------------------------------------------

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let end_line = node.end_position().row as u32 + 1; // no resolveBody for php

        let qualified = {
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
        };

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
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
            decorators: NONE_STR, // php attributes never emit decorates refs
            type_parameters: NONE_STR,
            return_type: ret_ref,
            extra_json: NONE_STR,
        });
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
        // captureValueRefScope — with a namespace pushed, top-level constants
        // have a `namespace` parent (NOT in the accepted set) and are dropped
        // as targets; class/enum consts qualify, interface/trait ones don't.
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

    // --- hooks (languages/php.ts) ------------------------------------------------

    /// getVisibility: any `visibility_modifier` child with one of the three
    /// texts; none → public (the php default).
    fn visibility_of(&self, node: Node) -> u8 {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "visibility_modifier" {
                match self.text(child) {
                    "public" => return 1,
                    "private" => return 2,
                    "protected" => return 3,
                    _ => {}
                }
            }
        }
        1 // PHP defaults to public
    }

    fn is_static(&self, node: Node) -> bool {
        (0..node.child_count())
            .filter_map(|i| node.child(i))
            .any(|c| c.kind() == "static_modifier")
    }

    /// extractPhpReturnType — `self`/`static` collapse to the `'self'` marker
    /// (#608 chained-call fuel); primitives/unions → None.
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut rt = node.child_by_field_name("return_type")?;
        if rt.kind() == "optional_type" {
            rt = rt.named_child(0).unwrap_or(rt);
        }
        if rt.kind() == "primitive_type" {
            return None;
        }
        let name_node = if rt.kind() == "named_type" { rt.named_child(0).unwrap_or(rt) } else { rt };
        let text = util::js_trim(self.text(name_node));
        let text = text.strip_prefix('\\').unwrap_or(text);
        if text.is_empty() {
            return None;
        }
        let last = text.rsplit('\\').next().unwrap_or(text);
        let lc = last.to_lowercase();
        if matches!(lc.as_str(), "self" | "static" | "this" | "$this") {
            return Some("self".to_string());
        }
        if is_php_non_class_return(&lc) {
            return None;
        }
        if !ascii_ident_re().is_match(last) {
            return None; // unions/intersections/complex
        }
        Some(last.to_string())
    }

    // --- the visitNode hook (php.ts:108) ------------------------------------------

    fn try_visit_hook(&mut self, node: Node<'t>) -> bool {
        match node.kind() {
            // Class/interface/trait/enum/top-level constants: one `constant`
            // node per const_element, NO extras, values never walked.
            "const_declaration" => {
                let elements: Vec<Node> = (0..node.named_child_count())
                    .filter_map(|i| node.named_child(i))
                    .filter(|c| c.kind() == "const_element")
                    .collect();
                for elem in elements {
                    let name_node = (0..elem.named_child_count())
                        .filter_map(|i| elem.named_child(i))
                        .find(|c| c.kind() == "name");
                    let Some(name_node) = name_node else { continue };
                    let name = self.text(name_node).to_string();
                    self.create_node("constant", &name, elem, Extra::default());
                }
                true
            }
            // Trait use inside a class-like body: one `implements` ref per
            // used name (full qualified text), all at the use_declaration's
            // position — WITH filePath (the hook sets ctx.filePath; v2 flag).
            "use_declaration" => {
                let names: Vec<Node> = (0..node.named_child_count())
                    .filter_map(|i| node.named_child(i))
                    .filter(|c| matches!(c.kind(), "name" | "qualified_name"))
                    .collect();
                let parent = self.top_row();
                let implements = edge_kind_index("implements").unwrap();
                let line = self.line_of(node);
                let col = self.col_of(node);
                for n in names {
                    let name_ref = self.arena.put(self.text(n));
                    self.tables.push_ref_flagged(
                        &RefRow {
                            from_idx: parent,
                            kind: implements,
                            line,
                            column: col,
                            reference_name: name_ref,
                            candidates: NONE_STR,
                            from_id_str: NONE_STR,
                        },
                        REF_FLAG_FILE_PATH,
                    );
                }
                true
            }
            _ => false,
        }
    }

    // --- the dispatcher (visitNode, PHP-relevant branches) ------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        if self.try_visit_hook(node) {
            self.scan_fn_ref_subtree(node, 0);
            return;
        }

        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "function_definition" {
            // functionTypes; method_declaration is not in it, so this is
            // always extractFunction (php functions can't be class members).
            self.extract_function(node);
            skip_children = true;
        } else if kind == "class_declaration" {
            self.extract_class(node, "class");
            skip_children = true;
        } else if kind == "trait_declaration" {
            // classifyClassNode → 'trait'.
            self.extract_class(node, "trait");
            skip_children = true;
        } else if kind == "method_declaration" {
            // Inside a class-like → method; outside (an anonymous class's
            // members at TOP level — grammar-bump delta #1) the 1747 gate
            // bounces to extractFunction: a file-level `function` node.
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node);
            }
            skip_children = true;
        } else if kind == "interface_declaration" {
            self.extract_interface(node);
            skip_children = true;
        } else if kind == "enum_declaration" {
            self.extract_enum(node);
            skip_children = true;
        } else if kind == "property_declaration" && self.inside_class_like() {
            self.extract_field(node);
            self.scan_fn_ref_subtree(node, 0);
            skip_children = true;
        } else if matches!(
            kind,
            "namespace_use_declaration" | "include_expression" | "include_once_expression"
                | "require_expression" | "require_once_expression"
        ) {
            self.extract_import(node);
            // children still visited (importTypes sets no skipChildren)
        } else if matches!(
            kind,
            "function_call_expression" | "member_call_expression" | "scoped_call_expression"
        ) {
            self.extract_call(node);
        } else if kind == "object_creation_expression" {
            self.extract_instantiation(node);
            if let Some(anon_body) = find_anonymous_class_body(node) {
                // v0.24.2 nests the declaration_list in `anonymous_class`, so
                // this never fires — mirrored for shape.
                self.extract_anonymous_class(node, anon_body);
                skip_children = true;
            }
        }
        // text / php_tag / text_interpolation / namespace_definition /
        // nullsafe_member_call_expression / expression_statement / closures /
        // match / attributes: no branch — children visited.

        if !skip_children {
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
        }
    }

    // --- visitFunctionBody --------------------------------------------------------

    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        // A `require`/`include` in a body includes its file there, so the
        // function depends on it (#3296), as visitForCallsAndStructure does.
        // Its children are still walked below.
        if matches!(
            kind,
            "include_expression" | "include_once_expression" | "require_expression"
                | "require_once_expression"
        ) {
            self.extract_import(node);
        }

        if matches!(
            kind,
            "function_call_expression" | "member_call_expression" | "scoped_call_expression"
        ) {
            self.extract_call(node);
        } else if kind == "object_creation_expression" {
            self.extract_instantiation(node);
            if let Some(anon_body) = find_anonymous_class_body(node) {
                self.extract_anonymous_class(node, anon_body);
                return;
            }
        }

        // Static value reads (`Cls::CONST`, `Cls::$prop`, `Cls::class`).
        self.extract_static_member_ref(node);

        // Nested NAMED functions; body-level class/trait/enum/interface
        // declarations (the polyfill idiom). NOTE: no method_declaration
        // branch — in-body anonymous-class methods vanish (delta #1), and the
        // visitNode hook does NOT run here (a const_declaration in a body-level
        // class still extracts via extractClass's own visitNode body walk).
        // `nestedName && nestedName !== '<anonymous>'`: a name that is a
        // zero-width MISSING node is empty, and the function is then walked
        // as this body's code (its calls are the enclosing function's), not
        // extracted (which would make no node and walk nothing).
        if kind == "function_definition" {
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                self.extract_function(node);
                return;
            }
        }
        if kind == "class_declaration" {
            self.extract_class(node, "class");
            return;
        }
        if kind == "trait_declaration" {
            self.extract_class(node, "trait");
            return;
        }
        if kind == "enum_declaration" {
            self.extract_enum(node);
            return;
        }
        if kind == "interface_declaration" {
            self.extract_interface(node);
            return;
        }

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- extractors ----------------------------------------------------------------

    fn extract_function(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_function_body(body);
            }
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: None, // no getSignature hook
            visibility: Some(self.visibility_of(node)),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        self.extract_php_type_refs(node, row);
        // decorators: none.
        self.stack.push(Scope { row, kind: "function", name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: None,
            visibility: Some(self.visibility_of(node)),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        self.extract_php_type_refs(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        // Bodiless (interface/abstract) methods still mint nodes, no walk.
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_class(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        // primary-ctor refs: csharp-only (needs a parameter_list child type);
        // decorators: none.
        self.stack.push(Scope { row, kind, name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default() // NO visibility — extractInterface never asks
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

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
        // class_interface_clause → implements refs; the backing type is never
        // read (it's not in a base_clause).
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        for child in body.named_children(&mut body.walk()) {
            if child.kind() == "enum_case" {
                self.extract_enum_members(child);
            } else {
                self.visit_node(child);
            }
        }
        self.stack.pop();
    }

    fn extract_enum_members(&mut self, node: Node<'t>) {
        // name-field path: one enum_member at the enum_case; backed values
        // (`= 'H'`) never walked.
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
            return;
        }
        // The reference's fallbacks: identifier-like children (none of
        // `simple_identifier` / `identifier` / `property_identifier` is a PHP
        // kind), else the case itself when it has no named child. The
        // grammar's `name` is required, so neither is reached today.
        if node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
        }
    }

    /// extractField — the php property_element branch (2077-2104): one `field`
    /// node per element, `$` re-added in the signature only, then RETURN — no
    /// decorators, no type-annotation refs from fields.
    fn extract_field(&mut self, node: Node<'t>) {
        let docstring = preceding_docstring(node, self.src);
        let visibility = Some(self.visibility_of(node));
        let is_static = Some(self.is_static(node));

        let prop_elements: Vec<Node> = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .filter(|c| c.kind() == "property_element")
            .collect();
        if prop_elements.is_empty() {
            // The declarator/bare fallbacks find nothing on php shapes.
            return;
        }
        // The type node: first namedChild that isn't a modifier or element.
        // QUIRK: final_modifier/abstract_modifier are NOT excluded — a
        // `final public Foo $x` takes `final` as the type text. PRESERVE.
        let type_node = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| {
                !matches!(
                    c.kind(),
                    "visibility_modifier" | "static_modifier" | "readonly_modifier"
                        | "property_element" | "var_modifier"
                )
            });
        // `typeText ? … : …`: an empty type (a zero-width MISSING node) is no
        // type.
        let type_text = type_node.map(|t| self.text(t).to_string()).filter(|t| !t.is_empty());

        for elem in prop_elements {
            let var_name = (0..elem.named_child_count())
                .filter_map(|i| elem.named_child(i))
                .find(|c| c.kind() == "variable_name");
            let Some(var_name) = var_name else { continue };
            let name_node = (0..var_name.named_child_count())
                .filter_map(|i| var_name.named_child(i))
                .find(|c| c.kind() == "name");
            let Some(name_node) = name_node else { continue };
            let name = self.text(name_node).to_string();
            let signature = match &type_text {
                Some(t) => format!("{t} ${name}"),
                None => format!("${name}"),
            };
            self.create_node(
                "field",
                &name,
                elem,
                Extra {
                    docstring: docstring.clone(),
                    signature: Some(signature),
                    visibility,
                    is_static,
                    ..Extra::default()
                },
            );
        }
    }

    // --- imports -------------------------------------------------------------------

    /// pushPhpUseRef (3563): `Foo\Bar\Baz` → an `imports` ref named
    /// `Foo\Bar::Baz`; a global-namespace name (no `\` after stripping one
    /// leading `\`) emits nothing here.
    fn push_php_use_ref(&mut self, fqn: &str, from_row: u32, node: Node) {
        let clean = fqn.strip_prefix('\\').unwrap_or(fqn);
        let Some(last_sep) = clean.rfind('\\') else { return };
        let name = format!("{}::{}", &clean[..last_sep], &clean[last_sep + 1..]);
        self.push_ref_at(from_row, &name, edge_kind_index("imports").unwrap(), node);
    }

    fn extract_import(&mut self, node: Node<'t>) {
        let kind = node.kind();
        let import_text = util::js_trim(self.text(node)).to_string();
        let imports_kind = edge_kind_index("imports").unwrap();

        if matches!(
            kind,
            "include_expression" | "include_once_expression" | "require_expression"
                | "require_once_expression"
        ) {
            // phpStaticIncludePath: a string literal, or literals appended to
            // the file's own directory or to `$_SERVER['DOCUMENT_ROOT']`
            // (#3298); every other dynamic form (`$base . '/x'`, `$var`,
            // interpolation) emits NOTHING.
            let Some(module_name) = self.php_static_include_path(node) else { return };
            if module_name.is_empty() {
                return;
            }
            self.create_node(
                "import",
                &module_name,
                node,
                Extra { signature: Some(import_text), ..Extra::default() },
            );
            let parent = self.top_row();
            self.push_ref_at(parent, &module_name.clone(), imports_kind, node);
            return;
        }

        // namespace_use_declaration.
        let ns_prefix = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "namespace_name");
        let use_group = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "namespace_use_group");
        if let (Some(ns_prefix), Some(use_group)) = (ns_prefix, use_group) {
            // Grouped `use A\{B, C as D, Sub\E}` — hook declines, the inline
            // branch emits per-member nodes named `A\B` (first `name` child =
            // the SOURCE name; a nested `Sub\E` clause has a qualified_name,
            // no direct `name` → SKIPPED, grammar-bump delta #2). All nodes
            // and refs sit at the whole declaration's position.
            let prefix = self.text(ns_prefix).to_string();
            let clauses: Vec<Node> = (0..use_group.named_child_count())
                .filter_map(|i| use_group.named_child(i))
                .filter(|c| {
                    matches!(c.kind(), "namespace_use_group_clause" | "namespace_use_clause")
                })
                .collect();
            for clause in clauses {
                let ns_name = (0..clause.named_child_count())
                    .filter_map(|i| clause.named_child(i))
                    .find(|c| c.kind() == "namespace_name");
                let name = match ns_name {
                    Some(nn) => (0..nn.named_child_count())
                        .filter_map(|i| nn.named_child(i))
                        .find(|c| c.kind() == "name"),
                    None => (0..clause.named_child_count())
                        .filter_map(|i| clause.named_child(i))
                        .find(|c| c.kind() == "name"),
                };
                if let Some(name) = name {
                    let full = format!("{prefix}\\{}", self.text(name));
                    self.create_node(
                        "import",
                        &full,
                        node,
                        Extra { signature: Some(import_text.clone()), ..Extra::default() },
                    );
                    let parent = self.top_row();
                    self.push_php_use_ref(&full, parent, node);
                }
            }
            return;
        }

        // Single use (incl. `use function`/`use const`/aliased): the hook's
        // qualified_name-else-name read; alias never included.
        let use_clause = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "namespace_use_clause");
        let Some(use_clause) = use_clause else { return };
        let target = (0..use_clause.named_child_count())
            .filter_map(|i| use_clause.named_child(i))
            .find(|c| c.kind() == "qualified_name")
            .or_else(|| {
                (0..use_clause.named_child_count())
                    .filter_map(|i| use_clause.named_child(i))
                    .find(|c| c.kind() == "name")
            });
        let Some(target) = target else { return }; // hook null → nothing
        let module_name = self.text(target).to_string();
        if module_name.is_empty() {
            return;
        }
        self.create_node(
            "import",
            &module_name,
            node,
            Extra { signature: Some(import_text), ..Extra::default() },
        );
        let parent = self.top_row();
        self.push_ref_at(parent, &module_name.clone(), imports_kind, node);
        // emitPhpUseRefs → the `Foo\Bar::Baz` ref (bare single-segment `use
        // Countable;` has no `\` → no `::` ref).
        self.push_php_use_ref(&module_name, parent, node);
    }

    /// phpStaticIncludePath (languages/php.ts): the path argument is
    /// namedChild(0), one `parenthesized_expression` unwrapped. A
    /// `binary_expression` reads as a path from the file's own directory or
    /// the web server's root (#3298), anything else as a pure string literal.
    fn php_static_include_path(&mut self, node: Node<'t>) -> Option<String> {
        let mut arg = node.named_child(0)?;
        if arg.kind() == "parenthesized_expression" {
            arg = arg.named_child(0)?;
        }
        if arg.kind() == "binary_expression" {
            return self.php_directory_include_path(arg);
        }
        self.php_literal_text(arg).map(str::to_string)
    }

    /// phpLiteralText: a `string` / `encapsed_string` whose named children
    /// are all `string_content` (any interpolation or escape → None); the
    /// first one's text.
    fn php_literal_text(&self, arg: Node) -> Option<&'t str> {
        if !matches!(arg.kind(), "string" | "encapsed_string") {
            return None;
        }
        let mut content: Option<Node> = None;
        for c in arg.named_children(&mut arg.walk()) {
            if c.kind() != "string_content" {
                return None;
            }
            if content.is_none() {
                content = Some(c);
            }
        }
        content.map(|c| self.text(c))
    }

    /// phpIsDocumentRoot (#3298): `$_SERVER['DOCUMENT_ROOT']`, in either
    /// quote and with any spacing inside the brackets — a
    /// `subscript_expression` of exactly the `variable_name` `$_SERVER` and
    /// a pure string literal `DOCUMENT_ROOT`.
    fn php_is_document_root(&self, node: Node<'t>) -> bool {
        node.kind() == "subscript_expression"
            && node.named_child_count() == 2
            && node
                .named_child(0)
                .is_some_and(|v| v.kind() == "variable_name" && self.text(v) == "$_SERVER")
            && node.named_child(1).and_then(|key| self.php_literal_text(key)) == Some("DOCUMENT_ROOT")
    }

    /// phpAppendedText: the text string literals (and `DIRECTORY_SEPARATOR`,
    /// read as `/`) join into; None when anything else is joined.
    fn php_appended_text(&self, tail: &[Node<'t>]) -> Option<String> {
        let mut rest = String::new();
        for part in tail {
            if let Some(literal) = self.php_literal_text(*part) {
                rest.push_str(literal);
                continue;
            }
            let text = self.text(*part);
            if text.strip_prefix('\\').unwrap_or(text) == "DIRECTORY_SEPARATOR" {
                rest.push('/');
            } else {
                return None;
            }
        }
        Some(rest)
    }

    /// phpPathConstantName: the constant an include path starts from — an
    /// upper-case constant name (not `DIRECTORY_SEPARATOR`), or a theme folder
    /// function called with no arguments, read as its WordPress constant.
    fn php_path_constant_name(&self, head: Node<'t>) -> Option<String> {
        if head.kind() == "name" {
            let name = self.text(head);
            let mut chars = name.chars();
            let upper = chars.next().is_some_and(|c| c.is_ascii_uppercase())
                && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
            // WordPress core's own folders are never inside a plugin or theme project.
            let core = matches!(
                name,
                "ABSPATH" | "WPINC" | "WP_CONTENT_DIR" | "WP_PLUGIN_DIR" | "WPMU_PLUGIN_DIR" | "WP_LANG_DIR"
            );
            return (upper && name != "DIRECTORY_SEPARATOR" && !core).then(|| name.to_string());
        }
        if head.kind() != "function_call_expression" {
            return None;
        }
        let function = head.child_by_field_name("function")?;
        let arguments = head.child_by_field_name("arguments")?;
        if arguments.named_child_count() != 0 {
            return None;
        }
        let text = self.text(function);
        match text.strip_prefix('\\').unwrap_or(text).to_ascii_lowercase().as_str() {
            "get_stylesheet_directory" => Some("STYLESHEETPATH".to_string()),
            "get_template_directory" => Some("TEMPLATEPATH".to_string()),
            _ => None,
        }
    }

    /// phpAppendedPath (#3298): the path string literals (and
    /// `DIRECTORY_SEPARATOR`, read as `/`) append to a directory. It starts
    /// with `/`, doesn't end with one, and has no empty segment; None when
    /// anything else is appended.
    fn php_appended_path(&self, tail: &[Node<'t>]) -> Option<String> {
        let rest = self.php_appended_text(tail)?;
        if !rest.starts_with('/') || rest.ends_with('/') {
            return None;
        }
        rest.split('/').skip(1).all(|seg| !seg.is_empty()).then_some(rest)
    }

    /// phpDirectoryIncludePath (#3298): `__DIR__ . '/inc/a.php'`,
    /// `dirname(__FILE__) . DIRECTORY_SEPARATOR . 'a.php'` — a path appended
    /// to the including file's directory (php_appended_path), written
    /// relative to it (`./inc/a.php`, `../config/a.php`). None when an
    /// unqualified `dirname` reaches one the file declares or imports.
    /// `$_SERVER['DOCUMENT_ROOT'] . '/inc/c.php'` is a path appended to the
    /// web server's root instead, written behind PHP_DOCUMENT_ROOT.
    fn php_directory_include_path(&mut self, expr: Node<'t>) -> Option<String> {
        let parts = php_concat_parts(expr, self.src)?;
        let (head, tail) = parts.split_first()?;
        if tail.is_empty() {
            return None;
        }
        if self.php_is_document_root(*head) {
            let rest = self.php_appended_path(tail)?;
            return Some(format!("{PHP_DOCUMENT_ROOT}{rest}"));
        }
        // phpPathConstantInclude: `MY_PATH . 'inc/a.php'` is
        // `constant('MY_PATH')inc/a.php`; the resolver reads the define()s.
        if let Some(constant) = self.php_path_constant_name(*head) {
            let rest = self.php_appended_text(tail)?;
            if rest.is_empty() || rest.ends_with('/') {
                return None;
            }
            return Some(format!("constant('{constant}'){rest}"));
        }
        let head_text = self.text(*head);
        let squeezed: String = head_text.chars().filter(|c| !is_js_space(*c)).collect();
        let dir = php_own_directory_re().captures(&squeezed)?;
        let dirname_arg = dir.get(1).map(|m| m.as_str());
        let qualified = head_text.trim_start_matches(is_js_space).starts_with('\\');
        if dirname_arg.is_some() && !qualified && self.php_shadows_dirname() {
            return None;
        }
        let rest = self.php_appended_path(tail)?;
        // `__DIR__` and `dirname(__FILE__)` are the file's directory;
        // `dirname(__DIR__)` is one up; a levels argument climbs that many
        // from `__FILE__` (one more from `__DIR__`). A levels number past u64
        // is past the cap as well (JS: a huge Number > 16).
        let levels: u64 = match dirname_arg {
            None => 1,
            Some(arg) => {
                let n: u64 = match dir.get(2) {
                    Some(m) => m.as_str().parse().ok()?,
                    None => 1,
                };
                n.saturating_add(u64::from(arg.eq_ignore_ascii_case("__DIR__")))
            }
        };
        if levels > 16 {
            return None;
        }
        let mut relative = if levels == 1 { "./".to_string() } else { "../".repeat(levels as usize - 1) };
        relative.push_str(&rest[1..]);
        Some(relative)
    }

    /// phpShadowsDirname (#3298): whether an unqualified `dirname(...)` in
    /// this file reaches a function other than PHP's — one a `use function`
    /// imports under that name, or one the file declares when it has a
    /// namespace. Read once per file, from every node of the tree
    /// (descendantsOfType: named and anonymous, document order).
    fn php_shadows_dirname(&mut self) -> bool {
        if let Some(shadowed) = self.dirname_shadowed {
            return shadowed;
        }
        let mut uses: Vec<Node<'t>> = Vec::new();
        let mut functions: Vec<Node<'t>> = Vec::new();
        let mut has_namespace = false;
        let mut cursor = self.root.walk();
        'walk: loop {
            let n = cursor.node();
            match n.kind() {
                "namespace_use_declaration" => uses.push(n),
                "namespace_definition" => has_namespace = true,
                "function_definition" => functions.push(n),
                _ => {}
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'walk;
                }
            }
        }
        let mut shadowed = uses.iter().any(|u| php_use_shadows_dirname(self.text(*u)));
        if !shadowed && has_namespace {
            shadowed = functions.iter().any(|f| {
                f.child_by_field_name("name")
                    .is_some_and(|name| self.text(name).to_lowercase() == "dirname")
            });
        }
        self.dirname_shadowed = Some(shadowed);
        shadowed
    }

    // --- calls ---------------------------------------------------------------------

    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        let mut callee_name = String::new();

        let name_field = node.child_by_field_name("name");
        let object_field = node
            .child_by_field_name("object")
            .or_else(|| node.child_by_field_name("scope"));
        let member_call = matches!(node.kind(), "member_call_expression" | "scoped_call_expression");

        if let (Some(name_field), Some(object_field), true) = (name_field, object_field, member_call) {
            // member_call_expression / scoped_call_expression.
            let method_name = self.text(name_field);

            // Fluent static-factory `Cls::factory($x)->method()` — encode
            // `Cls::factory().method` (inner args dropped) and return; the
            // inner scoped call is also visited by recursion (`Cls.factory`).
            if !method_name.is_empty() && object_field.kind() == "scoped_call_expression" {
                let inner_scope = object_field.child_by_field_name("scope");
                let inner_name = object_field.child_by_field_name("name");
                let callee = match (inner_scope, inner_name) {
                    (Some(s), Some(n)) => {
                        format!("{}::{}().{method_name}", self.text(s), self.text(n))
                    }
                    _ => method_name.to_string(),
                };
                if !callee.is_empty() {
                    self.push_ref_at(caller, &callee, edge_kind_index("calls").unwrap(), node);
                }
                return;
            }

            // receiverName = raw receiver text with ONE leading `$` stripped:
            // `$this->prop->m()` → `this->prop.m` (#1251 encoding — the whole
            // resolution machinery is TS-side); chains keep args
            // (`this->factory($cfg).m`); literals are NOT suppressed
            // (`"chain".upper`); scoped calls are DOT-joined (`UserModel.query`).
            let receiver_raw = self.text(object_field);
            let receiver = receiver_raw.strip_prefix('$').unwrap_or(receiver_raw);
            if !method_name.is_empty() {
                if matches!(receiver, "self" | "this" | "cls" | "super" | "parent" | "static") {
                    callee_name = method_name.to_string();
                } else {
                    callee_name = format!("{receiver}.{method_name}");
                }
            }
        } else {
            // function_call_expression: raw func text — bare `helper`,
            // qualified `\App\Helpers\format_id` verbatim, `$fn` for
            // variable callees, FCC `f(...)` → `f`.
            let func = node
                .child_by_field_name("function")
                .or_else(|| node.named_child(0));
            if let Some(func) = func {
                callee_name = self.text(func).to_string();
            }
        }

        if !callee_name.is_empty() {
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            self.push_ref_at(caller, &callee_name.clone(), edge_kind_index("calls").unwrap(), node);
        }
    }

    fn extract_instantiation(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        // php has no constructor/type/name FIELDS → namedChild(0). Backslashes
        // are NOT split by the suffix logic → `new \App\Models\User()` keeps
        // the full qualified text; `new $cls()` keeps the `$`; an
        // anonymous_class yields its whole source text through the shared
        // normalization (garbage, deterministic — preserve).
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };
        let class_name = strip_generic_and_qualifier(self.text(ctor));
        if !class_name.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, &class_name, edge_kind_index("instantiates").unwrap(), node);
        }
    }

    /// extractAnonymousClass — unreachable on v0.24.2 (the declaration_list
    /// nests inside `anonymous_class`, so findAnonymousClassBody finds no
    /// DIRECT child) — mirrored from the shared TS path for shape.
    fn extract_anonymous_class(&mut self, node: Node<'t>, body: Node<'t>) {
        stack_guard!();
        let type_node = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let mut type_name = type_node.map(|t| self.text(t)).unwrap_or("Object");
        if let Some(lt) = type_name.find('<') {
            if lt > 0 {
                type_name = &type_name[..lt];
            }
        }
        // The supertype as written (the `extends` reference), then its last
        // segment (the class's name).
        let written = match util::js_trim(type_name) {
            "" => "Object".to_string(),
            t => t.to_string(),
        };
        let last_sep = type_name.rfind('.').max(type_name.rfind("::"));
        if let Some(i) = last_sep {
            type_name = &type_name[i + 1..];
            if type_name.starts_with(':') || type_name.starts_with('.') {
                type_name = &type_name[1..];
            }
        }
        let type_name = match util::js_trim(type_name) {
            "" => "Object".to_string(),
            t => t.to_string(),
        };
        let anon_name = format!("<{type_name}$anon@{}>", node.start_position().row + 1);
        let Some(row) = self.create_node("class", &anon_name, node, Extra::default()) else {
            return;
        };
        let (line, column) = match type_node {
            Some(t) => (t.start_position().row as u32, self.col_of(t)),
            None => (node.start_position().row as u32, self.col_of(node)),
        };
        self.push_ref(row, &written, edge_kind_index("extends").unwrap(), line, column);
        self.stack.push(Scope { row, kind: "class", name: anon_name });
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractStaticMemberRef — php's class_constant_access_expression +
    /// scoped_property_access_expression (member_access_expression is
    /// evaluated but its variable_name receiver never passes).
    fn extract_static_member_ref(&mut self, node: Node<'t>) {
        if !matches!(
            node.kind(),
            "class_constant_access_expression" | "scoped_property_access_expression"
                | "member_access_expression"
        ) {
            return;
        }
        if self.stack.is_empty() {
            return;
        }
        let owner = self.top_row();
        if let Some(parent) = node.parent() {
            if matches!(
                parent.kind(),
                "function_call_expression" | "member_call_expression" | "scoped_call_expression"
            ) {
                let callee = parent
                    .child_by_field_name("function")
                    .or_else(|| parent.child_by_field_name("method"))
                    .or_else(|| parent.named_child(0));
                if let Some(callee) = callee {
                    if callee.start_byte() == node.start_byte() {
                        return;
                    }
                }
            }
        }
        let recv = node
            .child_by_field_name("object")
            .or_else(|| node.child_by_field_name("expression"))
            .or_else(|| node.child_by_field_name("scope"))
            .or_else(|| node.named_child(0));
        let Some(recv) = recv else { return };
        if matches!(
            recv.kind(),
            "identifier" | "type_identifier" | "simple_identifier" | "name" | "scoped_type_identifier"
        ) {
            let text = self.text(recv);
            if capitalized_re().is_match(text) {
                self.push_ref_at(owner, text, edge_kind_index("references").unwrap(), recv);
            }
        }
    }

    /// extractInheritance — base_clause takes ONLY the first base (interface
    /// multi-extends drops the rest); class_interface_clause takes ALL
    /// children unfiltered (full text, incl. leading `\`).
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        let extends_kind = edge_kind_index("extends").unwrap();
        let implements_kind = edge_kind_index("implements").unwrap();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "base_clause" {
                if let Some(target) = child.named_child(0) {
                    let name = self.text(target).to_string();
                    self.push_ref_at(class_row, &name, extends_kind, target);
                }
            } else if child.kind() == "class_interface_clause" {
                for iface in child.named_children(&mut child.walk()) {
                    let name = self.text(iface).to_string();
                    self.push_ref_at(class_row, &name, implements_kind, iface);
                }
            }
        }
    }

    // --- php type refs (extractPhpTypeRefs, 6022) ----------------------------------

    fn extract_php_type_refs(&mut self, node: Node<'t>, from_row: u32) {
        let params = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "formal_parameters");
        if let Some(params) = params {
            for p in params.named_children(&mut params.walk()) {
                for c in p.named_children(&mut p.walk()) {
                    if is_php_type_node(c.kind()) {
                        self.walk_php_type_position(c, from_row);
                    }
                }
            }
        }
        for c in node.named_children(&mut node.walk()) {
            if is_php_type_node(c.kind()) {
                self.walk_php_type_position(c, from_row);
            }
        }
    }

    fn walk_php_type_position(&mut self, node: Node<'t>, from_row: u32) {
        stack_guard!();
        match node.kind() {
            "primitive_type" => {}
            "name" => {
                let name = self.text(node);
                if !name.is_empty() && !is_php_pseudo_type(name) {
                    self.push_ref_at(from_row, name, edge_kind_index("references").unwrap(), node);
                }
            }
            "qualified_name" => {
                let text = self.text(node);
                let last = text.rsplit('\\').next().unwrap_or("");
                if !last.is_empty() && !is_php_pseudo_type(last) {
                    self.push_ref_at(from_row, last, edge_kind_index("references").unwrap(), node);
                }
            }
            _ => {
                for c in node.named_children(&mut node.walk()) {
                    self.walk_php_type_position(c, from_row);
                }
            }
        }
    }

    // --- function-as-value refs (PHP_SPEC, function-ref.ts:360) --------------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        if node.kind() != "arguments" {
            return;
        }
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();
        for c in node.named_children(&mut node.walk()) {
            self.normalize_fn_ref_value(c, from, 0);
        }
    }

    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, depth: u32) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            "argument" => {
                for c in v.named_children(&mut v.walk()) {
                    self.normalize_fn_ref_value(c, from, depth + 1);
                }
            }
            // String callable — trustworthy ONLY as an argument to a known
            // callable-taking core function; skipGate (resolution's
            // unique-or-drop rule takes over). Namespaced strings drop.
            "string" | "encapsed_string" => {
                let Some(callee) = php_enclosing_call_name(v).map(|f| self.text(f)) else {
                    return;
                };
                if !is_php_callable_hof(callee) {
                    return;
                }
                let Some(content) = self.php_string_content(v) else { return };
                if simple_callable_re().is_match(&content) || qualified_callable_re().is_match(&content)
                {
                    self.push_fn_ref_cand(from, &content, v, true);
                }
            }
            // Array callables in ANY call's arguments: `[$this, 'm']` →
            // this.m; `[Foo::class, 'm']` → Foo::m; `['Cls', 'm']` → nothing.
            "array_creation_expression" => {
                if v.named_child_count() != 2 {
                    return;
                }
                let recv = v.named_child(0).and_then(|e| e.named_child(0));
                let str_el = v.named_child(1).and_then(|e| e.named_child(0));
                let (Some(recv), Some(str_el)) = (recv, str_el) else { return };
                if !matches!(str_el.kind(), "encapsed_string" | "string") {
                    return;
                }
                let Some(member) = self.php_string_content(str_el) else { return };
                if !simple_callable_re().is_match(&member) {
                    return;
                }
                if recv.kind() == "variable_name" && self.text(recv) == "$this" {
                    let name = format!("this.{member}");
                    self.push_fn_ref_cand(from, &name, str_el, false);
                } else if recv.kind() == "class_constant_access_expression" {
                    let cls = recv.named_child(0);
                    let kw = recv.named_child(1);
                    if let (Some(cls), Some(kw)) = (cls, kw) {
                        if self.text(kw) == "class" {
                            let name = format!("{}::{member}", self.text(cls));
                            self.push_fn_ref_cand(from, &name, str_el, false);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// phpStringContent: the string's first string_content child, trimmed.
    fn php_string_content(&self, node: Node) -> Option<String> {
        for c in node.named_children(&mut node.walk()) {
            if c.kind() == "string_content" {
                // JavaScript's trim(): U+FEFF goes, U+0085 stays (a clean
                // tree's string can hold either).
                return Some(util::js_trim(self.text(c)).to_string());
            }
        }
        None
    }

    fn push_fn_ref_cand(&mut self, from: u32, name: &str, node: Node, skip_gate: bool) {
        if name.is_empty() || is_stoplisted(name) {
            return;
        }
        let p = node.start_position();
        self.fn_ref_cands.push(Cand {
            from,
            name: name.to_string(),
            line: p.row as u32 + 1,
            column_byte: node.start_byte(),
            row: p.row,
            skip_gate,
        });
    }

    fn scan_fn_ref_subtree(&mut self, node: Node<'t>, depth: u32) {
        stack_guard!();
        if depth > 12 {
            return;
        }
        // Halts at functionTypes (function_definition) + arrow_function (in
        // the fixed list); anonymous_function is NOT halted — scans descend
        // into closures.
        if depth > 0
            && matches!(
                node.kind(),
                "function_definition" | "arrow_function" | "function_expression" | "lambda_literal"
                    | "lambda_expression"
            )
        {
            return;
        }
        self.maybe_capture_fn_refs(node);
        for c in node.named_children(&mut node.walk()) {
            self.scan_fn_ref_subtree(c, depth + 1);
        }
    }

    fn flush_fn_ref_candidates(&mut self) {
        let cands = std::mem::take(&mut self.fn_ref_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for c in cands {
            // `this.<m>` and `Cls::m` shapes always flush; HOF-position string
            // callables skip the gate (unique-or-drop at resolution); the rest
            // gate on defined-in-file ∪ bare single-segment `use` imports
            // (path-shaped and `::`-shaped import refs match neither regex).
            if !c.name.starts_with("this.") && !c.name.contains("::") {
                let skip = c.skip_gate;
                if !skip
                    && !self.defined_fn_names.contains(&c.name)
                    && !self.imported_names.contains(&c.name)
                {
                    continue;
                }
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

    // --- value references ------------------------------------------------------------

    fn flush_value_refs(&mut self) {
        let scopes = std::mem::take(&mut self.value_scopes);
        let targets = std::mem::take(&mut self.fs_values);
        let _counts = std::mem::take(&mut self.fs_value_counts);
        if std::env::var("CODEGRAPH_VALUE_REFS").as_deref() == Ok("0") {
            return;
        }
        if targets.is_empty() || scopes.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }

        // Shadow prune: the per-grammar declarator switch has NO resolving php
        // cases (`assignment` is python's node; property_declaration's
        // Kotlin/Swift path yields null) → declCounts stays empty → no php
        // target is ever pruned. Skipping the scan is byte-identical.

        let refs_kind = edge_kind_index("references").unwrap();
        for scope in &scopes {
            let mut seen: HashSet<&str> = HashSet::new();
            let mut stack: Vec<Node> = vec![scope.node];
            let mut visited = 0usize;
            while let Some(n) = stack.pop() {
                if visited >= MAX_VALUE_REF_NODES {
                    break;
                }
                visited += 1;
                // `name` is the php-live reader kind — ANY textual occurrence
                // of a target name in a reader's subtree emits (const reads,
                // `self::MAX`, `$MAX` variable names, interpolated `$MAX`).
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

/// The function name node of the php call whose arguments contain `node` —
/// ≤4 parent hops to a function_call_expression; member/scoped calls abort
/// (method-call HOFs never qualify). (function-ref.ts:822)
fn php_enclosing_call_name(node: Node) -> Option<Node> {
    let mut cur = node.parent();
    for _ in 0..4 {
        let c = cur?;
        if c.kind() == "function_call_expression" {
            return c.child_by_field_name("function");
        }
        if matches!(c.kind(), "member_call_expression" | "scoped_call_expression") {
            return None;
        }
        cur = c.parent();
    }
    None
}

/// PHP_DOCUMENT_ROOT (languages/php.ts, #3298): how an include built from
/// `$_SERVER['DOCUMENT_ROOT']` is written, followed by the appended path. The
/// resolver places it under the project's `codegraph.json` `webRoot`.
const PHP_DOCUMENT_ROOT: &str = "$_SERVER['DOCUMENT_ROOT']";

/// JS `\s` (WhiteSpace ∪ LineTerminator): unlike Rust's
/// `char::is_whitespace`, U+FEFF yes and U+0085 no.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}

/// PHP_OWN_DIRECTORY (languages/php.ts), matched on the head's text with JS
/// whitespace removed: `__DIR__`, `dirname(__FILE__)`, `\dirname(__DIR__)`,
/// `dirname(__FILE__, 2)`. A levels argument is a plain decimal of at least 1
/// (`0` throws in PHP, `010` is octal), and a trailing comma is allowed.
/// ASCII case-insensitive, as JS `/i` without `u` is.
fn php_own_directory_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i-u)^(?:__DIR__|\\?dirname\((__FILE__|__DIR__)(?:,([1-9][0-9]*))?,?\))$")
            .unwrap()
    })
}

/// `/\s+as\s+/i`, the alias split of a `use` clause. The text is collapsed
/// to single spaces first, so ASCII `\s` reads it the same; ASCII
/// case-insensitive, as JS `/i` without `u` is.
fn php_use_alias_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i-u)\s+as\s+").unwrap())
}

/// `s` without its prefix `p` when `s` starts with `p` in any ASCII letter
/// case (JS `/^p/i`).
fn strip_prefix_ascii_ci<'a>(s: &'a str, p: &str) -> Option<&'a str> {
    s.get(..p.len()).filter(|head| head.eq_ignore_ascii_case(p)).map(|_| &s[p.len()..])
}

/// phpConcatParts (languages/php.ts): the parts of a `.` concatenation, left
/// to right — `__DIR__ . '/inc/' . 'a.php'` is a left-nested tree of binary
/// expressions — or None when a link of its left spine lacks a side or
/// isn't a `.`. Walked iteratively.
fn php_concat_parts<'a>(expr: Node<'a>, src: &str) -> Option<Vec<Node<'a>>> {
    let mut parts: Vec<Node<'a>> = Vec::new();
    let mut cur = expr;
    loop {
        let left = cur.child_by_field_name("left")?;
        let right = cur.child_by_field_name("right")?;
        if cur.child_by_field_name("operator").is_some_and(|op| &src[op.byte_range()] != ".") {
            return None;
        }
        parts.push(right);
        if left.kind() != "binary_expression" {
            parts.push(left);
            break;
        }
        cur = left;
    }
    parts.reverse();
    Some(parts)
}

/// One `namespace_use_declaration`'s part of phpShadowsDirname (#3298): its
/// text with JS whitespace runs collapsed to one space, the space beside
/// `\ { } ,` dropped, and trimmed. `use function A\b, C\d;` imports each
/// listed function, a group `use A\{B, function c}` each `function` clause.
/// True when one lands on the local name `dirname` (any letter case) from a
/// name other than the global `dirname`: `Foo\dirname`, not `dirname` or
/// `Foo\dirname as dn`.
fn php_use_shadows_dirname(raw: &str) -> bool {
    // .replace(/\s+/g, ' ')
    let mut collapsed: Vec<char> = Vec::with_capacity(raw.len());
    for c in raw.chars() {
        if !is_js_space(c) {
            collapsed.push(c);
        } else if collapsed.last() != Some(&' ') {
            collapsed.push(' ');
        }
    }
    // .replace(/\s*([\\{},])\s*/g, '$1'): with single spaces, each space
    // beside one of those characters goes.
    let special = |c: char| matches!(c, '\\' | '{' | '}' | ',');
    let mut text = String::with_capacity(raw.len());
    for (i, &c) in collapsed.iter().enumerate() {
        let beside = (i > 0 && special(collapsed[i - 1]))
            || collapsed.get(i + 1).is_some_and(|&next| special(next));
        if c == ' ' && beside {
            continue;
        }
        text.push(c);
    }
    // .trim() (only `' '` is left), then /^use (function )?(.*?);?$/i.
    let Some(rest) = strip_prefix_ascii_ci(text.trim_matches(' '), "use ") else { return false };
    let (all_functions, rest) = match strip_prefix_ascii_ci(rest, "function ") {
        Some(after) => (true, after),
        None => (false, rest),
    };
    let names = rest.strip_suffix(';').unwrap_or(rest);
    // /^([\w\\]*)\{(.*)\}$/ (JS ASCII `\w`) on the trimmed names.
    let trimmed = names.trim_matches(is_js_space);
    let head_len = trimmed
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'\\')
        .count();
    let group = trimmed[head_len..]
        .strip_prefix('{')
        .and_then(|body| body.strip_suffix('}'))
        .map(|body| (&trimmed[..head_len], body));
    if !all_functions && group.is_none() {
        return false;
    }
    let prefix = group.map_or("", |(head, _)| head.strip_suffix('\\').unwrap_or(head));
    let list = group.map_or(names, |(_, body)| body);
    for raw_clause in list.split(',') {
        let function_clause = strip_prefix_ascii_ci(raw_clause.trim_matches(is_js_space), "function ");
        if !all_functions && function_clause.is_none() {
            continue;
        }
        let clause = function_clause.unwrap_or(raw_clause).trim_matches(is_js_space);
        let mut pieces = php_use_alias_re().split(clause);
        let name = pieces.next().unwrap_or("");
        let alias = pieces.next();
        let joined = if prefix.is_empty() { name.to_string() } else { format!("{prefix}\\{name}") };
        let fqn = joined.strip_prefix('\\').unwrap_or(&joined);
        let local = alias.unwrap_or_else(|| fqn.rsplit('\\').next().unwrap_or(fqn));
        if local.to_lowercase() == "dirname" && fqn.to_lowercase() != "dirname" {
            return true;
        }
    }
    false
}

fn find_anonymous_class_body(node: Node) -> Option<Node> {
    for child in node.named_children(&mut node.walk()) {
        if matches!(child.kind(), "class_body" | "declaration_list") {
            return Some(child);
        }
    }
    None
}

/// The shared `new ns.Foo<T>()` normalization: strip `<...` from the first
/// `<` (index > 0), keep the segment after the last `.`/`::`, strip ONE
/// leading `:` or `.`, trim. Backslashes are NOT handled — php qualified
/// names pass through whole.
fn strip_generic_and_qualifier(raw: &str) -> String {
    let mut name = raw.to_string();
    if let Some(lt) = name.find('<') {
        if lt > 0 {
            name.truncate(lt);
        }
    }
    let last_dot = name
        .rfind('.')
        .map(|i| i as isize)
        .unwrap_or(-1)
        .max(name.rfind("::").map(|i| i as isize).unwrap_or(-1));
    if last_dot >= 0 {
        name = name[(last_dot as usize + 1)..].to_string();
        if name.starts_with(':') || name.starts_with('.') {
            name.remove(0);
        }
    }
    // JavaScript's trim().
    util::js_trim(&name).to_string()
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}
