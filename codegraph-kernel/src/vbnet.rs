//! Visual Basic .NET extraction — a faithful Rust port of
//! `TreeSitterExtractor`'s VB.NET paths (src/extraction/tree-sitter.ts) plus
//! languages/vbnet.ts.
//!
//! Same porting contract as the other walkers: behavior parity with the wasm
//! path, bug-for-bug, verified by scripts/kernel-parity.mjs and the full-index
//! dump-diff gate. The authoritative quirk list is
//! docs/design/vbnet-kernel-port-checklist.md. Positions in UTF-16 code
//! units.
//!
//! preParse (`ensureTrailingNewline`) stays TS-side: the route point hoists
//! it, so the kernel receives the source with its final newline already
//! appended — identical bytes on both arms, and the text a tree with an
//! error is parsed again from.
//!
//! Trees with errors (policy `Ascii`, docs/design/kernel-error-trees.md): an
//! all-ASCII file whose tree has an error is read here from its UTF-16 tree,
//! the reference's own; one with a character outside ASCII still defers. What
//! that took, each the reference's text:
//! - a receiver path whose TEXT is empty (a zero-width MISSING identifier,
//!   which error recovery puts inside empty parentheses: `().X`, `With ()`)
//!   is no receiver: `!receiver` in `extractCall` and `extractVbMemberRead`,
//!   `head ? … : null` in `vbReceiverPath`;
//! - the parse warning of a tree with an error and no symbol
//!   (`tree::no_symbols_warning`; every node but the file node is a symbol,
//!   an import and the namespace node too).
//!
//! What VB.NET never reaches, so this walker has none of it: function-as-
//! value capture (no FN_REF_SPECS entry), value-reference edges (not in
//! VALUE_REF_LANGS), type-annotation refs (not in TYPE_ANNOTATION_LANGUAGES)
//! and decorators (no VB node is one). The only edges are `contains`.
//!
//! The reference reads `node.parent` (vbWithTarget, a member initializer's
//! object creation, the body walker's root). tree-sitter answers that by
//! descending from the root again, so this walker keeps the chain of
//! ancestors of the node it is visiting (`anc`) and reads parents from it.
//! On a tree with an error too: a node the walk reaches through
//! `named_children` has the walk's node as tree-sitter's parent unless it is
//! zero-width, and no node whose parent is read here (a member access, a
//! `With` read, an initializer, an object creation, a `With` statement, a
//! call) was zero-width in any tree searched (docs/design/kernel-error-trees.md).

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_EXPORTED, FLAG_IS_STATIC, NONE, NONE_STR,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use crate::tree::{Node, Parser};

const CLASS_TYPES: [&str; 2] = ["class_declaration", "module_declaration"];
const METHOD_TYPES: [&str; 5] = [
    "method_declaration",
    "constructor_declaration",
    "external_method_declaration",
    "interface_method_declaration",
    "abstract_method_declaration",
];
const PROPERTY_TYPES: [&str; 3] = [
    "property_declaration",
    "interface_property_declaration",
    "abstract_property_declaration",
];
const CALL_TYPES: [&str; 3] = [
    "invocation_expression",
    "array_access_expression",
    "generic_invocation_expression",
];

/// VB_NON_TYPE_RECEIVERS (tree-sitter.ts): namespace roots and built-in type
/// keywords, matched whole and case-insensitively. JS `/i` without `u` folds
/// ASCII letters only, so an ASCII-case-insensitive compare is exact.
const NON_TYPE_RECEIVERS: [&str; 20] = [
    "Global", "System", "Microsoft", "My", "Boolean", "Byte", "Char", "Date", "Decimal", "Double",
    "Integer", "Long", "Object", "SByte", "Short", "Single", "String", "UInteger", "ULong", "UShort",
];

fn is_non_type_receiver(s: &str) -> bool {
    NON_TYPE_RECEIVERS.iter().any(|w| s.eq_ignore_ascii_case(w))
}

/// `/^(?:me|mybase|myclass)$/i` (and the call extractor's lowercased SKIP
/// set, which matches the same three words).
fn is_me_like(s: &str) -> bool {
    s.eq_ignore_ascii_case("me") || s.eq_ignore_ascii_case("mybase") || s.eq_ignore_ascii_case("myclass")
}

