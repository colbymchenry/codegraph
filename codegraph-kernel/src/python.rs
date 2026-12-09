//! Python extraction — a faithful Rust port of `TreeSitterExtractor`'s Python
//! paths (src/extraction/tree-sitter.ts) plus languages/python.ts.
//!
//! Same porting contract as tsjs/java: behavior parity, bug-for-bug —
//! including the quirks: decorates refs only fire for bare-identifier
//! decorators (`@staticmethod` yes, `@app.route(...)` no — python's `call`
//! kind isn't `call_expression`), module-level assignments always extract as
//! `variable` (no isConst hook), and `self.method` fn-ref candidates carry the
//! full receiver path (#1820).
//! Python is not a TYPE_ANNOTATION language — no type
//! refs anywhere. A file whose tree has an error is read here too, from its
//! UTF-16 tree, the reference's own (`crate::tree`, policy `All`): the walk
//! is the same, and the file carries the reference's parse warning when no
//! symbol survived (docs/design/kernel-error-trees.md has the shapes checked).
//! A Cython file is Python once the route's preParse hoist has rewritten it
//! (languages/cython-preparse.ts); its signatures read the text as written
//! (`signatureAsWritten`), given beside it.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use crate::written::WrittenIndex;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use crate::tree::{Node, Parser};

const MAX_VALUE_REF_NODES: usize = 20_000;

