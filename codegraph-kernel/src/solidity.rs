//! Solidity extraction — a faithful Rust port of the Solidity paths of
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus
//! languages/solidity.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/solidity-kernel-port-checklist.md.
//! Solidity is a member of NONE of the shared language sets (value refs,
//! function-as-value capture, type annotations, static member reads,
//! CommonJS requires), so the walker is the visitNode hook (contract /
//! library / interface / struct / enum / enum_value / event / error), the
//! generic dispatch ladder (function, method, field, variable, type alias,
//! import, call, instantiation), the generic extractCall, the
//! modifier_invocation `calls` refs of extractDecoratorsFor (#1170) and the
//! body walker. Load-bearing oddities preserved on purpose: contracts,
//! structs and enums carry no docstring; state-variable and top-level
//! constant initializers are never walked (their calls are lost); a
//! top-level constant whose value is a bare identifier mints a SECOND
//! constant node named after it; inheritance arguments and modifier
//! arguments are never walked; `revert("msg")` / `revert()` emit calls named
//! `("msg")` / `()`, `revert(reason)` a call named `reason`; a comment in
//! front of an emitted event or a revert's error is the callee; call options
//! (`t.f{value: 1}()`) emit the raw callee text plus an `instantiates` ref
//! (the `struct_expression` is an INSTANTIATION_KINDS member);
//! `new T(...)` emits `calls "new T"` beside `instantiates T`; receivers
//! `this`/`super`/`self`/`cls` are dropped. Positions in UTF-16 code units.
//! Files with parse errors defer to wasm.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use tree_sitter::{Node, Parser, TreeCursor};

/// INSTANTIATION_KINDS (tree-sitter.ts). Solidity's own are `new_expression`
/// and `struct_expression` (call options, `f{value: 1}`).
fn is_instantiation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "new_expression"
            | "object_creation_expression"
            | "instance_creation_expression"
            | "composite_literal"
            | "struct_expression"
            | "instance_expression"
    )
}

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts): a member call on one of these
/// emits nothing (#1230).
fn is_literal_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "string"
            | "string_literal"
            | "interpreted_string_literal"
            | "raw_string_literal"
            | "template_string"
            | "concatenated_string"
            | "formatted_string"
            | "f_string"
            | "line_string_literal"
            | "string_content"
            | "heredoc_body"
            | "number"
            | "number_literal"
            | "integer"
            | "integer_literal"
            | "float"
            | "float_literal"
            | "int_literal"
            | "decimal_integer_literal"
            | "real_literal"
            | "char_literal"
            | "character_literal"
            | "rune_literal"
            | "regex"
            | "regex_literal"
            | "true"
            | "false"
            | "boolean_literal"
            | "bool_literal"
            | "none"
            | "null"
            | "nil"
            | "nil_literal"
            | "null_literal"
            | "undefined"
            | "list"
            | "list_literal"
            | "array"
            | "array_literal"
            | "array_creation_expression"
            | "dictionary"
            | "dict_literal"
            | "object"
            | "tuple"
            | "set"
    )
}

/// JS `\s` / String.prototype.trim's set (WhiteSpace ∪ LineTerminator):
/// differs from Rust's `char::is_whitespace` on U+FEFF (JS: yes) and U+0085
/// (JS: no).
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

// --- getPrecedingDocstring / cleanCommentMarkers with JS whitespace --------
// (tree-sitter-helpers.ts:186, :238). The shared docstring.rs trims with
// Rust's `str::trim` and matches the regex crate's `\s`, which count U+0085
// as a space and U+FEFF as none, the reverse of JS: a doc comment beginning
// or ending with either stored a different docstring (verification round 2,
// finding 1). These are local, as erlang.rs's are, until the shared module
// takes the JS set for every walker. The comment run itself is carried by
// `Walker::visit_children` instead of the shared sibling walk, which is
// quadratic in a run's length (verification round 3, finding 1).

fn is_js_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// One `^<pat>` line strip of cleanCommentMarkers at the start of `s`: the
/// byte length it matches, or None. None of them can match empty.
type LineStrip = fn(&str) -> Option<usize>;

/// A pattern's trailing `\s?` (JS `\s`) after the `at` bytes matched so far.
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

/// `^\s*\*\s?`: the greedy `\s*` may cross line terminators (the CRLF shape
/// that leaves a bare `\r`); `*` is no space, so it needs no backtracking.
fn strip_star(s: &str) -> Option<usize> {
    let ws = s.len() - s.trim_start_matches(is_js_space).len();
    s[ws..].starts_with('*').then(|| js_opt_space(s, ws + 1))
}

