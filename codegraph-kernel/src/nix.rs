//! Nix extraction — a faithful Rust port of the Nix paths of
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus languages/nix.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/nix-kernel-port-checklist.md.
//! nix.ts sets EVERY type list empty (callTypes included), so the whole shared
//! extraction machine (the dispatch ladder, extractCall, docstrings,
//! decorators, visitFunctionBody, value-refs, fn-refs, static-member reads,
//! type annotations) never runs — the walker is a file node + the visitNode
//! hook + pre-order recursion over named children.
//! Load-bearing oddities preserved on purpose: attrpath text verbatim as the
//! name (dotted paths, quoted keys, `${…}` keys — and calls inside such an
//! interpolation never visited), formals and their defaults never visited, a
//! comment inside an `inherit` list minted as a variable named by the comment,
//! a comment after a curried `x:` swallowing the `:` strip (`(x: # c)`), one
//! `calls` ref per curried apply chain at its OUTERMOST apply, callPackage's
//! `calls` ref before its file import, and isExported from the attrset /
//! binding / let-body / formals ancestry walk (let_attrset not counted).
//! Positions in UTF-16 code units.
//!
//! A file whose tree has an error is read here too (policy `All` in
//! `tree::policy_for`: tree-sitter-nix's scanner asks the platform nothing, so
//! the UTF-16 tree `tree::parse` hands back is the reference's own). The hook
//! already asks every question of a text the way the reference does (an empty
//! name, callee or initializer is absent; `trim` and `\s` are JavaScript's),
//! every child it reads has the reference's fallback, and an `ERROR` node is
//! walked as any node the hook does not claim. What a tree with an error
//! added is the reference's parse warning when no symbol survived
//! (docs/design/kernel-error-trees.md, Nix's section).
//!
//! One structural difference, behavior-neutral: nix.ts reads `.parent` (the
//! isReturnedAttrsetMember walk to the root, the apply branch's parent). A
//! native `Node::parent()` re-descends from the root scanning each ancestor's
//! children — quadratic over a wide binding set (nixpkgs' all-packages.nix) —
//! so the walker keeps the tree-ancestor path itself (`path`), pushed on every
//! descent including the hook's level-skipping ones.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use crate::tree::{Node, Parser};

/// JS `String.prototype.trim` whitespace: WhiteSpace (TAB, VT, FF, SP, NBSP,
/// ZWNBSP/BOM, every Zs) + LineTerminator (LF, CR, LS, PS). Not Rust's
/// `char::is_whitespace`, which adds U+0085 and lacks U+FEFF.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// isStaticProjectPath (nix.ts:31-36): `./` or `../` prefix and none of
/// `\s { } ( ) [ ] ; " ' < > $` (JS `\s`).
fn is_static_project_path(value: &str) -> bool {
    (value.starts_with("./") || value.starts_with("../"))
        && !value.chars().any(|c| {
            is_js_space(c) || matches!(c, '{' | '}' | '(' | ')' | '[' | ']' | ';' | '"' | '\'' | '<' | '>' | '$')
        })
}

/// isCallPackageName (nix.ts:131-138).
fn is_call_package_name(name: &str) -> bool {
    name == "callPackage"
        || name == "callPackages"
        || name.ends_with(".callPackage")
        || name.ends_with(".callPackages")
}

/// formatFunctionSignature (nix.ts:114-121).
fn format_function_signature(params: &[&str]) -> String {
    match params.len() {
        0 => "()".to_string(),
        1 => {
            let p = params[0];
            if p.starts_with('(') || p.contains('{') || p.contains('@') {
                p.to_string()
            } else {
                format!("({p})")
            }
        }
        _ => params.join(" : "),
    }
}

/// unwrapVariableExpression (nix.ts:5-8).
fn unwrap_variable_expression(node: Node) -> Node {
    if node.kind() != "variable_expression" {
        return node;
    }
    node.named_child(0).unwrap_or(node)
}

/// The last named child (`namedChild(namedChildCount - 1)`).
fn last_named_child(node: Node) -> Option<Node> {
    let n = node.named_child_count();
    if n == 0 {
        None
    } else {
        node.named_child(n - 1)
    }
}

/// `childForFieldName('function') || namedChild(0)`.
fn function_or_first(node: Node) -> Option<Node> {
    node.child_by_field_name("function").or_else(|| node.named_child(0))
}

