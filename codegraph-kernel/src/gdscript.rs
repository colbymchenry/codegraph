//! GDScript extraction — a faithful Rust port of the GDScript paths of
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus
//! languages/gdscript.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug,
//! nodes, edges and references in the reference's emission order.
//!
//! What runs for GDScript in the reference, and so here:
//!
//! - the declaration walk (`dispatchNode`): the `visitNode` hook first, which
//!   claims `source` (the script's own class, named by `class_name` or the
//!   file), `class_definition`, `class_name_statement`, `extends_statement`,
//!   `signal_statement` / `variable_statement` / `const_statement`,
//!   `enum_definition` and the three expressions (`get_node`, `call`,
//!   `attribute`, whose children it walks again through this walk). Of the
//!   generic ladder only `function_definition` is live (`functionTypes` and
//!   `methodTypes`): a method inside a class-like scope, a function
//!   elsewhere. Every other node's named children are walked. Every other
//!   ladder row tests an empty list, an absent hook or a kind this grammar
//!   lacks.
//! - the body walk (`visitFunctionBody`): `visitBodyNode` (the same three
//!   expressions) first, then a named `function_definition` is a function of
//!   its own (`extractFunction`) and a `class_definition` a class of its own
//!   (the generic `extractClass`, whose members go back to the declaration
//!   walk); every other node's named children are walked. The grammar lets a
//!   body hold any statement a script holds, so both are reachable on a clean
//!   tree.
//! - docstrings from the comments before a declaration, stepping over
//!   `annotation` siblings (`docstringStepOverTypes`); `decorates` references
//!   from `annotation` siblings before a function or a body class
//!   (`extractDecoratorsFor`, nearest first); `isStatic` from a
//!   `static_keyword` child; the signature `(params) -> ret`.
//!
//! Dead for GDScript by language gate, and so absent: value references
//! (`VALUE_REF_LANGS`), function-as-value capture (no `FN_REF_SPECS` entry),
//! static member reads, type annotations, CommonJS requires, instantiation
//! kinds, preParse, a package, a file docstring.
//!
//! Positions in UTF-16 code units. A tree with an error is read here too
//! (policy `All` in `tree::policy_for`: tree-sitter-gdscript's scanner asks
//! the platform nothing, so the UTF-16 tree `tree::parse` hands back is the
//! reference's own). Every child the walks read has the reference's
//! fallback (an empty name is no node, `extractName`'s identifier fallback,
//! a missing field is absent), an `ERROR` node is walked as any node no hook
//! claims, and the reference's parse warning is added when no symbol
//! survived (docs/design/kernel-error-trees.md, GDScript's section).
//!
//! One structural difference, behavior-neutral: the reference's receiver
//! lookup (`receiverName`) climbs `.parent`, which native tree-sitter answers
//! by descending from the root; the walker keeps the ancestors of the node it
//! visits itself (`path`), pushed on every descent.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow, RefRow,
    Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::preceding_docstring_stepping_over;
use crate::ids;
use crate::textutil::{self as util, js_trim};
use crate::tree::{Node, Parser};

/// `docstringStepOverTypes` (gdscript.ts).
const DOCSTRING_STEP_OVER: &[&str] = &["annotation"];

/// `MAX_CHAIN_LINKS` (gdscript.ts): a chain longer than this, in links after
/// its head, is left without a receiver.
const MAX_CHAIN_LINKS: usize = 3;

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

/// The extras a node is created with (`createNode`'s `extra`). Absent fields
/// are the reference's `undefined`.
#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    decorators: Option<&'static str>,
    return_type: Option<String>,
    is_exported: Option<bool>,
    is_static: Option<bool>,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    /// The reference's `nodeStack`: the file node first.
    stack: Vec<Scope>,
    /// Tree ancestors of the node being visited, root first (see module doc).
    path: Vec<Node<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("gdscript").ok_or("no gdscript grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(gdscript) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "gdscript")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        path: Vec::new(),
    };

    // File node (TreeSitterExtractor.extract) — no getBodyDocstring, so
    // isExported:false is its only extra.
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

    w.visit(tree.root_node());
    w.stack.pop();

    // A tree with an error that gave no symbol carries the reference's parse
    // warning. Every node but the file node is a symbol; the script's class
    // is one, so this needs a path that names it with nothing (`/`).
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

// --- text helpers (gdscript.ts) --------------------------------------------

/// `stringValue`'s pattern `/^[&^]?(["'])([^\r\n\\]*?)\1$/` on a literal
/// node's text: an optional `&` or `^`, a quote, then anything but a line
/// break or a backslash up to the same quote at the very end. The lazy body
/// still has to reach the end, so it may hold the quote itself.
fn literal_body(text: &str) -> Option<&str> {
    let s = text.strip_prefix(['&', '^']).unwrap_or(text);
    let b = s.as_bytes();
    if b.len() < 2 {
        return None;
    }
    let q = b[0];
    if (q != b'"' && q != b'\'') || b[b.len() - 1] != q {
        return None;
    }
    let body = &s[1..s.len() - 1];
    if body.contains(['\r', '\n', '\\']) {
        return None;
    }
    Some(body)
}

