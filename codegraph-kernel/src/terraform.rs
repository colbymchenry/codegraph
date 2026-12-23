//! Terraform / OpenTofu extraction — a faithful Rust port of the terraform
//! paths of `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus
//! languages/terraform.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/terraform-kernel-port-checklist.md.
//! terraform.ts has EVERY type list empty (callTypes included), so the whole
//! shared extraction machine — the dispatch ladder, extractCall, docstrings,
//! decorators, inheritance, value-refs, fn-refs, static-member reads, type
//! annotations — never runs: the walker is a file node + the visitNode hook +
//! pre-order recursion over named children. Every top-level construct is one
//! node type, `block`, told apart by its first `identifier`; references are
//! synthesized from `expression` subtrees by breadth-first walks whose ORDER is
//! the emission order (a for-expression's body refs precede its collection's).
//! Load-bearing oddities preserved on purpose: a comment between a block's
//! type and its labels ends the label run (the block then mints nothing), a
//! label's text is its first `template_literal` verbatim (escapes and `${…}`
//! kept), `alias` is the first string literal ANYWHERE in the attribute
//! (`alias = upper("x")` aliases "x"), only the FIRST `provider`/`providers`
//! attribute is read, every local-path `source` attribute emits its own
//! `:file` import, unrecognized blocks are walked so nested blocks mint at
//! file scope, and the `.tfvars` check is case-sensitive on the path.
//! Positions in UTF-16 code units.
//!
//! Trees with errors (policy `Ascii`, docs/design/kernel-error-trees.md): an
//! all-ASCII file whose tree has an error is read from its UTF-16 tree, the
//! reference's own; one with a character outside ASCII defers. What a tree
//! with an error needs beyond a clean one:
//! - a file that gave no symbol carries the reference's parse warning
//!   (`tree::no_symbols_warning`; every node but the file node is a symbol);
//! - a provider selection whose head is a zero-width MISSING identifier is
//!   the empty string, which `if (sel)` declines;
//! - the walker reads a node's parent and its later named siblings from the
//!   walk and from the parent's child list, where the reference asks
//!   tree-sitter (`node.parent`, `nextNamedSibling`). The two agree on every
//!   node with a width; tree-sitter's sibling search passes over a zero-width
//!   node at a node's end (and a zero-width node's own parent is found by
//!   another search), so wherever a zero-width node is met in a tree with an
//!   error the walker asks tree-sitter itself ([`NextNamed`], the `.tfvars`
//!   branch of the hook; a clean tree holds no such node where these read).

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use std::cell::RefCell;
use std::collections::VecDeque;
use crate::tree::{Node, Parser, TreeCursor};

/// BUILTIN_HEADS + BUILTIN_KEYWORDS (terraform.ts:30-39): reference heads
/// that never resolve to project nodes.
fn is_builtin_head(head: &str) -> bool {
    matches!(head, "each" | "count" | "self" | "path" | "terraform" | "null" | "true" | "false")
}

/// MODULE_META_ARGS (terraform.ts:336).
fn is_module_meta_arg(name: &str) -> bool {
    matches!(name, "source" | "version" | "count" | "for_each" | "providers" | "depends_on")
}

/// The index/splat kinds a reference chain walks over without a segment
/// (terraform.ts:132).
fn is_index_like(kind: &str) -> bool {
    matches!(kind, "index" | "new_index" | "legacy_index" | "splat" | "attr_splat" | "full_splat")
}

/// describeBlock's result (terraform.ts:404-471).
struct BlockDecl {
    kind: &'static str,
    name: String,
    qualified_name: String,
    signature: String,
}