// Keep body-docstring selection and cleaning in sync with languages/python.ts.
fn body_docstring(node: Node, src: &str) -> Option<String> {
    let body = if node.kind() == "module" { node } else { node.child_by_field_name("body")? };
    let first = (0..body.named_child_count())
        .filter_map(|i| body.named_child(i))
        .find(|c| c.kind() != "comment")?;
    if first.kind() != "expression_statement" {
        return None;
    }
    if first.named_child_count() != 1 || (0..first.child_count())
        .filter_map(|i| first.child(i)).any(|c| c.kind() == ",") {
        return None;
    }
    let mut literal = first.named_child(0)?;
    while literal.kind() == "parenthesized_expression" {
        literal = (0..literal.named_child_count())
            .filter_map(|i| literal.named_child(i))
            .find(|c| c.kind() != "comment")?;
    }
    let strings = if literal.kind() == "concatenated_string" {
        (0..literal.named_child_count()).filter_map(|i| literal.named_child(i))
            .filter(|c| c.kind() != "comment").collect::<Vec<_>>()
    } else {
        vec![literal]
    };
    let mut raw = String::new();
    for string in strings {
        if string.kind() != "string" {
            return None;
        }
        let start = (0..string.named_child_count()).filter_map(|i| string.named_child(i))
            .find(|c| c.kind() == "string_start")?;
        if src[start.byte_range()].bytes().any(|b| matches!(b, b'b' | b'B' | b'f' | b'F')) {
            return None;
        }
        if !(0..string.named_child_count()).filter_map(|i| string.named_child(i))
            .any(|c| c.kind() == "string_end") {
            return None;
        }
        // The first `string_content` only (`namedChildren.find`), as the
        // reference: a string interrupted by an error can hold more than one.
        if let Some(content) = (0..string.named_child_count())
            .filter_map(|i| string.named_child(i))
            .find(|c| c.kind() == "string_content")
        {
            raw.push_str(&src[content.byte_range()]);
        }
    }
    let cleaned = dedent_docstring(&raw);
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

fn docstring_space(c: char) -> bool {
    // Match JavaScript trim, including BOM but excluding NEXT LINE.
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn dedent_docstring(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<String> = normalized.split('\n').map(|line| {
        let mut column = 0;
        let mut expanded = String::new();
        for c in line.chars() {
            let width = if c == '\t' { 8 - column % 8 } else { 1 };
            column += width;
            if c == '\t' { expanded.push_str(&" ".repeat(width)); } else { expanded.push(c); }
        }
        expanded
    }).collect();
    let indent = lines.iter().skip(1).filter(|l| !l.trim_matches(docstring_space).is_empty())
        .map(|l| l.chars().take_while(|c| docstring_space(*c)).count()).min().unwrap_or(0);
    let out: Vec<String> = lines.iter().enumerate().map(|(i, l)| {
        if i == 0 { l.trim_matches(docstring_space).to_string() } else {
            l.chars().skip(indent).collect::<String>().trim_end_matches(docstring_space).to_string()
        }
    }).collect();
    let start = out.iter().position(|l| !l.trim_matches(docstring_space).is_empty()).unwrap_or(out.len());
    let end = out.iter().rposition(|l| !l.trim_matches(docstring_space).is_empty()).map_or(start, |i| i + 1);
    out[start..end].join("\n")
}

fn docstring_for(node: Node, src: &str) -> Option<String> {
    let preceding = preceding_docstring(node, src);
    let body = body_docstring(node, src);
    match (preceding, body) {
        (Some(a), Some(b)) if !a.is_empty() => Some(format!("{a}\n\n{b}")),
        (a, b) => b.or(a),
    }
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
    is_async: Option<bool>,
    is_static: Option<bool>,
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
    /// The source as written, when preParse changed it (signatures read it).
    written: Option<&'t str>,
    /// An index of `written`, made the first time a signature reads it.
    written_index: OnceCell<WrittenIndex>,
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
}

/// `as_written`: the file's text as written, when the route's preParse hoist
/// changed it (a Cython file): a function's signature reads it
/// (`signatureAsWritten`), at the parameters' row and UTF-16 columns, which
/// the Cython hook keeps.
pub fn extract(file_path: &str, source: &str, as_written: Option<&str>) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("python").ok_or("no python grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(python) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "python")?;

    let mut w = Walker {
        src: source,
        written: as_written.filter(|s| *s != source),
        written_index: OnceCell::new(),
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
    };

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let mut flags = BoolFlags::default();
    flags.set(crate::buffers::FLAG_IS_EXPORTED, false);
    let file_id = w.arena.put(&ids::file_node_id(file_path));
    let name_ref = w.arena.put(base_name);
    let qn_ref = w.arena.put(file_path);
    let docstring = body_docstring(tree.root_node(), source)
        .map(|doc| w.arena.put(&doc)).unwrap_or(NONE_STR);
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
        docstring,
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit_node(tree.root_node());
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // (the file node is none) carries the reference's parse warning.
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
            .map(|s| matches!(s.kind, "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module"))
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
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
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
            return_type: NONE_STR,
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

        // Classes join the fn-ref gate for Python (#1478): class-as-value is
        // a first-class idiom (mirrors flushFnRefCandidates' python branch).
        if kind == "function" || kind == "method" || kind == "class" {
            self.defined_fn_names.insert(name.to_string());
        }
        // captureValueRefScope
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

    /// pythonExtractor.getSignature: params + ` -> returnType`, read from the
    /// source as written (`signatureSource`).
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let mut sig = self.written_text(params);
        if let Some(ret) = node.child_by_field_name("return_type") {
            sig.push_str(" -> ");
            sig.push_str(&self.written_text(ret));
        }
        Some(sig)
    }

    /// `getNodeText(node, this.signatureSource)`: the source as written when
    /// preParse changed it, read at the node's row and UTF-16 columns.
    fn written_text(&self, node: Node) -> String {
        let Some(w) = self.written else {
            return self.text(node).to_string();
        };
        let start = (node.start_position().row, self.col_of(node));
        let end = (node.end_position().row, util::col16(self.src, &self.line_starts, node.end_position().row, node.end_byte()));
        let index = self.written_index.get_or_init(|| WrittenIndex::new(w));
        match (index.byte_at(w, start), index.byte_at(w, end)) {
            (Some(s), Some(e)) if s <= e => w[s..e].to_string(),
            _ => self.text(node).to_string(),
        }
    }

    /// `declarationAsWritten`: the Cython declaration the source as written
    /// holds where `node` starts (a struct, union, enum or `ctypedef`), when
    /// preParse changed the text.
    fn declaration_as_written(&self, node: Node) -> Option<(&'static str, Option<String>)> {
        let w = self.written?;
        let index = self.written_index.get_or_init(|| WrittenIndex::new(w));
        let at = index.byte_at(w, (node.start_position().row, self.col_of(node)))?;
        cython_declaration(&w[at..])
    }

    /// extractCythonEnumMembers: the members a statement of a Cython enum's
    /// body names (`RED = 1`, `RED`, `RED, GREEN`), each an `enum_member`.
    fn extract_cython_enum_members(&mut self, statement: Node<'t>) {
        if statement.kind() != "expression_statement" {
            return;
        }
        let mut names: Vec<Node<'t>> = Vec::new();
        let only = if statement.named_child_count() == 1 { statement.named_child(0) } else { None };
        if let Some(only) = only.filter(|n| n.kind() == "assignment") {
            if let Some(left) = only.child_by_field_name("left").filter(|l| l.kind() == "identifier") {
                names.push(left);
            }
        } else {
            let holder = only.filter(|n| matches!(n.kind(), "tuple" | "expression_list")).unwrap_or(statement);
            for c in holder.named_children(&mut holder.walk()) {
                if c.kind() == "identifier" {
                    names.push(c);
                }
            }
        }
        for name in names {
            let text = self.text(name).to_string();
            self.create_node("enum_member", &text, name, Extra::default());
        }
    }

    /// pythonExtractor.isAsync: the PREVIOUS SIBLING token is `async`.
    fn is_async(&self, node: Node) -> bool {
        node.prev_sibling().map(|p| p.kind() == "async").unwrap_or(false)
    }

    /// pythonExtractor.isStatic: preceding decorator mentioning `staticmethod`.
    fn is_static(&self, node: Node) -> bool {
        if let Some(prev) = node.prev_named_sibling() {
            if prev.kind() == "decorator" {
                return self.text(prev).contains("staticmethod");
            }
        }
        false
    }

    // --- visitNode ------------------------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "function_definition" {
            // functionTypes ∩ methodTypes: inside a class-like ⇒ method.
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node);
            }
            skip_children = true;
        } else if kind == "if_statement"
            && matches!(self.declaration_as_written(node), Some(("enum", _)))
        {
            // A Cython anonymous enum (`cdef enum:`, `enum: A, B`) the
            // preParse writes as `if 1:`: its members are the file's.
            if let Some(block) = node.child_by_field_name("consequence") {
                for statement in block.named_children(&mut block.walk()) {
                    self.extract_cython_enum_members(statement);
                }
            }
            skip_children = true;
        } else if kind == "class_definition" {
            self.extract_class(node);
            skip_children = true;
        } else if kind == "assignment" && !self.inside_class_like() {
            // The right-hand side extract_variable walked under the assigned
            // name took its own candidates; the scan covers the rest.
            let walked = self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0, &walked.into_iter().collect());
            skip_children = true;
        } else if kind == "import_statement" || kind == "import_from_statement" {
            self.extract_import(node);
        } else if kind == "call" {
            self.extract_call(node);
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

        if kind == "call" {
            self.extract_call(node);
        }

        // Nested NAMED functions become their own nodes.
        if kind == "function_definition" {
            let name = self.extract_name(node);
            if name != "<anonymous>" {
                self.extract_function(node);
                return;
            }
        }
        if kind == "class_definition" {
            self.extract_class(node);
            return;
        }

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- extractors --------------------------------------------------------------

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
            docstring: docstring_for(node, self.src),
            signature: self.signature_of(node),
            is_async: Some(self.is_async(node)),
            is_static: Some(self.is_static(node)),
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        // (python is not a TYPE_ANNOTATION language — no type refs)
        self.extract_decorators_for(node, row);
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
            docstring: docstring_for(node, self.src),
            signature: self.signature_of(node),
            is_async: Some(self.is_async(node)),
            is_static: Some(self.is_static(node)),
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: docstring_for(node, self.src),
            ..Extra::default()
        };
        // A Cython struct, union or enum the preParse wrote as a `class`.
        let declared = self
            .declaration_as_written(node)
            .map(|(kind, _)| kind)
            .filter(|kind| matches!(*kind, "struct" | "union" | "enum"));
        let kind = declared.unwrap_or("class");
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };

        // Inheritance: `class Flask(Scaffold, Mixin):` — argument_list children.
        // A parameterized base, `class Leaf(Base[str])`, is a `subscript`
        // whose value names the class.
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "argument_list" {
                for base in child.named_children(&mut child.walk()) {
                    let arg = if base.kind() == "subscript" {
                        let Some(value) = base.child_by_field_name("value") else { continue };
                        value
                    } else {
                        base
                    };
                    if matches!(arg.kind(), "identifier" | "attribute") {
                        let name = self.text(arg).to_string();
                        self.push_ref_at(row, &name, extends_kind, arg);
                    }
                }
            }
        }
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind, name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            if declared == Some("enum") {
                self.extract_cython_enum_members(c);
            }
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractVariable's python branch: `left = right` at module scope.
    /// Returns the right-hand side when it was walked under the assigned
    /// name, for the declaration scan to skip.
    fn extract_variable(&mut self, node: Node<'t>) -> Vec<usize> {
        let docstring = preceding_docstring(node, self.src);
        let left = node.child_by_field_name("left").or_else(|| node.named_child(0));
        let right = node.child_by_field_name("right").or_else(|| node.named_child(1));
        let mut assigned: Option<(u32, String)> = None;
        if let Some(left) = left {
            if matches!(left.kind(), "identifier" | "constant") {
                let name = self.text(left).to_string();
                let mut signature = right.and_then(|r| util::init_signature(self.text(r)));
                // No isConst hook ⇒ always `variable` (UPPER_CASE constants
                // included), but a Cython `ctypedef` the preParse wrote as
                // `name = ...` is a type alias with its line as written.
                let mut kind = "variable";
                if let Some((declared, sig)) = self
                    .declaration_as_written(node)
                    .filter(|(kind, _)| matches!(*kind, "type_alias" | "function"))
                {
                    kind = declared;
                    signature = sig;
                }
                let row = self.create_node(
                    kind,
                    &name,
                    node,
                    Extra { docstring, signature, ..Extra::default() },
                );
                if let Some(row) = row {
                    assigned = Some((row, name));
                }
            }
        }
        // Walk the initializer ATTRIBUTED to the assigned name (#693): a
        // module-level `app = FastAPI()` / `handler = lambda: run()` dropped
        // every call on the right-hand side. A tuple target mints no symbol, so
        // its RHS is walked at the enclosing scope rather than lost.
        let mut walked = Vec::new();
        if let Some(right) = right {
            match assigned {
                Some((row, name)) => {
                    self.stack.push(Scope { row, kind: "variable", name });
                    self.visit_function_body(right);
                    self.stack.pop();
                    walked.push(right.id());
                }
                None => self.visit_function_body(right),
            }
        }
        walked
    }

    fn extract_import(&mut self, node: Node<'t>) {
        let import_text = util::js_trim(self.text(node)).to_string();
        let imports_kind = edge_kind_index("imports").unwrap();

        if node.kind() == "import_from_statement" {
            // Hook path: module_name field → import node + module ref, then
            // per-name binding refs (emitPyFromImportRefs).
            let Some(module_node) = node.child_by_field_name("module_name") else { return };
            let module_name = self.text(module_node).to_string();
            // An empty module name (a zero-width MISSING node in a tree with
            // an error) mints no import node (`createNode` refuses an empty
            // name) and no module reference (`info.moduleName &&`), but the
            // imported names are still linked, as the reference does.
            self.create_node(
                "import",
                &module_name,
                node,
                Extra { signature: Some(import_text), ..Extra::default() },
            );
            let parent = self.top_row();
            if !module_name.is_empty() {
                self.push_ref_at(parent, &module_name.clone(), imports_kind, node);
            }

            // emitPyFromImportRefs: one `imports` ref per imported name.
            for child in node.named_children(&mut node.walk()) {
                if child.start_byte() == module_node.start_byte()
                    && child.end_byte() == module_node.end_byte()
                {
                    continue;
                }
                if child.kind() == "wildcard_import" {
                    continue;
                }
                let name_node = match child.kind() {
                    "aliased_import" => child
                        .child_by_field_name("alias")
                        .or_else(|| child.child_by_field_name("name"))
                        .or_else(|| child.named_child(0)),
                    "dotted_name" => Some(child),
                    _ => None,
                };
                let Some(name_node) = name_node else { continue };
                let raw = self.text(name_node);
                let local = raw.rsplit('.').next().unwrap_or("");
                if local.is_empty() {
                    continue;
                }
                self.push_ref_at(parent, &local.to_string(), imports_kind, name_node);
            }
            return;
        }

        // import_statement: `import a.b, x as y` — one import node + module ref
        // per dotted name (the python multi-import branch).
        let parent = self.top_row();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "dotted_name" {
                let name = self.text(child).to_string();
                self.create_node(
                    "import",
                    &name,
                    node,
                    Extra { signature: Some(import_text.clone()), ..Extra::default() },
                );
                self.push_ref_at(parent, &name, imports_kind, child);
            } else if child.kind() == "aliased_import" {
                let dotted = (0..child.named_child_count())
                    .filter_map(|j| child.named_child(j))
                    .find(|c| c.kind() == "dotted_name");
                if let Some(dotted) = dotted {
                    let name = self.text(dotted).to_string();
                    self.create_node(
                        "import",
                        &name,
                        node,
                        Extra { signature: Some(import_text.clone()), ..Extra::default() },
                    );
                    self.push_ref_at(parent, &name, imports_kind, dotted);
                }
            }
        }
    }

    /// extractCall — python `call` through the generic tail (attribute callees).
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        let mut callee_name = String::new();

        if let Some(func) = func {
            if func.kind() == "attribute" {
                // `property` and `field` fields don't exist on attribute —
                // the generic path falls back to namedChild(1) (the attr name).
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
                    let recv_ident = receiver.filter(|r| {
                        matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier")
                    });
                    if let Some(r) = recv_ident {
                        let receiver_name = self.text(r);
                        if !matches!(receiver_name, "self" | "this" | "cls" | "super") {
                            callee_name = format!("{receiver_name}.{method_name}");
                        } else {
                            callee_name = method_name.to_string();
                        }
                    } else if let Some(r) = receiver.filter(|r| r.kind() == "call") {
                        // Call receiver — `d.setdefault(k, []).append(v)` (#1683):
                        // `<inner>().<method>`, or nothing when the inner callee
                        // is not a plain name / attribute chain. Mirrors
                        // TreeSitterExtractor.extractCall.
                        let Some(inner) = self.plain_inner_callee(r) else { return };
                        callee_name = format!("{inner}().{method_name}");
                    } else if let Some(r) = receiver {
                        // Any receiver shape the arms above do not claim — attribute
                        // chain (`self.data.append`) and subscript (`d[k].append`).
                        // The call-chain shape (`rows.setdefault(k, []).append(x)`)
                        // is taken by the `<inner>().<method>` arm above (#1748),
                        // which is matched first.
                        // These used to fall through to a BARE method_name. A bare name
                        // matching a common list/dict/str method (`append`, `get`,
                        // `update`, ...) exact-matches an unrelated top-level project
                        // function sharing that name, fabricating a call edge (#66,
                        // same class as #1230/#1276). Keep the receiver's source text
                        // as a qualifier so the ref can only resolve through
                        // import/module-member resolution, never the bare-name
                        // fallback; an unresolvable qualifier is a silent miss, never
                        // a wrong edge. Mirrors TreeSitterExtractor.extractCall's
                        // python branch — the whitespace collapse is JS `\s`
                        // semantics, not `char::is_whitespace`, so both arms emit the
                        // same bytes for the parity sweep.
                        let receiver_text = collapse_js_whitespace(self.text(r));
                        callee_name = if receiver_text.is_empty() {
                            method_name.to_string()
                        } else {
                            format!("{receiver_text}.{method_name}")
                        };
                    } else {
                        callee_name = method_name.to_string();
                    }
                }
            } else {
                callee_name = self.text(func).to_string();
            }
        }

        if !callee_name.is_empty() {
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            let from = self.top_row();
            self.push_ref_at(from, &callee_name.clone(), edge_kind_index("calls").unwrap(), node);
        }
    }

    /// The callee of a call receiver when it is a plain identifier or attribute
    /// chain (`make`, `d.setdefault`), whitespace stripped (#1683). The
    /// reference's `replace(/\s+/g, '')` and
    /// `/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/`, as written: JavaScript's
    /// `\s` (U+FEFF a space, U+0085 not, `util::is_js_space`) and `$` in a
    /// name, which only a tree with an error holds in Python.
    fn plain_inner_callee(&self, call: Node<'t>) -> Option<String> {
        let inner = call.child_by_field_name("function")?;
        let text: String = self.text(inner).chars().filter(|c| !util::is_js_space(*c)).collect();
        if text.is_empty() {
            return None;
        }
        let ok = text.split('.').all(|seg| {
            let mut chars = seg.chars();
            matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        });
        if ok { Some(text) } else { None }
    }

    /// extractDecoratorsFor — python decorators are PRECEDING SIBLINGS inside
    /// decorated_definition. Only bare-identifier decorators yield a target
    /// (python's `call` kind isn't `call_expression`, and `attribute` isn't in
    /// the target-kind list — mirrored exactly).
    fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32) {
        for child in decl.named_children(&mut decl.walk()) {
            self.consider_decorator(child, decorated_row);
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
        let mut name = self.text(target).to_string();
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
        let name = util::js_trim(&name).to_string();
        if name.is_empty() {
            return;
        }
        self.push_ref_at(decorated_row, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- fn refs (PYTHON_SPEC) ------------------------------------------------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        let (mode, field): (&str, &str) = match node.kind() {
            "argument_list" => ("args", ""),
            "assignment" => ("rhs", "right"),
            "keyword_argument" => ("value", "value"),
            "pair" => ("value", "value"),
            "list" => ("list", ""),
            // `return SomeClass` / `return handler` (#1478) — a single
            // returned expression is a direct named child ('list' shape);
            // tuple returns sit under expression_list and are not descended
            // (mirrors PYTHON_SPEC).
            "return_statement" => ("list", ""),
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
                    // captureFnRefCandidates: `left` ?? `lhs` ?? `target` ??
                    // the first named child when there are two or more.
                    let lhs = node
                        .child_by_field_name("left")
                        .or_else(|| node.child_by_field_name("lhs"))
                        .or_else(|| node.child_by_field_name("target"))
                        .or_else(|| (node.named_child_count() >= 2).then(|| node.named_child(0)).flatten());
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
            _ => {
                // `value` mode: the field, else the last named child.
                let n = node.named_child_count();
                if let Some(v) = node.child_by_field_name(field).or_else(|| (n > 0).then(|| node.named_child(n - 1)).flatten()) {
                    values.push(v);
                }
            }
        }

        for v in values {
            let (name, anchor) = match v.kind() {
                "identifier" => (self.text(v).to_string(), v),
                // Preserve only statically named member chains, as on WASM.
                "attribute" => {
                    let Some(attr) = v.child_by_field_name("attribute") else { continue };
                    let name = self.text(v);
                    // normalizeSpecial: `/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/`,
                    // two segments or more.
                    if !name.contains('.') || !name.split('.').all(|part| {
                        !part.is_empty() && part.chars().enumerate().all(|(i, c)| {
                            c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit())
                        })
                    }) { continue; }
                    (name.to_string(), attr)
                }
                _ => continue,
            };
            if name.is_empty() || is_stoplisted(&name) {
                continue;
            }
            let p = anchor.start_position();
            self.fn_ref_cands.push(Cand {
                from,
                name,
                line: p.row as u32 + 1,
                column_byte: anchor.start_byte(),
                row: p.row,
            });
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
        // Halts at functionTypes ∪ the fixed arrow/lambda list — python's
        // `lambda` kind is NOT in that list (mirrored).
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
                && !c.name.contains('.')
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

        // Shadow prune — python's declarator shape is `assignment`.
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
                            if c.kind() == "identifier" {
                                let nm = self.text(c);
                                if targets.contains_key(nm) {
                                    *decl_counts.entry(nm).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                }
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

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// `s.replace(/\s+/g, ' ').trim()` with JavaScript's `\s` class, so a receiver
/// qualifier is byte-identical to the one TreeSitterExtractor emits. Rust's
/// `char::is_whitespace` is NOT the same set: it counts U+0085 (NEL), which JS
/// `\s` does not, and omits U+FEFF (ZWNBSP), which JS `\s` includes.
fn collapse_js_whitespace(s: &str) -> String {
    let is_js_space = util::is_js_space;
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_js_space(c) {
            in_space = true;
        } else {
            if in_space && !out.is_empty() {
                out.push(' ');
            }
            in_space = false;
            out.push(c);
        }
    }
    out
}

/// LITERAL_RECEIVER_TYPES membership (shared table; python names among them).
/// cythonDeclarationAt (languages/cython-preparse.ts): what the text as
/// written that starts at `at` declares, where the preParse wrote a `class`
/// or an assignment: a struct, union or enum, or a `ctypedef` (a type alias,
/// with its line, without its comment, as the signature).
fn cython_declaration(at: &str) -> Option<(&'static str, Option<String>)> {
    let b = at.as_bytes();
    let mut i = 0;
    let mut word = || -> &str {
        let start = i;
        if i < b.len() && (b[i].is_ascii_alphabetic() || b[i] == b'_') {
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1;
            }
        }
        let w = &at[start..i];
        if !w.is_empty() {
            while i < b.len() && matches!(b[i], b' ' | b'\t' | 0x0c) {
                i += 1;
            }
        }
        w
    };
    let lead = word();
    let mut w = lead;
    if matches!(w, "cdef" | "cpdef" | "ctypedef") {
        w = word();
    }
    while matches!(w, "public" | "api" | "packed" | "readonly") {
        w = word();
    }
    let aggregate = match w {
        "struct" => Some("struct"),
        "union" => Some("union"),
        "enum" => Some("enum"),
        _ => None,
    };
    if let Some(kind) = aggregate {
        // A definition: a name (none for an anonymous enum), a C name
        // string, then its body's `:`. Anything else is not.
        let name = word();
        if kind == "enum" && name == "class" {
            word();
        }
        drop(word);
        if i < b.len() && (b[i] == b'"' || b[i] == b'\'') {
            if let Some(close) = at[i + 1..].find(b[i] as char) {
                i += close + 2;
                while i < b.len() && matches!(b[i], b' ' | b'\t' | 0x0c) {
                    i += 1;
                }
            }
        }
        if i < b.len() && b[i] == b':' {
            return Some((kind, None));
        }
    }
    if lead == "ctypedef" {
        return Some(("type_alias", Some(declaration_line(at))));
    }
    // A C function a `cdef extern` block declares: words (its return type,
    // then its name) and stars, then the name's `(`.
    let mut i = 0;
    let mut words = 0;
    let mut last_was_word = false;
    loop {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | 0x0c) {
            i += 1;
        }
        let c = b.get(i).copied().unwrap_or(0);
        if c == b'*' || c == b'&' {
            i += 1;
            last_was_word = false;
        } else if c == b'[' {
            // A C++ template's arguments in the return type: `vector[int] f(`.
            let mut depth = 0;
            while i < b.len() {
                if b[i] == b'[' {
                    depth += 1;
                } else if b[i] == b']' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                i += 1;
            }
            i += 1;
            last_was_word = false;
        } else if c == b'(' {
            return if words >= 2 && last_was_word {
                Some(("function", Some(declaration_line(at))))
            } else {
                None
            };
        } else if c.is_ascii_alphabetic() || c == b'_' {
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1;
            }
            words += 1;
            last_was_word = true;
        } else {
            return None;
        }
    }
}