/// A JavaScript regex `.`'s exclusions: the line terminators.
fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `text.replace(/^(["'])(.*?)\1/, '$2')`: a leading quoted run (to the first
/// same quote, no line terminator inside) loses its quotes.
fn unquote_leading(text: &str) -> String {
    let Some(q) = text.chars().next().filter(|c| *c == '"' || *c == '\'') else {
        return text.to_string();
    };
    for (i, c) in text[1..].char_indices() {
        if c == q {
            return format!("{}{}", &text[1..1 + i], &text[2 + i..]);
        }
        if is_line_terminator(c) {
            break;
        }
    }
    text.to_string()
}

/// `/^Array\[(.+)\]$/.exec(type)?.[1]`.
fn array_item_type(text: &str) -> Option<&str> {
    let inner = text.strip_prefix("Array[")?.strip_suffix(']')?;
    if inner.is_empty() || inner.contains(is_line_terminator) {
        return None;
    }
    Some(inner)
}

/// `/\bCONNECT_/.test(text)`.
fn has_connect_flag(text: &str) -> bool {
    let b = text.as_bytes();
    let is_word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    text.match_indices("CONNECT_").any(|(i, _)| i == 0 || !is_word(b[i - 1]))
}

/// `text.split(/\r?\n/)[0]`.
fn first_line(text: &str) -> &str {
    match text.find('\n') {
        Some(i) => {
            let line = &text[..i];
            line.strip_suffix('\r').unwrap_or(line)
        }
        None => text,
    }
}

/// `path.posix.basename(p, path.posix.extname(p))`.
fn script_name(file_path: &str) -> &str {
    // Trailing slashes are not part of the last segment.
    let trimmed = file_path.trim_end_matches('/');
    let base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    // extname: from the last `.` of the base, unless that `.` starts it (`..` has none).
    let ext_at = match base.rfind('.') {
        Some(i) if i > 0 && base != ".." => i,
        _ => return base,
    };
    // basename(p, ext) keeps a base that is the extension alone (excluded above).
    &base[..ext_at]
}

fn named_children(node: Node) -> Vec<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// `argumentsOf`: the `arguments` field's named children (comments included).
fn arguments_of(call: Node) -> Vec<Node> {
    call.child_by_field_name("arguments").map(named_children).unwrap_or_default()
}

fn is_class_like(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member")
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
    fn top(&self) -> &Scope {
        self.stack.last().expect("the file node is always on the stack")
    }

    /// `stringValue`: a complete literal only. A StringName `&"x"` reads
    /// wherever a string does; a NodePath `^"x"` only where a node path is read.
    fn string_value(&self, node: Option<Node>) -> Option<&'t str> {
        self.literal_value(node, false)
    }

    /// `stringValue(node, ctx, nodePath)`.
    fn literal_value(&self, node: Option<Node>, node_path: bool) -> Option<&'t str> {
        let node = node?;
        let readable = match node.kind() {
            "string" | "string_name" => true,
            "node_path" => node_path,
            _ => false,
        };
        if !readable {
            return None;
        }
        literal_body(self.text(node))
    }

    // --- emission ------------------------------------------------------------

    fn push_ref(&mut self, from: u32, name: &str, kind: u8, at: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from,
            kind,
            line: self.line_of(at),
            column: self.col_of(at),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    /// `addRef`: from the stack top, a non-empty name only.
    fn add_ref(&mut self, at: Node, name: &str, kind: &str) {
        if name.is_empty() {
            return;
        }
        let code = if kind == "function_ref" { FUNCTION_REF_CODE } else { edge_kind_index(kind).unwrap() };
        let from = self.top().row;
        self.push_ref(from, name, code, at);
    }

    /// `createNode` (tree-sitter.ts): the id, the qualified name from the
    /// stack, the contains edge from the stack top. No resolveBody hook, so a
    /// node ends where its syntax node does.
    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let mut qualified = String::new();
        for s in &self.stack {
            if s.kind != "file" {
                qualified.push_str(&s.name);
                qualified.push_str("::");
            }
        }
        qualified.push_str(name);

        let mut flags = BoolFlags::default();
        if let Some(e) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, e);
        }
        if let Some(s) = extra.is_static {
            flags.set(FLAG_IS_STATIC, s);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let docstring = self.arena.put_opt(extra.docstring.as_deref());
        let signature = self.arena.put_opt(extra.signature.as_deref());
        let decorators = self.arena.put_opt(extra.decorators);
        let return_type = self.arena.put_opt(extra.return_type.as_deref());
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags,
            start_line,
            end_line: node.end_position().row as u32 + 1,
            start_column: column,
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring,
            signature,
            decorators,
            type_parameters: NONE_STR,
            return_type,
            extra_json: NONE_STR,
        });
        let parent = self.top().row;
        self.tables.push_edge(&EdgeRow {
            source_idx: parent,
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

    fn push_scope(&mut self, row: u32, kind: &'static str, name: &str) {
        self.stack.push(Scope { row, kind, name: name.to_string() });
    }

    // --- the declaration walk (dispatchNode) ----------------------------------

    /// `visitNode` for a node whose ancestors are `self.path`.
    fn visit(&mut self, node: Node<'t>) {
        stack_guard!();
        if self.hook(node) {
            return;
        }
        if node.kind() == "function_definition" {
            if is_class_like(self.top().kind) {
                self.extract_function_like(node, "method");
            } else {
                self.extract_function_like(node, "function");
            }
            return;
        }
        self.visit_children(node);
    }

    /// Each named child of `node` through the declaration walk.
    fn visit_children(&mut self, node: Node<'t>) {
        stack_guard!();
        let children = named_children(node);
        self.path.push(node);
        for child in children {
            self.visit(child);
        }
        self.path.pop();
    }

    /// `ctx.visitNode(child)` for a child of `parent`.
    fn visit_child_of(&mut self, parent: Node<'t>, child: Node<'t>) {
        self.path.push(parent);
        self.visit(child);
        self.path.pop();
    }

    /// The `visitNode` hook (gdscript.ts). True when claimed.
    fn hook(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "source" => {
                self.hook_source(node);
                true
            }
            "class_definition" => {
                self.hook_class(node);
                true
            }
            "class_name_statement" => {
                // Godot 3 permits `class_name Player extends Node`.
                self.visit_children(node);
                true
            }
            "extends_statement" => {
                if let Some(base) = self.base_name(node) {
                    self.add_ref(node, &base, "extends");
                }
                true
            }
            "signal_statement" | "variable_statement" | "const_statement" => {
                self.hook_member(node);
                true
            }
            "enum_definition" => {
                self.hook_enum(node);
                true
            }
            _ => {
                if self.expression(node) {
                    self.visit_children(node);
                    true
                } else {
                    false
                }
            }
        }
    }

    /// A .gd file IS a class; `class_name` only registers its global name.
    fn hook_source(&mut self, node: Node<'t>) {
        let children = named_children(node);
        let declaration = children.iter().copied().find(|c| c.kind() == "class_name_statement");
        let name = declaration.and_then(|d| d.child_by_field_name("name"));
        let extends_clause = children
            .iter()
            .copied()
            .find(|c| c.kind() == "extends_statement")
            .or_else(|| declaration.and_then(|d| named_children(d).into_iter().find(|c| c.kind() == "extends_statement")));
        let class_name = match name {
            Some(n) => self.text(n),
            None => script_name(self.file_path),
        };
        let extra = Extra {
            is_exported: Some(name.is_some()),
            signature: extends_clause.map(|e| self.text(e).to_string()),
            ..Extra::default()
        };
        let cls = self.create_node("class", class_name, node, extra);
        if let Some(row) = cls {
            self.push_scope(row, "class", class_name);
        }
        self.visit_children(node);
        if cls.is_some() {
            self.stack.pop();
        }
    }

    fn hook_class(&mut self, node: Node<'t>) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let body = node.child_by_field_name("body");
        let base = node.child_by_field_name("extends");
        let name = self.text(name);
        let extra = Extra { signature: base.map(|b| self.text(b).to_string()), ..Extra::default() };
        let cls = self.create_node("class", name, node, extra);
        if let Some(row) = cls {
            self.push_scope(row, "class", name);
        }
        if let Some(base) = base {
            self.visit_child_of(node, base);
        }
        if let Some(body) = body {
            self.path.push(node);
            self.visit_children(body);
            self.path.pop();
        }
        if cls.is_some() {
            self.stack.pop();
        }
    }

    /// `baseName`: the literal path, or the type with a leading quoted path unquoted.
    fn base_name(&self, node: Node) -> Option<String> {
        let children = named_children(node);
        if let Some(literal) = children.iter().copied().find(|c| c.kind() == "string") {
            return self.string_value(Some(literal)).map(str::to_string);
        }
        children.iter().copied().find(|c| c.kind() == "type").map(|t| unquote_leading(self.text(t)))
    }

    /// `loadedPath`: the literal path of a `preload` / `load` call. Some("")
    /// for an empty literal, which the reference keeps apart from null.
    fn loaded_path(&self, node: Option<Node>) -> Option<&'t str> {
        let node = node?;
        if node.kind() != "call" {
            return None;
        }
        let callee = node.named_child(0)?;
        if callee.kind() != "identifier" {
            return None;
        }
        let name = self.text(callee);
        if name == "preload" || name == "load" {
            self.string_value(arguments_of(node).first().copied())
        } else {
            None
        }
    }

    /// `castType`: the type an `as` cast names: `o as T`, `(o as T)`, `o as Types.Inner`.
    fn cast_type(&self, node: Option<Node>) -> Option<&'t str> {
        let mut node = node?;
        while node.kind() == "parenthesized_expression" {
            node = node.named_child(0)?;
        }
        if node.kind() != "binary_operator" || node.child_by_field_name("op").map(|o| o.kind()) != Some("as") {
            return None;
        }
        let t = node.child_by_field_name("right")?;
        let named = t.kind() == "identifier"
            || (t.kind() == "attribute" && named_children(t).iter().all(|c| c.kind() == "identifier"));
        named.then(|| self.text(t))
    }

    /// `chainType`: the receiver a chain's links before `end` make, as the
    /// resolver walks it: the head's type, then `.field` for a member read and
    /// `.method()` for a call's result. None when a link is anything else.
    /// `at` is the chain's `attribute`, `anc` its ancestors, root first.
    fn chain_type(&self, children: &[Node<'t>], end: usize, at: Node, anc: &[Node<'t>]) -> Option<String> {
        stack_guard!();
        if end - 1 > MAX_CHAIN_LINKS {
            return None;
        }
        let mut ty = self.expression_type(children.first().copied(), at, anc)?;
        // The reference's loop runs while the type is truthy: an empty head stops it.
        for &link in &children[1..end] {
            if ty.is_empty() {
                break;
            }
            let method = if link.kind() == "attribute_call" { link.named_child(0) } else { None };
            if link.kind() == "identifier" {
                ty.push('.');
                ty.push_str(self.text(link));
            } else if method.is_some_and(|m| m.kind() == "identifier" && self.text(m) == "new") {
                // `.new()` makes an instance of the class it is called on, not a method's result.
                continue;
            } else if let Some(m) = method.filter(|m| m.kind() == "identifier") {
                ty.push('.');
                ty.push_str(self.text(m));
                ty.push_str("()");
            } else {
                return None;
            }
        }
        Some(ty)
    }

    /// `expressionType`: what a receiver expression is: a binding, a cast, a
    /// call on self, or a chain of those.
    fn expression_type(&self, node: Option<Node<'t>>, at: Node, anc: &[Node<'t>]) -> Option<String> {
        stack_guard!();
        let node = node?;
        match node.kind() {
            "identifier" => self.receiver_name(node, at, anc),
            "call" => {
                let callee = node.named_child(0).filter(|c| c.kind() == "identifier")?;
                let name = self.text(callee);
                if matches!(name, "preload" | "load" | "super") {
                    None
                } else {
                    Some(format!("self.{name}()"))
                }
            }
            "attribute" => {
                let children = named_children(node);
                if children.last().is_some_and(|c| c.kind() == "attribute_call") {
                    self.chain_type(&children, children.len(), at, anc)
                } else {
                    None
                }
            }
            _ => self.cast_type(Some(node)).map(str::to_string),
        }
    }

    /// `bindingType`: a static binding's type, or the script a preload/load
    /// names. A `:=` binding takes a cast's type, and a local (`local`) also a
    /// call's result. `anc` are `node`'s ancestors, root first; only a local
    /// reads them.
    fn binding_type(&self, node: Node<'t>, local: bool, anc: &[Node<'t>]) -> Option<String> {
        stack_guard!();
        let t = node.child_by_field_name("type");
        if let Some(t) = t {
            if t.kind() == "type" {
                return Some(self.text(t).to_string());
            }
        }
        let value = node.child_by_field_name("value");
        if let Some(loaded) = self.loaded_path(value) {
            if !loaded.is_empty() {
                return Some(loaded.to_string());
            }
        }
        let value = value?;
        if value.kind() == "attribute" {
            // `X.new()` on any path of identifiers: the binding is an instance of the path.
            let children = named_children(value);
            let method = children
                .last()
                .filter(|c| c.kind() == "attribute_call")
                .and_then(|c| c.named_child(0));
            let path = &children[..children.len().saturating_sub(1)];
            if !path.is_empty() && path.iter().all(|c| c.kind() == "identifier") {
                if let Some(m) = method {
                    if self.text(m) == "new" {
                        let names: Vec<&str> = path.iter().map(|&c| self.text(c)).collect();
                        return Some(names.join("."));
                    }
                }
            }
        }
        if t.map(|t| t.kind()) != Some("inferred_type") {
            return None;
        }
        let cast = self.cast_type(Some(value));
        if cast.is_some_and(|c| !c.is_empty()) || !local || !matches!(value.kind(), "call" | "attribute") {
            return cast.map(str::to_string);
        }
        // The binding's own statement: it is not in view of its value.
        self.expression_type(Some(value), node, anc)
    }

    /// `signal_statement` / `variable_statement` / `const_statement`.
    fn hook_member(&mut self, node: Node<'t>) {
        let kind = node.kind();
        let name = node.child_by_field_name("name");
        let accessors = node.child_by_field_name("setget");
        let value = node.child_by_field_name("value");
        // `const Foo = preload("foo.gd")`: the script is the binding's type.
        // `loadedPath(value) ?? bindingType(node)`: an empty literal stops the `??`.
        let script = if kind == "signal_statement" {
            None
        } else {
            match self.loaded_path(value) {
                Some(p) => Some(p.to_string()),
                None => self.binding_type(node, false, &self.path),
            }
        };
        let member = match name {
            Some(n) => {
                let member_kind = if accessors.is_some() {
                    "property"
                } else if kind == "const_statement" {
                    "constant"
                } else {
                    "field"
                };
                let extra = Extra {
                    signature: Some(first_line(self.text(node)).to_string()),
                    decorators: (kind == "signal_statement").then_some("signal"),
                    return_type: script.filter(|s| !s.is_empty()),
                    ..Extra::default()
                };
                let name = self.text(n);
                self.create_node(member_kind, name, node, extra).map(|row| (row, member_kind, name))
            }
            None => None,
        };
        // Initializer calls belong to the enclosing class (walkInitializer).
        if let Some(value) = value {
            self.path.push(node);
            self.body_walk(value);
            self.path.pop();
        }
        if let (Some(accessors), Some((row, member_kind, member_name))) = (accessors, member) {
            self.push_scope(row, member_kind, member_name);
            // `var hp: int: set = _set_hp`: the accessor is a named method.
            for part in named_children(accessors) {
                if part.kind() == "setter" || part.kind() == "getter" {
                    let text = self.text(part);
                    self.add_ref(part, text, "function_ref");
                }
            }
            self.path.push(node);
            self.body_walk(accessors);
            self.path.pop();
            self.stack.pop();
        }
    }

    fn hook_enum(&mut self, node: Node<'t>) {
        let en = match node.child_by_field_name("name") {
            Some(n) => {
                let name = self.text(n);
                self.create_node("enum", name, node, Extra::default()).map(|row| (row, name))
            }
            None => None,
        };
        if let Some((row, name)) = en {
            self.push_scope(row, "enum", name);
        }
        if let Some(body) = node.child_by_field_name("body") {
            for member in named_children(body) {
                if let Some(id) = member.child_by_field_name("left") {
                    let extra = Extra { signature: Some(self.text(member).to_string()), ..Extra::default() };
                    let name = self.text(id);
                    self.create_node("enum_member", name, member, extra);
                }
            }
        }
        if en.is_some() {
            self.stack.pop();
        }
    }

    // --- extractFunction / extractMethod ---------------------------------------

    /// `extractName` (tree-sitter.ts) as it runs for GDScript: the `name`
    /// field's text, else the first identifier-like child, else `<anonymous>`.
    fn extract_name(&self, node: Node) -> &'t str {
        if let Some(n) = node.child_by_field_name("name") {
            return self.text(n);
        }
        named_children(node)
            .into_iter()
            .find(|c| matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant"))
            .map_or("<anonymous>", |c| self.text(c))
    }

    /// `getSignature` (gdscript.ts): `(params)` and ` -> ret`; absent without params.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let result = node.child_by_field_name("return_type");
        let mut s = self.text(params).to_string();
        if let Some(r) = result {
            s.push_str(" -> ");
            s.push_str(self.text(r));
        }
        Some(s)
    }

    /// `extractMethod` inside a class-like scope, `extractFunction` elsewhere:
    /// the same extras for a `function_definition` (no visibility, isAsync,
    /// isExported or isAbstract hook), the kind apart. `getReturnType`: the
    /// `return_type` field's text, absent for `void`.
    fn extract_function_like(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let name = self.extract_name(node);
        let body = node.child_by_field_name("body");
        if kind == "function" && name == "<anonymous>" {
            if let Some(body) = body {
                self.path.push(node);
                self.body_walk(body);
                self.path.pop();
            }
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring_stepping_over(node, self.src, DOCSTRING_STEP_OVER),
            signature: self.signature_of(node),
            is_static: Some(named_children(node).iter().any(|c| c.kind() == "static_keyword")),
            return_type: node
                .child_by_field_name("return_type")
                .map(|r| self.text(r))
                .filter(|r| *r != "void")
                .map(str::to_string),
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, name, node, extra) else { return };
        self.extract_decorators_for(node, row);
        self.push_scope(row, kind, name);
        if let Some(body) = body {
            self.path.push(node);
            self.body_walk(body);
            self.path.pop();
        }
        self.stack.pop();
    }

    /// The generic `extractClass`, reached from a body: a class with its
    /// docstring and decorators, its members through the declaration walk.
    /// `extractInheritance` reads nothing from a GDScript class.
    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring_stepping_over(node, self.src, DOCSTRING_STEP_OVER),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", name, node, extra) else { return };
        self.extract_decorators_for(node, row);
        self.push_scope(row, "class", name);
        match node.child_by_field_name("body") {
            Some(body) => {
                self.path.push(node);
                self.visit_children(body);
                self.path.pop();
            }
            None => self.visit_children(node),
        }
        self.stack.pop();
    }

    /// `extractDecoratorsFor`: decorator-shaped direct children, then the
    /// annotation siblings before the declaration, nearest first, up to the
    /// first other sibling.
    fn extract_decorators_for(&mut self, node: Node<'t>, decorated: u32) {
        for child in named_children(node) {
            self.consider_decorator(child, decorated);
            if child.kind() == "modifiers" {
                for m in named_children(child) {
                    self.consider_decorator(m, decorated);
                }
            }
        }
        let mut sibling = node.prev_named_sibling();
        while let Some(s) = sibling {
            if !matches!(s.kind(), "decorator" | "annotation" | "marker_annotation") {
                break;
            }
            self.consider_decorator(s, decorated);
            sibling = s.prev_named_sibling();
        }
    }

    /// `consider` of extractDecoratorsFor (no `modifier_invocation` in this grammar).
    fn consider_decorator(&mut self, n: Node<'t>, decorated: u32) {
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target = None;
        for child in named_children(n) {
            if child.kind() == "call_expression" {
                if let Some(f) = child.child_by_field_name("function").or_else(|| child.named_child(0)) {
                    target = Some(f);
                    break;
                }
            }
            if matches!(
                child.kind(),
                "identifier" | "member_expression" | "scoped_identifier" | "navigation_expression" | "user_type" | "type_identifier"
            ) {
                target = Some(child);
                break;
            }
        }
        let Some(target) = target else { return };
        let mut name: &str = self.text(target);
        if let Some(lt) = name.find('<') {
            if lt > 0 {
                name = &name[..lt];
            }
        }
        let last_dot = match (name.rfind('.'), name.rfind("::")) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        if let Some(d) = last_dot {
            name = &name[d + 1..];
            if name.starts_with(':') || name.starts_with('.') {
                name = &name[1..];
            }
        }
        let name = js_trim(name);
        if name.is_empty() {
            return;
        }
        let name = name.to_string();
        self.push_ref(decorated, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- the body walk (visitFunctionBody) --------------------------------------

    /// `visitForCallsAndStructure` for a node whose ancestors are `self.path`.
    fn body_walk(&mut self, node: Node<'t>) {
        stack_guard!();
        self.expression(node);
        match node.kind() {
            "function_definition" => {
                // A NAMED nested function is its own node.
                let name = self.extract_name(node);
                if !name.is_empty() && name != "<anonymous>" {
                    self.extract_function_like(node, "function");
                    return;
                }
            }
            "class_definition" => {
                self.extract_class(node);
                return;
            }
            _ => {}
        }
        let children = named_children(node);
        self.path.push(node);
        for child in children {
            self.body_walk(child);
        }
        self.path.pop();
    }

    // --- expression (gdscript.ts), shared by both walks -------------------------

    /// True when `node` is one of the three expression forms; the caller walks children.
    fn expression(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "get_node" => {
                let t = self.text(node);
                let t = t.strip_prefix('$').unwrap_or(t);
                let path: String = t.chars().filter(|c| *c != '"' && *c != '\'').collect();
                self.add_node_path_ref(node, &path);
                true
            }
            "call" => {
                self.expression_call(node);
                true
            }
            "attribute" => {
                self.expression_attribute(node);
                true
            }
            _ => false,
        }
    }

    /// `addNodePathRef`: `$::Panel::Label` for `$Panel/Label`.
    fn add_node_path_ref(&mut self, at: Node, node_path: &str) {
        let cleaned: String = js_trim(node_path).chars().filter(|c| *c != '%').collect();
        let segments: Vec<&str> = cleaned.split('/').filter(|s| !s.is_empty() && *s != "." && *s != "..").collect();
        if !segments.is_empty() {
            let name = format!("$::{}", segments.join("::"));
            self.add_ref(at, &name, "references");
        }
    }

    fn expression_call(&mut self, node: Node<'t>) {
        let Some(callee) = node.named_child(0) else { return };
        if callee.kind() != "identifier" {
            return;
        }
        let name = self.text(callee);
        let args = arguments_of(node);
        match name {
            "preload" | "load" => {
                if let Some(file) = self.loaded_path(Some(node)).filter(|f| !f.is_empty()) {
                    let extra = Extra { signature: Some(self.text(node).to_string()), ..Extra::default() };
                    self.create_node("import", file, node, extra);
                    self.add_ref(node, file, "imports");
                    // A second reference from the file itself.
                    if self.stack.len() > 1 {
                        let file_row = self.stack[0].row;
                        self.push_ref(file_row, file, edge_kind_index("imports").unwrap(), node);
                    }
                }
            }
            "get_node" | "get_node_or_null" | "has_node" => {
                if let Some(p) = self.literal_value(args.first().copied(), true).filter(|p| !p.is_empty()) {
                    self.add_node_path_ref(node, p);
                }
            }
            "emit_signal" | "connect" => {
                if let Some(signal) = self.string_value(args.first().copied()).filter(|s| !s.is_empty()) {
                    self.add_signal_use(node, signal, name);
                }
                if name == "connect" {
                    self.add_connect_handlers(node, &args);
                }
            }
            "super" => {
                let top = self.top();
                if top.kind == "method" {
                    let r = format!("super.{}", top.name);
                    self.add_ref(node, &r, "calls");
                }
            }
            _ => self.add_ref(node, name, "calls"),
        }
    }

    fn expression_attribute(&mut self, node: Node<'t>) {
        let children = named_children(node);
        for i in 1..children.len() {
            let call = children[i];
            if call.kind() != "attribute_call" {
                continue;
            }
            let Some(method) = call.named_child(0) else { continue };
            if method.kind() != "identifier" {
                continue;
            }
            let name = self.text(method);
            let receiver = children[0];
            let owner = self.receiver_name(receiver, node, &self.path).filter(|o| !o.is_empty());
            // An unknown receiver or a long chain hides which signal this is, but not its handler.
            let Some(owner) = owner.filter(|_| i <= 2) else {
                if name == "connect" {
                    let args = arguments_of(call);
                    self.add_connect_handlers(call, &args);
                } else if name != "emit" {
                    let receiver = self.chain_type(&children, i, node, &self.path);
                    self.add_chain_call(call, name, receiver.as_deref());
                }
                continue;
            };
            let args = arguments_of(call);
            // A method held as a callable: `_changed.call_deferred()`.
            if i == 1 && (name == "call" || name == "call_deferred") && self.string_value(args.first().copied()).is_none() {
                let r = self.text(receiver);
                self.add_ref(call, r, "calls");
                continue;
            }
            // Godot 4's named RPC callable executes that method on remote peers.
            if name == "rpc" || name == "rpc_id" {
                let callable = if i == 1 {
                    self.text(receiver).to_string()
                } else {
                    format!("{owner}.{}", self.text(children[1]))
                };
                self.add_ref(call, &callable, "calls");
                continue;
            }
            let signal_argument = self.string_value(args.first().copied());
            match signal_argument.filter(|s| i == 1 && (name == "emit_signal" || name == "connect") && !s.is_empty()) {
                Some(sig) => {
                    let signal = if owner == "self" { sig.to_string() } else { format!("{owner}.{sig}") };
                    self.add_signal_use(call, &signal, name);
                    if name == "connect" {
                        self.add_connect_handlers(call, &args);
                    }
                }
                None if name == "emit" || name == "connect" => {
                    // Three arguments are `Object.connect`: the receiver isn't a signal.
                    if name == "emit" || args.len() < 3 {
                        let signal = if i == 1 { owner.clone() } else { format!("{owner}.{}", self.text(children[1])) };
                        self.add_signal_use(call, &signal, name);
                    }
                    if name == "connect" {
                        self.add_connect_handlers(call, &args);
                    }
                }
                None if i == 1 => self.add_chain_call(call, name, Some(&owner)),
                None => {
                    let receiver = self.chain_type(&children, i, node, &self.path);
                    self.add_chain_call(call, name, receiver.as_deref());
                }
            }
        }
    }

    /// `addChainCall`: a call of `name` on what `receiver` is; `new` makes one
    /// of that class. Nothing for an unknown (or empty) receiver.
    fn add_chain_call(&mut self, call: Node, name: &str, receiver: Option<&str>) {
        let Some(receiver) = receiver.filter(|r| !r.is_empty()) else { return };
        if name == "new" {
            self.add_ref(call, receiver, "instantiates");
        } else {
            let r = format!("{receiver}.{name}");
            self.add_ref(call, &r, "calls");
        }
    }

    /// `addSignalUse`: `<signal>.emit` or `<signal>.connect`.
    fn add_signal_use(&mut self, site: Node, signal: &str, method: &str) {
        let r = format!("{signal}.{}", if method == "connect" { "connect" } else { "emit" });
        self.add_ref(site, &r, "references");
    }

    /// `addConnectHandlers`.
    fn add_connect_handlers(&mut self, site: Node, args: &[Node<'t>]) {
        if self.string_value(args.first().copied()).is_some() || args.len() >= 3 {
            self.add_handler_ref(site, args, 1);
            return;
        }
        self.add_handler_ref(site, args, 0);
        if let Some(&second) = args.get(1) {
            if second.kind() != "integer" && !has_connect_flag(self.text(second)) {
                self.add_handler_ref(site, args, 1);
            }
        }
    }

    /// `addHandlerRef`: Godot 3 names the handler in two arguments, `self, "m"`.
    fn add_handler_ref(&mut self, site: Node, args: &[Node<'t>], at: usize) {
        let target = args.get(at).copied();
        let godot3 = target.is_some_and(|t| t.kind() == "identifier" && self.text(t) == "self");
        let method = if godot3 {
            self.string_value(args.get(at + 1).copied()).map(str::to_string)
        } else {
            self.callable_method(target)
        };
        if let Some(m) = method.filter(|m| !m.is_empty()) {
            self.add_ref(site, &m, "function_ref");
        }
    }

    /// `callableMethod`: `m`, `self.m`, either with `.bind(...)`, or `Callable(self, "m")`.
    fn callable_method(&self, node: Option<Node>) -> Option<String> {
        let node = node?;
        match node.kind() {
            "identifier" => return Some(self.text(node).to_string()),
            "attribute" => {
                let parts = named_children(node);
                let is_self = parts.first().is_some_and(|p| self.text(*p) == "self");
                if parts.len() == 2 && is_self && parts[1].kind() == "identifier" {
                    return Some(format!("self.{}", self.text(parts[1])));
                }
                if let Some(last) = parts.last() {
                    let binds = last.kind() == "attribute_call"
                        && last.named_child(0).is_some_and(|m| self.text(m) == "bind");
                    if binds {
                        if parts.len() == 2 && parts[0].kind() == "identifier" {
                            return Some(self.text(parts[0]).to_string());
                        }
                        if parts.len() == 3 && is_self && parts[1].kind() == "identifier" {
                            return Some(format!("self.{}", self.text(parts[1])));
                        }
                    }
                }
            }
            "call" if node.named_child(0).is_some_and(|c| self.text(c) == "Callable") => {
                let args = arguments_of(node);
                if args.first().is_some_and(|a| self.text(*a) == "self") {
                    return self.string_value(args.get(1).copied()).map(str::to_string);
                }
            }
            _ => {}
        }
        None
    }

    /// `receiverName`: keep receiver evidence rather than reducing every
    /// object call to a bare name. `anc` are `at`'s ancestors, root first.
    fn receiver_name(&self, receiver: Node, at: Node, anc: &[Node<'t>]) -> Option<String> {
        stack_guard!();
        if receiver.kind() != "identifier" {
            return None;
        }
        let name = self.text(receiver);
        if name == "self" || name == "super" {
            return Some(name.to_string());
        }
        let named = |node: Node, field: &str| node.child_by_field_name(field).is_some_and(|c| self.text(c) == name);
        let mut past_class = false;
        for k in (0..anc.len()).rev() {
            let scope = anc[k];
            let kind = scope.kind();
            if kind == "for_statement" && named(scope, "left") {
                if let Some(explicit) = scope.child_by_field_name("type") {
                    return Some(self.text(explicit).to_string());
                }
                if let Some(collection) = scope.child_by_field_name("right") {
                    if collection.kind() == "identifier" {
                        let item = self.receiver_name(collection, scope, &anc[..k]);
                        return item.and_then(|t| array_item_type(&t).map(str::to_string));
                    }
                }
                return None;
            }
            if kind == "function_definition" || kind == "lambda" {
                if let Some(params) = scope.child_by_field_name("parameters") {
                    for param in named_children(params) {
                        let id = if param.kind() == "identifier" {
                            Some(param)
                        } else {
                            named_children(param).into_iter().find(|c| c.kind() == "identifier")
                        };
                        if id.is_some_and(|id| self.text(id) == name) {
                            return self.binding_type(param, false, &anc[..=k]);
                        }
                    }
                }
            }
            if kind == "body" || kind == "class_body" || kind == "source" {
                for child in named_children(scope).into_iter().rev() {
                    if kind == "body" && child.start_byte() >= at.start_byte() {
                        continue;
                    }
                    let in_view = child.kind() == "const_statement" || (child.kind() == "variable_statement" && !past_class);
                    if in_view && named(child, "name") {
                        return self.binding_type(child, kind == "body", &anc[..=k]);
                    }
                }
            }
            if kind == "class_definition" {
                past_class = true;
            }
        }
        Some(name.to_string()) // a globally registered class, or an unresolved dynamic receiver
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_as_the_pattern_reads_them() {
        assert_eq!(literal_body("\"a\""), Some("a"));
        assert_eq!(literal_body("&'b'"), Some("b"));
        assert_eq!(literal_body("\"\""), Some(""));
        assert_eq!(literal_body("\"a\"b\""), Some("a\"b"));
        assert_eq!(literal_body("\"\"\"t\"\"\""), Some("\"\"t\"\""));
        assert_eq!(literal_body("\"a\\n\""), None);
        assert_eq!(literal_body("\"a\nb\""), None);
        assert_eq!(literal_body("\"a'"), None);
        assert_eq!(literal_body("\""), None);
        assert_eq!(literal_body("&\""), None);
        assert_eq!(literal_body("^\"Panel/Label\""), Some("Panel/Label"));
        assert_eq!(literal_body("^'x'"), Some("x"));
        assert_eq!(literal_body("&^\"x\""), None);
    }

    #[test]
    fn small_patterns() {
        assert_eq!(unquote_leading("\"res://a.gd\".Inner"), "res://a.gd.Inner");
        assert_eq!(unquote_leading("Node2D"), "Node2D");
        assert_eq!(unquote_leading("\"a\nb\".C"), "\"a\nb\".C");
        assert_eq!(array_item_type("Array[Foo]"), Some("Foo"));
        assert_eq!(array_item_type("Array[]"), None);
        assert_eq!(array_item_type("Array[A[B]]"), Some("A[B]"));
        assert!(has_connect_flag("CONNECT_ONE_SHOT"));
        assert!(has_connect_flag("Object.CONNECT_DEFERRED"));
        assert!(!has_connect_flag("XCONNECT_A"));
        assert_eq!(first_line("a\r\nb"), "a");
        assert_eq!(first_line("a\rb"), "a\rb");
        assert_eq!(script_name("dir/player.gd"), "player");
        assert_eq!(script_name("dir/.gd"), ".gd");
        assert_eq!(script_name("dir/a.b.gd"), "a.b");
        assert_eq!(script_name("noext"), "noext");
        assert_eq!(script_name("dir/"), "dir");
        assert_eq!(script_name("a/b.gd/"), "b");
        assert_eq!(script_name("a/..gd"), ".");
        assert_eq!(script_name("a/b."), "b");
        assert_eq!(script_name("a/.."), "..");
        assert_eq!(script_name("/"), "");
        assert_eq!(script_name(""), "");
    }
}