struct Scope {
    row: u32,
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
    /// Tree ancestors of the node being visited, root first (see module doc).
    path: Vec<Node<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("nix").ok_or("no nix grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(nix) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "nix")?;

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

    // File node (tree-sitter.ts:1193-1209) — `getBodyDocstring` is absent for
    // nix, so isExported:false is its only extra.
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

    // extractFilePackage returns null (no packageTypes); both end-of-file
    // flushes are no-ops for nix (no fnRefSpec, VALUE_REF_LANGS gate), and
    // commonJsRequireRefs is js/ts-only.
    w.visit(tree.root_node());
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (an import too); Nix has no re-export imports to discount.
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

    // --- createNode (tree-sitter.ts:2235) ---------------------------------
    // Nix extras are only what the hook passes: `signature` (functions,
    // binding variables, imports) and `isExported` (functions and variables).
    // No docstring, visibility, isStatic/isAsync, returnType, decorators —
    // ever. The endLine body-extension is dead (no resolveBody hook).

    fn create_node(
        &mut self,
        kind: &'static str,
        name: &str,
        node: Node<'t>,
        signature: Option<&str>,
        is_exported: Option<bool>,
    ) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        // buildQualifiedName (tree-sitter.ts:2394): non-file stack names
        // joined `::` (no namespace prefix or object-path owner for nix).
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
        if let Some(e) = is_exported {
            flags.set(FLAG_IS_EXPORTED, e);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let sig_ref = match signature {
            Some(s) => self.arena.put(s),
            None => NONE_STR,
        };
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
            docstring: NONE_STR,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });

        // Containment edge from the stack top (always non-empty — file node).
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

    // --- the visitNode walk (tree-sitter.ts:1749-1767, 2222-2229) ----------
    // Hook first (consumed → return; scanFnRefSubtree is a no-op for nix);
    // every ladder row is dead for nix, so the only tail is plain recursion
    // over namedChildren in order (comments included).

    fn visit(&mut self, node: Node<'t>) {
        stack_guard!();
        if self.hook(node) {
            return;
        }
        self.visit_named_children(node);
    }

