//! Erlang extraction — a faithful Rust port of the Erlang paths of
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus
//! languages/erlang.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/erlang-kernel-port-checklist.md.
//! Erlang is a hook language: every symbol-bearing form goes through the
//! extractor's visitNode hook (functions merged per name/arity across their
//! one-fun_decl-per-clause shape, records with fields, -type/-opaque,
//! -define constants, -behaviour, the OTP `.app`/`.app.src` application
//! tuple); the generic ladder only ever reaches extractImport and the erlang
//! branch of extractCall; function clauses and macro replacements are walked
//! by visitFunctionBody, which for Erlang is "extractCall on every call type,
//! pre-order". Value refs, fn-refs, static-member reads and type annotations
//! are all language-gated off.
//!
//! Two deliberate implementation differences, same output: the reference
//! reads `node.parent` / `previousNamedSibling`, which tree-sitter answers by
//! walking the parent's children from the first (quadratic over a file of
//! many forms); this walker passes parents down and looks a top-level form's
//! previous siblings up by index. And the reference keeps its per-file facts
//! (export set, last function) in module state that outlives the file — the
//! walker computes them per call, which equals the reference's first
//! extraction of a path (checklist Q1).
//! Positions in UTF-16 code units. Files with parse errors defer to wasm.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, NODE_ROW_SIZE, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser};

/// ERLANG_PREDEFINED_MACROS (tree-sitter.ts:100).
fn is_predefined_macro(name: &str) -> bool {
    matches!(
        name,
        "MODULE"
            | "MODULE_STRING"
            | "FILE"
            | "LINE"
            | "MACHINE"
            | "FUNCTION_NAME"
            | "FUNCTION_ARITY"
            | "OTP_RELEASE"
            | "FEATURE_AVAILABLE"
            | "FEATURE_ENABLED"
    )
}

/// ERLANG_MFA_CALLS (tree-sitter.ts:106).
fn is_mfa_call(key: &str) -> bool {
    matches!(
        key,
        "spawn"
            | "spawn_link"
            | "spawn_monitor"
            | "spawn_opt"
            | "apply"
            | "erlang:spawn"
            | "erlang:spawn_link"
            | "erlang:spawn_monitor"
            | "erlang:spawn_opt"
            | "erlang:apply"
            | "proc_lib:spawn"
            | "proc_lib:spawn_link"
            | "proc_lib:spawn_opt"
            | "proc_lib:start"
            | "proc_lib:start_link"
            | "timer:apply_after"
            | "timer:apply_interval"
            | "rpc:call"
            | "rpc:cast"
            | "rpc:async_call"
            | "erpc:call"
            | "erpc:cast"
    )
}

/// erlangExtractor.callTypes (erlang.ts:312).
fn is_call_type(kind: &str) -> bool {
    matches!(
        kind,
        "call"
            | "internal_fun"
            | "external_fun"
            | "record_expr"
            | "record_update_expr"
            | "record_index_expr"
            | "record_field_expr"
            | "macro_call_expr"
    )
}

/// erlangExtractor.importTypes (erlang.ts:311).
fn is_import_type(kind: &str) -> bool {
    matches!(kind, "import_attribute" | "pp_include" | "pp_include_lib")
}

/// JS `\s` (and what String.prototype.trim strips): WhiteSpace plus
/// LineTerminator. Not `char::is_whitespace`, which adds U+0085 and lacks
/// U+FEFF.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{000B}'
            | '\u{000C}'
            | '\r'
            | ' '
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