/// A reference collected by one of the breadth-first walks, emitted after the
/// walk so the walk can borrow the tree while the tables are written.
struct PendingRef {
    name: String,
    kind: &'static str,
    line: u32,
    column: u32,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    /// nodeStack rows (file first). Only the hook's own ref walks push onto
    /// it and they mint no nodes, so createNode's parent is always the file —
    /// kept as a stack to mirror the reference.
    stack: Vec<u32>,
    is_tfvars: bool,
    /// The tree has an error: only then may a node have no width where the
    /// walker reads a parent or a sibling itself (see [`NextNamed`]).
    error_tree: bool,
    /// The one cursor every child scan of the hook goes through (`reset`
    /// keeps its buffer). A cursor per scan is an allocation and a free per
    /// node, which on the hook's breadth-first walks was most of the walk.
    /// A scan's callback never scans again (see `each_named_child`).
    scratch: RefCell<TreeCursor<'t>>,
    /// Buffers of collectReferences / providerSelectionFromExpr, taken and
    /// put back by each walk.
    expr_bufs: RefCell<ExprBufs<'t>>,
    /// The queue of emitReferencesInBody, taken and put back the same way.
    body_queue: RefCell<VecDeque<Node<'t>>>,
}

/// A breadth-first walk over one expression: the queue, and the named
/// children of every node it expanded, laid end to end, so a node's later
/// siblings are read from its parent's list (see [`SibPos`]).
#[derive(Default)]
struct ExprBufs<'t> {
    queue: VecDeque<(Node<'t>, SibPos)>,
    flat: Vec<Node<'t>>,
}

/// Where a queued node sits in [`ExprBufs::flat`]: its own index, and the end
/// of its parent's named children there. `ROOT` is the walk's start node,
/// whose parent the walk never listed.
///
/// The reference reads a node's later siblings with `nextNamedSibling`, which
/// tree-sitter answers by finding the node's parent from the root down on
/// every call: a cost per reference that grows with the file. Between two
/// nodes that each have a width the sequence is the same: the next named
/// sibling of a node is the next entry of its parent's named children (both
/// walk the visible tree and never leave the parent). See [`NextNamed`] for a
/// zero-width node.
#[derive(Clone, Copy)]
struct SibPos {
    index: usize,
    end: usize,
}

impl SibPos {
    const ROOT: SibPos = SibPos { index: usize::MAX, end: 0 };
}

/// `n`'s next named siblings, one at a time, as the reference's chain of
/// `nextNamedSibling` calls yields them, read only as far as the caller asks.
///
/// tree-sitter's sibling search (`ts_node__next_sibling`) passes over every
/// child that ends at or before the node's end: a zero-width sibling right
/// after the node is skipped, and a hidden child whose named children are all
/// such is the end of the search. Neither can happen between two nodes that
/// have a width, where the parent's next named child is the answer (a
/// zero-width node is where recovery inserted a MISSING token). So the walker
/// takes the next entry of the parent's list while the node and that entry
/// both have a width, and from the first zero-width one on asks tree-sitter
/// itself. The walk's start node has no listed parent and always asks
/// tree-sitter.
///
/// The widths are looked at in a tree with an error only (`error_tree`). In a
/// clean tree a named node has no width only when it is made of
/// external-scanner tokens that matched nothing: tree-sitter's own lexer never
/// makes an empty token, and this grammar's scanner makes one only for a
/// heredoc identifier and a template literal chunk (`accept_inplace` before
/// any `advance`), which live in a heredoc or a template, never beside a
/// `variable_expr` and never as an attribute. Counted with the reference's
/// parser over 9,035 clean files: 127,984 `variable_expr` nodes, none beside a
/// zero-width named node, and 147,820 attributes, none zero-width (the only
/// zero-width named node is the `config_file` of an empty file).
struct NextNamed<'a, 't> {
    cur: Node<'t>,
    flat: &'a [Node<'t>],
    ask_tree: bool,
    check_width: bool,
}

impl<'a, 't> NextNamed<'a, 't> {
    fn new(n: Node<'t>, pos: SibPos, flat: &'a [Node<'t>], error_tree: bool) -> Self {
        if pos.index == usize::MAX {
            return NextNamed { cur: n, flat: &[], ask_tree: true, check_width: error_tree };
        }
        NextNamed { cur: n, flat: &flat[pos.index + 1..pos.end], ask_tree: false, check_width: error_tree }
    }
}

fn zero_width(n: Node) -> bool {
    n.start_byte() == n.end_byte()
}

impl<'t> Iterator for NextNamed<'_, 't> {
    type Item = Node<'t>;