    /// Visit each named child of `node` with `node` on the ancestor path.
    fn visit_named_children(&mut self, node: Node<'t>) {
        stack_guard!();
        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        self.path.push(node);
        loop {
            let child = cursor.node();
            if child.is_named() {
                self.visit(child);
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        self.path.pop();
    }

    /// `ctx.visitNode(child)` for a direct child of `parent`.
    fn visit_child_of(&mut self, parent: Node<'t>, child: Node<'t>) {
        stack_guard!();
        self.path.push(parent);
        self.visit(child);
        self.path.pop();
    }

    /// The visitNode hook (nix.ts:189-322). Returns true when consumed.
    fn hook(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "binding" => self.hook_binding(node),
            "function_expression" => {
                // nix.ts:242-246 — only the body; formals/defaults never visited.
                if let Some(body) = last_named_child(node) {
                    self.visit_child_of(node, body);
                }
                true
            }
            "inherit" | "inherit_from" => {
                self.hook_inherit(node);
                true
            }
            "apply_expression" => {
                self.hook_apply(node);
                true
            }
            _ => false,
        }
    }

    /// `binding` (nix.ts:192-240).
    fn hook_binding(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let attrpath = match node.child_by_field_name("attrpath").or_else(|| node.named_child(0)) {
            Some(a) => a,
            None => return false,
        };
        let name = js_trim(self.text(attrpath));
        if name.is_empty() {
            return false;
        }
        // `expression` || `value` (no such field in this grammar) || namedChild(1).
        let value = match node
            .child_by_field_name("expression")
            .or_else(|| node.child_by_field_name("value"))
            .or_else(|| node.named_child(1))
        {
            Some(v) => v,
            None => return false,
        };

        if value.kind() == "function_expression" {
            let (params, body, chain) = self.curried_params_and_body(value);
            let signature = format_function_signature(&params);
            let exported = self.is_returned_attrset_member(node, &[]);
            let row = self.create_node("function", name, node, Some(&signature), Some(exported));
            if let Some(row) = row {
                self.stack.push(Scope { row, kind: "function", name: name.to_string() });
                if let Some(body) = body {
                    // Body's ancestors: … binding, each curried level.
                    let depth = self.path.len();
                    self.path.push(node);
                    self.path.extend(chain);
                    self.visit(body);
                    self.path.truncate(depth);
                }
                self.stack.pop();
            }
        } else {
            let value_text = self.text(value);
            let signature = util::init_signature(value_text);
            let exported = self.is_returned_attrset_member(node, &[]);
            self.create_node("variable", name, node, signature.as_deref(), Some(exported));

            // Module lists — `imports = [ ./hardware.nix ../common ]`,
            // `modules = [ … ]` (nix.ts:220-234): literal path entries only.
            let final_segment = name.rsplit('.').next().unwrap_or(name);
            if (final_segment == "imports" || final_segment == "modules") && value.kind() == "list_expression" {
                let mut cursor = value.walk();
                let entries: Vec<Node<'t>> = value.named_children(&mut cursor).collect();
                for child in entries {
                    if child.kind() == "path_expression" {
                        let entry_path = js_trim(self.text(child));
                        if is_static_project_path(entry_path) {
                            self.emit_file_import(entry_path, child);
                        }
                    }
                }
            }

            self.visit_child_of(node, value);
        }
        true
    }

    /// getCurriedParamsAndBody (nix.ts:89-112): the params of each nested
    /// function_expression level (source from the level's start to its body's
    /// start, trimmed, one trailing `:` stripped), the innermost body, and the
    /// function_expression levels walked (the body's ancestors under the
    /// binding).
    fn curried_params_and_body(&self, node: Node<'t>) -> (Vec<&'t str>, Option<Node<'t>>, Vec<Node<'t>>) {
        let mut params: Vec<&'t str> = Vec::new();
        let mut chain: Vec<Node<'t>> = Vec::new();
        let mut current = node;
        while current.kind() == "function_expression" && current.named_child_count() > 0 {
            let body = match last_named_child(current) {
                Some(b) => b,
                None => break,
            };
            let param_part = js_trim(&self.src[current.start_byte()..body.start_byte()]);
            let param_text = match param_part.strip_suffix(':') {
                Some(p) => js_trim(p),
                None => param_part,
            };
            if !param_text.is_empty() {
                params.push(param_text);
            }
            chain.push(current);
            if body.kind() == "function_expression" {
                current = body;
            } else {
                return (params, Some(body), chain);
            }
        }
        // Unreachable on parsed trees (a function_expression always has a
        // body); mirrors the reference's fallthrough.
        (params, last_named_child(current), chain)
    }

    /// isReturnedAttrsetMember (nix.ts:58-87), over the tracked ancestor
    /// path. `extra` are ancestors of `node` below the path (root first).
    fn is_returned_attrset_member(&self, node: Node<'t>, extra: &[Node<'t>]) -> bool {
        let mut current = node;
        let mut seen_returned_attrset = false;
        for &parent in extra.iter().rev().chain(self.path.iter().rev()) {
            match parent.kind() {
                "let_expression" => {
                    // `body` || `expression` (no such field — dead).
                    let body = parent
                        .child_by_field_name("body")
                        .or_else(|| parent.child_by_field_name("expression"));
                    match body {
                        Some(b) if b == current => {}
                        _ => return false,
                    }
                }
                "binding" => {
                    if current != node {
                        return false;
                    }
                }
                // `formal_parameters` does not exist in this grammar.
                "formal_parameters" | "formals" => return false,
                // `attrset` / `rec_attrset` do not exist in this grammar;
                // let_attrset_expression is NOT counted (reference quirk).
                "attrset" | "rec_attrset" | "attrset_expression" | "rec_attrset_expression" => {
                    seen_returned_attrset = true;
                }
                _ => {}
            }
            current = parent;
        }
        seen_returned_attrset
    }

    /// `inherit` / `inherit_from` (nix.ts:248-265).
    fn hook_inherit(&mut self, node: Node<'t>) {
        stack_guard!();
        let mut cursor = node.walk();
        let children: Vec<Node<'t>> = node.named_children(&mut cursor).collect();
        if let Some(attrs) = children.iter().copied().find(|c| c.kind() == "inherited_attrs") {
            let mut ac = attrs.walk();
            let names: Vec<Node<'t>> = attrs.named_children(&mut ac).collect();
            for child in names {
                // Every named child — comments included (a comment in the
                // list becomes a variable named by its text; preserved).
                let name = js_trim(self.text(child));
                if !name.is_empty() {
                    let exported = self.is_returned_attrset_member(child, &[node, attrs]);
                    self.create_node("variable", name, child, None, Some(exported));
                }
            }
        }
        for child in children {
            if child.kind() != "inherited_attrs" {
                self.visit_child_of(node, child);
            }
        }
    }