/// JS `\s` (WhiteSpace ∪ LineTerminator) — what `trim()` and `\s` mean in the
/// reference. Differs from Rust's `char::is_whitespace` on U+FEFF (JS: yes)
/// and U+0085 / U+180E-class code points (JS: no).
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `/^[A-Za-z_]\w*$/` with JS's ASCII `\w`.
fn is_ascii_ident(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `s.replace(/\(\s*Of\b[^)]*\)/gi, '')` — the reference's generic-argument
/// strip, deliberately NOT nesting: `Base(Of Outer(Of Inner))` → `Base)`.
/// `\b` is JS's ASCII word boundary, `\s` JS whitespace, `[^)]` any other
/// character including a newline.
fn strip_of_generics(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let mut copied = 0;
    while i < b.len() {
        if b[i] == b'(' {
            if let Some(end) = match_of_group(s, i) {
                out.push_str(&s[copied..i]);
                i = end;
                copied = end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[copied..]);
    out
}

/// Match `\(\s*Of\b[^)]*\)` at byte `at` (a `(`); the end byte offset.
fn match_of_group(s: &str, at: usize) -> Option<usize> {
    let rest = &s[at + 1..];
    let mut chars = rest.char_indices().peekable();
    // \s*
    let mut pos = rest.len();
    while let Some(&(i, c)) = chars.peek() {
        if is_js_space(c) {
            chars.next();
        } else {
            pos = i;
            break;
        }
    }
    let tail = &rest[pos..];
    let tb = tail.as_bytes();
    if tb.len() < 2 || !tb[0].eq_ignore_ascii_case(&b'o') || !tb[1].eq_ignore_ascii_case(&b'f') {
        return None;
    }
    // \b after `f`: the next character must not be an ASCII word character.
    if let Some(&n) = tb.get(2) {
        if n.is_ascii_alphanumeric() || n == b'_' {
            return None;
        }
    }
    // [^)]* then `)`.
    let close = tail[2..].find(')')?;
    Some(at + 1 + pos + 2 + close + 1)
}

/// JS `text.replace(/\s+/g, ' ')`.
fn collapse_js_space(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_js_space(c) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `/^\(\s*\)$/`.
fn is_empty_parens(s: &str) -> bool {
    s.len() >= 2
        && s.starts_with('(')
        && s.ends_with(')')
        && s[1..s.len() - 1].chars().all(is_js_space)
}

/// `/^(?:System|Microsoft|My)\./i`.
fn starts_with_dotnet_root(s: &str) -> bool {
    let b = s.as_bytes();
    ["system.", "microsoft.", "my."]
        .iter()
        .any(|p| b.len() >= p.len() && b[..p.len()].eq_ignore_ascii_case(p.as_bytes()))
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
    is_async: Option<bool>,
    is_exported: Option<bool>,
    return_type: Option<String>,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// The ancestors of the node being visited, root first (see module doc).
    anc: Vec<Node<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("vbnet").ok_or("no vbnet grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(vbnet) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "vbnet")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        anc: Vec::new(),
    };

    // File node (TreeSitterExtractor.extract). The source here already
    // carries the trailing newline preParse appends, as the wasm arm's does.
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
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    // extractFilePackage: the FIRST namespace_declaration among the root's
    // named children mints one `namespace` node that stays pushed for the
    // WHOLE walk (imports above it and later namespaces included).
    let root = tree.root_node();
    let mut pkg_pushed = false;
    for child in root.named_children(&mut root.walk()) {
        if child.kind() != "namespace_declaration" {
            continue;
        }
        let pkg = child
            .child_by_field_name("name")
            .map(|n| w.text(n).to_string())
            .filter(|s| !s.is_empty());
        if let Some(pkg) = pkg {
            if let Some(row) = w.create_node("namespace", &pkg, child, Extra::default()) {
                w.stack.push(Scope { row, kind: "namespace", name: pkg });
                pkg_pushed = true;
            }
        }
        break;
    }

    w.visit_node(root);
    if pkg_pushed {
        w.stack.pop();
    }
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (the namespace node and an import too); VB.NET has no
    // re-export imports to discount.
    let errors = if tree.root_node().has_error() && w.tables.node_count <= 1 {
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
    /// isInsideClassLikeNode.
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

    fn push_ref_at(&mut self, from_row: u32, name: &str, kind: &str, node: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: edge_kind_index(kind).unwrap(),
            line: self.line_of(node),
            column: self.col_of(node),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    // --- createNode ------------------------------------------------------------

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        // resolveBody is the node itself, so a method's endLine never moves.
        let end_line = node.end_position().row as u32 + 1;

        let qualified = {
            let mut qn = String::new();
            for s in &self.stack {
                if s.kind != "file" {
                    qn.push_str(&s.name);
                    qn.push_str("::");
                }
            }
            qn.push_str(name);
            qn
        };

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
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
            start_column: column,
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
        Some(row)
    }

    // --- hooks (languages/vbnet.ts) ---------------------------------------------

    /// hasModifier: any child (named or not) of type `member_modifier` whose
    /// text matches the word case-insensitively (JS `/^word$/i`, ASCII folds).
    fn has_modifier(&self, node: Node, word: &str) -> bool {
        node.children(&mut node.walk())
            .any(|c| c.kind() == "member_modifier" && self.text(c).eq_ignore_ascii_case(word))
    }

    /// getVisibility: private, then protected, then friend → internal, else public.
    fn visibility_of(&self, node: Node) -> u8 {
        if self.has_modifier(node, "private") {
            2
        } else if self.has_modifier(node, "protected") {
            3
        } else if self.has_modifier(node, "friend") {
            4
        } else {
            1
        }
    }

    fn is_static(&self, node: Node) -> bool {
        self.has_modifier(node, "shared")
    }

    fn is_async(&self, node: Node) -> bool {
        self.has_modifier(node, "async")
    }

    fn is_const(&self, node: Node) -> bool {
        self.has_modifier(node, "const") || (self.has_modifier(node, "shared") && self.has_modifier(node, "readonly"))
    }

    /// extractVbnetReturnType — the FIRST named `as_clause` child's
    /// `declared_type`, normalized to the bare class name.
    fn return_type_of(&self, node: Node) -> Option<String> {
        let as_clause = node.named_children(&mut node.walk()).find(|c| c.kind() == "as_clause")?;
        let type_node = as_clause.child_by_field_name("declared_type")?;
        if matches!(type_node.kind(), "predefined_type" | "array_type") {
            return None;
        }
        let t = js_trim(self.text(type_node));
        let t = t.trim_end_matches('?'); // nullable `Foo?`
        let t = strip_of_generics(t); // `List(Of Foo)` → `List`
        let last = js_trim(t.rsplit('.').next().unwrap_or(""));
        if last.is_empty() || !is_ascii_ident(last) {
            return None;
        }
        Some(last.to_string())
    }

    /// extractName — the `name` field, else the first identifier-like named
    /// child, else `<anonymous>`.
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

    // --- the dispatcher (visitNode / dispatchNode) -------------------------------

    fn visit_children(&mut self, node: Node<'t>) {
        self.anc.push(node);
        for c in node.named_children(&mut node.walk()) {
            self.visit_node(c);
        }
        self.anc.pop();
    }

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();

        // The vbnet visitNode hook runs before the whole ladder.
        if kind == "event_declaration" || kind == "custom_event_declaration" {
            // Events are `field` nodes (no extra); a Custom Event's
            // AddHandler/RemoveHandler/RaiseEvent code is the event's.
            if let Some(name_node) = node.child_by_field_name("name") {
                let name = self.text(name_node).to_string();
                let row = self.create_node("field", &name, node, Extra::default());
                if let (Some(row), true) = (row, kind == "custom_event_declaration") {
                    self.stack.push(Scope { row, kind: "field", name });
                    self.visit_function_body(node);
                    self.stack.pop();
                }
            }
            return;
        }
        if kind == "constructor_declaration" {
            // `Sub New(...)` has no name field: a method named `New`, no extra.
            if let Some(row) = self.create_node("method", "New", node, Extra::default()) {
                self.stack.push(Scope { row, kind: "method", name: "New".to_string() });
                self.visit_function_body(node);
                self.stack.pop();
            }
            return;
        }

        // (Function-as-value capture and the object-literal owners are inert
        // for VB.NET; functionTypes is empty.)
        if CLASS_TYPES.contains(&kind) {
            self.extract_class(node);
            return;
        }
        if METHOD_TYPES.contains(&kind) {
            self.extract_method(node);
            return;
        }
        if kind == "interface_declaration" {
            self.extract_interface(node);
            return;
        }
        if kind == "structure_declaration" {
            self.extract_struct(node);
            return;
        }
        if kind == "enum_declaration" {
            self.extract_enum(node);
            return;
        }
        if kind == "delegate_declaration" {
            // extractTypeAlias returns false: the children are walked below.
            self.extract_type_alias(node);
        } else if PROPERTY_TYPES.contains(&kind) && self.inside_class_like() {
            // propertyBodies = [node]: the whole declaration is the property's code.
            if let Some((row, name)) = self.extract_property(node) {
                self.stack.push(Scope { row, kind: "property", name });
                self.visit_function_body(node);
                self.stack.pop();
            }
            return;
        } else if kind == "field_declaration" && self.inside_class_like() {
            self.extract_field(node);
            return;
        } else if kind == "declaration_statement" && !self.inside_class_like() {
            self.extract_variable(node);
            return;
        } else if kind == "imports_statement" {
            self.extract_import(node);
        } else if CALL_TYPES.contains(&kind) {
            self.extract_call(node);
        } else if kind == "object_creation_expression" || is_ctor_shaped_array_creation(node) {
            // (findAnonymousClassBody needs class_body/declaration_list — none in VB.)
            self.extract_instantiation(node);
        }

        self.visit_children(node);
    }

    // --- visitFunctionBody ------------------------------------------------------

    /// The body's ancestors are `self.anc` on entry.
    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();

        if CALL_TYPES.contains(&kind) {
            self.extract_call(node);
        } else if kind == "object_creation_expression" || is_ctor_shaped_array_creation(node) {
            self.extract_instantiation(node);
        }

        // extractStaticMemberRef → extractVbMemberRead.
        self.extract_vb_member_read(node);

        if CLASS_TYPES.contains(&kind) {
            self.extract_class(node);
            return;
        }
        if kind == "structure_declaration" {
            self.extract_struct(node);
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

        self.anc.push(node);
        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
        self.anc.pop();
    }

    // --- extractors --------------------------------------------------------------

    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        // resolveBody → the node: every named child is walked.
        self.stack.push(Scope { row, kind: "class", name });
        self.visit_children(node);
        self.stack.pop();
    }

    fn extract_struct(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("struct", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "struct", name });
        self.visit_children(node);
        self.stack.pop();
    }

    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default() // no visibility — extractInterface never asks
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        self.visit_children(node);
        self.stack.pop();
    }

    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        self.anc.push(node);
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "enum_member_declaration" {
                // (A member's own `class_body` — Java/Kotlin — never occurs.)
                self.extract_enum_members(child);
            } else {
                self.visit_node(child);
            }
        }
        self.anc.pop();
        self.stack.pop();
    }

    fn extract_enum_members(&mut self, node: Node<'t>) {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
            return;
        }
        let mut found = false;
        for child in node.named_children(&mut node.walk()) {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(child).to_string();
                self.create_node("enum_member", &name, child, Extra::default());
                found = true;
            }
        }
        if !found && node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
        }
    }

    /// extractMethod — every VB method type. Outside a class-like scope it is
    /// extractFunction (unreachable on a clean tree).
    fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        if !self.inside_class_like() {
            self.extract_function(node);
            return;
        }
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        self.stack.push(Scope { row, kind: "method", name });
        self.visit_function_body(node);
        self.stack.pop();
    }

    fn extract_function(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            self.visit_function_body(node);
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        self.stack.push(Scope { row, kind: "function", name });
        self.visit_function_body(node);
        self.stack.pop();
    }

    /// extractProperty — the caller walks the whole node as the property.
    fn extract_property(&mut self, node: Node<'t>) -> Option<(u32, String)> {
        let docstring = preceding_docstring(node, self.src);
        let visibility = Some(self.visibility_of(node));
        let is_static = Some(self.is_static(node));
        let name_node = node
            .child_by_field_name("name")
            .or_else(|| node.child_by_field_name("property"))
            .or_else(|| node.named_children(&mut node.walk()).find(|c| c.kind() == "identifier"))?;
        let name = self.text(name_node).to_string();
        if name.is_empty() {
            return None;
        }
        // The generic scan: the FIRST named child that is not a modifier,
        // name, accessor list or initializer clause — in VB the first
        // member_modifier, a leading attribute_list, or the as_clause.
        let type_node = node.named_children(&mut node.walk()).find(|c| {
            !matches!(
                c.kind(),
                "modifier" | "modifiers" | "identifier" | "accessor_list" | "accessors"
                    | "equals_value_clause"
            )
        });
        let type_text = type_node.map(|t| {
            let raw = self.text(t);
            // `.replace(/^:\s*/, '')`
            match raw.strip_prefix(':') {
                Some(rest) => rest.trim_start_matches(is_js_space).to_string(),
                None => raw.to_string(),
            }
        });
        let signature = match &type_text {
            Some(t) if !t.is_empty() => format!("{t} {name}"),
            _ => name.clone(),
        };
        let row = self.create_node(
            "property",
            &name,
            node,
            Extra { docstring, signature: Some(signature), visibility, is_static, ..Extra::default() },
        )?;
        Some((row, name))
    }

    /// extractField — VB declarators are direct children; each declarator is
    /// a `field` node (never `constant`: the kind gate is java/csharp-only),
    /// and the whole declarator is walked with its field on the stack.
    fn extract_field(&mut self, node: Node<'t>) {
        let docstring = preceding_docstring(node, self.src);
        let visibility = Some(self.visibility_of(node));
        let is_static = Some(self.is_static(node));

        let mut declarators: Vec<Node<'t>> = node
            .named_children(&mut node.walk())
            .filter(|c| c.kind() == "variable_declarator")
            .collect();
        let var_decl = node.named_children(&mut node.walk()).find(|c| c.kind() == "variable_declaration");
        let mut in_var_decl = false;
        if declarators.is_empty() {
            if let Some(vd) = var_decl {
                declarators = vd
                    .named_children(&mut vd.walk())
                    .filter(|c| c.kind() == "variable_declarator")
                    .collect();
                in_var_decl = true;
            }
        }
        // (The PHP property_element branch never matches a VB node.)

        if !declarators.is_empty() {
            let type_search = var_decl.unwrap_or(node);
            let type_node = type_search.named_children(&mut type_search.walk()).find(|c| {
                !matches!(
                    c.kind(),
                    "modifiers" | "modifier" | "variable_declarator" | "variable_declaration"
                        | "marker_annotation" | "annotation"
                )
            });
            let type_text = type_node.map(|t| self.text(t).to_string());
            for decl in declarators {
                let name_node = decl
                    .child_by_field_name("name")
                    .or_else(|| decl.named_children(&mut decl.walk()).find(|c| c.kind() == "identifier"));
                let Some(name_node) = name_node else { continue };
                let name = self.text(name_node).to_string();
                let signature = match &type_text {
                    Some(t) if !t.is_empty() => format!("{t} {name}"),
                    _ => name.clone(),
                };
                let row = self.create_node(
                    "field",
                    &name,
                    decl,
                    Extra {
                        docstring: docstring.clone(),
                        signature: Some(signature),
                        visibility,
                        is_static,
                        ..Extra::default()
                    },
                );
                if let Some(row) = row {
                    // The whole declarator (`= initializer`, `As New T(…)`)
                    // is the field's code; its ancestors run through `node`.
                    self.stack.push(Scope { row, kind: "field", name });
                    self.anc.push(node);
                    if let (true, Some(vd)) = (in_var_decl, var_decl) {
                        self.anc.push(vd);
                    }
                    self.visit_function_body(decl);
                    if in_var_decl {
                        self.anc.pop();
                    }
                    self.anc.pop();
                    self.stack.pop();
                }
            }
        } else {
            let name_node = node
                .child_by_field_name("name")
                .or_else(|| node.named_children(&mut node.walk()).find(|c| c.kind() == "identifier"));
            if let Some(name_node) = name_node {
                let name = self.text(name_node).to_string();
                self.create_node(
                    "field",
                    &name,
                    node,
                    Extra { docstring, visibility, is_static, ..Extra::default() },
                );
            }
        }
    }

    /// extractVariable's generic fallback — a `Dim` written outside any
    /// class-like scope (a top-level statement): one `variable` node per
    /// declarator, isExported false, the initializer NOT walked.
    fn extract_variable(&mut self, node: Node<'t>) {
        let kind: &'static str = if self.is_const(node) { "constant" } else { "variable" };
        let docstring = preceding_docstring(node, self.src);
        for child in node.named_children(&mut node.walk()) {
            let name = match child.kind() {
                "identifier" => self.text(child).to_string(),
                "variable_declarator" => self.extract_name(child),
                _ => continue,
            };
            if name.is_empty() || name == "<anonymous>" {
                continue;
            }
            self.create_node(
                kind,
                &name,
                child,
                Extra { docstring: docstring.clone(), is_exported: Some(false), ..Extra::default() },
            );
        }
    }

    /// extractTypeAlias — `Delegate Sub/Function`: a `type_alias` node with its
    /// docstring; the caller walks the children (it returns false).
    fn extract_type_alias(&mut self, node: Node<'t>) {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return;
        }
        let docstring = preceding_docstring(node, self.src);
        self.create_node("type_alias", &name, node, Extra { docstring, ..Extra::default() });
    }

    /// extractImport via vbnetExtractor.extractImport: moduleName = the LAST
    /// qualified/simple/global name or identifier named child.
    fn extract_import(&mut self, node: Node<'t>) {
        let import_text = js_trim(self.text(node)).to_string();
        let children: Vec<Node> = node.named_children(&mut node.walk()).collect();
        let name_node = children.iter().rev().find(|c| {
            matches!(c.kind(), "qualified_name" | "simple_name" | "global_qualified_name" | "identifier")
        });
        let Some(name_node) = name_node else { return }; // hook declined → nothing
        let module_name = self.text(*name_node).to_string();
        self.create_node("import", &module_name, node, Extra { signature: Some(import_text), ..Extra::default() });
        if !module_name.is_empty() {
            let parent = self.top_row();
            self.push_ref_at(parent, &module_name, "imports", node);
        }
    }

    /// extractCall — the vbnet branch: invocations, array accesses (VB's
    /// parentheses are calls or indexes alike) and generic invocations.
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        let Some(func) = node.child_by_field_name("function").or_else(|| node.child_by_field_name("array")) else {
            return;
        };
        let callee: String = match func.kind() {
            "member_access_expression" => {
                let member_name = func.child_by_field_name("member").map(|m| self.text(m)).unwrap_or("");
                if member_name.is_empty() {
                    return;
                }
                match func.child_by_field_name("object") {
                    Some(r) if r.kind() == "identifier" && !is_me_like(self.text(r)) => {
                        format!("{}.{}", self.text(r), member_name)
                    }
                    _ => member_name.to_string(),
                }
            }
            "identifier" => self.text(func).to_string(),
            "with_member_access_expression" => {
                let member = func.named_child(0);
                let mut chain = self.anc.clone();
                chain.push(node);
                // `!receiver`: an empty path (a zero-width MISSING identifier
                // as the `With` expression) is none.
                let receiver = self
                    .vb_with_target(func, &chain)
                    .and_then(|(target, target_chain)| {
                        self.vb_receiver_path(target, 0, &target_chain, &mut Vec::new())
                    })
                    .filter(|r| !r.is_empty());
                let (Some(member), Some(receiver)) = (member, receiver) else { return };
                if member.kind() != "identifier" {
                    return;
                }
                if is_non_type_receiver(receiver.split('.').next().unwrap_or("")) {
                    return;
                }
                let member_name = self.text(member);
                if is_me_like(&receiver) {
                    member_name.to_string()
                } else {
                    format!("{receiver}.{member_name}")
                }
            }
            _ => return, // parenthesized / chained receivers: no static name
        };
        if !callee.is_empty() {
            self.push_ref_at(caller, &callee, "calls", node);
        }
    }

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
        let mut name = self.text(ctor);
        if let Some(lt) = name.find('<') {
            if lt > 0 {
                name = &name[..lt];
            }
        }
        // VB.NET spells generics with parentheses: cut at the first `(`.
        if let Some(paren) = name.find('(') {
            if paren > 0 {
                name = &name[..paren];
            }
        }
        let last_dot = name
            .rfind('.')
            .map(|i| i as isize)
            .unwrap_or(-1)
            .max(name.rfind("::").map(|i| i as isize).unwrap_or(-1));
        if last_dot >= 0 {
            name = &name[(last_dot as usize + 1)..];
            if name.starts_with(':') || name.starts_with('.') {
                name = &name[1..];
            }
        }
        let class_name = js_trim(name);
        if !class_name.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, class_name, "instantiates", node);
        }
    }

    /// extractVbMemberRead (body walker only). `self.anc` holds the node's
    /// ancestors, so its last entry is the parent the reference reads.
    fn extract_vb_member_read(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let owner = self.top_row();
        let kind = node.kind();
        let (member, receiver) = match kind {
            "member_access_expression" => {
                let member = node.child_by_field_name("member");
                let receiver = match node.child_by_field_name("object") {
                    Some(object) if !is_vb_split_new(object) => {
                        let mut extra = vec![node];
                        self.vb_receiver_path(object, 0, &self.anc, &mut extra)
                    }
                    _ => None,
                };
                (member, receiver)
            }
            "with_member_access_expression" => {
                let member = node.named_child(0);
                let receiver = self.vb_with_target(node, &self.anc).and_then(|(target, target_chain)| {
                    self.vb_receiver_path(target, 0, &target_chain, &mut Vec::new())
                });
                (member, receiver)
            }
            "member_initializer" => {
                let member = node.child_by_field_name("name");
                let n = self.anc.len();
                let receiver = if n >= 2 && self.anc[n - 2].kind() == "object_creation_expression" {
                    let creation = self.anc[n - 2];
                    let base: Vec<Node<'t>> = self.anc[..n - 2].to_vec();
                    self.vb_receiver_path(creation, 0, &base, &mut Vec::new())
                } else {
                    None
                };
                (member, receiver)
            }
            _ => return,
        };
        // `!receiver`: an empty path (a zero-width MISSING identifier as the
        // object or the `With` expression) is none.
        let (Some(receiver), Some(member)) = (receiver.filter(|r| !r.is_empty()), member) else { return };
        if member.kind() != "identifier" || is_non_type_receiver(receiver.split('.').next().unwrap_or("")) {
            return;
        }
        // `x.Method()`: the access is a call's callee — the call extractor's.
        if kind != "member_initializer" {
            if let Some(parent) = self.anc.last() {
                if CALL_TYPES.contains(&parent.kind()) {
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
        }
        let name = format!("{}.{}", receiver, self.text(member));
        self.push_ref_at(owner, &name, "references", node);
    }

    /// vbReceiverPath — `node`'s ancestors are `base` followed by `extra`
    /// (the member accesses and parentheses descended through so far).
    fn vb_receiver_path(
        &self,
        node: Node<'t>,
        depth: u32,
        base: &[Node<'t>],
        extra: &mut Vec<Node<'t>>,
    ) -> Option<String> {
        stack_guard!();
        if depth > 6 {
            return None;
        }
        match node.kind() {
            "identifier" => Some(self.text(node).to_string()),
            "me_expression" => Some("Me".to_string()),
            "myclass_expression" => Some("MyClass".to_string()),
            "mybase_expression" => Some("MyBase".to_string()),
            "parenthesized_expression" => {
                let inner = node.named_child(0)?;
                extra.push(node);
                let r = self.vb_receiver_path(inner, depth + 1, base, extra);
                extra.pop();
                r
            }
            "member_access_expression" => {
                let member = node.child_by_field_name("member")?;
                if member.kind() != "identifier" {
                    return None;
                }
                let object = node.child_by_field_name("object");
                if let Some(o) = object {
                    if is_vb_split_new(o) {
                        return None;
                    }
                }
                let object = object?;
                extra.push(node);
                let head = self.vb_receiver_path(object, depth + 1, base, extra);
                extra.pop();
                // `head ? … : null`: an empty head (a zero-width MISSING
                // identifier) is none.
                head.filter(|h| !h.is_empty()).map(|h| format!("{}.{}", h, self.text(member)))
            }
            "with_member_access_expression" => {
                let member = node.named_child(0)?;
                if member.kind() != "identifier" {
                    return None;
                }
                let mut chain: Vec<Node<'t>> = base.to_vec();
                chain.extend_from_slice(extra);
                let (target, target_chain) = self.vb_with_target(node, &chain)?;
                let head = self.vb_receiver_path(target, depth + 1, &target_chain, &mut Vec::new())?;
                if head.is_empty() {
                    return None; // `head ? … : null`
                }
                Some(format!("{}.{}", head, self.text(member)))
            }
            "cast_expression" | "object_creation_expression" => {
                let mut type_node = node.child_by_field_name("type");
                // `New T()` parses as an array type whose rank is the
                // constructor's empty parentheses.
                if node.kind() == "object_creation_expression" {
                    if let Some(t) = type_node {
                        if t.kind() == "array_type" {
                            let rank = t
                                .named_children(&mut t.walk())
                                .find(|c| c.kind() == "array_rank_specifier");
                            type_node = match rank {
                                Some(r) if is_empty_parens(self.text(r)) => t.child_by_field_name("element_type"),
                                _ => None,
                            };
                        }
                    }
                }
                let t = type_node?;
                if matches!(t.kind(), "predefined_type" | "array_type") {
                    return None;
                }
                let written = collapse_js_space(self.text(t));
                if starts_with_dotnet_root(&written) {
                    None
                } else {
                    Some(format!("{{{written}}}"))
                }
            }
            _ => None,
        }
    }

    /// vbWithTarget — what a `.Member` is read through. `chain` is the node's
    /// ancestors, root first; the target comes back with ITS ancestors.
    fn vb_with_target(&self, node: Node<'t>, chain: &[Node<'t>]) -> Option<(Node<'t>, Vec<Node<'t>>)> {
        let mut child = node;
        for i in (0..chain.len()).rev() {
            let p = chain[i];
            match p.kind() {
                "with_statement" => {
                    let expression = p.child_by_field_name("expression");
                    if let Some(e) = expression {
                        if e.start_byte() == child.start_byte() && e.end_byte() == child.end_byte() {
                            child = p;
                            continue;
                        }
                    }
                    return expression.map(|e| (e, chain[..=i].to_vec()));
                }
                "object_initializer" => {
                    if i >= 1 && chain[i - 1].kind() == "object_creation_expression" {
                        return Some((chain[i - 1], chain[..i - 1].to_vec()));
                    }
                    return None;
                }
                "anonymous_object_creation_expression" => return None,
                _ => {}
            }
            child = p;
        }
        None
    }

    /// extractInheritance — the vbnet branch: `Inherits` / `Implements`
    /// statements among the declaration's children.
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        for child in node.named_children(&mut node.walk()) {
            let kind = match child.kind() {
                "inherits_statement" => "extends",
                "implements_statement" => "implements",
                _ => continue,
            };
            for r in child.named_children(&mut child.walk()) {
                if !matches!(r.kind(), "simple_name" | "qualified_name" | "generic_name" | "global_qualified_name") {
                    continue;
                }
                let stripped = strip_of_generics(self.text(r));
                let tail = match stripped.rfind('.') {
                    Some(i) => &stripped[i + 1..],
                    None => &stripped[..],
                };
                let name = js_trim(tail);
                if name.is_empty() {
                    continue;
                }
                let name = name.to_string();
                self.push_ref_at(class_row, &name, kind, r);
            }
        }
    }
}