/// JS `s.replace(/^<pat>/gm, '')`: the pattern tried at 0 and after every
/// JS line terminator of the ORIGINAL string (`\n`, `\r`, U+2028, U+2029),
/// resuming after each match.
fn js_multiline_strip(s: &str, pat: LineStrip) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0usize;
    let mut pos = 0usize;
    let mut prev: Option<char> = None;
    while pos <= s.len() {
        if pos == 0 || prev.is_some_and(is_js_line_terminator) {
            if let Some(len) = pat(&s[pos..]) {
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

/// cleanCommentMarkers, JS `trim()` and `\s`. A Solidity comment is `//…` or
/// `/*…*/`, so only the `/*` opener can fire; the other three openers are
/// ported anyway (none of them involves `\s`). Each `replace` runs on the
/// previous one's result, as the JS chain does.
fn clean_comment_markers(comment: &str) -> String {
    let mut s: &str = js_trim(comment);
    if s.starts_with("/*") {
        // `^\/\*+!?` then `\*+\/$`
        s = s[1..].trim_start_matches('*');
        s = s.strip_prefix('!').unwrap_or(s);
        if let Some(rest) = s.strip_suffix('/') {
            if rest.ends_with('*') {
                s = rest.trim_end_matches('*');
            }
        }
    } else if s.starts_with("--[") {
        // `^--\[=*\[` then `\]=*\]$`
        let after = s[3..].trim_start_matches('=');
        if let Some(rest) = after.strip_prefix('[') {
            s = rest;
        }
        if let Some(rest) = s.strip_suffix(']') {
            if let Some(rest) = rest.trim_end_matches('=').strip_suffix(']') {
                s = rest;
            }
        }
    } else if s.starts_with("(*") {
        // `^\(\*` then `\*\)$`
        s = &s[2..];
        s = s.strip_suffix("*)").unwrap_or(s);
    } else if s.starts_with('{') {
        // `^\{` then `\}$`
        s = &s[1..];
        s = s.strip_suffix('}').unwrap_or(s);
    }
    let mut out = s.to_string();
    let strips: [LineStrip; 5] = [strip_slashes, strip_dashes, strip_hash, strip_percent, strip_star];
    for pat in strips {
        out = js_multiline_strip(&out, pat);
    }
    js_trim(&out).to_string()
}

/// DOCSTRING_WRAPPER_TYPES (tree-sitter-helpers.ts). Solidity has a
/// `variable_declaration`, but never as the parent of a declaration that
/// takes a docstring; the climb is kept as the reference has it.
fn is_docstring_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "export_statement"
            | "decorated_definition"
            | "lexical_declaration"
            | "variable_declaration"
            | "variable_declarator"
            | "ambient_declaration"
            | "implementation_definition"
    )
}

fn is_comment_kind(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment" | "documentation_comment")
}

/// getPrecedingDocstring's result for a run of comments (in source order):
/// each cleaned, joined with `\n`, JS-trimmed; None for an empty run.
fn docstring_of_run(comments: &[Node], src: &str) -> Option<String> {
    if comments.is_empty() {
        return None;
    }
    let mut joined = String::new();
    for (i, c) in comments.iter().enumerate() {
        if i > 0 {
            joined.push('\n');
        }
        joined.push_str(&clean_comment_markers(&src[c.byte_range()]));
    }
    Some(js_trim(&joined).to_string())
}

/// getPrecedingDocstring with its default options, by the reference's own
/// tree walk: the wrapper climb, then the run of comment named siblings
/// right before the anchor. Only the fallback of [`Walker::docstring`]: each
/// `parent()` and `prev_named_sibling()` scans the parent's children, so this
/// walk is quadratic in a run's length (verification round 3, finding 1).
fn preceding_docstring(node: Node, src: &str) -> Option<String> {
    let mut anchor = node;
    while let Some(parent) = anchor.parent() {
        if is_docstring_wrapper(parent.kind()) {
            anchor = parent;
        } else {
            break;
        }
    }
    let mut comments: Vec<Node> = Vec::new();
    let mut sibling = anchor.prev_named_sibling();
    while let Some(s) = sibling {
        if is_comment_kind(s.kind()) {
            comments.push(s);
            sibling = s.prev_named_sibling();
        } else {
            break;
        }
    }
    comments.reverse();
    docstring_of_run(&comments, src)
}

/// Where the source's `<`, `.` and `::` are, so an instantiation's name is
/// found by binary search instead of a scan of its constructor's text. On a
/// nested call-option chain (`x = f{value: a.b}{value: a.b}…;`) every level's
/// constructor is the whole remaining chain, so scanning it per level was
/// quadratic in time while the arena stayed small (verification round 2,
/// finding 2). Built once per file, on the first instantiation.
struct Punct {
    lt: Vec<u32>,
    dot: Vec<u32>,
    /// Every `::`, overlapping ones too (`:::` holds two), by its first byte.
    colons: Vec<u32>,
}

impl Punct {
    fn of(src: &str) -> Punct {
        let bytes = src.as_bytes();
        let mut p = Punct { lt: Vec::new(), dot: Vec::new(), colons: Vec::new() };
        for (i, b) in bytes.iter().enumerate() {
            match b {
                b'<' => p.lt.push(i as u32),
                b'.' => p.dot.push(i as u32),
                b':' if bytes.get(i + 1) == Some(&b':') => p.colons.push(i as u32),
                _ => {}
            }
        }
        p
    }
}

/// The first position in `v` within `lo..hi`.
fn first_within(v: &[u32], lo: usize, hi: usize) -> Option<usize> {
    let i = v.partition_point(|&p| (p as usize) < lo);
    v.get(i).map(|&p| p as usize).filter(|&p| p < hi)
}

/// The last position `p` in `v` with `lo <= p` and `p + width <= hi`.
fn last_within(v: &[u32], lo: usize, hi: usize, width: usize) -> Option<usize> {
    let i = v.partition_point(|&p| p as usize + width <= hi);
    let p = *v.get(i.checked_sub(1)?)? as usize;
    (p >= lo).then_some(p)
}

/// extractCall's parenthesized-conversion normalization, JS semantics:
/// `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` (JS `\s`, ASCII `\w`). Returns the
/// captured name when the whole callee matches.
fn paren_conversion(s: &str) -> Option<&str> {
    let rest = s.strip_prefix('(')?;
    let rest = rest.trim_start_matches(is_js_space);
    let rest = rest.strip_prefix('*').unwrap_or(rest);
    let rest = rest.trim_start_matches(is_js_space);
    let first = rest.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let end = rest
        .char_indices()
        .find(|(_, c)| !(c.is_ascii_alphanumeric() || *c == '_' || *c == '.'))
        .map(|(i, _)| i)
        .unwrap_or(rest.len());
    let name = &rest[..end];
    let tail = rest[end..].trim_start_matches(is_js_space);
    if tail == ")" {
        Some(name)
    } else {
        None
    }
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
    /// A branch the reference reaches only on a tree the grammar cannot
    /// produce cleanly was met: the file is handed to the wasm extractor.
    unsupported: bool,
    /// The arena may hold at most this many bytes (see [`arena_cap`]).
    arena_cap: usize,
    /// The arena passed `arena_cap`: the walk stops and the file defers.
    over_budget: bool,
    /// Built on the first instantiation (see [`Punct`]).
    punct: Option<Punct>,
    /// The comment named children seen by the open child scans of
    /// [`Walker::visit_children`], one run per scan, stacked: a scan owns
    /// `comments[base..]` while it runs and truncates back to `base` at its
    /// end, so the vector never holds more than the comments of one path.
    comments: Vec<Node<'t>>,
    /// The comment run right before the node being visited, as the scan that
    /// reached it saw it (see [`Walker::docstring`]).
    doc_run: Option<DocRun<'t>>,
}

/// The run of comment named siblings directly before `node`:
/// `Walker::comments[lo..hi]`, in source order. `parent_wrapper` is set when
/// the scan's parent is a DOCSTRING_WRAPPER_TYPES kind, where the reference
/// climbs to the parent and reads ITS siblings instead.
#[derive(Clone, Copy)]
struct DocRun<'t> {
    node: Node<'t>,
    lo: usize,
    hi: usize,
    parent_wrapper: bool,
}