    fn next(&mut self) -> Option<Node<'t>> {
        if !self.ask_tree {
            if self.check_width && zero_width(self.cur) {
                self.ask_tree = true;
            } else {
                match self.flat.first() {
                    // The parent's last named child: tree-sitter's search
                    // never leaves the parent either.
                    None => return None,
                    Some(&c) if !self.check_width || !zero_width(c) => {
                        self.flat = &self.flat[1..];
                        self.cur = c;
                        return Some(c);
                    }
                    Some(_) => self.ask_tree = true,
                }
            }
        }
        let n = self.cur.next_named_sibling()?;
        self.cur = n;
        Some(n)
    }
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("terraform").ok_or("no terraform grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(terraform) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "terraform")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        // `ctx.filePath.endsWith('.tfvars')` (terraform.ts:211) — case-
        // sensitive on the path as passed, though detectLanguage routes
        // `.TFVARS` here too (lowercased extension).
        is_tfvars: file_path.ends_with(".tfvars"),
        error_tree: tree.root_node().has_error(),
        scratch: RefCell::new(tree.root_node().walk()),
        expr_bufs: RefCell::new(ExprBufs::default()),
        body_queue: RefCell::new(VecDeque::new()),
    };

    // File node (tree-sitter.ts:1193-1209) — terraform has no
    // getBodyDocstring, so no file docstring.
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
    w.stack.push(0);

    // extractFilePackage returns null (no packageTypes); the fn-ref and
    // value-ref flushes are no-ops (no FN_REF_SPECS entry, not in
    // VALUE_REF_LANGS); commonJsRequireRefs is language-gated off.
    let mut cursor = tree.root_node().walk();
    w.visit(&mut cursor, "", "");
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol; Terraform has no re-export imports to discount.
    let errors = if w.error_tree && w.tables.node_count <= 1 {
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
    /// Calls `f` on each named child of `node` in order (the sequence of
    /// `node.namedChildren`) until it returns false, through the scratch
    /// cursor. `f` must not scan children itself: the cursor is borrowed.
    fn each_named_child(&self, node: Node<'t>, mut f: impl FnMut(Node<'t>) -> bool) {
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if !c.goto_first_child() {
            return;
        }
        loop {
            let n = c.node();
            if n.is_named() && !f(n) {
                return;
            }
            if !c.goto_next_sibling() {
                return;
            }
        }
    }

    fn named_children(&self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut out = Vec::new();
        self.each_named_child(node, |c| {
            out.push(c);
            true
        });
        out
    }

    /// The first named child of `kind`.
    fn first_named(&self, node: Node<'t>, kind: &str) -> Option<Node<'t>> {
        let mut found = None;
        self.each_named_child(node, |c| {
            if c.kind() == kind {
                found = Some(c);
                return false;
            }
            true
        });
        found
    }

    /// Queue `n`'s named children in order, each with where it sits among
    /// them (for its later siblings).
    fn enqueue_children(&self, n: Node<'t>, bufs: &mut ExprBufs<'t>) {
        let start = bufs.flat.len();
        let flat = &mut bufs.flat;
        self.each_named_child(n, |c| {
            flat.push(c);
            true
        });
        let end = bufs.flat.len();
        for index in start..end {
            bufs.queue.push_back((bufs.flat[index], SibPos { index, end }));
        }
    }

    /// The expression walks' buffers, emptied; give them back with
    /// `put_expr_bufs`. A nested take gets fresh ones.
    fn take_expr_bufs(&self) -> ExprBufs<'t> {
        let mut bufs = std::mem::take(&mut *self.expr_bufs.borrow_mut());
        bufs.queue.clear();
        bufs.flat.clear();
        bufs
    }

    fn put_expr_bufs(&self, bufs: ExprBufs<'t>) {
        *self.expr_bufs.borrow_mut() = bufs;
    }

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
    fn file_row(&self) -> u32 {
        // ctx.nodeStack[0] — the file node.
        self.stack.first().copied().unwrap_or(0)
    }

    fn pending_at(&self, name: String, kind: &'static str, node: Node) -> PendingRef {
        PendingRef { name, kind, line: self.line_of(node), column: self.col_of(node) }
    }

    fn push_ref(&mut self, from_row: u32, r: &PendingRef) {
        let name_ref = self.arena.put(&r.name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: edge_kind_index(r.kind).unwrap(),
            line: r.line,
            column: r.column,
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    // --- createNode (tree-sitter.ts:2235-2314) ---------------------------
    // Every terraform call passes `qualifiedName` + `signature` in extra (so
    // buildQualifiedName's result is overwritten), and declaration blocks pass
    // `isExported` explicitly (true for variable/output, false otherwise);
    // locals pass no isExported. No resolveBody hook (endLine is the node's),
    // no extractModifiers, no docstring/visibility/static/async.

    fn create_node(
        &mut self,
        kind: &'static str,
        name: &str,
        node: Node<'t>,
        qualified_name: &str,
        signature: &str,
        is_exported: Option<bool>,
    ) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        let mut flags = BoolFlags::default();
        if let Some(v) = is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(qualified_name);
        let id_ref = self.arena.put(&id);
        let sig_ref = self.arena.put(signature);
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

        // Containment edge from the stack top (tree-sitter.ts:2297-2308).
        let parent_row = *self.stack.last().unwrap_or(&0);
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

    // --- the walk (tree-sitter.ts:1749-1768, 2222-2229) -------------------
    // Hook first (consumed → return; scanFnRefSubtree is a no-op without an
    // fn-ref spec). Every ladder branch is dead for terraform (all type lists
    // empty, no HCL kind in INSTANTIATION_KINDS, no language branch), so an
    // unconsumed node just recurses over its named children in order.

    /// `parent_kind` / `grand_kind` are the kinds of the node's parent and
    /// grandparent ("" above the root). The walk reaches every node through
    /// its parent's named children, so they are exactly what the reference's
    /// `node.parent` reads — without tree-sitter's parent lookup, which
    /// descends from the root on every call.
    ///
    /// One cursor serves the whole walk (`cursor` is at the visited node on
    /// entry and on return): a cursor per node is an allocation per node.
    fn visit(&mut self, cursor: &mut TreeCursor<'t>, parent_kind: &'static str, grand_kind: &'static str) {
        stack_guard!();
        let node = cursor.node();
        let kind = node.kind();
        if self.hook(node, kind, parent_kind, grand_kind) {
            return;
        }
        if cursor.goto_first_child() {
            loop {
                if cursor.node().is_named() {
                    self.visit(cursor, kind, parent_kind);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
            cursor.goto_parent();
        }
    }

    /// The visitNode hook (terraform.ts:203-329). Returns true when consumed.
    fn hook(&mut self, node: Node<'t>, kind: &'static str, parent_kind: &'static str, grand_kind: &'static str) -> bool {
        stack_guard!();
        if kind != "block" {
            // .tfvars: a top-level `name = value` sets root variable `name` —
            // a `var.<name>` ref from the FILE at the attribute. Consumed even
            // when no identifier is found (terraform.ts:209-227).
            if kind == "attribute" && self.is_tfvars {
                // `node.parent?.type === 'body' && node.parent.parent?.type ===
                // 'config_file'`. tree-sitter finds a node's parent by its
                // range and then by its id, so for a node with a width it is
                // the node the walk came from; a zero-width attribute (all
                // its tokens MISSING) asks tree-sitter.
                let top = if self.error_tree && zero_width(node) {
                    let parent = node.parent();
                    parent.is_some_and(|p| p.kind() == "body")
                        && parent.and_then(|p| p.parent()).is_some_and(|g| g.kind() == "config_file")
                } else {
                    parent_kind == "body" && grand_kind == "config_file"
                };
                if top {
                    if let Some(id_node) = self.first_named(node, "identifier") {
                        let r = self.pending_at(format!("var.{}", self.text(id_node)), "references", node);
                        let file_row = self.file_row();
                        self.push_ref(file_row, &r);
                    }
                    return true;
                }
            }
            return false;
        }

        let (block_type, labels) = match self.read_block_header(node) {
            Some(h) => h,
            None => return false,
        };
        let body = self.first_named(node, "body");

        // locals { … }: every attribute its own constant (terraform.ts:239-242).
        if block_type == "locals" && labels.is_empty() {
            self.emit_locals(body);
            return true;
        }

        // terraform { … } settings: nothing (terraform.ts:245-247).
        if block_type == "terraform" && labels.is_empty() {
            return true;
        }

        // moved / import / removed (terraform.ts:255-261) and assert
        // (terraform.ts:267-273): refs anchored to the FILE, `:`-scoped ones
        // dropped.
        if matches!(block_type, "moved" | "import" | "removed" | "assert") && labels.is_empty() {
            if let Some(body) = body {
                let file_row = self.file_row();
                self.emit_references_in_body(body, file_row, true, None);
            }
            return true;
        }

        let mut decl = match describe_block(block_type, &labels) {
            Some(d) => d,
            None => return false,
        };

        // provider "aws" { alias = "east" } → `aws.east` (terraform.ts:286-293).
        if block_type == "provider" && !labels[0].is_empty() {
            if let Some(body) = body {
                if let Some(alias) = self.read_string_attr(body, "alias") {
                    if !alias.is_empty() {
                        decl.name = format!("{}.{}", labels[0], alias);
                        decl.qualified_name = format!("provider.{}.{}", labels[0], alias);
                        decl.signature = format!("provider \"{}\" alias=\"{}\"", labels[0], alias);
                    }
                }
            }
        }

        let row = match self.create_node(
            decl.kind,
            &decl.name,
            node,
            &decl.qualified_name,
            &decl.signature,
            Some(decl.kind == "variable"),
        ) {
            Some(r) => r,
            None => return true,
        };

        if let Some(body) = body {
            self.stack.push(row);
            let mut skip_top: Option<&str> = None;
            if block_type == "resource" || block_type == "data" {
                self.emit_provider_selection_ref(body, row);
                skip_top = Some("provider");
            }
            if block_type == "module" {
                self.emit_module_providers_refs(body, row);
                skip_top = Some("providers");
            }
            self.emit_references_in_body(body, row, false, skip_top);
            if block_type == "module" && !labels[0].is_empty() {
                let module_name = labels[0].to_string();
                self.emit_module_wiring(&module_name, node, body, row);
            }
            self.stack.pop();
        }
        true
    }

    /// readBlockHeader (terraform.ts:51-70): the first named child must be an
    /// `identifier` (the type); labels are the following `string_lit` /
    /// `identifier` named children up to the first other named child — a
    /// comment there ends the run.
    fn read_block_header(&self, block: Node<'t>) -> Option<(&'t str, Vec<&'t str>)> {
        let mut first: Option<Node<'t>> = None;
        let mut label_nodes: Vec<Node<'t>> = Vec::new();
        self.each_named_child(block, |child| {
            if first.is_none() {
                first = Some(child);
                return child.kind() == "identifier";
            }
            match child.kind() {
                "string_lit" | "identifier" => {
                    label_nodes.push(child);
                    true
                }
                _ => false,
            }
        });
        let first = first?;
        if first.kind() != "identifier" {
            return None;
        }
        let block_type = self.text(first);
        let labels: Vec<&'t str> = label_nodes
            .iter()
            .map(|child| match child.kind() {
                "string_lit" => self.string_lit_value(*child),
                _ => self.text(*child),
            })
            .collect();
        Some((block_type, labels))
    }

    /// stringLitValue (terraform.ts:42-48): the first `template_literal`
    /// child's text verbatim, else "".
    fn string_lit_value(&self, node: Node<'t>) -> &'t str {
        match self.first_named(node, "template_literal") {
            Some(lit) => self.text(lit),
            None => "",
        }
    }

    /// emitLocals (terraform.ts:473-506).
    fn emit_locals(&mut self, body: Option<Node<'t>>) {
        stack_guard!();
        let body = match body {
            Some(b) => b,
            None => return,
        };
        for attr in self.named_children(body) {
            if attr.kind() != "attribute" {
                continue;
            }
            let id_node = match self.first_named(attr, "identifier") {
                Some(n) => n,
                None => continue,
            };
            let name = self.text(id_node);
            let qn = format!("local.{name}");
            let row = match self.create_node("constant", name, attr, &qn, &qn, None) {
                Some(r) => r,
                None => continue,
            };
            if let Some(expr) = self.first_named(attr, "expression") {
                self.stack.push(row);
                let refs = self.collect_references(expr);
                for r in &refs {
                    self.push_ref(row, r);
                }
                self.stack.pop();
            }
        }
    }

    /// emitReferencesInBody (terraform.ts:515-550): breadth-first over the
    /// body's named children; each `expression` met is handed to
    /// collectReferences (its own breadth-first walk) and not descended.
    fn emit_references_in_body(
        &mut self,
        body: Node<'t>,
        from_row: u32,
        suppress_scoped: bool,
        skip_top_attr: Option<&str>,
    ) {
        stack_guard!();
        let mut queue = std::mem::take(&mut *self.body_queue.borrow_mut());
        queue.clear();
        self.each_named_child(body, |c| {
            queue.push_back(c);
            true
        });
        if let Some(skip) = skip_top_attr {
            queue.retain(|c| {
                if c.kind() != "attribute" {
                    return true;
                }
                match self.first_named(*c, "identifier") {
                    Some(id) => self.text(id) != skip,
                    None => true,
                }
            });
        }
        let mut out: Vec<PendingRef> = Vec::new();
        while let Some(n) = queue.pop_front() {
            if n.kind() == "expression" {
                for r in self.collect_references(n) {
                    if suppress_scoped && r.name.contains(':') {
                        continue;
                    }
                    out.push(r);
                }
                continue;
            }
            self.each_named_child(n, |c| {
                queue.push_back(c);
                true
            });
        }
        *self.body_queue.borrow_mut() = queue;
        for r in &out {
            self.push_ref(from_row, r);
        }
    }

    /// collectReferences (terraform.ts:89-109): breadth-first over the
    /// expression; each `variable_expr` emits through
    /// emitRefFromVariableExpr, and the walk still descends everywhere.
    fn collect_references(&self, expr: Node<'t>) -> Vec<PendingRef> {
        let mut out = Vec::new();
        let mut bufs = self.take_expr_bufs();
        bufs.queue.push_back((expr, SibPos::ROOT));
        while let Some((n, pos)) = bufs.queue.pop_front() {
            if n.kind() == "variable_expr" {
                self.emit_ref_from_variable_expr(n, NextNamed::new(n, pos, &bufs.flat, self.error_tree), &mut out);
            }
            self.enqueue_children(n, &mut bufs);
        }
        self.put_expr_bufs(bufs);
        out
    }

    /// emitRefFromVariableExpr + qualifyReference (terraform.ts:111-183).
    /// `later` is the variable_expr's next named siblings in order — the
    /// chain the reference walks with nextNamedSibling.
    fn emit_ref_from_variable_expr(&self, var_expr: Node<'t>, later: NextNamed<'_, 't>, out: &mut Vec<PendingRef>) {
        let id = match self.first_named(var_expr, "identifier") {
            Some(i) => i,
            None => return,
        };
        let head = self.text(id);
        if is_builtin_head(head) {
            return;
        }
        // The chain's get_attr / index / splat siblings live on the parent.
        let mut attrs: Vec<&'t str> = Vec::new();
        for c in later {
            let kind = c.kind();
            if kind == "get_attr" {
                match self.first_named(c, "identifier") {
                    Some(attr_id) => attrs.push(self.text(attr_id)),
                    None => break,
                }
            } else if !is_index_like(kind) {
                break;
            }
        }

        let line = self.line_of(var_expr);
        let column = self.col_of(var_expr);
        let mut push = |name: String| out.push(PendingRef { name, kind: "references", line, column });
        let a0 = attrs.first().copied().unwrap_or("");
        let a1 = attrs.get(1).copied().unwrap_or("");
        let a2 = attrs.get(2).copied().unwrap_or("");
        match head {
            "var" => {
                if !a0.is_empty() {
                    push(format!("var.{a0}"));
                }
            }
            "local" => {
                if !a0.is_empty() {
                    push(format!("local.{a0}"));
                }
            }
            "module" => {
                if a0.is_empty() {
                    return;
                }
                push(format!("module.{a0}"));
                if !a1.is_empty() {
                    push(format!("module.{a0}:output.{a1}"));
                }
                if a1 == "outputs" && !a2.is_empty() {
                    push(format!("module.{a0}:remote-output.{a2}"));
                }
            }
            "data" => {
                if !a0.is_empty() && !a1.is_empty() {
                    push(format!("data.{a0}.{a1}"));
                }
            }
            _ => {
                if !a0.is_empty() {
                    push(format!("{head}.{a0}"));
                }
            }
        }
    }

    /// readStringAttr (terraform.ts:555-565): the FIRST direct attribute
    /// named `name` → the first string_lit anywhere under its expression.
    fn read_string_attr(&self, body: Node<'t>, name: &str) -> Option<&'t str> {
        for attr in self.named_children(body) {
            if attr.kind() != "attribute" {
                continue;
            }
            match self.first_named(attr, "identifier") {
                Some(id) if self.text(id) == name => {}
                _ => continue,
            }
            let lit = self.first_named(attr, "expression").and_then(|e| self.find_string_lit(e));
            return lit.map(|l| self.string_lit_value(l));
        }
        None
    }

    /// emitProviderSelectionRef (terraform.ts:573-596): the FIRST direct
    /// `provider` attribute only.
    fn emit_provider_selection_ref(&mut self, body: Node<'t>, from_row: u32) {
        for attr in self.named_children(body) {
            if attr.kind() != "attribute" {
                continue;
            }
            match self.first_named(attr, "identifier") {
                Some(id) if self.text(id) == "provider" => {}
                _ => continue,
            }
            let expr = match self.first_named(attr, "expression") {
                Some(e) => e,
                None => return,
            };
            // `if (sel)`: a head that is a zero-width MISSING identifier is
            // the empty string, and no selection.
            if let Some(sel) = self.provider_selection_from_expr(expr).filter(|s| !s.is_empty()) {
                let r = self.pending_at(format!("provider.{sel}"), "references", attr);
                self.push_ref(from_row, &r);
            }
            return;
        }
    }

    /// emitModuleProvidersRefs (terraform.ts:603-637): the FIRST direct
    /// `providers` attribute; breadth-first to each object_elem, whose `val`
    /// field is read (and not descended).
    fn emit_module_providers_refs(&mut self, body: Node<'t>, from_row: u32) {
        for attr in self.named_children(body) {
            if attr.kind() != "attribute" {
                continue;
            }
            match self.first_named(attr, "identifier") {
                Some(id) if self.text(id) == "providers" => {}
                _ => continue,
            }
            let mut out: Vec<PendingRef> = Vec::new();
            let mut queue: VecDeque<Node<'t>> = VecDeque::new();
            queue.push_back(attr);
            while let Some(n) = queue.pop_front() {
                if n.kind() == "object_elem" {
                    if let Some(val) = n.child_by_field_name("val") {
                        // `if (sel)`: the empty string is no selection.
                        if let Some(sel) = self.provider_selection_from_expr(val).filter(|s| !s.is_empty()) {
                            out.push(self.pending_at(format!("provider.{sel}"), "references", n));
                        }
                    }
                    continue;
                }
                self.each_named_child(n, |c| {
                    queue.push_back(c);
                    true
                });
            }
            for r in &out {
                self.push_ref(from_row, r);
            }
            return;
        }
    }

    /// providerSelectionFromExpr (terraform.ts:644-667): breadth-first to the
    /// first variable_expr (`aws`, `aws.east`); a function call, conditional
    /// or for-expression met first means dynamic → None.
    fn provider_selection_from_expr(&self, expr: Node<'t>) -> Option<String> {
        let mut bufs = self.take_expr_bufs();
        let sel = self.provider_selection_in(expr, &mut bufs);
        self.put_expr_bufs(bufs);
        sel
    }

    fn provider_selection_in(&self, expr: Node<'t>, bufs: &mut ExprBufs<'t>) -> Option<String> {
        bufs.queue.push_back((expr, SibPos::ROOT));
        while let Some((n, pos)) = bufs.queue.pop_front() {
            let kind = n.kind();
            if kind == "variable_expr" {
                let id = self.first_named(n, "identifier")?;
                let head = self.text(id);
                let mut later = NextNamed::new(n, pos, &bufs.flat, self.error_tree);
                if let Some(next) = later.next() {
                    if next.kind() == "get_attr" {
                        // A second segment means something dynamic — bail.
                        let attr_id = self.first_named(next, "identifier")?;
                        if later.next().is_some() {
                            return None;
                        }
                        return Some(format!("{head}.{}", self.text(attr_id)));
                    }
                    return None;
                }
                return Some(head.to_string());
            }
            if kind == "function_call" || kind == "conditional" || kind == "for_expr" {
                return None;
            }
            self.enqueue_children(n, bufs);
        }
        None
    }

    /// emitModuleWiring (terraform.ts:353-389): every direct attribute in
    /// order — each local-path `source` emits `module.M:file` (imports, at
    /// the BLOCK), meta-arguments are skipped, every other attribute emits
    /// `module.M:var.<attr>` at the attribute.
    fn emit_module_wiring(&mut self, module_name: &str, block: Node<'t>, body: Node<'t>, from_row: u32) {
        let mut out: Vec<PendingRef> = Vec::new();
        for attr in self.named_children(body) {
            if attr.kind() != "attribute" {
                continue;
            }
            let id_node = match self.first_named(attr, "identifier") {
                Some(n) => n,
                None => continue,
            };
            let attr_name = self.text(id_node);
            if attr_name == "source" {
                let lit = self.first_named(attr, "expression").and_then(|e| self.find_string_lit(e));
                let source = lit.map(|l| self.string_lit_value(l)).unwrap_or("");
                if source.starts_with("./") || source.starts_with("../") {
                    out.push(self.pending_at(format!("module.{module_name}:file"), "imports", block));
                }
                continue;
            }
            if is_module_meta_arg(attr_name) {
                continue;
            }
            out.push(self.pending_at(format!("module.{module_name}:var.{attr_name}"), "references", attr));
        }
        for r in &out {
            self.push_ref(from_row, r);
        }
    }

    /// findStringLit (terraform.ts:392-402): the first string_lit anywhere
    /// under an expression, breadth-first.
    fn find_string_lit(&self, expr: Node<'t>) -> Option<Node<'t>> {
        let mut queue: VecDeque<Node<'t>> = VecDeque::new();
        queue.push_back(expr);
        while let Some(n) = queue.pop_front() {
            if n.kind() == "string_lit" {
                return Some(n);
            }
            self.each_named_child(n, |c| {
                queue.push_back(c);
                true
            });
        }
        None
    }
}

/// describeBlock (terraform.ts:411-471). `labels[i]` falsy (absent or "")
/// declines exactly as the JS `!first` checks do.
fn describe_block(block_type: &str, labels: &[&str]) -> Option<BlockDecl> {
    let first = labels.first().copied().unwrap_or("");
    let second = labels.get(1).copied().unwrap_or("");
    match block_type {
        "resource" => {
            if first.is_empty() || second.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "class",
                name: format!("{first}.{second}"),
                qualified_name: format!("{first}.{second}"),
                signature: format!("resource \"{first}\" \"{second}\""),
            })
        }
        "data" => {
            if first.is_empty() || second.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "class",
                name: format!("{first}.{second}"),
                qualified_name: format!("data.{first}.{second}"),
                signature: format!("data \"{first}\" \"{second}\""),
            })
        }
        "module" => {
            if first.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "module",
                name: first.to_string(),
                qualified_name: format!("module.{first}"),
                signature: format!("module \"{first}\""),
            })
        }
        "variable" => {
            if first.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "variable",
                name: first.to_string(),
                qualified_name: format!("var.{first}"),
                signature: format!("variable \"{first}\""),
            })
        }
        "output" => {
            if first.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "variable",
                name: first.to_string(),
                qualified_name: format!("output.{first}"),
                signature: format!("output \"{first}\""),
            })
        }
        "provider" => {
            if first.is_empty() {
                return None;
            }
            Some(BlockDecl {
                kind: "namespace",
                name: first.to_string(),
                qualified_name: format!("provider.{first}"),
                signature: format!("provider \"{first}\""),
            })
        }
        _ => None,
    }
}