/// isVbnetConstructorShapedArrayCreation — `New Widget(5)` (no initializer,
/// a non-predefined, non-array type) is a construction.
fn is_ctor_shaped_array_creation(node: Node) -> bool {
    if node.kind() != "array_creation_expression" {
        return false;
    }
    let Some(t) = node.child_by_field_name("type") else { return false };
    if matches!(t.kind(), "predefined_type" | "array_type") {
        return false;
    }
    !node.named_children(&mut node.walk()).any(|c| c.kind() == "array_initializer")
}

/// isVbSplitNew — `New System` of `New System.Drawing.Size(…)`: an object
/// creation with no arguments, no initializer and a non-array type.
fn is_vb_split_new(node: Node) -> bool {
    node.kind() == "object_creation_expression"
        && node.child_by_field_name("arguments").is_none()
        && node.child_by_field_name("initializer").is_none()
        && node.child_by_field_name("type").map(|t| t.kind() != "array_type").unwrap_or(true)
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn of_generic_strip_is_non_nesting() {
        assert_eq!(strip_of_generics("Base(Of Outer(Of Inner))"), "Base)");
        assert_eq!(strip_of_generics("List(Of T)"), "List");
        assert_eq!(strip_of_generics("Dictionary( of K, V)"), "Dictionary");
        assert_eq!(strip_of_generics("Foo(Offset)"), "Foo(Offset)");
        assert_eq!(strip_of_generics("Foo(Of"), "Foo(Of");
        assert_eq!(strip_of_generics("A(Of B).C(Of D)"), "A.C");
        assert_eq!(strip_of_generics("X(Of\r\n Y)"), "X");
    }

    #[test]
    fn js_space_helpers() {
        assert_eq!(js_trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{0085}a"), "\u{0085}a");
        assert_eq!(collapse_js_space("Ns .  Foo\r\n(Of T)"), "Ns . Foo (Of T)");
        assert!(is_empty_parens("( )"));
        assert!(is_empty_parens("()"));
        assert!(!is_empty_parens("(5)"));
        assert!(starts_with_dotnet_root("SYSTEM.Drawing.Point"));
        assert!(!starts_with_dotnet_root("Systems.X"));
        assert!(is_non_type_receiver("ushort"));
        assert!(!is_non_type_receiver("Widget"));
    }
}