/// The most the arena may hold for a source of `len` bytes before the walk
/// stops and the file is handed to the wasm extractor.
///
/// A call's callee and an instantiation's constructor are the text of a
/// subtree, and nesting makes each level's text the whole remaining chain:
/// `f{value: 1}{value: 1}…()` with D levels stores about 11·D²/2 bytes (a
/// 2.2 MB file asked for 32 GB and aborted the process, which no
/// `catch_unwind` survives), and curried `f()()()…` does the same at 2 bytes a
/// level. The reference keeps those names as slices of the source and
/// overflows its own stack near depth 2,150, so deferring hands such a file
/// to the reference's own result. Real code stays far below the cap: over the
/// four gate repos' 1,647 clean files the arena is at most 2.3 times the
/// source (124 KB at most), and generated declaration-dense files reach about
/// 10 times (one-to-four-character enum values). 64 MiB plus 32 bytes per
/// source byte leaves that a wide margin, and the ceiling keeps every offset
/// inside the arena's `u32` well short of wrapping.
fn arena_cap(len: usize) -> usize {
    const FLOOR: usize = 64 << 20;
    const CEILING: usize = 3 << 30;
    FLOOR.saturating_add(len.saturating_mul(32)).min(CEILING)
}

/// `.slice(0, n)` as the database stores it. Where the cut splits a surrogate
/// pair, JS keeps the lone high surrogate, which the wire's UTF-8 cannot carry
/// and which SQLite's UTF-8 encoding stores as U+FFFD (EF BF BD); the shared
/// `slice_utf16` stops a unit short instead. Appending U+FFFD makes the
/// stored row byte-identical to the reference's.
fn js_slice_stored(s: &str, n: usize) -> String {
    let (mut out, _) = util::slice_utf16(s, n);
    if out.len() < s.len() && util::utf16_len(&out) < n {
        out.push('\u{FFFD}');
    }
    out
}