/// lineWithoutComment (cython-preparse.ts): the declaration that starts `at`,
/// to the end of its line or of the line that closes a bracket it opens, cut
/// at a `#` outside quotes and brackets, trailing blanks trimmed.
fn declaration_line(at: &str) -> String {
    let b = at.as_bytes();
    let mut quote = 0u8;
    let mut depth = 0i32;
    let mut end = 0;
    while end < b.len() {
        let c = b[end];
        end += 1;
        if quote != 0 {
            if c == quote {
                quote = 0;
                continue;
            }
            if c != b'\n' && c != b'\r' {
                continue;
            }
            quote = 0; // an unclosed quote ends with its line
        }
        match c {
            b'\n' | b'\r' if depth <= 0 => {
                end -= 1;
                break;
            }
            b'\'' | b'"' => quote = c,
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b'#' if depth <= 0 => {
                end -= 1;
                break;
            }
            _ => {}
        }
    }
    at[..end].trim_end_matches([' ', '\t', '\x0c']).to_string()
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
            | "null_literal" | "undefined"
            | "list" | "list_literal" | "array" | "array_literal" | "array_creation_expression"
            | "dictionary" | "dict_literal" | "object" | "tuple" | "set"
    )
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
    fn cython_declarations_as_written() {
        let kind = |s: &str| cython_declaration(s).map(|(k, _)| k);
        assert_eq!(kind("cdef struct S:"), Some("struct"));
        assert_eq!(kind("cdef packed struct S:"), Some("struct"));
        assert_eq!(kind("packed struct S:"), Some("struct"));
        assert_eq!(kind("cdef public union U:"), Some("union"));
        assert_eq!(kind("cpdef enum E:"), Some("enum"));
        assert_eq!(kind("ctypedef enum E:"), Some("enum"));
        assert_eq!(kind("cdef class C:"), None);
        assert_eq!(kind("class C:"), None);
        assert_eq!(kind("cdef struct_t x = 1"), None);
        assert_eq!(kind("x = 1"), None);
        assert_eq!(
            cython_declaration("ctypedef fused real:\n    float\n"),
            Some(("type_alias", Some("ctypedef fused real:".to_string())))
        );
        // The comment is cut, a `#` in a C name string is not, and CRLF ends the line.
        assert_eq!(
            cython_declaration("ctypedef long n_t \"x#y\"  # note\r\nz"),
            Some(("type_alias", Some("ctypedef long n_t \"x#y\"".to_string())))
        );
        // An aggregate needs its body's colon: a name string may stand
        // before it, and an anonymous enum has no name.
        assert_eq!(
            kind("ctypedef struct named_t \"c_named_t\":"),
            Some("struct")
        );
        assert_eq!(kind("cdef enum:"), Some("enum"));
        assert_eq!(kind("enum: A, B"), Some("enum"));
        assert_eq!(kind("struct tm t"), None);
        // A C function an extern block declares, over the lines its
        // parameters span; not a call, an assignment or a struct.
        assert_eq!(
            cython_declaration("struct tm* to_tm(int64_t s)  # c\nx"),
            Some(("function", Some("struct tm* to_tm(int64_t s)".to_string())))
        );
        assert_eq!(
            cython_declaration("vector[int] split(const char *t)"),
            Some((
                "function",
                Some("vector[int] split(const char *t)".to_string())
            ))
        );
        assert_eq!(
            cython_declaration("int f(\n    int a  # c\n) nogil\ny"),
            Some((
                "function",
                Some("int f(\n    int a  # c\n) nogil".to_string())
            ))
        );
        assert_eq!(kind("f(x)"), None);
        assert_eq!(kind("x = f(1)"), None);
        assert_eq!(kind("int* (x)"), None);
    }
}