/// JS `s.trim()`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// collapseWs (erlang.ts:41): `text.replace(/\s+/g, ' ').trim()`.
fn collapse_ws(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for c in text.chars() {
        if is_js_space(c) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    // Every whitespace run is now one ' ', so trimming ' ' is JS trim().
    out.trim_matches(' ').to_string()
}

/// `.slice(0, n)` in UTF-16 units, as it reaches the database. Where the cut
/// falls inside a surrogate pair, the reference keeps the lone high
/// surrogate, which no Rust string (and no UTF-8 arena) can hold, and which
/// node:sqlite stores as U+FFFD: so the walker ends the slice with U+FFFD,
/// and the stored bytes are the reference's (checklist Q9). The decoded
/// ExtractionResult still differs in that one code unit (U+FFFD against a
/// lone U+D83D), which only a wire change could carry.
fn slice16(s: &str, n: usize) -> String {
    let (mut out, _) = util::slice_utf16(s, n);
    if let Some(next) = s[out.len()..].chars().next() {
        if next.len_utf16() == 2 && out.encode_utf16().count() + 1 == n {
            out.push('\u{FFFD}');
        }
    }
    out
}

/// A pattern's trailing `\s?`, after the `at` bytes it has matched so far:
/// the byte length of the whole match.
fn js_opt_space(s: &str, at: usize) -> usize {
    match s[at..].chars().next() {
        Some(c) if is_js_space(c) => at + c.len_utf8(),
        _ => at,
    }
}

/// `^\/\/[/!]?\s?`
fn strip_slashes(s: &str) -> Option<usize> {
    if !s.starts_with("//") {
        return None;
    }
    let at = if s[2..].starts_with(['/', '!']) { 3 } else { 2 };
    Some(js_opt_space(s, at))
}

/// `^--\s?`
fn strip_dashes(s: &str) -> Option<usize> {
    s.starts_with("--").then(|| js_opt_space(s, 2))
}

/// `^#\s?`
fn strip_hash(s: &str) -> Option<usize> {
    s.starts_with('#').then(|| js_opt_space(s, 1))
}

/// `^%+\s?`
fn strip_percent(s: &str) -> Option<usize> {
    let run = s.len() - s.trim_start_matches('%').len();
    (run > 0).then(|| js_opt_space(s, run))
}

/// `^\s*\*\s?` at byte `pos` of `s` — the greedy `\s*` may cross line
/// terminators (the CRLF shape that leaves a bare `\r`, see docstring.rs);
/// `*` is not a space, so greedy-then-`\*` needs no backtracking.
///
/// `run` is the last whitespace run scanned, `(start, end)` in bytes. The
/// pattern is tried after every line terminator, and a run of n terminators
/// holds n line starts whose `\s*` all end at the same place: scanning it
/// again from each would cost n^2. Every character in `start..end` is a JS
/// space, so from any `pos` in `start..=end` the run ends at `end`.
fn strip_star_at(s: &str, pos: usize, run: &mut Option<(usize, usize)>) -> Option<usize> {
    let end = match *run {
        Some((start, end)) if start <= pos && pos <= end => end,
        _ => {
            let end = pos + (s[pos..].len() - s[pos..].trim_start_matches(is_js_space).len());
            *run = Some((pos, end));
            end
        }
    };
    s[end..].starts_with('*').then(|| js_opt_space(s, end + 1) - pos)
}

fn is_js_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// JS `s.replace(/^<pat>/gm, '')`: the pattern tried at 0 and after every
/// JS line terminator of the ORIGINAL string, resuming after each match.
/// No strip matches empty, so there is no empty-match step. `pat(s, pos)` is
/// one `^<pat>` tried at byte `pos` of `s`, with JS `\s` (`is_js_space`): the
/// length in bytes it matches from `pos`.
fn js_multiline_strip(s: &str, mut pat: impl FnMut(&str, usize) -> Option<usize>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0usize;
    let mut pos = 0usize;
    let mut prev: Option<char> = None;
    while pos <= s.len() {
        if pos == 0 || prev.is_some_and(is_js_line_terminator) {
            if let Some(len) = pat(s, pos) {
                out.push_str(&s[last..pos]);
                last = pos + len;
                prev = s[..last].chars().next_back();
                pos = last;
                continue;
            }
        }
        match s[pos..].chars().next() {
            Some(c) => {
                pos += c.len_utf8();
                prev = Some(c);
            }
            None => break,
        }
    }
    out.push_str(&s[last..]);
    out
}

/// cleanCommentMarkers (tree-sitter-helpers.ts:186) for an Erlang comment,
/// with JS `trim()` and `\s` — the shared docstring::clean_comment_markers
/// uses Rust's, which count U+0085 as a space and U+FEFF as none, the
/// reverse of JS. An Erlang comment is `%[^\n]*` (grammar.js), so after
/// trim() it starts with `%` and none of the block-opener branches
/// (`/*`, `--[`, `(*`, `{`) can fire; the five line strips all can, after
/// any `\r`, U+2028 or U+2029 inside the comment.
fn clean_comment_markers(comment: &str) -> String {
    let s = js_trim(comment);
    let s = js_multiline_strip(s, |t, p| strip_slashes(&t[p..]));
    let s = js_multiline_strip(&s, |t, p| strip_dashes(&t[p..]));
    let s = js_multiline_strip(&s, |t, p| strip_hash(&t[p..]));
    let s = js_multiline_strip(&s, |t, p| strip_percent(&t[p..]));
    let mut run = None;
    let s = js_multiline_strip(&s, |t, p| strip_star_at(t, p, &mut run));
    js_trim(&s).to_string()
}

fn is_app_file(file_path: &str) -> bool {
    // /\.app(?:\.src)?$/i
    let lower = file_path.to_ascii_lowercase();
    lower.ends_with(".app") || lower.ends_with(".app.src")
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

/// The exports memo (moduleExports, erlang.ts:71).
enum Exports {
    All,
    Set(HashSet<String>),
}

struct NodeExtras {
    docstring: Option<String>,
    signature: Option<String>,
    is_exported: Option<bool>,
}

impl NodeExtras {
    fn none() -> Self {
        NodeExtras { docstring: None, signature: None, is_exported: None }
    }
    fn sig(signature: Option<String>) -> Self {
        NodeExtras { docstring: None, signature, is_exported: None }
    }
}

/// The last function created (erlang.ts:66-69): continuation clauses of the
/// same name AND arity attach to it.
struct LastFn {
    name: String,
    arity: usize,
    row: u32,
    end_line: u32,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// The root's named children, in order (comments included) — the
    /// siblings `previousNamedSibling` walks for a top-level form.
    forms: Vec<Node<'t>>,
    /// Index in `forms` of each top-level form, by node id.
    form_index: HashMap<usize, usize>,
    exports: Option<Exports>,
    last_fn: Option<LastFn>,
    /// gen_server target macro tables (tree-sitter.ts:5901-5944), built once.
    server_macros: Option<(HashSet<&'t str>, HashMap<&'t str, String>)>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("erlang").ok_or("no erlang grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(erlang) failed: {e}"))?;
    let tree = crate::parse_budget::parse(&mut parser, source)?;
    let root = tree.root_node();
    if root.has_error() {
        return Err("defer: parse tree contains errors — wasm recovery is canonical".to_string());
    }

    let forms: Vec<Node> = {
        let mut cursor = root.walk();
        root.named_children(&mut cursor).collect()
    };
    let form_index: HashMap<usize, usize> = forms.iter().enumerate().map(|(i, n)| (n.id(), i)).collect();

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        forms,
        form_index,
        exports: None,
        last_fn: None,
        server_macros: None,
    };

    // File node (tree-sitter.ts:1193-1209) — no getBodyDocstring for Erlang.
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

    // extractFilePackage (tree-sitter.ts:2333): the FIRST module_attribute
    // among the root's named children → a namespace node pushed for the
    // whole walk.
    let mut pushed_ns = false;
    let module_form = w.forms.iter().copied().find(|f| f.kind() == "module_attribute");
    if let Some(m) = module_form {
        if let Some(name_node) = m.child_by_field_name("name") {
            let pkg = w.atom_text(name_node).to_string();
            if !pkg.is_empty() {
                if let Some(row) = w.create_node("namespace", &pkg, m, NodeExtras::none(), None) {
                    w.stack.push(Scope { row, kind: "namespace", name: pkg });
                    pushed_ns = true;
                }
            }
        }
    }

    w.visit(root, None);

    // flushFnRefCandidates / flushValueRefs / flushPascalReads emit nothing
    // for Erlang (no fnRefSpec, VALUE_REF_LANGS gate); no CommonJS requires.
    if pushed_ns {
        w.stack.pop();
    }
    w.stack.pop();

    let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let meta = build_meta(&w.tables, w.arena.len(), NONE_STR, duration_ms);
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

    /// atomText (erlang.ts:37): quoted-atom quotes stripped (`'EXIT'` →
    /// `EXIT`; `''` → empty).
    fn atom_text(&self, node: Node) -> &'t str {
        let t = self.text(node);
        if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
            &t[1..t.len() - 1]
        } else {
            t
        }
    }

    /// namedArgCount (tree-sitter-helpers.ts:209): named children minus
    /// comments.
    fn named_arg_count(node: Option<Node>) -> usize {
        match node {
            None => 0,
            Some(n) => {
                let mut cursor = n.walk();
                n.named_children(&mut cursor).filter(|c| c.kind() != "comment").count()
            }
        }
    }

    fn named_children(node: Node<'t>) -> Vec<Node<'t>> {
        let mut cursor = node.walk();
        node.named_children(&mut cursor).collect()
    }

    fn push_ref(&mut self, from_row: u32, name: &str, kind: &str, node: Node) {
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

    // --- createNode (tree-sitter.ts:2235) ----------------------------------

    fn create_node(
        &mut self,
        kind: &'static str,
        name: &str,
        node: Node<'t>,
        extras: NodeExtras,
        qn_suffix: Option<&str>,
    ) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        // buildQualifiedName (tree-sitter.ts:2394): non-file stack names
        // joined `::` (no namespacePrefix / objectPathOwners for Erlang).
        let mut qualified = String::new();
        for s in &self.stack {
            if s.kind != "file" {
                qualified.push_str(&s.name);
                qualified.push_str("::");
            }
        }
        qualified.push_str(name);
        if let Some(suffix) = qn_suffix {
            qualified.push_str(suffix);
        }

        let mut flags = BoolFlags::default();
        if let Some(e) = extras.is_exported {
            flags.set(FLAG_IS_EXPORTED, e);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = self.arena.put_opt(extras.docstring.as_deref());
        let sig_ref = self.arena.put_opt(extras.signature.as_deref());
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
            docstring: doc_ref,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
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

    /// Overwrite a node row's endLine (the continuation clause's
    /// `n.endLine = …`, erlang.ts:150). The u32 at byte 8 of the row.
    fn set_end_line(&mut self, row: u32, end_line: u32) {
        let at = row as usize * NODE_ROW_SIZE + 8;
        self.tables.nodes[at..at + 4].copy_from_slice(&end_line.to_le_bytes());
    }

    // --- top-level form siblings ---------------------------------------------

    /// `node.previousNamedSibling` for a top-level form, by index (every
    /// hook that reads siblings runs on a root child in a clean tree; any
    /// other node falls back to tree-sitter's own walk).
    fn prev_named(&self, node: Node<'t>) -> Option<Node<'t>> {
        match self.form_index.get(&node.id()) {
            Some(&i) if i < self.forms.len() && self.forms[i].id() == node.id() => {
                if i == 0 {
                    None
                } else {
                    Some(self.forms[i - 1])
                }
            }
            _ => node.prev_named_sibling(),
        }
    }

    /// getPrecedingDocstring(node, source) with default options
    /// (tree-sitter-helpers.ts:256). No DOCSTRING_WRAPPER_TYPES parent is an
    /// Erlang kind, so the anchor is the node itself.
    fn preceding_docstring(&self, node: Node<'t>) -> Option<String> {
        // `prev_named` is tree-sitter's own walk for a node that is not a
        // top-level form.
        let mut comments: Vec<Node<'t>> = Vec::new();
        let mut sibling = self.prev_named(node);
        while let Some(s) = sibling {
            if matches!(s.kind(), "comment" | "line_comment" | "block_comment" | "documentation_comment") {
                comments.push(s);
                sibling = self.prev_named(s);
            } else {
                break;
            }
        }
        if comments.is_empty() {
            return None;
        }
        comments.reverse();
        let joined = comments
            .iter()
            .map(|c| clean_comment_markers(self.text(*c)))
            .collect::<Vec<_>>()
            .join("\n");
        Some(js_trim(&joined).to_string())
    }

    // --- the dispatch walk (tree-sitter.ts:1749-2230) ----------------------
    // Hook first (consumed → return; scanFnRefSubtree is a no-op without a
    // fnRefSpec); else the ladder — for Erlang only importTypes and
    // callTypes match, both followed by the child recursion.

    fn visit(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        stack_guard!();
        if self.hook(node, parent) {
            return;
        }
        let kind = node.kind();
        if is_import_type(kind) {
            self.extract_import(node);
        } else if is_call_type(kind) {
            self.extract_call(node, parent);
        }
        for child in Self::named_children(node) {
            self.visit(child, Some(node));
        }
    }

    /// erlangExtractor.visitNode (erlang.ts:354-387). True when consumed.
    fn hook(&mut self, node: Node<'t>, parent: Option<Node<'t>>) -> bool {
        stack_guard!();
        match node.kind() {
            "fun_decl" => self.handle_fun_decl(node),
            "record_decl" => self.handle_record_decl(node),
            "type_alias" | "opaque" => self.handle_type_alias(node),
            "pp_define" => self.handle_pp_define(node),
            "behaviour_attribute" => self.handle_behaviour(node),
            "spec" | "callback" => true,
            "tuple" => {
                let at_top = parent.map(|p| p.kind() == "source_file").unwrap_or(false);
                if at_top && is_app_file(self.file_path) {
                    if let Some(first) = node.named_child(0) {
                        if first.kind() == "atom" && self.atom_text(first) == "application" {
                            return self.handle_app_resource_tuple(node);
                        }
                    }
                }
                false
            }
            _ => false,
        }
    }

    // --- handleFunDecl (erlang.ts:134-184) ---------------------------------

    /// moduleExports (erlang.ts:71-101), computed once per file.
    fn module_exports(&mut self) -> &Exports {
        if self.exports.is_none() {
            let mut set: HashSet<String> = HashSet::new();
            let mut all = false;
            for i in 0..self.forms.len() {
                let form = self.forms[i];
                if form.kind() == "compile_options_attribute" && self.text(form).contains("export_all") {
                    all = true;
                    break;
                }
                if form.kind() == "export_attribute" {
                    for fa in Self::named_children(form) {
                        if fa.kind() != "fa" {
                            continue;
                        }
                        let fun = match fa.child_by_field_name("fun") {
                            Some(f) => f,
                            None => continue,
                        };
                        let name = self.atom_text(fun);
                        let arity = fa
                            .child_by_field_name("arity")
                            .and_then(|a| a.child_by_field_name("value"))
                            .map(|v| self.text(v));
                        match arity {
                            Some(a) => set.insert(format!("{name}/{a}")),
                            None => set.insert(name.to_string()),
                        };
                    }
                }
            }
            self.exports = Some(if all { Exports::All } else { Exports::Set(set) });
        }
        self.exports.as_ref().unwrap()
    }

    /// nodeArity (erlang.ts:104).
    fn node_arity(with_args: Node) -> usize {
        Self::named_arg_count(with_args.child_by_field_name("args"))
    }

    /// precedingSpec (erlang.ts:114-125).
    fn preceding_spec(&self, node: Node<'t>, name: &str, arity: usize) -> Option<Node<'t>> {
        let mut prev = self.prev_named(node);
        while let Some(p) = prev {
            if p.kind() == "comment" {
                prev = self.prev_named(p);
            } else {
                break;
            }
        }
        let p = prev?;
        if p.kind() != "spec" {
            return None;
        }
        let spec_fun = p.child_by_field_name("fun")?;
        if self.atom_text(spec_fun) != name {
            return None;
        }
        let sigs: Vec<Node> = Self::named_children(p).into_iter().filter(|c| c.kind() == "type_sig").collect();
        if sigs.is_empty() || sigs.iter().any(|s| Self::node_arity(*s) == arity) {
            Some(p)
        } else {
            None
        }
    }

    /// clauseHeader (erlang.ts:128): the clause text up to its body,
    /// collapsed; None when empty.
    fn clause_header(&self, clause: Node) -> Option<String> {
        let end = clause.child_by_field_name("body").map(|b| b.start_byte()).unwrap_or(clause.end_byte());
        let h = collapse_ws(&self.src[clause.start_byte()..end]);
        if h.is_empty() {
            None
        } else {
            Some(h)
        }
    }

    fn handle_fun_decl(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let clauses: Vec<Node<'t>> =
            Self::named_children(node).into_iter().filter(|c| c.kind() == "function_clause").collect();
        let first = match clauses.first() {
            Some(f) => *f,
            None => return true, // macro-templated clause — no static name
        };
        let name_node = match first.child_by_field_name("name") {
            Some(n) => n,
            None => return true,
        };
        let name = self.atom_text(name_node);
        if name.is_empty() {
            return true;
        }
        let arity = Self::node_arity(first);

        // Continuation clause of the SAME function (same name AND arity).
        let continuation = match &self.last_fn {
            Some(l) if l.name == name && l.arity == arity => Some((l.row, l.end_line)),
            _ => None,
        };
        if let Some((row, end_line)) = continuation {
            let this_end = node.end_position().row as u32 + 1;
            if this_end > end_line {
                self.set_end_line(row, this_end);
                if let Some(l) = self.last_fn.as_mut() {
                    l.end_line = this_end;
                }
            }
            self.stack.push(Scope { row, kind: "function", name: name.to_string() });
            for clause in &clauses {
                self.visit_body(*clause, Some(node));
            }
            self.stack.pop();
            return true;
        }

        let spec = self.preceding_spec(node, name, arity);
        let exported = match self.module_exports() {
            Exports::All => true,
            Exports::Set(s) => s.contains(&format!("{name}/{arity}")) || s.contains(name),
        };
        let docstring = self.preceding_docstring(spec.unwrap_or(node));
        let signature = match spec {
            Some(s) => Some(slice16(&collapse_ws(self.text(s)), 300)),
            None => self.clause_header(first),
        };
        let suffix = format!("/{arity}");
        let row = match self.create_node(
            "function",
            name,
            node,
            NodeExtras { docstring, signature, is_exported: Some(exported) },
            Some(&suffix),
        ) {
            Some(r) => r,
            None => return true,
        };
        self.stack.push(Scope { row, kind: "function", name: name.to_string() });
        for clause in &clauses {
            self.visit_body(*clause, Some(node));
        }
        self.stack.pop();
        self.last_fn = Some(LastFn {
            name: name.to_string(),
            arity,
            row,
            end_line: node.end_position().row as u32 + 1,
        });
        true
    }

    // --- handleRecordDecl (erlang.ts:186-203) ------------------------------

    fn handle_record_decl(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let name_node = match node.child_by_field_name("name") {
            Some(n) => n,
            None => return true,
        };
        let name = self.atom_text(name_node).to_string();
        let docstring = self.preceding_docstring(node);
        let signature = Some(slice16(&collapse_ws(self.text(node)), 300));
        let rec = self.create_node("struct", &name, node, NodeExtras { docstring, signature, is_exported: None }, None);
        if let Some(row) = rec {
            self.stack.push(Scope { row, kind: "struct", name });
            for field in Self::named_children(node) {
                if field.kind() != "record_field" {
                    continue;
                }
                if let Some(field_name) = field.child_by_field_name("name") {
                    let fname = self.atom_text(field_name).to_string();
                    self.create_node("field", &fname, field, NodeExtras::none(), None);
                }
            }
            self.stack.pop();
        }
        true // field types/defaults are type-position exprs — don't descend
    }

    // --- handleTypeAlias (erlang.ts:205-214) -------------------------------

    fn handle_type_alias(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let name_node = node.child_by_field_name("name").and_then(|t| t.child_by_field_name("name"));
        if let Some(n) = name_node {
            let name = self.atom_text(n).to_string();
            let signature = Some(slice16(&collapse_ws(self.text(node)), 200));
            self.create_node("type_alias", &name, node, NodeExtras::sig(signature), None);
        }
        true
    }

    // --- handlePpDefine (erlang.ts:216-237) --------------------------------

    fn handle_pp_define(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let name_node = match node.child_by_field_name("lhs").and_then(|l| l.child_by_field_name("name")) {
            Some(n) => n,
            None => return true,
        };
        let name = self.text(name_node).to_string();
        let signature = Some(slice16(&collapse_ws(self.text(node)), 200));
        let row = self.create_node("constant", &name, node, NodeExtras::sig(signature), None);
        let replacement = node.child_by_field_name("replacement");
        if let (Some(row), Some(replacement)) = (row, replacement) {
            self.stack.push(Scope { row, kind: "constant", name });
            self.visit_body(replacement, Some(node));
            self.stack.pop();
        }
        true
    }

    // --- handleBehaviour (erlang.ts:239-255) -------------------------------

    fn handle_behaviour(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        if let Some(name_node) = node.child_by_field_name("name") {
            if !self.stack.is_empty() {
                let from = self.top_row();
                let name = self.atom_text(name_node);
                self.push_ref(from, name, "implements", node);
            }
        }
        true
    }

    // --- handleAppResourceTuple (erlang.ts:267-301) ------------------------

    fn handle_app_resource_tuple(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        if self.stack.is_empty() {
            return true;
        }
        let from = self.top_row();
        let props = match node.named_child(2) {
            Some(p) if p.kind() == "list" => p,
            _ => return true,
        };
        for prop in Self::named_children(props) {
            if prop.kind() != "tuple" || prop.named_child_count() < 2 {
                continue;
            }
            let key = prop.named_child(0);
            let value = prop.named_child(1);
            let (key, value) = match (key, value) {
                (Some(k), Some(v)) if k.kind() == "atom" => (k, v),
                _ => continue,
            };
            let key_name = self.atom_text(key);
            if key_name == "mod" && value.kind() == "tuple" {
                if let Some(m) = value.named_child(0) {
                    if m.kind() == "atom" {
                        self.app_ref(from, m, "references");
                    }
                }
            } else if (key_name == "applications" || key_name == "included_applications") && value.kind() == "list" {
                for app in Self::named_children(value) {
                    if app.kind() == "atom" {
                        self.app_ref(from, app, "imports");
                    }
                }
            }
        }
        true
    }

    fn app_ref(&mut self, from: u32, name_node: Node, kind: &str) {
        let name = self.atom_text(name_node);
        if name.is_empty() {
            return;
        }
        self.push_ref(from, name, kind, name_node);
    }

    // --- extractImport (tree-sitter.ts:5435-5502) + the erlang hook --------

    fn extract_import(&mut self, node: Node<'t>) {
        stack_guard!();
        let (module_name, signature): (String, String) = if node.kind() == "import_attribute" {
            let module = match node.child_by_field_name("module") {
                Some(m) => m,
                None => return,
            };
            (self.atom_text(module).to_string(), slice16(&collapse_ws(self.text(node)), 200))
        } else {
            // pp_include / pp_include_lib: the FIRST `file` child.
            let file = match node.child_by_field_name("file") {
                Some(f) => f,
                None => return,
            };
            let mut header = self.text(file);
            if let Some(rest) = header.strip_prefix('"') {
                header = rest;
            }
            if let Some(rest) = header.strip_suffix('"') {
                header = rest;
            }
            if header.is_empty() {
                return;
            }
            (header.to_string(), js_trim(self.text(node)).to_string())
        };
        self.create_node("import", &module_name, node, NodeExtras::sig(Some(signature)), None);
        if !module_name.is_empty() && !self.stack.is_empty() {
            let from = self.top_row();
            self.push_ref(from, &module_name, "imports", node);
        }
    }

    // --- visitFunctionBody (tree-sitter.ts:8252-8577) for Erlang -----------
    // callTypes → extractCall, then every named child; nothing else in the
    // body walker applies to an Erlang kind (fun_decl/record_decl cannot
    // occur inside a clause or a macro replacement).

    fn visit_body(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        stack_guard!();
        if is_call_type(node.kind()) {
            self.extract_call(node, parent);
        }
        for child in Self::named_children(node) {
            self.visit_body(child, Some(node));
        }
    }

    // --- extractCall, the erlang branch (tree-sitter.ts:6070-6244) ---------

    fn extract_call(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        stack_guard!();
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        match node.kind() {
            "call" => self.extract_erlang_call(node, parent, caller),
            "internal_fun" | "external_fun" => {
                let fun_node = match node.child_by_field_name("fun") {
                    Some(f) if f.kind() == "atom" => f,
                    _ => return, // fun Mod:F/A with var parts — dynamic
                };
                let mut ref_name = self.atom_text(fun_node).to_string();
                if node.kind() == "external_fun" {
                    let module_atom = node.child_by_field_name("module").and_then(|m| m.child_by_field_name("name"));
                    match module_atom {
                        Some(m) if m.kind() == "atom" => {
                            ref_name = format!("{}::{}", self.atom_text(m), ref_name);
                        }
                        _ => return,
                    }
                }
                if let Some(v) = node.child_by_field_name("arity").and_then(|a| a.child_by_field_name("value")) {
                    ref_name = format!("{}/{}", ref_name, self.text(v));
                }
                self.push_ref(caller, &ref_name, "references", node);
            }
            "macro_call_expr" => {
                let macro_name = match node.child_by_field_name("name") {
                    Some(n) => n,
                    None => return,
                };
                let name = self.text(macro_name);
                if is_predefined_macro(name) {
                    return;
                }
                let kind = if node.child_by_field_name("args").is_some() { "calls" } else { "references" };
                self.push_ref(caller, name, kind, node);
            }
            _ => {
                // record_expr / record_update_expr / record_index_expr / record_field_expr
                let record_atom = node
                    .child_by_field_name("name")
                    .filter(|n| n.kind() == "record_name")
                    .and_then(|n| n.child_by_field_name("name"));
                if let Some(a) = record_atom {
                    if a.kind() == "atom" {
                        let name = self.atom_text(a);
                        self.push_ref(caller, name, "references", node);
                    }
                }
            }
        }
    }

    fn extract_erlang_call(&mut self, node: Node<'t>, parent: Option<Node<'t>>, caller: u32) {
        let mut callee = node.child_by_field_name("expr");
        let mut module_node: Option<Node<'t>> = None;
        // remote(module, fun: call) — the shape the grammar produces; the
        // node-types also permit call(expr: remote).
        if parent.map(|p| p.kind() == "remote").unwrap_or(false) {
            module_node = parent.and_then(|p| p.child_by_field_name("module"));
        } else if let Some(c) = callee.filter(|c| c.kind() == "remote") {
            module_node = c.child_by_field_name("module");
            callee = c.child_by_field_name("fun");
        }
        let callee = match callee {
            Some(c) if c.kind() == "atom" => c,
            _ => return,
        };
        let fn_bare = self.atom_text(callee);
        let mut callee_name = fn_bare.to_string();
        let module_expr = module_node.and_then(|m| m.child_by_field_name("module"));
        let module_atom: Option<&'t str> = match module_expr {
            Some(m) if m.kind() == "atom" => Some(self.atom_text(m)),
            _ => None,
        };
        if let Some(m) = module_atom {
            callee_name = format!("{m}::{callee_name}");
        } else if let Some(m) = module_expr {
            // Non-atom qualifier: only `?MODULE:f(X)` keeps the bare name.
            let is_module_macro = m.kind() == "macro_call_expr"
                && m.child_by_field_name("name").map(|n| self.text(n) == "MODULE").unwrap_or(false);
            if !is_module_macro {
                return;
            }
        }
        let args = node.child_by_field_name("args");
        let call_arity = Self::named_arg_count(args);
        self.push_ref(caller, &format!("{callee_name}/{call_arity}"), "calls", node);

        // gen_server dispatch → the target module's handle_call/3 / handle_cast/2.
        if module_atom == Some("gen_server") && matches!(fn_bare, "call" | "cast" | "send_request") {
            let target = args.and_then(|a| a.named_child(0));
            let target_module = target.and_then(|t| self.resolve_gen_server_target(t));
            if let Some(tm) = target_module {
                let handler = if fn_bare == "cast" { "handle_cast/2" } else { "handle_call/3" };
                self.push_ref(caller, &format!("{tm}::{handler}"), "calls", node);
            }
        }

        // MFA-in-argument dispatch (spawn/apply family).
        let family_key = match module_atom {
            Some(m) => format!("{m}:{fn_bare}"),
            None => fn_bare.to_string(),
        };
        if is_mfa_call(&family_key) {
            let arg_exprs: Vec<Node<'t>> = match args {
                Some(a) => Self::named_children(a),
                None => Vec::new(),
            };
            let mut i = 0;
            while i + 1 < arg_exprs.len() {
                let m = arg_exprs[i];
                let f = arg_exprs[i + 1];
                i += 1;
                if f.kind() != "atom" {
                    continue;
                }
                let is_local_module = m.kind() == "macro_call_expr"
                    && m.child_by_field_name("name").map(|n| self.text(n) == "MODULE").unwrap_or(false);
                if m.kind() != "atom" && !is_local_module {
                    continue;
                }
                let arity_tail = match arg_exprs.get(i + 1) {
                    Some(l) if l.kind() == "list" => format!("/{}", Self::named_arg_count(Some(*l))),
                    _ => String::new(),
                };
                let target = if is_local_module {
                    self.atom_text(f).to_string()
                } else {
                    format!("{}::{}", self.atom_text(m), self.atom_text(f))
                };
                self.push_ref(caller, &format!("{target}{arity_tail}"), "calls", f);
                break;
            }
        }
    }

    /// resolveErlangGenServerTarget (tree-sitter.ts:5905-5944).
    fn resolve_gen_server_target(&mut self, target: Node<'t>) -> Option<String> {
        let base = self.file_path.rsplit('/').next().unwrap_or(self.file_path);
        let own_module = base.strip_suffix(".erl").unwrap_or(base);
        let own = if own_module.is_empty() { None } else { Some(own_module.to_string()) };
        if target.kind() == "atom" {
            let name = self.atom_text(target);
            return if name.is_empty() { None } else { Some(name.to_string()) };
        }
        if target.kind() != "macro_call_expr" {
            return None;
        }
        let name_node = target.child_by_field_name("name")?;
        let macro_name = self.text(name_node);
        if macro_name == "MODULE" {
            return own;
        }
        if self.server_macros.is_none() {
            let mut self_macros: HashSet<&'t str> = HashSet::new();
            let mut atom_macros: HashMap<&'t str, String> = HashMap::new();
            for i in 0..self.forms.len() {
                let form = self.forms[i];
                if form.kind() != "pp_define" {
                    continue;
                }
                let def_name = form.child_by_field_name("lhs").and_then(|l| l.child_by_field_name("name"));
                let replacement = form.child_by_field_name("replacement");
                let (def_name, replacement) = match (def_name, replacement) {
                    (Some(d), Some(r)) => (d, r),
                    _ => continue,
                };
                let is_self = replacement.kind() == "macro_call_expr"
                    && replacement.child_by_field_name("name").map(|n| self.text(n) == "MODULE").unwrap_or(false);
                if is_self {
                    self_macros.insert(self.text(def_name));
                } else if replacement.kind() == "atom" {
                    atom_macros.insert(self.text(def_name), self.atom_text(replacement).to_string());
                }
            }
            self.server_macros = Some((self_macros, atom_macros));
        }
        let (self_macros, atom_macros) = self.server_macros.as_ref().unwrap();
        if self_macros.contains(macro_name) {
            return own;
        }
        // The reference's caller tests `if (targetModule)`: a macro defined as
        // the empty atom (`-define(S, '')`) gives '', which is no target, as
        // the direct-atom and ?MODULE paths above already treat it.
        atom_macros.get(macro_name).filter(|s| !s.is_empty()).cloned()
    }
}