/// The extras a created node carries — the `extra` object of createNode.
#[derive(Default)]
struct Extra<'a> {
    docstring: Option<String>,
    signature: Option<&'a str>,
    /// 0 absent, 1 public, 2 private, 4 internal (buffers.rs).
    visibility: u8,
    is_exported: Option<bool>,
    is_static: Option<bool>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("solidity").ok_or("no solidity grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(solidity) failed: {e}"))?;
    let tree = crate::parse_budget::parse(&mut parser, source)?;
    if tree.root_node().has_error() {
        return Err("defer: parse tree contains errors — wasm recovery is canonical".to_string());
    }

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        unsupported: false,
        arena_cap: arena_cap(source.len()),
        over_budget: false,
        punct: None,
        comments: Vec::new(),
        doc_run: None,
    };

    // File node (tree-sitter.ts extract()) — `source.split('\n').length`,
    // the only node whose isExported is set to false unconditionally.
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

    // No packageTypes (extractFilePackage → null); flushFnRefCandidates and
    // flushValueRefs are no-ops (no FN_REF_SPECS entry, not a
    // VALUE_REF_LANGS member); commonJsRequireRefs is TS/JS-only.
    // One cursor serves the whole walk (see `visit`).
    let mut cursor = tree.root_node().walk();
    w.visit(&mut cursor);
    w.stack.pop();

    if w.over_budget {
        return Err("defer: solidity names outgrew the arena budget (nested call text) — wasm is canonical".to_string());
    }
    if w.unsupported {
        return Err("defer: solidity shape outside the ported surface — wasm is canonical".to_string());
    }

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
    /// Checked at the head of every node the walk visits: between two checks
    /// the arena grows by a node's names, each at most the source's length.
    fn out_of_budget(&mut self) -> bool {
        if !self.over_budget && self.arena.len() as usize > self.arena_cap {
            self.over_budget = true;
        }
        self.over_budget
    }
    fn top_row(&self) -> u32 {
        self.stack.last().map(|s| s.row).unwrap_or(0)
    }

    /// isInsideClassLikeNode: the stack top's kind is class-like (the file
    /// node never is).
    fn inside_class_like(&self) -> bool {
        matches!(
            self.stack.last().map(|s| s.kind),
            Some(
                "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module"
                    | "enum_member"
            )
        )
    }

    /// Moves `cursor` from a node to its child `child` (a node it holds);
    /// false, with the cursor back on the node, when it is not found.
    fn goto_child(cursor: &mut TreeCursor<'t>, child: Node<'t>) -> bool {
        if !cursor.goto_first_child() {
            return false;
        }
        loop {
            if cursor.node() == child {
                return true;
            }
            if !cursor.goto_next_sibling() {
                cursor.goto_parent();
                return false;
            }
        }
    }

    /// The named children of the cursor's node, the cursor on each in turn
    /// and back on the node at the end: the traversal's one cursor, so no
    /// cursor or list is allocated per node. `f` may move the cursor only
    /// down and back (it must leave it where it found it).
    fn for_each_named_child(&mut self, cursor: &mut TreeCursor<'t>, mut f: impl FnMut(&mut Self, &mut TreeCursor<'t>)) {
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            if cursor.node().is_named() {
                f(self, cursor);
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        cursor.goto_parent();
    }

    /// `visit` on each named child of the cursor's node, carrying the run of
    /// comment siblings each child follows, so a declaration's docstring
    /// needs no `prev_named_sibling` or `parent` call (each scans the
    /// parent's children: quadratic over a long run, verification round 3,
    /// finding 1). The run is what the reference's `previousNamedSibling`
    /// chain collects: the comment named children since the last other named
    /// child. The cursor is left on the node.
    fn visit_children(&mut self, cursor: &mut TreeCursor<'t>) {
        let parent_wrapper = is_docstring_wrapper(cursor.node().kind());
        let base = self.comments.len();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            if child.is_named() {
                let hi = self.comments.len();
                self.doc_run = Some(DocRun { node: child, lo: base, hi, parent_wrapper });
                self.visit(cursor);
                // The child's own scans pushed above `hi`; drop them.
                self.comments.truncate(hi);
                if is_comment_kind(child.kind()) {
                    self.comments.push(child);
                } else {
                    self.comments.truncate(base);
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        cursor.goto_parent();
        self.comments.truncate(base);
        self.doc_run = None;
    }

    /// getPrecedingDocstring for `node`, from the run the scan that reached it
    /// carried. Every extractor asks before it visits anything below the node,
    /// so the run is still `node`'s; the reference's tree walk is the fallback
    /// for any other caller, and for a wrapper parent (no Solidity
    /// declaration has one).
    fn docstring(&self, node: Node<'t>) -> Option<String> {
        match self.doc_run {
            Some(run) if run.node == node && !run.parent_wrapper => {
                let doc = docstring_of_run(&self.comments[run.lo..run.hi], self.src);
                // Debug builds (the crate's unit tests) check the carried run
                // against the reference's walk on every declaration.
                debug_assert_eq!(doc, preceding_docstring(node, self.src));
                doc
            }
            _ => preceding_docstring(node, self.src),
        }
    }

    fn push_ref(&mut self, from_row: u32, name: &str, kind: &str, at: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: edge_kind_index(kind).unwrap(),
            line: self.line_of(at),
            column: self.col_of(at),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    // --- createNode (tree-sitter.ts) ---------------------------------------
    // No resolveBody (endLine is the node's), no extractModifiers, no
    // valueRefs capture (Solidity is not a VALUE_REF_LANGS member).

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        // buildQualifiedName: the non-file stack names joined `::`
        // (namespacePrefix is C++-only; no object path owners).
        let mut qualified = String::new();
        for s in &self.stack {
            if s.kind != "file" {
                qualified.push_str(&s.name);
                qualified.push_str("::");
            }
        }
        qualified.push_str(name);

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = match &extra.docstring {
            Some(d) => self.arena.put(d),
            None => NONE_STR,
        };
        let sig_ref = match extra.signature {
            Some(s) => self.arena.put(s),
            None => NONE_STR,
        };
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: extra.visibility,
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

        // Containment edge from the stack top (never empty — the file node).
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

    // --- solidity.ts hooks --------------------------------------------------

    /// fallbackReceiveName: the first child (named or not) whose text is
    /// `fallback` or `receive`; else `fallback` (the old `function()` form).
    fn fallback_receive_name(&self, node: Node<'t>) -> &'static str {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            match self.text(child) {
                "fallback" => return "fallback",
                "receive" => return "receive",
                _ => {}
            }
        }
        "fallback"
    }

    /// extractName: resolveName (constructor / fallback / receive), the
    /// `name` field's text, the first identifier-like named child, else
    /// `<anonymous>`. (The C/C++/Lua declarator unwraps name node kinds this
    /// grammar does not have.)
    fn extract_name(&self, node: Node<'t>) -> String {
        match node.kind() {
            "constructor_definition" => return "constructor".to_string(),
            "fallback_receive_definition" => return self.fallback_receive_name(node).to_string(),
            _ => {}
        }
        if let Some(name) = node.child_by_field_name("name") {
            return self.text(name).to_string();
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if matches!(child.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant") {
                return self.text(child).to_string();
            }
        }
        "<anonymous>".to_string()
    }

    /// getSignature (solidity.ts): `(<direct parameter texts>)`, then the
    /// LAST visibility, state_mutability and return type texts, space-joined.
    fn signature(&self, node: Node<'t>) -> String {
        let mut params: Vec<&str> = Vec::new();
        let mut return_type: Option<Node<'t>> = None;
        let mut visibility: Option<Node<'t>> = None;
        let mut mutability: Option<Node<'t>> = None;
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() {
                    let field = cursor.field_name();
                    let kind = child.kind();
                    if kind == "parameter" && field != Some("return_type") {
                        params.push(self.text(child));
                    } else if kind == "return_type_definition" || field == Some("return_type") {
                        return_type = Some(child);
                    } else if kind == "visibility" {
                        visibility = Some(child);
                    } else if kind == "state_mutability" {
                        mutability = Some(child);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        let mut out = String::new();
        out.push('(');
        out.push_str(&params.join(", "));
        out.push(')');
        for part in [visibility, mutability, return_type].into_iter().flatten() {
            out.push(' ');
            out.push_str(self.text(part));
        }
        out
    }

    /// getVisibility (solidity.ts): the first `visibility` child whose text is
    /// public/external (→ public), private or internal.
    fn visibility(&self, node: Node<'t>) -> u8 {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if child.kind() != "visibility" {
                continue;
            }
            match js_trim(self.text(child)) {
                "public" | "external" => return 1,
                "private" => return 2,
                "internal" => return 4,
                _ => {}
            }
        }
        0
    }

    // --- visitNode / dispatchNode -----------------------------------------
    // The hook runs first on every node (scanFnRefSubtree after a consumed
    // node is a no-op: no FN_REF_SPECS entry), then the generic ladder, then
    // the named children unless an extractor walked them.

    /// `cursor` is on the visited node on entry and is left there on return:
    /// one cursor serves the whole walk, moved down and back up, so nothing
    /// is allocated per node.
    fn visit(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        if self.out_of_budget() {
            return;
        }
        if self.hook(cursor) {
            return;
        }
        let node = cursor.node();
        let kind = node.kind();
        let mut skip_children = false;
        // `assignment_expression` → extractAssignedObjectOwner: TS/JS-only
        // owners (ownsObjectLiterals), a no-op here.
        match kind {
            // functionTypes — methodTypes holds both, so the class-like test alone decides.
            "function_definition" | "modifier_definition" => {
                if self.inside_class_like() {
                    self.extract_method(cursor);
                } else {
                    self.extract_function(cursor);
                }
                skip_children = true;
            }
            // classTypes / interfaceTypes / structTypes / enumTypes: the hook
            // consumes every one with a name (the grammar requires it), so
            // the generic extractors are reached only on a broken tree.
            "contract_declaration" | "library_declaration" | "interface_declaration"
            | "struct_declaration" | "enum_declaration" => {
                self.unsupported = true;
                skip_children = true;
            }
            // methodTypes not in functionTypes.
            "constructor_definition" | "fallback_receive_definition" => {
                self.extract_method(cursor);
                skip_children = true;
            }
            // typeAliasTypes: extractTypeAlias returns false — children walked.
            "user_defined_type_definition" => {
                skip_children = self.extract_type_alias(node);
            }
            // fieldTypes inside a class-like node, else variableTypes.
            "state_variable_declaration" | "struct_member" if self.inside_class_like() => {
                self.extract_field(cursor);
                skip_children = true;
            }
            "state_variable_declaration" | "constant_variable_declaration" if !self.inside_class_like() => {
                self.extract_variable(cursor);
                skip_children = true;
            }
            "import_directive" => self.extract_import(node),
            "call_expression" | "emit_statement" | "revert_statement" | "modifier_invocation" => {
                self.extract_call(node);
            }
            _ if is_instantiation_kind(kind) => {
                self.extract_instantiation(node);
                if Self::anonymous_class_body(cursor) {
                    self.unsupported = true;
                    skip_children = true;
                }
            }
            _ => {}
        }
        if !skip_children {
            self.visit_children(cursor);
        }
    }

    /// The visitNode hook (solidity.ts). Returns true when consumed. The
    /// cursor is on the node, and is left there.
    fn hook(&mut self, cursor: &mut TreeCursor<'t>) -> bool {
        stack_guard!();
        let node = cursor.node();
        match node.kind() {
            "contract_declaration" | "library_declaration" | "interface_declaration" => {
                self.hook_contract(cursor)
            }
            "struct_declaration" | "enum_declaration" => {
                let name_node = match node.child_by_field_name("name") {
                    Some(n) => n,
                    None => return true,
                };
                let kind = if node.kind() == "struct_declaration" { "struct" } else { "enum" };
                let name = self.text(name_node);
                let created = match self.create_node(kind, name, node, Extra::default()) {
                    Some(r) => r,
                    None => return true,
                };
                self.stack.push(Scope { row: created, kind, name: name.to_string() });
                // `child === nameNode` compares two distinct web-tree-sitter
                // wrapper objects — never equal — so the name identifier is
                // visited too (a no-op).
                self.visit_children(cursor);
                self.stack.pop();
                true
            }
            "enum_value" => {
                let text = self.text(node);
                self.create_node("enum_member", text, node, Extra::default());
                true
            }
            "event_definition" | "error_declaration" => {
                let name_node = match node.child_by_field_name("name") {
                    Some(n) => n,
                    None => return true,
                };
                let name = self.text(name_node);
                // `getNodeText(node).trim().slice(0, 200)` — UTF-16 units,
                // a split surrogate pair stored as SQLite stores it.
                let sig = js_slice_stored(js_trim(self.text(node)), 200);
                self.create_node("field", name, node, Extra { signature: Some(&sig), ..Extra::default() });
                true
            }
            _ => false,
        }
    }

    /// The contract / library / interface hook: mint the node (no docstring,
    /// no visibility), one `extends` ref per ancestor (the LAST identifier of
    /// the ancestor path) at the declaration's start, then the body's named
    /// children with the node on the stack. Inheritance arguments are never
    /// walked.
    fn hook_contract(&mut self, cursor: &mut TreeCursor<'t>) -> bool {
        let node = cursor.node();
        // One list per contract (never per node).
        let mut ancestors: Vec<&'t str> = Vec::new();
        self.for_each_named_child(cursor, |w, c| {
            let child = c.node();
            if child.kind() != "inheritance_specifier" {
                return;
            }
            if let Some(ancestor) = child.child_by_field_name("ancestor") {
                if let Some(last) = w.last_identifier(ancestor) {
                    ancestors.push(w.text(last));
                }
            }
        });
        let name_node = match node.child_by_field_name("name") {
            Some(n) => n,
            None => return false,
        };
        let body = node.child_by_field_name("body");
        let name = self.text(name_node);
        let kind = if node.kind() == "interface_declaration" { "interface" } else { "class" };
        let created = match self.create_node(kind, name, node, Extra::default()) {
            Some(r) => r,
            None => return true,
        };
        for ancestor in ancestors {
            self.push_ref(created, ancestor, "extends", node);
        }
        self.stack.push(Scope { row: created, kind, name: name.to_string() });
        if let Some(body) = body {
            if Self::goto_child(cursor, body) {
                self.visit_children(cursor);
                cursor.goto_parent();
            }
        }
        self.stack.pop();
        true
    }

    /// `descendantsOfType('identifier')`'s last element (pre-order; the node
    /// itself included).
    fn last_identifier(&self, node: Node<'t>) -> Option<Node<'t>> {
        let mut last = None;
        let mut cursor = node.walk();
        loop {
            let n = cursor.node();
            if n.kind() == "identifier" {
                last = Some(n);
            }
            if cursor.goto_first_child() {
                continue;
            }
            loop {
                if cursor.node() == node {
                    return last;
                }
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return last;
                }
            }
        }
    }

    // --- extractFunction / extractMethod ----------------------------------

    fn extract_function(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        let node = cursor.node();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            // Not a node; its body is still walked under the enclosing scope.
            self.visit_function_body(cursor);
            return;
        }
        let docstring = self.docstring(node);
        let signature = self.signature(node);
        let visibility = self.visibility(node);
        // isExported = `false || false || undefined` — absent.
        let row = match self.create_node(
            "function",
            &name,
            node,
            Extra { docstring, signature: Some(&signature), visibility, ..Extra::default() },
        ) {
            Some(r) => r,
            None => return,
        };
        self.extract_modifier_calls(cursor, row);
        self.stack.push(Scope { row, kind: "function", name });
        self.visit_function_body(cursor);
        self.stack.pop();
    }

    fn extract_method(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        if !self.inside_class_like() {
            // (A method_definition in an object literal is TS/JS-only.)
            self.extract_function(cursor);
            return;
        }
        let node = cursor.node();
        let name = self.extract_name(node);
        let docstring = self.docstring(node);
        let signature = self.signature(node);
        let visibility = self.visibility(node);
        let row = match self.create_node(
            "method",
            &name,
            node,
            Extra { docstring, signature: Some(&signature), visibility, ..Extra::default() },
        ) {
            Some(r) => r,
            None => return,
        };
        self.extract_modifier_calls(cursor, row);
        self.stack.push(Scope { row, kind: "method", name });
        self.visit_function_body(cursor);
        self.stack.pop();
    }

    /// extractDecoratorsFor's Solidity branch (#1170): each direct
    /// `modifier_invocation` child whose first named child is an identifier
    /// emits `calls <identifier>` from the function at the invocation's start
    /// — a `Base.mod` path names `Base`. Its arguments are never walked. The
    /// grammar has no decorator / annotation / attribute nodes.
    fn extract_modifier_calls(&mut self, cursor: &mut TreeCursor<'t>, decorated_row: u32) {
        self.for_each_named_child(cursor, |w, c| {
            let child = c.node();
            if child.kind() != "modifier_invocation" {
                return;
            }
            if let Some(target) = child.named_child(0) {
                if target.kind() == "identifier" {
                    let name = w.text(target);
                    if !name.is_empty() {
                        w.push_ref(decorated_row, name, "calls", child);
                    }
                }
            }
        });
    }

    // --- extractField / extractVariable / extractTypeAlias ----------------

    /// extractField: no variable_declarator / variable_declaration /
    /// property_element children in this grammar, so the fallback branch —
    /// one `field` named by the `name` field, at the whole declaration. The
    /// initializer is never walked.
    fn extract_field(&mut self, cursor: &mut TreeCursor<'t>) {
        let node = cursor.node();
        let docstring = self.docstring(node);
        let visibility = self.visibility(node);
        let mut first_identifier: Option<Node<'t>> = None;
        let mut declarators = false;
        self.for_each_named_child(cursor, |_, c| {
            let child = c.node();
            match child.kind() {
                "identifier" if first_identifier.is_none() => first_identifier = Some(child),
                "variable_declarator" | "variable_declaration" | "property_element" => declarators = true,
                _ => {}
            }
        });
        let name_node = node.child_by_field_name("name").or(first_identifier);
        if declarators {
            self.unsupported = true;
            return;
        }
        if let Some(name_node) = name_node {
            let name = self.text(name_node);
            self.create_node(
                "field",
                name,
                node,
                Extra { docstring, visibility, is_static: Some(false), ..Extra::default() },
            );
        }
    }

    /// extractVariable's generic fallback: one node per DIRECT `identifier`
    /// child (the name, and the value when it is a bare identifier), at that
    /// identifier; `constant` for constant_variable_declaration (isConst).
    /// No initializer walk.
    fn extract_variable(&mut self, cursor: &mut TreeCursor<'t>) {
        let node = cursor.node();
        let kind = if node.kind() == "constant_variable_declaration" { "constant" } else { "variable" };
        let docstring = self.docstring(node);
        self.for_each_named_child(cursor, |w, c| {
            let child = c.node();
            match child.kind() {
                "identifier" => {
                    let name = w.text(child);
                    if !name.is_empty() && name != "<anonymous>" {
                        w.create_node(
                            kind,
                            name,
                            child,
                            Extra { docstring: docstring.clone(), is_exported: Some(false), ..Extra::default() },
                        );
                    }
                }
                "variable_declarator" => {
                    w.unsupported = true;
                }
                _ => {}
            }
        });
    }

    /// extractTypeAlias: a plain `type_alias` (no resolveTypeAliasKind, not a
    /// TYPE_ANNOTATION_LANGUAGES member). Returns skipChildren = false.
    fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let docstring = self.docstring(node);
        self.create_node("type_alias", &name, node, Extra { docstring, ..Extra::default() });
        false
    }

    // --- extractImport (solidity.ts extractImport) ------------------------

    fn extract_import(&mut self, node: Node<'t>) {
        let import_text = js_trim(self.text(node));
        let source_field = match node.child_by_field_name("source") {
            Some(s) => s,
            // The hook declined; the generic fallback is skipped for a
            // language with an extractImport hook.
            None => return,
        };
        // `descendantsOfType('string_literal')` under the `string` source: the
        // grammar puts none there, so the source's own text.
        let raw = match self.first_descendant_of_kind(source_field, "string_literal") {
            Some(s) => self.text(s),
            None => self.text(source_field),
        };
        // `.replace(/^["']|["']$/g, '').trim()`
        let mut module = raw;
        if module.starts_with('"') || module.starts_with('\'') {
            module = &module[1..];
        }
        if module.ends_with('"') || module.ends_with('\'') {
            module = &module[..module.len() - 1];
        }
        let module = js_trim(module);
        if module.is_empty() {
            return;
        }
        let module = module.to_string();
        self.create_node("import", &module, node, Extra { signature: Some(import_text), ..Extra::default() });
        let parent = self.top_row();
        self.push_ref(parent, &module, "imports", node);
    }

    fn first_descendant_of_kind(&self, node: Node<'t>, kind: &str) -> Option<Node<'t>> {
        let mut cursor = node.walk();
        loop {
            let n = cursor.node();
            if n.kind() == kind {
                return Some(n);
            }
            if cursor.goto_first_child() {
                continue;
            }
            loop {
                if cursor.node() == node {
                    return None;
                }
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return None;
                }
            }
        }
    }

    // --- extractCall (tree-sitter.ts) — the generic path ------------------
    // No method_invocation / member_call / scoped_call / message_expression
    // node in this grammar; the callee is the `function` field or the FIRST
    // named child (an emit's event, a revert's error — or a comment written
    // before either).

    fn extract_call(&mut self, node: Node<'t>) {
        let caller = self.top_row();
        let mut callee = String::new();
        let func = node.child_by_field_name("function").or_else(|| node.named_child(0));
        if let Some(func) = func {
            match func.kind() {
                "member_expression" | "attribute" | "selector_expression" | "navigation_expression"
                | "field_expression" => {
                    let property = func
                        .child_by_field_name("property")
                        .or_else(|| func.child_by_field_name("field"))
                        .or_else(|| {
                            let child1 = func.named_child(1)?;
                            if child1.kind() == "navigation_suffix" {
                                let mut cursor = child1.walk();
                                let simple = child1
                                    .named_children(&mut cursor)
                                    .find(|c| c.kind() == "simple_identifier");
                                Some(simple.unwrap_or(child1))
                            } else {
                                Some(child1)
                            }
                        });
                    if let Some(property) = property {
                        let method = self.text(property);
                        let receiver = func
                            .child_by_field_name("object")
                            .or_else(|| func.child_by_field_name("operand"))
                            .or_else(|| func.child_by_field_name("argument"))
                            .or_else(|| func.named_child(0));
                        if let Some(receiver) = receiver {
                            if is_literal_receiver(receiver.kind()) {
                                return;
                            }
                        }
                        match receiver {
                            Some(r) if matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier") => {
                                let recv = self.text(r);
                                if matches!(recv, "self" | "this" | "cls" | "super") {
                                    callee = method.to_string();
                                } else {
                                    callee = format!("{recv}.{method}");
                                }
                            }
                            _ => callee = method.to_string(),
                        }
                    }
                }
                _ => callee = self.text(func).to_string(),
            }
        }
        if callee.is_empty() {
            return;
        }
        if let Some(inner) = paren_conversion(&callee) {
            callee = inner.to_string();
        }
        if !callee.is_empty() {
            self.push_ref(caller, &callee, "calls", node);
        }
    }

    // --- extractInstantiation ---------------------------------------------

    fn extract_instantiation(&mut self, node: Node<'t>) {
        let from = self.top_row();
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let ctor = match ctor {
            Some(c) => c,
            None => return,
        };
        if matches!(node.kind(), "composite_literal" | "instance_expression") {
            // Go / Scala shapes; not in this grammar.
            self.unsupported = true;
            return;
        }
        // The constructor's text is `src[start..end]`; every search below is
        // a binary search in the file's punctuation index, never a scan of
        // that text, which on a nested call-option chain is the whole
        // remaining chain at every level (see [`Punct`]).
        let src = self.src;
        let punct = self.punct.get_or_insert_with(|| Punct::of(src));
        let start = ctor.start_byte();
        let mut end = ctor.end_byte();
        // `new Map<K, V>` → `Map`: `indexOf('<')`, cut only past index 0.
        if let Some(lt) = first_within(&punct.lt, start, end) {
            if lt > start {
                end = lt;
            }
        }
        // `Math.max(lastIndexOf('.'), lastIndexOf('::'))`, then the text
        // after it with one leading `:` or `.` dropped
        // (`.replace(/^[:.]/, '')`), then JS-trimmed.
        let cut = match (last_within(&punct.dot, start, end, 1), last_within(&punct.colons, start, end, 2)) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let mut class_name = &src[start..end];
        if let Some(cut) = cut {
            class_name = &src[cut + 1..end];
            if class_name.starts_with(':') || class_name.starts_with('.') {
                class_name = &class_name[1..];
            }
        }
        let name = js_trim(class_name);
        if !name.is_empty() {
            self.push_ref(from, name, "instantiates", node);
        }
    }

    /// findAnonymousClassBody: a `class_body` / `declaration_list` child —
    /// Java/C# only, never in this grammar. The cursor is on the node.
    fn anonymous_class_body(cursor: &mut TreeCursor<'t>) -> bool {
        let mut found = false;
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() && matches!(child.kind(), "class_body" | "declaration_list") {
                    found = true;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
            cursor.goto_parent();
        }
        found
    }

    // --- visitFunctionBody -------------------------------------------------
    // callTypes → extractCall (children still walked), INSTANTIATION_KINDS →
    // extractInstantiation; every other branch of the body walker is gated to
    // other languages or matches node kinds a function body cannot hold.

    /// The cursor is on the function; its `body` field, if any, is walked,
    /// and the cursor is left on the function.
    fn visit_function_body(&mut self, cursor: &mut TreeCursor<'t>) {
        if let Some(body) = cursor.node().child_by_field_name("body") {
            if Self::goto_child(cursor, body) {
                self.visit_body(cursor);
                cursor.goto_parent();
            }
        }
    }

    /// The cursor is on the node, and is left there.
    fn visit_body(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        if self.out_of_budget() {
            return;
        }
        let node = cursor.node();
        let kind = node.kind();
        match kind {
            "call_expression" | "emit_statement" | "revert_statement" | "modifier_invocation" => {
                self.extract_call(node);
            }
            _ if is_instantiation_kind(kind) => {
                self.extract_instantiation(node);
                if Self::anonymous_class_body(cursor) {
                    self.unsupported = true;
                    return;
                }
            }
            // functionTypes / class-like types inside a body: the grammar's
            // statements hold none.
            "function_definition" | "modifier_definition" | "contract_declaration"
            | "library_declaration" | "interface_declaration" | "struct_declaration"
            | "enum_declaration" => {
                self.unsupported = true;
                return;
            }
            _ => {}
        }
        self.for_each_named_child(cursor, |w, c| w.visit_body(c));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paren_conversion_matches_js() {
        assert_eq!(paren_conversion("(a)"), Some("a"));
        assert_eq!(paren_conversion("( *a.b )"), Some("a.b"));
        assert_eq!(paren_conversion("(\r\n reason\n)"), Some("reason"));
        assert_eq!(paren_conversion("(\"bad\")"), None);
        assert_eq!(paren_conversion("()"), None);
        assert_eq!(paren_conversion("(a b)"), None);
        assert_eq!(paren_conversion("(1a)"), None);
        assert_eq!(paren_conversion("(a)x"), None);
        assert_eq!(paren_conversion("(\u{FEFF}a)"), Some("a"));
        assert_eq!(paren_conversion("(\u{85}a)"), None);
    }

    #[test]
    fn slice_keeps_a_split_pair_as_sqlite_stores_it() {
        let s = format!("{}😀b", "a".repeat(199));
        // JS keeps `a…a\uD83D`; SQLite stores that unit as U+FFFD.
        assert_eq!(js_slice_stored(&s, 200), format!("{}\u{FFFD}", "a".repeat(199)));
        // A cut after the pair, before it, or no cut at all is unchanged.
        assert_eq!(js_slice_stored(&s, 201), format!("{}😀", "a".repeat(199)));
        assert_eq!(js_slice_stored(&s, 199), "a".repeat(199));
        assert_eq!(js_slice_stored("a😀", 200), "a😀");
        assert_eq!(js_slice_stored(&"a".repeat(300), 200), "a".repeat(200));
    }

    #[test]
    fn arena_cap_has_a_floor_and_a_ceiling() {
        assert_eq!(arena_cap(0), 64 << 20);
        assert_eq!(arena_cap(1 << 20), (64 << 20) + (32 << 20));
        assert_eq!(arena_cap(usize::MAX), 3 << 30);
    }

    #[test]
    fn nested_call_options_defer_instead_of_growing_the_arena() {
        // 11·D²/2 bytes uncapped: about 400 MB at D = 8,500.
        let src = format!("contract C {{ function f() public {{ f{}(); }} }}\n", "{value: 1}".repeat(8_500));
        let err = extract("x.sol", &src).err().expect("defers");
        assert!(err.starts_with("defer:") && err.contains("arena budget"), "{err}");
        // A shallow chain still extracts.
        let src = format!("contract C {{ function f() public {{ f{}(); }} }}\n", "{value: 1}".repeat(50));
        assert!(extract("x.sol", &src).is_ok());
    }

    /// cleanCommentMarkers with JS whitespace: U+0085 is no space, U+FEFF is
    /// one (verification round 2, finding 1; each expected value is what the
    /// wasm extractor stores).
    #[test]
    fn comment_cleaning_uses_js_whitespace() {
        assert_eq!(clean_comment_markers("/// a\u{85}"), "a\u{85}");
        assert_eq!(clean_comment_markers("/// b\u{FEFF}"), "b");
        assert_eq!(clean_comment_markers("//\u{85}* c"), "\u{85}* c");
        assert_eq!(clean_comment_markers("//\u{FEFF}d"), "d");
        assert_eq!(clean_comment_markers("/**\u{FEFF}* e */"), "e");
        assert_eq!(clean_comment_markers("/**\n\u{85}* f\n */"), "\u{85}* f");
        // The markers and the CRLF shape the shared cleaner pins.
        assert_eq!(clean_comment_markers("/**\n * Adds things.\n * @param a first\n */"), "Adds things.\n@param a first");
        assert_eq!(clean_comment_markers("/**\r\n * Class docs.\r\n * Multi-line.\r\n */"), "Class docs.\rMulti-line.");
        assert_eq!(clean_comment_markers("// a\r\n// b"), "a\r\nb");
        assert_eq!(clean_comment_markers("/**/"), "/");
        assert_eq!(clean_comment_markers("/*! x **/"), "x");
        // The openers a Solidity comment cannot have, as the JS chain does them.
        assert_eq!(clean_comment_markers("--[==[ y ]==]"), "y");
        assert_eq!(clean_comment_markers("--[[ y ]=]=]"), "y ]=");
        assert_eq!(clean_comment_markers("(* z *)"), "z");
        assert_eq!(clean_comment_markers("{ w }"), "w");
    }

    /// The carried comment run against the reference's sibling walk: in a
    /// debug build `Walker::docstring` asserts the two agree on every
    /// declaration, so this runs that check over the run shapes (file level,
    /// contract and struct members, runs cut by a non-comment, block and line
    /// comments, a comment inside a declaration, CRLF) and the parity
    /// fixtures.
    #[test]
    fn carried_comment_runs_agree_with_the_sibling_walk() {
        let shapes = "// a\n/// b\nfunction f() pure {}\n// c\nuint constant K = 1;\n/** d */ type T is uint;\n\
            contract C {\n  /// e\n  // f\n  uint x;\n  event E(); // g\n  /* h */\n  function g() public /* i */ {}\n\
            // j\n  struct S {\n    // k\n    uint a;\n    /// l\n    uint b;\n  }\n  /// m\n  modifier mm() { _; }\n\
            /// n\n  constructor() {}\n  // o\n  receive() external payable {}\n}\n// trailing\n";
        let crlf = shapes.replace('\n', "\r\n");
        let fixtures = [
            include_str!("../../__tests__/fixtures/kernel-parity/torture.sol"),
            include_str!("../../__tests__/fixtures/kernel-parity/solidity-surrogate-cut.sol"),
            include_str!("../../__tests__/fixtures/kernel-parity/solidity-doc-run.sol"),
        ];
        for src in [shapes, crlf.as_str()].into_iter().chain(fixtures) {
            assert!(extract("x.sol", src).is_ok());
        }
    }

    /// A run of N comments before one declaration was walked with one
    /// `prev_named_sibling` per comment, each a scan of the parent's
    /// children: 20,000 `///` lines took 10.7 s against a 2.0 s reference
    /// (verification round 3, finding 1). The carried run makes the walk
    /// cost less than the parse; timed in release only, where the debug
    /// cross-check of the old walk is compiled out.
    #[cfg(not(debug_assertions))]
    #[test]
    fn a_long_comment_run_walks_in_linear_time() {
        for wrap in [false, true] {
            let run = "/// doc line\n".repeat(20_000);
            let src = if wrap {
                format!("contract C {{\n{run}function f() public pure {{}}\n}}\n")
            } else {
                format!("{run}function f() pure {{}}\n")
            };
            let broken = format!("{src})))\n");
            let time = |s: &str| {
                (0..3)
                    .map(|_| {
                        let t0 = std::time::Instant::now();
                        let out = crate::stack::run_guarded(s.len(), || extract("x.sol", s));
                        (t0.elapsed(), out.err())
                    })
                    .min_by_key(|(t, _)| *t)
                    .unwrap()
            };
            let (parse, parse_err) = time(&broken);
            assert!(parse_err.is_some_and(|e| e.contains("parse tree contains errors")));
            let (full, err) = time(&src);
            assert!(err.is_none(), "{err:?}");
            assert!(full <= parse * 3 + std::time::Duration::from_millis(20), "walk {full:?} against parse {parse:?}");
        }
    }

    #[test]
    fn punctuation_lookups() {
        let p = Punct::of("a.b::c:::d<e>.f");
        assert_eq!(p.lt, vec![10]);
        assert_eq!(p.dot, vec![1, 13]);
        assert_eq!(p.colons, vec![3, 6, 7]);
        assert_eq!(first_within(&p.lt, 0, 15), Some(10));
        assert_eq!(first_within(&p.lt, 0, 10), None);
        assert_eq!(last_within(&p.dot, 0, 10, 1), Some(1));
        assert_eq!(last_within(&p.dot, 2, 10, 1), None);
        assert_eq!(last_within(&p.colons, 0, 9, 2), Some(7));
        assert_eq!(last_within(&p.colons, 0, 8, 2), Some(6));
        assert_eq!(last_within(&p.colons, 0, 4, 2), None);
    }

    /// `x = f{value: a.b}{value: a.b}…;` names `b}` at every level; it used to
    /// scan each level's whole constructor text, so 20,000 levels (240 KB)
    /// took about ten parses' time to walk. Now the walk costs less than the
    /// parse: the whole extraction is held to three parses (the parse alone
    /// is timed on the same text made to error).
    #[test]
    fn dotted_call_option_chains_walk_in_linear_time() {
        let run = || {
            let src = format!("contract C {{ function f() public {{ x = f{}; }} }}\n", "{value: a.b}".repeat(20_000));
            let broken = format!("{src})))\n");
            let time = |s: &str| {
                (0..3)
                    .map(|_| {
                        let t0 = std::time::Instant::now();
                        let out = crate::stack::run_guarded(s.len(), || extract("x.sol", s));
                        (t0.elapsed(), out.err())
                    })
                    .min_by_key(|(t, _)| *t)
                    .unwrap()
            };
            let (parse, parse_err) = time(&broken);
            assert!(parse_err.is_some_and(|e| e.contains("parse tree contains errors")));
            let (full, err) = time(&src);
            // It completes, or the nesting guard defers; never the arena budget.
            if let Some(e) = err {
                assert!(e.starts_with("defer:") && !e.contains("arena budget"), "{e}");
            }
            assert!(full <= parse * 3 + std::time::Duration::from_millis(20), "walk {full:?} against parse {parse:?}");
        };
        std::thread::Builder::new().stack_size(64 << 20).spawn(run).unwrap().join().unwrap();
    }

    #[test]
    fn js_trim_set() {
        assert_eq!(js_trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{85}a"), "\u{85}a");
    }
}
