//! Kotlin extraction — a faithful Rust port of `TreeSitterExtractor`'s Kotlin
//! paths (src/extraction/tree-sitter.ts) plus languages/kotlin.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/kotlin-kernel-port-checklist.md.
//! Two surfaces are FIRSTS for the kernel: extension-function receivers
//! (getReceiverType → `Type::method` qualified-name OVERRIDE with no package
//! prefix + the owner-contains fallback that excludes `interface` kinds and
//! is source-order dependent) and extractModifiers (expect/actual platform
//! modifiers → the node DECORATORS wire field, on every created node — the
//! KMP synthesizer's input). Preserved on purpose: the FIELD_COUNT-0 dead
//! cluster (no signatures, ZERO type-annotation refs), a bodiless class
//! walking its whole header (a bodied one walks only the header's code —
//! class_header_code), enum-entry arguments being invisible, KDoc
//! (`multiline_comment`) never being a docstring AND chain-breaking,
//! comment-gluing into import/package extents,
//! `@Anno(args)` emitting nothing while `@Anno` emits decorates, zero
//! instantiates refs (constructors are capitalized `calls`), the qualified-
//! receiver `com::qext` bug, the paren-then-lambda `trailing()` garbage
//! callee, and the packaged-file value-ref target drop (namespace parents are
//! not accepted). Positions in UTF-16 code units.
//!
//! Trees with errors (policy `Ascii`, crate::tree; docs/design/kernel-error-trees.md):
//! an all-ASCII file whose tree has an error is read from its UTF-16 tree, the
//! reference's own, so the walker takes the reference's paths for a broken file
//! too: the `fun interface` recovery of the visitNode hook (an `ERROR` or a
//! `function_declaration` holding `fun` and a type named `interface` is an
//! interface; a `lambda_literal` after such an `ERROR` is its body), the
//! `ERROR` body `resolveBody` takes before a `class_body`, an empty receiver or
//! name that a TEXT test in the reference treats as absent, and the parse
//! warning of a file with no symbol. A tree may have the error flag and hold no
//! `ERROR` and no MISSING node a cursor shows (a hidden MISSING token, the
//! PHANTOM error): it is read as it stands, as the reference reads it; only
//! the parse warning reads the flag. A file with an error and a character
//! outside ASCII still defers (the scanner asks the platform about characters).

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE,
    NONE, NONE_STR,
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

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts:373) — full shared set.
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

/// `/^[A-Za-z_]\w*$/` with JS's ASCII `\w` (getReturnType's ident test).
fn ascii_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]*$").unwrap())
}
/// The word `interface`, as a literal: the regex crate finds a literal with
/// a vectorized substring search, where `str::match_indices` reads the text
/// a byte at a time on some targets (a cost every clean file paid).
fn interface_word_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new("interface").unwrap())
}
/// extractStaticMemberRef's capitalized-receiver test.
fn capitalized_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z][A-Za-z0-9_]*$").unwrap())
}

/// JS `\s` for the #750 inner-callee strip.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}
fn strip_js_ws(s: &str) -> String {
    s.chars().filter(|c| !is_js_space(*c)).collect()
}

/// A receiver chain the resolver can type (TS `KOTLIN_RECEIVER_CHAIN`):
/// whitespace stripped, `?.` read as `.`, then `this` or an identifier
/// followed by one to three `.identifier` segments.
fn kotlin_receiver_chain(text: &str) -> Option<String> {
    let chain = strip_js_ws(text).replace("?.", ".");
    let segments: Vec<&str> = chain.split('.').collect();
    if segments.len() < 2 || segments.len() > 4 {
        return None;
    }
    let ident = |s: &str| {
        let b = s.as_bytes();
        !b.is_empty()
            && (b[0].is_ascii_alphabetic() || b[0] == b'_')
            && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
    };
    if segments.iter().all(|s| ident(s)) {
        Some(chain)
    } else {
        None
    }
}

/// A property's CODE children: the named child right after the `=` token, a
/// `property_delegate` (`by lazy { … }`), an explicit backing field (`field =
/// MutableStateFlow(S())`, Kotlin 2.x), and an accessor the grammar nested
/// under the declaration (`val x: Int get() = compute()` — written on ONE line;
/// an accessor on its own line parses as a SIBLING of the property and is not
/// reachable from here). What stays unwalked is the declaration itself —
/// modifiers, the `val`/`var` keyword, the name+type, and an extension
/// receiver's type and type parameters. (Go's #693 fix walks the `value` field
/// for the same reason; this grammar exposes no fields at all, hence the `=`
/// anchor.)
fn property_initializers<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut out: Vec<Node<'t>> = Vec::new();
    let mut after_eq = false;
    for c in node.children(&mut node.walk()) {
        if !c.is_named() {
            if c.kind() == "=" {
                after_eq = true;
            }
            continue;
        }
        if after_eq {
            out.push(c);
            after_eq = false;
        } else if matches!(c.kind(), "property_delegate" | "getter" | "setter" | "backing_field") {
            out.push(c);
        }
    }
    out
}

/// Accessors written on their OWN line parse as SIBLINGS of the property, not
/// as children of it (same-line ones nest — see property_initializers). Walking
/// back over any accessors between us and the declaration finds the property an
/// accessor belongs to; None when this accessor stands alone.
fn accessor_owner<'t>(node: Node<'t>) -> Option<Node<'t>> {
    let mut p = node.prev_named_sibling();
    while let Some(n) = p {
        if matches!(n.kind(), "getter" | "setter") {
            p = n.prev_named_sibling();
            continue;
        }
        return if n.kind() == "property_declaration" { Some(n) } else { None };
    }
    None
}

/// The named child right after the first `token` child of `node`, if any.
fn named_child_after<'t>(node: Node<'t>, token: &str) -> Option<Node<'t>> {
    let mut seen = false;
    for c in node.children(&mut node.walk()) {
        if !c.is_named() {
            if c.kind() == token {
                seen = true;
            }
            continue;
        }
        if seen {
            return Some(c);
        }
    }
    None
}