    /// `apply_expression` (nix.ts:267-319).
    fn hook_apply(&mut self, node: Node<'t>) {
        stack_guard!();
        // getDirectCalleeName (nix.ts:24-29).
        let direct_callee = function_or_first(node).map(|f| js_trim(self.text(unwrap_variable_expression(f))));
        let is_direct_import = matches!(direct_callee, Some("import") | Some("builtins.import"));
        // The parent apply's callee — compared by node identity (the #1190
        // `.equals()` lesson; native Node equality is identity).
        let is_callee_of_parent = match self.path.last() {
            Some(&parent) if parent.kind() == "apply_expression" => function_or_first(parent) == Some(node),
            _ => false,
        };

        if !(is_callee_of_parent && !is_direct_import) {
            if is_direct_import {
                let arg = node.child_by_field_name("argument").or_else(|| node.named_child(1));
                if let Some(import_path) = arg.and_then(|a| self.static_import_path(a)) {
                    self.emit_file_import(import_path, node);
                }
            } else {
                let callee = self.callee_name(node);
                if let Some(c) = callee {
                    if c != "import" && c != "builtins.import" && !self.stack.is_empty() {
                        let from = self.top_row();
                        self.push_ref_at(from, c, "calls", node);
                    }
                    // `callPackage ./pkg.nix { }` loads the file like import.
                    if is_call_package_name(c) {
                        let first = Self::first_apply_argument(node);
                        if let Some(import_path) = first.and_then(|a| self.static_import_path(a)) {
                            self.emit_file_import(import_path, node);
                        }
                    }
                }
            }
        }

        self.visit_named_children(node);
    }

    /// getCalleeName (nix.ts:10-22): down the `function` chain through nested
    /// applies, unwrap a variable_expression, then identifier/select text.
    /// An empty text is falsy in the reference — None here.
    fn callee_name(&self, node: Node<'t>) -> Option<&'t str> {
        let mut current = node;
        while current.kind() == "apply_expression" {
            match function_or_first(current) {
                Some(f) => current = f,
                None => break,
            }
        }
        current = unwrap_variable_expression(current);
        if current.kind() == "identifier" || current.kind() == "select_expression" {
            let t = js_trim(self.text(current));
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        } else {
            None
        }
    }

    /// getFirstApplyArgument (nix.ts:141-152): innermost argument of a
    /// curried apply chain.
    fn first_apply_argument(node: Node<'t>) -> Option<Node<'t>> {
        let mut inner = node;
        loop {
            match function_or_first(inner) {
                Some(f) if f.kind() == "apply_expression" => inner = f,
                _ => break,
            }
        }
        inner.child_by_field_name("argument").or_else(|| inner.named_child(1))
    }

    /// getStaticImportPath (nix.ts:38-56).
    fn static_import_path(&self, arg: Node<'t>) -> Option<&'t str> {
        let mut current = arg;
        while current.kind() == "parenthesized_expression" {
            match current.named_child(0) {
                Some(inner) => current = inner,
                None => break,
            }
        }
        let mut text = js_trim(self.text(current));
        if ((text.starts_with('"') && text.ends_with('"')) || (text.starts_with('\'') && text.ends_with('\'')))
            && text.len() >= 2
        {
            // JS slice(1, -1): both ends are one-unit ASCII quotes.
            text = &text[1..text.len() - 1];
        }
        if is_static_project_path(text) {
            Some(text)
        } else {
            None
        }
    }

    /// emitFileImport (nix.ts:155-172): import node + `imports` ref.
    fn emit_file_import(&mut self, import_path: &str, anchor: Node<'t>) {
        let (sig, _) = util::slice_utf16(js_trim(self.text(anchor)), 100);
        let created = self.create_node("import", import_path, anchor, Some(&sig), None);
        if created.is_some() && !self.stack.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, import_path, "imports", anchor);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_trim_matches_js() {
        assert_eq!(js_trim("\u{FEFF} x \r\n"), "x");
        // U+0085 is not JS whitespace.
        assert_eq!(js_trim("\u{0085}x"), "\u{0085}x");
    }

    #[test]
    fn static_paths() {
        assert!(is_static_project_path("./a.nix"));
        assert!(is_static_project_path("../b"));
        assert!(!is_static_project_path("/abs.nix"));
        assert!(!is_static_project_path("./dir/${x}.nix"));
        assert!(!is_static_project_path("./a b"));
        assert!(!is_static_project_path("./a\u{00A0}b"));
    }

    #[test]
    fn signatures() {
        assert_eq!(format_function_signature(&[]), "()");
        assert_eq!(format_function_signature(&["x"]), "(x)");
        assert_eq!(format_function_signature(&["{ a }"]), "{ a }");
        assert_eq!(format_function_signature(&["a@b"]), "a@b");
        assert_eq!(format_function_signature(&["x", "y"]), "x : y");
    }
}