/// The code a class, object or enum header holds, in source order (TS
/// `kotlinClassHeaderCode`): each constructor parameter's default value
/// (`c: Clock = SystemClock()`), the arguments of the superclass constructor
/// it calls (`: Base(load())`), and the expression after `by` it delegates an
/// interface to (`I by Impl()`). A class with a body walks it as its own code
/// before the body; the types and annotations around it are left alone.
fn class_header_code<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut out: Vec<Node<'t>> = Vec::new();
    for child in node.named_children(&mut node.walk()) {
        match child.kind() {
            "primary_constructor" => {
                for param in child.named_children(&mut child.walk()) {
                    if param.kind() != "class_parameter" {
                        continue;
                    }
                    if let Some(value) = named_child_after(param, "=") {
                        out.push(value);
                    }
                }
            }
            "delegation_specifier" => match child.named_child(0) {
                Some(spec) if spec.kind() == "constructor_invocation" => {
                    if let Some(args) = (0..spec.named_child_count())
                        .filter_map(|j| spec.named_child(j))
                        .find(|c| c.kind() == "value_arguments")
                    {
                        out.push(args);
                    }
                }
                Some(spec) if spec.kind() == "explicit_delegation" => {
                    if let Some(delegate) = named_child_after(spec, "by") {
                        out.push(delegate);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    out
}

/// The default values in a function's parameter list, in source order (TS
/// `kotlinParameterDefaults`). The grammar puts each beside its parameter:
/// `parameter`, `=`, the expression.
fn parameter_defaults<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut out: Vec<Node<'t>> = Vec::new();
    let Some(params) =
        node.named_children(&mut node.walk()).find(|c| c.kind() == "function_value_parameters")
    else {
        return out;
    };
    let mut after_equals = false;
    for c in params.children(&mut params.walk()) {
        if matches!(c.kind(), "line_comment" | "multiline_comment") {
            continue;
        }
        if after_equals && c.is_named() {
            out.push(c);
        }
        after_equals = c.kind() == "=";
    }
    out
}

/// The sibling accessors that follow a property declaration, in source order.
fn following_accessors<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut out = Vec::new();
    let mut n = node.next_named_sibling();
    while let Some(c) = n {
        if !matches!(c.kind(), "getter" | "setter") {
            break;
        }
        out.push(c);
        n = c.next_named_sibling();
    }
    out
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

/// Per-node metadata for the extension-fn owner-contains lookup.
struct NodeMeta {
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    is_static: Option<bool>,
    is_async: Option<bool>,
    return_type: Option<String>,
    /// composeReceiverQualifiedName override (extension methods) — the id
    /// still hashes the bare NAME; only the qualifiedName column changes.
    qualified_override: Option<String>,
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

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    node_ids: Vec<String>,
    nodes_meta: Vec<NodeMeta>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
    /// Whether the tree has an error. Without one the tree holds no `ERROR`
    /// node and no `function_body` outside a function, so the questions only
    /// such a node answers yes to (a `lambda_literal` after an `ERROR`, a value
    /// scope's body as its next sibling) are not asked of tree-sitter.
    tree_has_error: bool,
    /// Where the word `interface` is written in the source, in order (the
    /// hook's `fun interface` test asks it of every function: see
    /// `is_fun_interface_node`).
    interface_at: Vec<usize>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("kotlin").ok_or("no kotlin grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(kotlin) failed: {e}"))?;
    // Policy `Ascii` (crate::tree): an all-ASCII text with an error comes back
    // as its UTF-16 tree, the reference's; one outside ASCII defers.
    let tree = crate::tree::parse(&mut parser, source, "kotlin")?;
    let tree_has_error = tree.root_node().has_error();

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        node_ids: Vec::new(),
        nodes_meta: Vec::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        value_scopes: Vec::new(),
        tree_has_error,
        interface_at: interface_word_re().find_iter(source).map(|m| m.start()).collect(),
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
    w.nodes_meta.push(NodeMeta { kind: "file", name: base_name.to_string() });
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    // extractFilePackage: the FIRST package_header among root's direct named
    // children → namespace node (comment-glued extents included), pushed for
    // the whole walk.
    let root = tree.root_node();
    let mut pkg_pushed = false;
    for child in root.named_children(&mut root.walk()) {
        if child.kind() != "package_header" {
            continue;
        }
        let id_node = (0..child.named_child_count())
            .filter_map(|j| child.named_child(j))
            .find(|c| c.kind() == "identifier");
        if let Some(id_node) = id_node {
            // extractPackage's `.trim()`: JavaScript's.
            let pkg = util::js_trim(w.text(id_node)).to_string();
            if !pkg.is_empty() {
                if let Some(row) = w.create_node("namespace", &pkg, child, Extra::default()) {
                    w.stack.push(Scope { row, kind: "namespace", name: pkg });
                    pkg_pushed = true;
                }
            }
        }
        break;
    }

    w.visit_node(root);
    w.flush_fn_ref_candidates();
    w.flush_value_refs(root);
    if pkg_pushed {
        w.stack.pop();
    }
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (the package's namespace node and an import too); Kotlin has no
    // re-export imports to discount.
    let errors = if tree_has_error && w.node_ids.len() <= 1 {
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
            .map(|s| matches!(s.kind, "class" | "struct" | "interface" | "trait" | "enum" | "module" | "enum_member"))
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

    /// resolveBody (kotlin.ts): the first named child that is an ERROR whose
    /// first child is `{` (the body of a class a nested `fun interface` broke,
    /// taken before the `class_body` after it), else the first function_body |
    /// class_body | enum_class_body.
    fn resolve_body(&self, node: Node<'t>) -> Option<Node<'t>> {
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "ERROR" {
                if let Some(first) = child.child(0) {
                    if first.kind() == "{" {
                        return Some(child);
                    }
                }
            }
            if matches!(child.kind(), "function_body" | "class_body" | "enum_class_body") {
                return Some(child);
            }
        }
        None
    }

    // --- createNode ------------------------------------------------------------

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        // endLine extension via resolveBody — LIVE for kotlin function/method
        // kinds (in-range for this grammar, so practically a no-op — but the
        // hook is part of the contract).
        let mut end_line = node.end_position().row as u32 + 1;
        if kind == "function" || kind == "method" {
            if let Some(body) = self.resolve_body(node) {
                let be = body.end_position().row as u32 + 1;
                if be > end_line {
                    end_line = be;
                }
            }
        }

        let qualified = match &extra.qualified_override {
            Some(qn) => qn.clone(),
            None => {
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
            }
        };

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        // extractModifiers merge (tree-sitter.ts:1355) — runs for EVERY
        // created node: expect/actual platform modifiers → decorators.
        let mods = self.extract_modifiers(node);
        let dec_ref: StrRef = match &mods {
            Some(list) if !list.is_empty() => self.arena.put_list(list),
            _ => NONE_STR,
        };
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
            decorators: dec_ref,
            type_parameters: NONE_STR,
            return_type: ret_ref,
            extra_json: NONE_STR,
        });
        self.node_ids.push(id);
        self.nodes_meta.push(NodeMeta { kind, name: name.to_string() });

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
        // captureValueRefScope — namespace parents are NOT accepted, so
        // packaged files' top-level constants are never targets (quirk).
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

    // --- hooks (languages/kotlin.ts) ----------------------------------------------

    /// extractName — the zero-field grammar means the nameField lookup always
    /// misses; names come from the shared fallback scan (first direct
    /// identifier-family child; backtick names keep their backticks).
    fn extract_name(&self, node: Node) -> String {
        if let Some(name_node) = node.child_by_field_name("simple_identifier") {
            // nameField is a TYPE name used as a FIELD name — never resolves
            // (mirrored for shape; the grammar has zero fields).
            return self.text(name_node).to_string();
        }
        for c in node.named_children(&mut node.walk()) {
            if matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant") {
                return self.text(c).to_string();
            }
        }
        "<anonymous>".to_string()
    }

    /// getVisibility: modifiers text includes public/private/protected/
    /// internal in that order; default PUBLIC. Text-includes semantics —
    /// annotation text inside modifiers can flip it (bug-for-bug).
    fn visibility_of(&self, node: Node) -> u8 {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                let text = self.text(child);
                if text.contains("public") {
                    return 1;
                }
                if text.contains("private") {
                    return 2;
                }
                if text.contains("protected") {
                    return 3;
                }
                if text.contains("internal") {
                    return 4;
                }
            }
        }
        1 // Kotlin defaults to public
    }

    /// isAsync: modifiers text includes 'suspend' (text-includes false
    /// positive on `@suspendMarker` annotations — preserve).
    fn is_async(&self, node: Node) -> bool {
        (0..node.child_count())
            .filter_map(|i| node.child(i))
            .any(|c| c.kind() == "modifiers" && self.text(c).contains("suspend"))
    }

    /// `(params): ReturnType` — the positional read TreeSitterExtractor's
    /// kotlin getSignature does (#1495): the `function_value_parameters` child,
    /// then the type node that follows it before the body. Verbatim source text,
    /// so it round-trips through parity byte-for-byte.
    fn signature_of(&self, node: Node) -> Option<String> {
        let mut params: Option<Node> = None;
        let mut return_type: Option<Node> = None;
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "function_value_parameters" {
                params = Some(child);
                continue;
            }
            if params.is_none() {
                continue;
            }
            if matches!(child.kind(), "function_body" | "type_constraints") {
                break;
            }
            if matches!(child.kind(), "user_type" | "nullable_type" | "function_type") {
                return_type = Some(child);
                break;
            }
        }
        let params = params?;
        let mut sig = self.text(params).to_string();
        if let Some(rt) = return_type {
            sig.push_str(": ");
            sig.push_str(self.text(rt));
        }
        Some(sig)
    }

    /// extractKotlinReturnType — positional: the first user_type/nullable_type
    /// AFTER function_value_parameters; function_body/type_constraints first →
    /// None; Unit/Nothing → None; `: T` generic params leak (preserve).
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut seen_params = false;
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "function_value_parameters" {
                seen_params = true;
                continue;
            }
            if !seen_params {
                continue;
            }
            if matches!(child.kind(), "function_body" | "type_constraints") {
                return None;
            }
            if matches!(child.kind(), "user_type" | "nullable_type") {
                let ut = if child.kind() == "nullable_type" {
                    (0..child.named_child_count())
                        .filter_map(|j| child.named_child(j))
                        .find(|c| c.kind() == "user_type")
                        .unwrap_or(child)
                } else {
                    child
                };
                let type_id = (0..ut.named_child_count())
                    .filter_map(|j| ut.named_child(j))
                    .find(|c| c.kind() == "type_identifier");
                // `.trim()`: JavaScript's (U+FEFF goes, U+0085 stays).
                let name = util::js_trim(self.text(type_id.unwrap_or(ut)));
                if name.is_empty() || !ascii_ident_re().is_match(name) {
                    return None;
                }
                if matches!(name, "Unit" | "Nothing") {
                    return None;
                }
                return Some(name.to_string());
            }
        }
        None
    }

    /// getReceiverType — extension functions: the `receiver_type` child's
    /// user_type (a nullable or function-type receiver gives none); its FIRST
    /// type_identifier's text (qualified receivers take the FIRST segment —
    /// the `com::qext` bug, preserve). The reference tests the TEXT it returns
    /// (`if (getReceiverType(…))`, `if (receiverType)`): a zero-width MISSING
    /// type gives `''`, which is no receiver, so an empty text is `None` here.
    fn receiver_type_of(&self, node: Node<'t>) -> Option<String> {
        self.receiver_type_text(node).filter(|r| !r.is_empty())
    }

    fn receiver_type_text(&self, node: Node<'t>) -> Option<String> {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "receiver_type" => {
                    let ut = (0..child.named_child_count())
                        .filter_map(|j| child.named_child(j))
                        .find(|c| c.kind() == "user_type")?;
                    let type_id = (0..ut.named_child_count())
                        .filter_map(|j| ut.named_child(j))
                        .find(|c| c.kind() == "type_identifier");
                    return Some(self.text(type_id.unwrap_or(ut)).to_string());
                }
                "simple_identifier" | "function_value_parameters" => break,
                _ => {}
            }
        }
        None
    }

    /// extractModifiers — expect/actual platform modifiers, matched by NODE
    /// TYPE (never text), in order. Runs inside create_node for every node.
    fn extract_modifiers(&self, node: Node) -> Option<Vec<String>> {
        let mut mods: Vec<String> = Vec::new();
        for child in node.children(&mut node.walk()) {
            if child.kind() != "modifiers" {
                continue;
            }
            for pm in child.children(&mut child.walk()) {
                if pm.kind() != "platform_modifier" {
                    continue;
                }
                for kw in pm.children(&mut pm.walk()) {
                    if matches!(kw.kind(), "expect" | "actual") {
                        mods.push(kw.kind().to_string());
                    }
                }
            }
        }
        if mods.is_empty() { None } else { Some(mods) }
    }

    // --- the visitNode hook (properties, own-line accessors, and the `fun
    // interface` recovery of a tree with an error) -----------------------------------

    /// A property's node kind, or None when the declaration mints no node at
    /// all: destructuring, an unreadable name, or a local (inside a function
    /// body / `init` block / lambda / accessor). Kind by enclosing scope — a
    /// singleton `object` / `companion object` (and a top-level property) holds
    /// SHARED values (`val`→constant, `var`→variable, the Scala-object rule; a
    /// `const val` is just a val); a class/interface/enum instance `val`/`var`
    /// is per-instance state → `field`.
    fn property_kind(&self, node: Node<'t>) -> Option<&'static str> {
        let var_decl = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "variable_declaration")?;
        let name_node = (0..var_decl.named_child_count())
            .filter_map(|i| var_decl.named_child(i))
            .find(|c| c.kind() == "simple_identifier")?;
        if self.text(name_node).is_empty() {
            return None;
        }
        let mut scope: &str = "const";
        let mut p = node.parent();
        while let Some(pn) = p {
            match pn.kind() {
                "function_body" | "function_declaration" | "lambda_literal"
                | "anonymous_initializer" | "control_structure_body" | "getter" | "setter" => {
                    scope = "local";
                    break;
                }
                "companion_object" | "object_declaration" => {
                    scope = "const";
                    break;
                }
                "class_declaration" => {
                    scope = "instance";
                    break;
                }
                _ => {}
            }
            p = pn.parent();
        }
        if scope == "local" {
            return None;
        }
        let binding = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "binding_pattern_kind");
        let is_val = binding.map(|b| self.text(b) == "val").unwrap_or(false);
        Some(if scope == "instance" {
            "field"
        } else if is_val {
            "constant"
        } else {
            "variable"
        })
    }

    /// The Kotlin visitNode hook: `Some` when it consumed the node, holding the
    /// initializers it walked as such (`walkInitializer`), which the caller's
    /// fn-ref scan of the node skips. The reference asks in this order:
    /// `property_declaration`, `getter` / `setter`, `lambda_literal`, then
    /// `ERROR` / `function_declaration`; the kinds exclude one another.
    fn try_visit_hook(&mut self, node: Node<'t>) -> Option<Vec<usize>> {
        // An own-line accessor already walked by its owning property below. The
        // ownership test re-derives the property's kind rather than remembering
        // it: a destructured or local declaration mints no node, so its
        // accessors were NOT consumed and must keep falling through.
        // (The kind is read once: every node the dispatcher meets is asked.)
        let kind = node.kind();
        if matches!(kind, "getter" | "setter") {
            return accessor_owner(node)
                .and_then(|owner| self.property_kind(owner))
                .map(|_| Vec::new());
        }
        if kind == "lambda_literal" {
            return self.lambda_after_fun_interface(node).then(Vec::new);
        }
        if matches!(kind, "ERROR" | "function_declaration") {
            return self.fun_interface(node);
        }
        if kind != "property_declaration" {
            return None;
        }
        let var_decl = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "variable_declaration");
        let name_node = var_decl.and_then(|vd| {
            (0..vd.named_child_count())
                .filter_map(|i| vd.named_child(i))
                .find(|c| c.kind() == "simple_identifier")
        });
        // Destructuring (`val (a, b) = makePair()`): NEITHER arm mints a symbol
        // for the destructured names — declining just routes the node to
        // extractField/extractVariable, which both find nothing for kotlin and
        // end in the same fn-ref scan. But the RHS is CODE, and it was vanishing
        // whole. Consume the node here and walk it at the ENCLOSING scope (no
        // symbol of its own to attribute to).
        let Some(name_node) = name_node else {
            for init in property_initializers(node) {
                self.visit_function_body(init);
            }
            return Some(Vec::new());
        };
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return None;
        }
        let Some(kind) = self.property_kind(node) else {
            // A local — no node is minted, but the initializer is still code.
            // Walk it at the ENCLOSING scope: an `init { }` block's
            // `val q = load()` is the CLASS calling load, and it used to
            // disappear entirely (only the block's bare statements survived).
            for init in property_initializers(node) {
                self.visit_function_body(init);
            }
            return Some(Vec::new());
        };
        // The `type`-field signature read is dead (zero fields) → signature
        // undefined; NO docstring/isStatic — the modifiers merge in
        // create_node still decorates expect/actual properties. Visibility IS
        // read: a `private val` is file-local to the resolver (#1731).
        let extra = Extra { visibility: Some(self.visibility_of(node)), ..Extra::default() };
        let row = self.create_node(kind, &name, node, extra);
        // Walk the initializer ATTRIBUTED to the declared symbol (#693, the Go
        // fix, ported): without this the subtree is only fn-ref-scanned, so a
        // lambda / SAM / object initializer (`val cb = Runnable { target() }` —
        // the idiomatic Android callback field) contributed NO call edge at all.
        // The property also OWNS any accessor written on its own line, which the
        // grammar makes a following SIBLING rather than a child; those bodies
        // used to attribute to the enclosing class. The initializers are
        // walked as such: the fn-ref scan skips them, or it would take each
        // function value again for the enclosing file or class.
        let mut walked = Vec::new();
        if let Some(row) = row {
            self.stack.push(Scope { row, kind, name: name.clone() });
            for init in property_initializers(node) {
                self.visit_function_body(init);
                walked.push(init.id());
            }
            for acc in following_accessors(node) {
                self.visit_function_body(acc);
            }
            self.stack.pop();
        }
        Some(walked)
    }

    /// `isFunInterfaceNode` (kotlin.ts): an anonymous `fun` child and a
    /// `user_type` whose first `type_identifier` reads `interface`, as a child
    /// or as a child of an `ERROR` child (every child, anonymous ones too).
    ///
    /// Asked of every `function_declaration` the dispatcher meets, clean trees
    /// included, so it is kept cheap there: a `user_type` whose text holds no
    /// `interface` has no `type_identifier` that reads it (the cursor walk is
    /// skipped), and a function's few children are read by index, without a
    /// cursor (an `ERROR`'s, or a run of comments, which can be long and flat,
    /// through one).
    fn is_fun_interface_node(&self, node: Node<'t>) -> bool {
        // A `type_identifier` that reads `interface` lies inside the node: no
        // `interface` in its stretch of the source, no such type (one look in
        // the file's sorted list of where the word is written).
        let (start, end) = (node.start_byte(), node.end_byte());
        let at = self.interface_at.partition_point(|&p| p < start);
        if self.interface_at.get(at).is_none_or(|&p| p + "interface".len() > end) {
            return false;
        }
        let names_interface = |ut: Node<'t>| -> bool {
            if !self.text(ut).contains("interface") {
                return false;
            }
            let mut cursor = ut.walk();
            let found = ut.named_children(&mut cursor).find(|c| c.kind() == "type_identifier");
            found.is_some_and(|t| self.text(t) == "interface")
        };
        let mut has_fun = false;
        let mut has_interface = false;
        let mut look = |child: Node<'t>| {
            if child.kind() == "fun" && !child.is_named() {
                has_fun = true;
            }
            if child.kind() == "user_type" && names_interface(child) {
                has_interface = true;
            }
            if child.kind() == "ERROR" {
                for gc in child.children(&mut child.walk()) {
                    if gc.kind() == "user_type" && names_interface(gc) {
                        has_interface = true;
                    }
                }
            }
        };
        if node.kind() == "function_declaration" && node.child_count() <= 32 {
            for i in 0..node.child_count() {
                if let Some(child) = node.child(i) {
                    look(child);
                }
            }
        } else {
            for child in node.children(&mut node.walk()) {
                look(child);
            }
        }
        has_fun && has_interface
    }

    /// The hook's `lambda_literal` branch: a lambda whose previous sibling
    /// (`previousSibling`, named or not) is an `ERROR` that holds a `fun
    /// interface` is that interface's body, walked by it: consumed. A tree
    /// without an error holds no `ERROR`, so its lambdas are not asked.
    fn lambda_after_fun_interface(&self, node: Node<'t>) -> bool {
        if !self.tree_has_error {
            return false;
        }
        node.prev_sibling()
            .is_some_and(|prev| prev.kind() == "ERROR" && self.is_fun_interface_node(prev))
    }

    /// The hook's `fun interface` branch for an `ERROR` or a
    /// `function_declaration` (kotlin.ts visitNode): an `ERROR` that starts
    /// with `{` is a class body (resolveBody's) and declines; a node that is no
    /// `fun interface` declines. Otherwise an `interface` node, named by the
    /// first `simple_identifier` of an `ERROR` child (a `function_declaration`:
    /// its own name is the misparsed method's), else by its own first
    /// `simple_identifier`; an empty name declines (`if (!nameText)`). An
    /// `ERROR`'s body is the `lambda_literal` right after it: each statement of
    /// its `statements` is visited with the interface on the stack.
    fn fun_interface(&mut self, node: Node<'t>) -> Option<Vec<usize>> {
        let is_error = node.kind() == "ERROR";
        if is_error && node.child(0).is_some_and(|c| c.kind() == "{") {
            return None;
        }
        if !self.is_fun_interface_node(node) {
            return None;
        }
        let mut name: &'t str = "";
        if !is_error {
            for child in node.children(&mut node.walk()) {
                if child.kind() != "ERROR" {
                    continue;
                }
                let mut cursor = child.walk();
                let first = child.children(&mut cursor).find(|g| g.kind() == "simple_identifier");
                if let Some(gc) = first {
                    name = self.text(gc);
                }
                if !name.is_empty() {
                    break;
                }
            }
        }
        if name.is_empty() {
            let mut cursor = node.walk();
            let first = node.children(&mut cursor).find(|c| c.kind() == "simple_identifier");
            if let Some(c) = first {
                name = self.text(c);
            }
        }
        if name.is_empty() {
            return None;
        }
        let row = self.create_node("interface", name, node, Extra::default())?;
        self.stack.push(Scope { row, kind: "interface", name: name.to_string() });
        if is_error {
            if let Some(next) = node.next_sibling().filter(|n| n.kind() == "lambda_literal") {
                for child in next.named_children(&mut next.walk()) {
                    if child.kind() != "statements" {
                        continue;
                    }
                    for stmt in child.named_children(&mut child.walk()) {
                        self.visit_node(stmt);
                    }
                }
            }
        }
        self.stack.pop();
        Some(Vec::new())
    }

    // --- the dispatcher (visitNode, Kotlin-relevant branches) -----------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        if let Some(walked) = self.try_visit_hook(node) {
            self.scan_fn_ref_subtree(node, 0, &walked.into_iter().collect());
            return;
        }

        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "function_declaration" {
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node);
            }
            skip_children = true;
        } else if kind == "class_declaration" {
            // classifyClassNode: `interface`/`enum` keyword children.
            let mut classified = "class";
            for c in node.children(&mut node.walk()) {
                if c.kind() == "interface" {
                    classified = "interface";
                    break;
                }
                if c.kind() == "enum" {
                    classified = "enum";
                    break;
                }
            }
            match classified {
                "interface" => self.extract_interface(node),
                "enum" => self.extract_enum(node),
                _ => self.extract_class(node),
            }
            skip_children = true;
        } else if kind == "object_declaration" {
            // extraClassNodeTypes → extractClass → kind `class`.
            self.extract_class(node);
            skip_children = true;
        } else if kind == "type_alias" {
            skip_children = self.extract_type_alias(node);
        } else if kind == "property_declaration" {
            // The hook declines a property only when its name is an empty
            // text (a zero-width MISSING simple_identifier). extractField (in
            // a class-like scope) or extractVariable then look for the
            // children they know: this grammar has no `variable_declarator`
            // and no `property_element`, so both fall back to a direct
            // `identifier` child, and mint nothing: a node's children are its
            // productions' symbols, extras and ERROR, and no production of
            // property_declaration holds an `identifier` (only a package's and
            // an import's paths are one). RHS invisible; candidates-only scan.
            self.scan_fn_ref_subtree(node, 0, &HashSet::new());
            skip_children = true;
        } else if kind == "import_header" {
            self.extract_import(node);
        } else if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "infix_expression" {
            self.extract_infix_call(node);
        } else if kind == "object_literal" {
            // `object : Api.Listener { … }` — an anonymous class.
            if self.extract_object_literal(node, false) {
                skip_children = true;
            }
        }
        // companion_object, anonymous_initializer, secondary_constructor,
        // getter/setter siblings, file_annotation, if/when at top level: no
        // branch — recursed (calls attribute to the stack top).

        if !skip_children {
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
        }
    }

    // --- visitFunctionBody ----------------------------------------------------------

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
        } else if kind == "infix_expression" {
            self.extract_infix_call(node);
        }
        // (INSTANTIATION_KINDS has no kotlin members; extractBareCall absent.)

        self.extract_static_member_ref(node);

        // `object : Api.Listener { … }` in a body or an initializer — an
        // anonymous class; its header is this body's code.
        if kind == "object_literal" && self.extract_object_literal(node, true) {
            return;
        }

        if kind == "function_declaration" {
            let name = self.extract_name(node);
            // `nestedName && nestedName !== '<anonymous>'`: an empty name (a
            // zero-width MISSING simple_identifier) is no name, and the
            // function is walked as code of the enclosing scope (the hooks
            // after that test in the reference are JavaScript's only).
            if !name.is_empty() && name != "<anonymous>" {
                // extractFunction diverts receiver-bearing nested fns to
                // extractMethod itself.
                self.extract_function(node);
                return;
            }
        }
        if kind == "class_declaration" {
            let mut classified = "class";
            for c in node.children(&mut node.walk()) {
                if c.kind() == "interface" {
                    classified = "interface";
                    break;
                }
                if c.kind() == "enum" {
                    classified = "enum";
                    break;
                }
            }
            match classified {
                "interface" => self.extract_interface(node),
                "enum" => self.extract_enum(node),
                _ => self.extract_class(node),
            }
            return;
        }
        // object_declaration is NOT dispatched here — a body-local object's
        // `fun`s hit the function branch above and leak out as FUNCTIONS
        // under the enclosing fn; its properties mint nothing (quirk).

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- extractors ------------------------------------------------------------------

    /// A parameter's default value is code the function runs, each time a call
    /// leaves that argument out (#3776): walked as the body is, and also when
    /// there is none (an interface method, an `expect fun`).
    fn visit_parameter_defaults(&mut self, node: Node<'t>) {
        for value in parameter_defaults(node) {
            self.visit_function_body(value);
        }
    }

    fn extract_function(&mut self, node: Node<'t>) {
        stack_guard!();
        // getReceiverType short-circuit (1522) — extension fns at any scope.
        if self.receiver_type_of(node).is_some() {
            self.extract_method(node);
            return;
        }
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            self.visit_parameter_defaults(node);
            if let Some(body) = self.resolve_body(node) {
                self.visit_function_body(body);
            }
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)),
            is_static: Some(false), // kotlin isStatic is always false
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        // extractTypeAnnotations: the generic path's field lookups all miss
        // (zero fields) — kotlin emits ZERO type-annotation refs.
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "function", name });
        self.visit_parameter_defaults(node);
        if let Some(body) = self.resolve_body(node) {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        let receiver = self.receiver_type_of(node);
        let name = self.extract_name(node);
        let qualified_override = receiver.as_ref().map(|r| format!("{r}::{name}"));
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)),
            is_static: Some(false),
            return_type: self.return_type_of(node),
            qualified_override,
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        // Owner-contains fallback (1799): receiver present, not class-like →
        // the FIRST same-file node named like the receiver with kind ∈
        // {struct, class, enum, trait} (interface EXCLUDED; source-order
        // dependent — both quirks preserved). Additive to the normal edge.
        if let Some(recv) = &receiver {
            if !self.inside_class_like() {
                let owner = self
                    .nodes_meta
                    .iter()
                    .position(|m| {
                        m.name == *recv && matches!(m.kind, "struct" | "class" | "enum" | "trait")
                    })
                    .map(|i| i as u32);
                if let Some(owner_row) = owner {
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
        // Type annotations: dead. Decorators: live.
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        self.visit_parameter_defaults(node);
        if let Some(body) = self.resolve_body(node) {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let resolved_body = self.resolve_body(node);
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        // primaryCtor refs: csharp-gated no-op.
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "class", name });
        // Bodied: the header's code (ctor defaults, super-ctor args, a `by`
        // delegate — class_header_code) is walked first, then the class_body
        // children (primary-ctor properties still mint nothing). Bodiless: the
        // class node itself → every header child visited → the same calls
        // attribute to the CLASS.
        if resolved_body.is_some() {
            for code in class_header_code(node) {
                self.visit_node(code);
            }
        }
        let body = resolved_body.unwrap_or(node);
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
            ..Extra::default() // NO visibility
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        let body = self.resolve_body(node).unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = self.resolve_body(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        // The header's code (a ctor default) is the enum's, as a class's is.
        for code in class_header_code(node) {
            self.visit_node(code);
        }
        for child in body.named_children(&mut body.walk()) {
            if child.kind() == "enum_entry" {
                let member = self.extract_enum_members(child);
                self.visit_enum_entry_body(child, member);
            } else {
                self.visit_node(child);
            }
        }
        self.stack.pop();
    }

    fn extract_enum_members(&mut self, node: Node<'t>) -> Option<(u32, String)> {
        // name field → null (zero fields) → the identifier-children scan: one
        // enum_member per direct simple_identifier, positioned AT the
        // identifier. Entry value_arguments are never visited.
        let mut first: Option<(u32, String)> = None;
        let mut found = false;
        for child in node.named_children(&mut node.walk()) {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(child).to_string();
                let row = self.create_node("enum_member", &name, child, Extra::default());
                if first.is_none() {
                    first = row.map(|r| (r, name));
                }
                found = true;
            }
        }
        // The node itself is the name when it has no named child (an
        // `enum_entry` always holds its simple_identifier, a MISSING one too:
        // kept as the reference's text).
        if !found && node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            return self.create_node("enum_member", &name, node, Extra::default()).map(|r| (r, name));
        }
        first
    }

    /// `NewBuffer { override fun pipe() … }`: an entry's own class_body
    /// declares members of its own, scoped under the entry.
    fn visit_enum_entry_body(&mut self, node: Node<'t>, member: Option<(u32, String)>) {
        let Some((row, name)) = member else { return };
        let Some(body) = (0..node.named_child_count()).filter_map(|i| node.named_child(i)).find(|c| c.kind() == "class_body") else { return };
        self.stack.push(Scope { row, kind: "enum_member", name });
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractTypeAlias — plain node; the alias-value ref walk reads the
    /// `value` FIELD → null (zero fields) → NO refs. Returns false →
    /// children re-visited (harmless).
    fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default()
        };
        self.create_node("type_alias", &name, node, extra);
        false
    }

    fn extract_import(&mut self, node: Node<'t>) {
        // Comment-gluing: the header's extent (and thus the signature) can
        // include trailing comment lines — the trimmed FULL text is the
        // signature; the ref stays at the header start.
        // The kotlin hook's `.trim()`: JavaScript's.
        let import_text = util::js_trim(self.text(node)).to_string();
        let identifier = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "identifier");
        let Some(identifier) = identifier else { return };
        let module_name = self.text(identifier).to_string();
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
        self.push_ref_at(parent, &module_name.clone(), edge_kind_index("imports").unwrap(), node);
    }

    /// extractCall — the kotlin paths: navigation member branch (+ the #750
    /// re-encode) and the raw-text else (paren-then-lambda / glued-invoke
    /// garbage preserved).
    /// extractKotlinInfixCall — `Users.id eq id1` / `a to b`: a call of the
    /// middle simple_identifier, `lhs.fn` when the left operand is a plain
    /// name, else the bare name; literal left operands emit nothing.
    fn extract_infix_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() || node.named_child_count() != 3 {
            return;
        }
        let (Some(lhs), Some(func)) = (node.named_child(0), node.named_child(1)) else { return };
        if func.kind() != "simple_identifier" || is_literal_receiver(lhs.kind()) {
            return;
        }
        let caller = self.top_row();
        let name = self.text(func);
        let receiver = if lhs.kind() == "simple_identifier" { self.text(lhs) } else { "" };
        let callee = if !receiver.is_empty() && receiver != "this" && receiver != "super" {
            format!("{receiver}.{name}")
        } else {
            name.to_string()
        };
        self.push_ref_at(caller, &callee, edge_kind_index("calls").unwrap(), node);
    }

    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        let Some(func) = func else { return };
        let mut callee_name = String::new();

        if func.kind() == "navigation_expression" {
            let property = func
                .child_by_field_name("property")
                .or_else(|| func.child_by_field_name("field"))
                .or_else(|| {
                    let c1 = func.named_child(1);
                    match c1 {
                        Some(c) if c.kind() == "navigation_suffix" => (0..c.named_child_count())
                            .filter_map(|i| c.named_child(i))
                            .find(|g| g.kind() == "simple_identifier")
                            .or(Some(c)),
                        other => other,
                    }
                });
            if let Some(property) = property {
                let method_name = self.text(property);
                let receiver = func
                    .child_by_field_name("object")
                    .or_else(|| func.child_by_field_name("operand"))
                    .or_else(|| func.child_by_field_name("argument"))
                    .or_else(|| func.named_child(0));
                if let Some(r) = receiver {
                    if is_literal_receiver(r.kind()) {
                        return; // `"literal".uppercase()` / `5.toString()`
                    }
                }
                let recv_ident = receiver.filter(|r| {
                    matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier")
                });
                if let Some(r) = recv_ident {
                    let receiver_name = self.text(r);
                    if matches!(receiver_name, "self" | "this" | "cls" | "super") {
                        callee_name = method_name.to_string();
                    } else {
                        callee_name = format!("{receiver_name}.{method_name}");
                    }
                } else if receiver.map(|r| r.kind() == "call_expression").unwrap_or(false) {
                    // #750 kotlin re-encode: innerNav = receiver.namedChild(0)
                    // (NOT a function field), ws-stripped, /^[A-Z]/ gate.
                    let inner = receiver.unwrap().named_child(0);
                    let inner_callee =
                        inner.map(|n| strip_js_ws(self.text(n))).unwrap_or_default();
                    let reencode = inner_callee
                        .as_bytes()
                        .first()
                        .map(|b| b.is_ascii_uppercase())
                        .unwrap_or(false);
                    callee_name = if reencode {
                        format!("{inner_callee}().{method_name}")
                    } else {
                        method_name.to_string()
                    };
                } else if let Some(chain) = receiver
                    .filter(|r| r.kind() == "navigation_expression")
                    .and_then(|r| kotlin_receiver_chain(self.text(r)))
                {
                    // Receiver chain `a.b` / `this.a` / `a?.b`: kept for the
                    // resolver to type through the properties' declared types.
                    callee_name = format!("{chain}.{method_name}");
                } else {
                    // this_expression / super_expression / a longer or
                    // non-identifier chain / postfix `!!` / parenthesized →
                    // bare method name.
                    callee_name = method_name.to_string();
                }
            }
        } else {
            // Raw func text: bare `helper`, constructor `WidgetK` (NO
            // instantiates ever), backticked names verbatim, the
            // paren-then-lambda `trailing()` and glued-invoke chains
            // byte-for-byte.
            callee_name = self.text(func).to_string();
        }

        if !callee_name.is_empty() {
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            self.push_ref_at(caller, &callee_name.clone(), edge_kind_index("calls").unwrap(), node);
        }
    }

    /// extractStaticMemberRef — navigation_expression value reads, body
    /// walker only (assignment WRITES parse as directly_assignable_expression
    /// — not a member-access kind — and emit nothing).
    fn extract_static_member_ref(&mut self, node: Node<'t>) {
        if node.kind() != "navigation_expression" {
            return;
        }
        if self.stack.is_empty() {
            return;
        }
        let owner = self.top_row();
        if let Some(parent) = node.parent() {
            if parent.kind() == "call_expression" {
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

    /// extractInheritance — delegation_specifier: user_type ?? its
    /// constructor_invocation's user_type ?? its explicit_delegation's
    /// user_type (`I by impl`) → ONE `extends` ref named by the user_type's
    /// type_identifiers joined with `.` (`Outer.Inner`, type arguments left
    /// out), at the first one (interfaces ride extends too; a function-type
    /// delegation names no class and emits nothing).
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "delegation_specifier" {
                continue;
            }
            let user_type = (0..child.named_child_count())
                .filter_map(|j| child.named_child(j))
                .find(|c| c.kind() == "user_type");
            let ctor_inv = (0..child.named_child_count())
                .filter_map(|j| child.named_child(j))
                .find(|c| c.kind() == "constructor_invocation");
            let delegated = (0..child.named_child_count())
                .filter_map(|j| child.named_child(j))
                .find(|c| c.kind() == "explicit_delegation")
                .and_then(|d| {
                    (0..d.named_child_count())
                        .filter_map(|j| d.named_child(j))
                        .find(|c| c.kind() == "user_type")
                });
            let target = user_type.or(ctor_inv).or(delegated);
            let Some(target) = target else { continue };
            let type_node: Option<Node> = if target.kind() == "user_type" {
                Some(target)
            } else {
                (0..target.named_child_count())
                    .filter_map(|j| target.named_child(j))
                    .find(|c| c.kind() == "user_type")
            };
            let ids: Vec<Node> = match type_node {
                Some(t) => (0..t.named_child_count())
                    .filter_map(|j| t.named_child(j))
                    .filter(|c| c.kind() == "type_identifier")
                    .collect(),
                None => Vec::new(),
            };
            let type_id: Node = ids.first().copied().or(type_node).unwrap_or(target);
            let name = if ids.is_empty() {
                self.text(type_id).to_string()
            } else {
                ids.iter().map(|c| self.text(*c)).collect::<Vec<_>>().join(".")
            };
            self.push_ref_at(class_row, &name, extends_kind, type_id);
        }
    }

    /// extractKotlinObjectLiteral — `object : Api.Listener { … }`: an anonymous
    /// class. Headers (each delegation_specifier) walked first by the CURRENT
    /// walker in the enclosing scope; an `instantiates` ref from the stack top
    /// to the first supertype's last segment; a class `<Short$anon@line>`;
    /// `extends` refs (dotted path) from it, at each path's first
    /// type_identifier; its class_body children through visit_node. False
    /// (nothing done) without a class_body.
    fn extract_object_literal(&mut self, node: Node<'t>, body_walker: bool) -> bool {
        stack_guard!();
        let Some(body) = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "class_body")
        else {
            return false;
        };
        let specs: Vec<Node<'t>> = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .filter(|c| c.kind() == "delegation_specifier")
            .collect();
        // (name, first type_identifier, built by a constructor_invocation)
        let mut supertypes: Vec<(String, Node<'t>, bool)> = Vec::new();
        for spec in &specs {
            let holder = (0..spec.named_child_count())
                .filter_map(|j| spec.named_child(j))
                .find(|c| c.kind() == "constructor_invocation" || c.kind() == "explicit_delegation");
            let from = holder.unwrap_or(*spec);
            let user_type = (0..from.named_child_count())
                .filter_map(|j| from.named_child(j))
                .find(|c| c.kind() == "user_type");
            let ids: Vec<Node<'t>> = match user_type {
                Some(t) => (0..t.named_child_count())
                    .filter_map(|j| t.named_child(j))
                    .filter(|c| c.kind() == "type_identifier")
                    .collect(),
                None => Vec::new(),
            };
            if let Some(first) = ids.first() {
                let name = ids.iter().map(|c| self.text(*c)).collect::<Vec<_>>().join(".");
                let built = holder.map(|h| h.kind() == "constructor_invocation").unwrap_or(false);
                supertypes.push((name, *first, built));
            }
        }
        for spec in &specs {
            if body_walker {
                self.visit_for_calls_and_structure(*spec);
            } else {
                self.visit_node(*spec);
            }
        }
        // The class it builds, else its first supertype: the object's name and,
        // as written, what the code around instantiates.
        let primary = supertypes.iter().find(|s| s.2).or(supertypes.first());
        let short_name = match primary {
            Some((name, _, _)) => match name.rfind('.') {
                Some(dot) => name[dot + 1..].to_string(),
                None => name.clone(),
            },
            None => "Object".to_string(),
        };
        if let Some((written, at, _)) = primary {
            if !self.stack.is_empty() {
                let owner = self.top_row();
                let at = *at;
                let written = written.clone();
                self.push_ref_at(owner, &written, edge_kind_index("instantiates").unwrap(), at);
            }
        }
        let anon_name = format!("<{short_name}$anon@{}>", node.start_position().row + 1);
        let Some(row) = self.create_node("class", &anon_name, node, Extra::default()) else {
            for c in body.named_children(&mut body.walk()) {
                if body_walker {
                    self.visit_for_calls_and_structure(c);
                } else {
                    self.visit_node(c);
                }
            }
            return true;
        };
        let extends_kind = edge_kind_index("extends").unwrap();
        for (name, at, _) in &supertypes {
            let at = *at;
            self.push_ref_at(row, name, extends_kind, at);
        }
        self.stack.push(Scope { row, kind: "class", name: anon_name });
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
        true
    }

    /// extractDecoratorsFor — kotlin annotations inside `modifiers`:
    /// `@Marker` (user_type child) → decorates ref; `@Anno(args)`
    /// (constructor_invocation) → NOTHING. Runs for functions/methods/classes
    /// only (hook properties never call it).
    fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32) {
        for child in decl.named_children(&mut decl.walk()) {
            self.consider_decorator(child, decorated_row);
            if child.kind() == "modifiers" {
                for m in child.named_children(&mut child.walk()) {
                    self.consider_decorator(m, decorated_row);
                }
            }
        }
        // Walked back from the declaration itself. Finding its place first, by counting the
        // parent's children from the start, cost each declaration as much as it has
        // siblings before it: a file of twenty thousand took minutes.
        let mut sibling = decl.prev_named_sibling();
        while let Some(sib) = sibling {
            if !matches!(sib.kind(), "decorator" | "annotation" | "marker_annotation") {
                break;
            }
            self.consider_decorator(sib, decorated_row);
            sibling = sib.prev_named_sibling();
        }
    }

    fn consider_decorator(&mut self, n: Node<'t>, decorated_row: u32) {
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target: Option<Node> = None;
        for child in n.named_children(&mut n.walk()) {
            if child.kind() == "call_expression" {
                target = child.child_by_field_name("function").or_else(|| child.named_child(0));
                if target.is_some() {
                    break;
                }
            }
            if matches!(
                child.kind(),
                "identifier" | "member_expression" | "scoped_identifier" | "navigation_expression"
                    | "user_type" | "type_identifier"
            ) {
                target = Some(child);
                break;
            }
        }
        let Some(target) = target else { return };
        let name = strip_generic_and_qualifier(self.text(target));
        if name.is_empty() {
            return;
        }
        self.push_ref_at(decorated_row, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- function-as-value refs (KOTLIN_SPEC, function-ref.ts:240) ------------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        enum Mode {
            Args,
            Rhs,
        }
        let mode = match node.kind() {
            "value_arguments" => Mode::Args,
            "assignment" => Mode::Rhs, // NO field — RHS = LAST named child
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();

        let mut values: Vec<Node> = Vec::new();
        match mode {
            Mode::Args => {
                for c in node.named_children(&mut node.walk()) {
                    values.push(c);
                }
            }
            Mode::Rhs => {
                let rhs = if node.named_child_count() > 0 {
                    node.named_child(node.named_child_count() - 1)
                } else {
                    None
                };
                if let Some(rhs) = rhs {
                    let lhs = node
                        .child_by_field_name("left")
                        .or_else(|| node.child_by_field_name("lhs"))
                        .or_else(|| node.child_by_field_name("target"))
                        .or_else(|| {
                            if node.named_child_count() >= 2 { node.named_child(0) } else { None }
                        });
                    let lhs_text = lhs.map(|l| self.text(l)).unwrap_or("");
                    let lhs_last = util::lhs_last_name()
                        .captures(lhs_text)
                        .and_then(|c| c.get(1))
                        .map(|m| m.as_str());
                    let rhs_text = util::js_trim(self.text(rhs));
                    if !(lhs_last.is_some() && lhs_last == Some(rhs_text)) {
                        values.push(rhs);
                    }
                }
            }
        }

        for v in values {
            self.normalize_fn_ref_value(v, from, 0);
        }
    }

    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, depth: u32) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            // value_argument layer with NO field resolution (zero fields) —
            // the label-forward skip is DEAD for kotlin; fan out namedChildren.
            "value_argument" => {
                for c in v.named_children(&mut v.walk()) {
                    self.normalize_fn_ref_value(c, from, depth + 1);
                }
            }
            // `::topLevel` / `OtherClass::handle` — receiver = LAST
            // type_identifier child, member = LAST simple_identifier child;
            // `String::class` has no member (anon keyword) → nothing;
            // lowercase receivers dropped by the CASE regex, not node type.
            "callable_reference" => {
                let mut receiver: Option<Node> = None;
                let mut member: Option<Node> = None;
                for child in v.named_children(&mut v.walk()) {
                    if child.kind() == "type_identifier" {
                        receiver = Some(child);
                    }
                    if child.kind() == "simple_identifier" {
                        member = Some(child);
                    }
                }
                let Some(member) = member else { return };
                let m = self.text(member);
                match receiver {
                    None => self.push_fn_ref_cand(from, m, member),
                    Some(recv) => {
                        let recv_text = self.text(recv);
                        if recv_text.as_bytes().first().map(|b| b.is_ascii_uppercase()).unwrap_or(false) {
                            let name = format!("{recv_text}::{m}");
                            self.push_fn_ref_cand(from, &name, member);
                        }
                    }
                }
            }
            // `this::caller` → this.<member> (class-scoped, always flushes).
            "navigation_expression" => {
                if !self.text(v).starts_with("this::") {
                    return;
                }
                // A `::` suffix without a named child (`if (id) return`) does
                // not end the loop: the next such suffix is asked.
                for child in v.named_children(&mut v.walk()) {
                    if child.kind() == "navigation_suffix" && self.text(child).starts_with("::") {
                        let count = child.named_child_count();
                        if let Some(id) = count.checked_sub(1).and_then(|last| child.named_child(last)) {
                            let name = format!("this.{}", self.text(id));
                            self.push_fn_ref_cand(from, &name, id);
                            return;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn push_fn_ref_cand(&mut self, from: u32, name: &str, node: Node) {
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
        });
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
        // Halts at functionTypes (function_declaration) + the fixed list —
        // lambda_literal halts (no captures inside `by lazy { }` under a
        // hook-consumed property).
        if depth > 0
            && matches!(
                node.kind(),
                "function_declaration" | "arrow_function" | "function_expression" | "lambda_literal"
                    | "lambda_expression"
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

    // --- value references --------------------------------------------------------------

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

        // Shadow prune — kotlin cases: property_declaration (its
        // variable_declaration's first simple_identifier; destructuring bumps
        // nothing) AND the shared `assignment` case (the swift-sweep lesson —
        // directly_assignable_expression children bump).
        let mut decl_counts: HashMap<&str, u32> = HashMap::new();
        let mut dstack: Vec<Node> = vec![root];
        let mut dvisited = 0usize;
        while let Some(n) = dstack.pop() {
            if dvisited >= MAX_VALUE_REF_NODES {
                break;
            }
            dvisited += 1;
            if n.kind() == "assignment" {
                let left = n
                    .child_by_field_name("left")
                    .or_else(|| n.child_by_field_name("pattern"))
                    .or_else(|| n.named_child(0));
                if let Some(left) = left {
                    if left.kind() == "identifier" {
                        let nm = self.text(left);
                        if targets.contains_key(nm) {
                            *decl_counts.entry(nm).or_insert(0) += 1;
                        }
                    } else {
                        for c in left.named_children(&mut left.walk()) {
                            if matches!(c.kind(), "identifier" | "simple_identifier") {
                                let nm = self.text(c);
                                if targets.contains_key(nm) {
                                    *decl_counts.entry(nm).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                }
            }
            if n.kind() == "property_declaration" {
                let vd = (0..n.named_child_count())
                    .filter_map(|i| n.named_child(i))
                    .find(|c| c.kind() == "variable_declaration");
                if let Some(vd) = vd {
                    let id = (0..vd.named_child_count())
                        .filter_map(|i| vd.named_child(i))
                        .find(|c| c.kind() == "simple_identifier");
                    if let Some(id) = id {
                        let nm = self.text(id);
                        if targets.contains_key(nm) {
                            *decl_counts.entry(nm).or_insert(0) += 1;
                        }
                    }
                }
                // (the Swift name-field half of the shared case is a null
                // path for kotlin — variable_declaration always present)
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
            // flushValueRefs takes in the scope node's next named sibling when
            // it is a `function_body` or a `block` (walked first: pushed last).
            // A Kotlin scope's body is its own child in any tree without an
            // error (`function_body` is only a function's, an accessor's or an
            // anonymous function's child, and the grammar has no `block`), so
            // tree-sitter is asked only of a tree with one.
            if self.tree_has_error {
                if let Some(sib) = scope.node.next_named_sibling() {
                    if matches!(sib.kind(), "function_body" | "block") {
                        stack.push(sib);
                    }
                }
            }
            let mut visited = 0usize;
            while let Some(n) = stack.pop() {
                if visited >= MAX_VALUE_REF_NODES {
                    break;
                }
                visited += 1;
                // simple_identifier is kotlin's live reader kind —
                // `${TARGET}` interpolations read, `$TARGET`
                // (interpolated_identifier) doesn't.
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

/// The shared decorator-name normalization.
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
    // `name.trim()`: JavaScript's.
    util::js_trim(&name).to_string()
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}
