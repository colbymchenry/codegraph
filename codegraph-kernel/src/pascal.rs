//! Pascal / Delphi extraction — a faithful Rust port of `TreeSitterExtractor`'s
//! Pascal paths (src/extraction/tree-sitter.ts: `visitPascalNode` and
//! everything it reaches) plus languages/pascal.ts.
//!
//! Same porting contract as the other walkers: behavior parity with the wasm
//! path, bug-for-bug, verified by scripts/kernel-parity.mjs and the
//! full-index dump-diff gate. The authoritative quirk list is
//! docs/design/pascal-kernel-port-checklist.md. Positions in UTF-16 code
//! units. Files whose parse tree contains ERRORS defer to the wasm extractor,
//! so every branch of the reference that a broken tree alone reaches (the
//! routine headers read from the source text, a type the grammar swallowed,
//! a routine's range found around an error, a header parsed as a statement)
//! has no counterpart here.
//!
//! preParse (languages/pascal-preparse.ts) stays TS-side: the route point
//! hoists it, so the kernel parses the preParsed text, as the wasm arm does.
//! Signatures read the source AS WRITTEN (`signatureAsWritten`): when the
//! preParse changed the file, the route point passes the text as written
//! too, and a signature is read from it by row and UTF-16 column (a blanked
//! non-ASCII character is shorter as a space, so byte offsets differ between
//! the two texts while UTF-16 positions do not). Everything else reads the
//! preParsed text, as the reference does.
//!
//! The reference reads `node.parent` (an `inherited` call's place, the
//! routine around it, an argument list's call) and walks parents for a
//! member's visibility and a routine's enclosing types. tree-sitter answers
//! a parent by descending from the root again, so this walker keeps the
//! chain of ancestors of the node it is visiting (`anc`), carries the
//! visibility of the innermost `declSection` (`vis`) and the names of the
//! enclosing `declType`s (`decl_type_names`) down the walk, and reads a
//! node's siblings from its parent's child list, scanned once.
//!
//! `pascalDataNames` reads every node extracted so far, once per class, the
//! first time a name is looked up for it: this walker keeps, per lowercased
//! name, the first node that makes it data (unit-wide, and per class), and
//! remembers how many nodes there were at a class's first lookup, which is
//! the same set without a pass over the nodes.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::clean_comment_markers;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use tree_sitter::{Node, Parser, TreeCursor};

const MAX_VALUE_REF_NODES: usize = 20_000;

/// PASCAL_ROUTINE_TYPE (tree-sitter.ts): the declared type a local takes when
/// it is written out as a routine type.
const ROUTINE_TYPE: &str = "procedure";

/// PASCAL_NOT_ROUTINES (tree-sitter.ts), lowercased.
fn is_not_routine(lower: &str) -> bool {
    matches!(lower, "self" | "result" | "true" | "false" | "nil" | "exit" | "break" | "continue")
}

/// PASCAL_SYSTEM_NAMES (languages/pascal-system.ts), lowercased.
fn is_system_name(lower: &str) -> bool {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| {
        [
            "abs", "addr", "arctan", "assert", "assigned", "assignfile", "atomiccmpexchange", "atomicdecrement",
            "atomicexchange", "atomicincrement", "blockread", "blockwrite", "break", "chdir", "chr", "closefile",
            "concat", "continue", "copy", "cos", "dec", "default", "delete", "dispose", "eof", "eoln", "exclude",
            "exit", "exp", "fail", "filepos", "filesize", "fillchar", "finalize", "frac", "freemem", "getdir",
            "getmem", "gettypekind", "halt", "hasweakref", "hi", "high", "inc", "include", "initialize", "insert",
            "int", "ioresult", "isconstvalue", "ismanagedtype", "length", "ln", "lo", "low", "mkdir", "move",
            "new", "odd", "ord", "paramcount", "paramstr", "pi", "pred", "ptr", "random", "randomize", "read",
            "readln", "reallocmem", "returnaddress", "rmdir", "round", "runerror", "setlength", "setstring", "sin",
            "sizeof", "slice", "sqr", "sqrt", "str", "succ", "swap", "trunc", "typehandle", "typeinfo", "typeof",
            "uniquestring", "upcase", "val", "vararrayredim", "write", "writeln",
            // SysUtils routines the resolver has always taken for the RTL's
            "abort", "date", "datetostr", "floattostr", "format", "freeandnil", "inttostr", "lowercase", "now",
            "pos", "strtodate", "strtofloat", "strtoint", "time", "trim", "uppercase",
            // Built-in types, called as typecasts
            "ansichar", "ansistring", "boolean", "byte", "bytebool", "cardinal", "char", "comp", "currency",
            "double", "extended", "int16", "int32", "int64", "int8", "integer", "longbool", "longint", "longword",
            "nativeint", "nativeuint", "olevariant", "pansichar", "pchar", "pointer", "pwidechar",
            "rawbytestring", "real", "shortint", "shortstring", "single", "smallint", "string", "uint16",
            "uint32", "uint64", "uint8", "unicodestring", "utf8string", "variant", "widechar", "widestring",
            "word", "wordbool",
        ]
        .into_iter()
        .collect()
    })
    .contains(lower)
}

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new" | "NULL" | "nullptr"
            | "None"
    )
}

/// PASCAL_TYPE_SYNONYMS (tree-sitter.ts).
fn type_synonym(t: &str) -> &str {
    match t {
        "longint" => "integer",
        "longword" | "dword" => "cardinal",
        other => other,
    }
}

/// `/^\w+$/` (JS ASCII `\w`).
fn is_word(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `/^[A-Za-z_]\w*$/`.
fn is_ident(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && (b[0].is_ascii_alphabetic() || b[0] == b'_') && b[1..].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// `/^[TI][A-Z]/`.
fn is_type_like(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && (b[0] == b'T' || b[0] == b'I') && b[1].is_ascii_uppercase()
}

/// PASCAL_DATA_NAME: `/^(?:F[A-Z][a-z]|[TE][A-Z][a-z]|[A-Z][A-Z0-9_]*$)/`.
fn is_data_name(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() >= 3 && matches!(b[0], b'F' | b'T' | b'E') && b[1].is_ascii_uppercase() && b[2].is_ascii_lowercase() {
        return true;
    }
    !b.is_empty() && b[0].is_ascii_uppercase() && b[1..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_')
}

/// `/^[a-z][A-Za-z]*$/`.
fn is_lower_word(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b[0].is_ascii_lowercase() && b[1..].iter().all(|c| c.is_ascii_alphabetic())
}

/// `/^P[A-Z]/`.
fn is_pointer_type(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0] == b'P' && b[1].is_ascii_uppercase()
}

/// `/^F?On[A-Z]/`.
fn is_event_name(s: &str) -> bool {
    let b = s.strip_prefix('F').unwrap_or(s).as_bytes();
    b.len() >= 3 && b[0] == b'O' && b[1] == b'n' && b[2].is_ascii_uppercase()
}

/// `/^k[A-Z]/` on a node type.
fn is_keyword_kind(kind: &str) -> bool {
    let b = kind.as_bytes();
    b.len() >= 2 && b[0] == b'k' && b[1].is_ascii_uppercase()
}

/// `s.replace(/<[^>]*>/g, '')`.
fn strip_angle(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(lt) = rest.find('<') {
        match rest[lt..].find('>') {
            Some(gt) => {
                out.push_str(&rest[..lt]);
                rest = &rest[lt + gt + 1..];
            }
            None => break,
        }
    }
    out.push_str(rest);
    out
}

/// `s.replace(/<\d+>$/, '')`.
fn strip_arity(s: &str) -> &str {
    if let Some(inner) = s.strip_suffix('>') {
        if let Some(lt) = inner.rfind('<') {
            let digits = &inner[lt + 1..];
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                return &s[..lt];
            }
        }
    }
    s
}

/// JS `text.replace(/\s+/g, ' ').trim()`.
fn collapse_space_trim(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if util::is_js_space(c) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(c);
            in_space = false;
        }
    }
    util::js_trim(&out).to_string()
}

/// captureFnRefCandidates' rhs param-storage skip: the trailing identifier
/// of the left side, `/([A-Za-z_$][A-Za-z0-9_$]*)\s*$/` with JS's `\s`.
fn lhs_last_name(s: &str) -> Option<&str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(&format!(r"([A-Za-z_$][A-Za-z0-9_$]*){}*$", util::JS_SPACE_CLASS)).unwrap());
    re.captures(s).and_then(|c| c.get(1)).map(|m| m.as_str())
}

/// The comment kinds getPrecedingDocstring collects (only `comment` exists in
/// this grammar; the rest are kept for parity with the helper).
fn is_comment_kind(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment" | "documentation_comment")
}

/// A node's place among its parent's named children, for the reads of its
/// siblings (a docstring's comment run, a value-ref scope's next sibling).
type Sibs<'a, 't> = Option<(&'a [Node<'t>], usize)>;

struct NodeRec {
    kind: &'static str,
    name: String,
    qn: String,
    id: String,
    start_line: u32,
    end_line: u32,
    start_col: u32,
    end_col: u32,
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    is_exported: Option<bool>,
    is_static: Option<bool>,
    return_type: Option<String>,
}

#[derive(Default)]
struct Extra {
    qualified_name: Option<String>,
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    is_exported: Option<bool>,
    is_static: Option<bool>,
    return_type: Option<String>,
}

struct RefRec {
    from: usize,
    kind: u8,
    name: String,
    line: u32,
    col: u32,
}

/// PascalRoutineCandidate (tree-sitter.ts).
struct Candidate<'t> {
    node: usize,
    params: Vec<String>,
    signature: String,
    result: String,
    implemented: bool,
    overloaded: bool,
    body: Option<Node<'t>>,
}

/// One entry of `pascalScopes`. A local's type: `Some(None)` is a local
/// declared with no type a name stands for (the reference's `null`).
struct PScope {
    locals: HashMap<String, Option<String>>,
    class_qn: Option<String>,
    routine: Option<String>,
    start_line: u32,
}

struct ValueScope<'t> {
    row: usize,
    node: Node<'t>,
    name: String,
    /// `scope.node.nextNamedSibling` (null for a `defProc` scope).
    sib: Option<Node<'t>>,
}

struct FnCand {
    name: String,
    line: u32,
    col: u32,
    explicit: bool,
    from: usize,
}

struct PendingRead {
    r: RefRec,
    scope: String,
    name: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Call,
    Read,
    Ref,
    Recv,
}

impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::Call => "call",
            Mode::Read => "read",
            Mode::Ref => "ref",
            Mode::Recv => "recv",
        }
    }
}

/// One character of more than one byte in the text as written.
#[derive(Clone, Copy)]
struct Wide {
    /// Where it starts, in bytes and in UTF-16 units.
    byte: usize,
    unit: usize,
    len8: usize,
    len16: usize,
    /// The bytes spent up to and including it beyond the units counted.
    spare: usize,
}

/// The text as written, indexed once so a (row, UTF-16 column) is found in it
/// by two binary searches. Walked from the line's start for each signature,
/// a one-line file preParse changed cost a read of the whole line per
/// routine (16,000 routines on one 1.2 MB line: 33 s).
struct WrittenIndex {
    starts: Vec<usize>,
    /// Empty for a text that is all ASCII.
    wide: Vec<Wide>,
}

impl WrittenIndex {
    fn new(w: &str) -> Self {
        let mut starts = vec![0usize];
        for (i, b) in w.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i + 1);
            }
        }
        let mut wide = Vec::new();
        if !w.is_ascii() {
            let mut spare = 0usize;
            for (byte, c) in w.char_indices() {
                if c.len_utf8() > 1 {
                    let unit = byte - spare;
                    spare += c.len_utf8() - c.len_utf16();
                    wide.push(Wide { byte, unit, len8: c.len_utf8(), len16: c.len_utf16(), spare });
                }
            }
        }
        WrittenIndex { starts, wide }
    }

    /// The byte at (row, UTF-16 column): the first character boundary at or
    /// past that many units from the row's start (past the end of the text,
    /// its end), as counting the characters from the row's start finds it.
    fn byte_at(&self, w: &str, (row, col): (usize, u32)) -> Option<usize> {
        let row_byte = *self.starts.get(row)?;
        let spare = match self.wide.partition_point(|e| e.byte < row_byte) {
            0 => 0,
            n => self.wide[n - 1].spare,
        };
        let target = row_byte - spare + col as usize;
        let pos = match self.wide.partition_point(|e| e.unit < target) {
            0 => target,
            n => {
                let e = self.wide[n - 1];
                let (end16, end8) = (e.unit + e.len16, e.byte + e.len8);
                // Inside a surrogate pair, the count steps past it.
                if end16 >= target { end8 } else { end8 + (target - end16) }
            }
        };
        Some(pos.min(w.len()))
    }
}

pub struct Walker<'t> {
    src: &'t str,
    /// The source as written, when preParse changed it (signatures read it).
    written: Option<&'t str>,
    /// Where each line of the text as written starts, and its characters of
    /// more than one byte (built at the first signature that reads it).
    written_index: Option<WrittenIndex>,
    /// The bytes of reference names built so far (stored, or a chain's links
    /// gathered for one), and the extraction's arena budget they are held
    /// to: a chain of N links names the rest of the chain at every link, so
    /// its names grow with N squared. Charged as they are built, the walk is
    /// cut short (and the file deferred) when they pass the budget, instead
    /// of when `emit` puts them in the arena after the whole walk. The other
    /// strings held for the walk whose size is not bounded by their own text
    /// are charged the same way: qualified names (`create_node`), a `uses`
    /// clause copied to each unit (`extract_uses`), a parameter group's type
    /// copied to each name (`routine_params`) and a local group's
    /// (`declare_local`).
    name_bytes: usize,
    name_budget: usize,
    file_path: &'t str,
    line_starts: util::LineStarts,
    ids: ids::NodeIdAllocator,
    nodes: Vec<NodeRec>,
    contains: Vec<(usize, usize)>,
    value_edges: Vec<(usize, usize)>,
    refs: Vec<RefRec>,
    /// nodeStack, as node rows.
    stack: Vec<usize>,
    /// The ancestors of the node being visited, root first (see module doc).
    anc: Vec<Node<'t>>,
    cursor: TreeCursor<'t>,
    pool: Vec<Vec<Node<'t>>>,
    // --- the Pascal state of TreeSitterExtractor ---
    routine_index: HashMap<String, Vec<usize>>,
    cands: Vec<Candidate<'t>>,
    scopes: Vec<PScope>,
    with_depth: u32,
    /// pascalDataNameSets: per classQn (`''` for none), how many nodes there
    /// were at its first lookup.
    data_memo: HashMap<String, usize>,
    /// Per lowercased name, the first node row that is unit-wide data.
    data_global: HashMap<String, usize>,
    /// Per lowercased class prefix (no `::`), per lowercased name, the first
    /// node row that is that class's own data.
    data_own: HashMap<String, HashMap<String, usize>>,
    reads: Vec<PendingRead>,
    assigned: HashMap<String, HashSet<String>>,
    /// pascalRoutineName of the enclosing declTypes' names, root first.
    decl_type_names: Vec<String>,
    /// getVisibility: the visibility the innermost declSection with a
    /// visibility keyword gives (0 none, 1 public, 2 private, 3 protected).
    vis: u8,
    fn_cands: Vec<FnCand>,
    value_scopes: Vec<ValueScope<'t>>,
    fs_values: HashMap<String, usize>,
    fs_value_counts: HashMap<String, u32>,
    /// A parent's children, for the twin-implementation check.
    twin_kids: Option<(usize, Vec<Node<'t>>)>,
    /// Set when the walk meets a path this port does not take (the file then
    /// defers to the wasm extractor).
    defer: Option<&'static str>,
}

pub fn extract(file_path: &str, source: &str, as_written: Option<&str>) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("pascal").ok_or("no pascal grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(pascal) failed: {e}"))?;
    let tree = crate::parse_budget::parse(&mut parser, source)?;
    let root = tree.root_node();
    if root.has_error() {
        return Err("defer: parse tree contains errors — wasm recovery is canonical".to_string());
    }

    let mut w = Walker {
        src: source,
        written: as_written.filter(|s| *s != source),
        written_index: None,
        name_bytes: 0,
        name_budget: crate::stack::arena_limit(),
        file_path,
        line_starts: util::line_starts(source),
        ids: ids::NodeIdAllocator::default(),
        nodes: Vec::new(),
        contains: Vec::new(),
        value_edges: Vec::new(),
        refs: Vec::new(),
        stack: Vec::new(),
        anc: Vec::new(),
        cursor: root.walk(),
        pool: Vec::new(),
        routine_index: HashMap::new(),
        cands: Vec::new(),
        scopes: Vec::new(),
        with_depth: 0,
        data_memo: HashMap::new(),
        data_global: HashMap::new(),
        data_own: HashMap::new(),
        reads: Vec::new(),
        assigned: HashMap::new(),
        decl_type_names: Vec::new(),
        vis: 0,
        fn_cands: Vec::new(),
        value_scopes: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        twin_kids: None,
        defer: None,
    };

    // File node (TreeSitterExtractor.extract): pascal has no getBodyDocstring
    // and no packageTypes.
    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    w.nodes.push(NodeRec {
        kind: "file",
        name: base_name.to_string(),
        qn: file_path.to_string(),
        id: ids::file_node_id(file_path),
        start_line: 1,
        end_line: line_count,
        start_col: 0,
        end_col: 0,
        docstring: None,
        signature: None,
        visibility: None,
        is_exported: Some(false),
        is_static: None,
        return_type: None,
    });
    w.stack.push(0);

    w.visit_node(root, None);
    if w.name_bytes > w.name_budget {
        // The walk was cut short (`charge_names`); `run_guarded` defers it.
        return Err("defer: the walk passed its arena budget".to_string());
    }

    // The end-of-file flushes, in the reference's order: function values,
    // value references, then the bare names read held back (#2514).
    w.flush_fn_refs();
    w.flush_value_refs(root);
    w.flush_reads();
    w.stack.pop();

    if let Some(why) = w.defer {
        return Err(format!("defer: {why}"));
    }
    Ok(w.emit(t0))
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
    fn top(&self) -> usize {
        *self.stack.last().unwrap_or(&0)
    }

    // --- child scans (one cursor, pooled buffers) -------------------------------

    /// `node.namedChildren`, in a pooled buffer (give it back with `recycle`).
    fn named_kids(&mut self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut v = self.pool.pop().unwrap_or_default();
        v.clear();
        self.cursor.reset(node);
        if self.cursor.goto_first_child() {
            loop {
                let n = self.cursor.node();
                if n.is_named() {
                    v.push(n);
                }
                if !self.cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        v
    }

    /// `node.children` (named and anonymous), in a pooled buffer.
    fn all_kids(&mut self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut v = self.pool.pop().unwrap_or_default();
        v.clear();
        self.cursor.reset(node);
        if self.cursor.goto_first_child() {
            loop {
                v.push(self.cursor.node());
                if !self.cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        v
    }

    fn recycle(&mut self, v: Vec<Node<'t>>) {
        self.pool.push(v);
    }

    /// The first named child of `kind` (`namedChildren.find`).
    fn first_named(&mut self, node: Node<'t>, kind: &str) -> Option<Node<'t>> {
        self.cursor.reset(node);
        if self.cursor.goto_first_child() {
            loop {
                let n = self.cursor.node();
                if n.is_named() && n.kind() == kind {
                    return Some(n);
                }
                if !self.cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }

    /// The first named child of either kind.
    fn first_named2(&mut self, node: Node<'t>, a: &str, b: &str) -> Option<Node<'t>> {
        self.cursor.reset(node);
        if self.cursor.goto_first_child() {
            loop {
                let n = self.cursor.node();
                if n.is_named() && (n.kind() == a || n.kind() == b) {
                    return Some(n);
                }
                if !self.cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }

    /// The texts of `node`'s named `identifier` children, joined by `.`.
    fn identifiers_joined(&mut self, node: Node<'t>) -> String {
        let kids = self.named_kids(node);
        let mut out = String::new();
        let mut first = true;
        for c in kids.iter() {
            if c.kind() == "identifier" {
                if !first {
                    out.push('.');
                }
                out.push_str(self.text(*c));
                first = false;
            }
        }
        self.recycle(kids);
        out
    }

    /// The last named `identifier` child (`namedChildren.filter(…).pop()`).
    fn last_identifier(&mut self, node: Node<'t>) -> Option<Node<'t>> {
        let kids = self.named_kids(node);
        let found = kids.iter().rev().find(|c| c.kind() == "identifier").copied();
        self.recycle(kids);
        found
    }

    /// `node.namedChild(node.namedChildCount - 1)`.
    fn last_named(&self, node: Node<'t>) -> Option<Node<'t>> {
        let n = node.named_child_count();
        if n == 0 {
            None
        } else {
            node.named_child(n - 1)
        }
    }

    // --- nodes, edges, refs -------------------------------------------------------

    /// Count `bytes` of reference names against the arena budget; past it,
    /// latch the budget as `Arena::put` would, so every `stack_guard!()`
    /// returns at once, the walk unwinds, and `run_guarded` defers the file.
    fn charge_names(&mut self, bytes: usize) {
        self.name_bytes = self.name_bytes.saturating_add(bytes);
        if self.name_bytes > self.name_budget {
            crate::stack::pass_arena_budget();
        }
    }

    /// What gathering a chain's links cost: each link's text and the `String`
    /// that holds it. Gathered once per link of the chain, they are the walk's
    /// quadratic work on a long chain, so they are charged whether or not a
    /// name is stored from them; the name built from them is charged only for
    /// what it adds (`push_ref_charged`). Charged at what they hold rather
    /// than at their text alone, a chain of 20,000 links defers in 0.6 s
    /// instead of 5 s; real code is orders of magnitude below the budget.
    fn links_bytes(links: &[String]) -> usize {
        links.iter().map(|l| l.len() + std::mem::size_of::<String>()).sum()
    }

    fn push_ref(&mut self, from: usize, kind: &str, name: String, at: Node) {
        self.push_ref_charged(from, kind, name, at, 0);
    }

    /// `push_ref` for a name `precharged` of whose bytes were charged already
    /// (the links it was built from).
    fn push_ref_charged(&mut self, from: usize, kind: &str, name: String, at: Node, precharged: usize) {
        self.charge_names(name.len().saturating_sub(precharged));
        let r = RefRec { from, kind: edge_kind_index(kind).unwrap(), name, line: self.line_of(at), col: self.col_of(at) };
        self.refs.push(r);
    }

    /// createNode. A qualified name holds its ancestors' names, which are not
    /// in the node's own text: a type of a long name and N members holds that
    /// name N times until `emit`. So the name is charged (counted before it is
    /// built), and past the budget no node is made: the walk is being cut
    /// short, and loops over members with no `stack_guard!()` of their own (an
    /// enum's values) stop holding more.
    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra, sib: Option<Node<'t>>) -> Option<usize> {
        if name.is_empty() {
            return None;
        }
        let qn_len = match &extra.qualified_name {
            Some(q) => q.len(),
            None => {
                let mut len = name.len();
                for &row in &self.stack {
                    let n = &self.nodes[row];
                    if n.kind != "file" {
                        len += n.name.len() + 2;
                    }
                }
                len
            }
        };
        self.charge_names(qn_len);
        if self.name_bytes > self.name_budget {
            return None;
        }
        let start_line = self.line_of(node);
        let start_col = self.col_of(node);
        let id = self.ids.generate(self.file_path, kind, name, start_line, start_col);
        let qn = match extra.qualified_name {
            Some(q) => q,
            None => {
                let mut qn = String::new();
                for &row in &self.stack {
                    let n = &self.nodes[row];
                    if n.kind != "file" {
                        qn.push_str(&n.name);
                        qn.push_str("::");
                    }
                }
                qn.push_str(name);
                qn
            }
        };
        let row = self.nodes.len();
        self.nodes.push(NodeRec {
            kind,
            name: name.to_string(),
            qn,
            id,
            start_line,
            end_line: node.end_position().row as u32 + 1,
            start_col,
            end_col: self.end_col_of(node),
            docstring: extra.docstring,
            signature: extra.signature,
            visibility: extra.visibility,
            is_exported: extra.is_exported,
            is_static: extra.is_static,
            return_type: extra.return_type,
        });
        self.note_data_name(row);
        if node.kind() == "declProc" && (kind == "method" || kind == "function") {
            self.index_routine(row, node);
        }
        let parent = self.top();
        self.contains.push((parent, row));
        self.capture_value_ref_scope(row, node, sib);
        Some(row)
    }

    /// The bookkeeping behind pascalDataNames (see the module doc).
    fn note_data_name(&mut self, row: usize) {
        let n = &self.nodes[row];
        let lower = n.name.to_lowercase();
        if n.kind == "enum_member" {
            self.data_global.entry(lower).or_insert(row);
            return;
        }
        if !matches!(n.kind, "field" | "property" | "constant" | "variable") {
            return;
        }
        let qn = strip_angle(&n.qn).to_lowercase();
        match qn.rfind("::") {
            None => {
                self.data_global.entry(lower).or_insert(row);
            }
            Some(p) => {
                // `qn.startsWith(prefix) && qn.indexOf('::', prefix.length) < 0`
                // holds for the prefix ending at the last `::`, and for one
                // ending a character earlier when a `:` comes right before it.
                let mut keys = vec![qn[..p].to_string()];
                if p >= 1 && qn.as_bytes()[p - 1] == b':' {
                    keys.push(qn[..p - 1].to_string());
                }
                for key in keys {
                    self.data_own.entry(key).or_default().entry(lower.clone()).or_insert(row);
                }
            }
        }
    }

    /// `this.pascalDataNames(classQn).has(lower)`.
    fn data_has(&mut self, class_qn: Option<&str>, lower: &str) -> bool {
        let key = class_qn.unwrap_or("").to_string();
        let count = self.nodes.len();
        let frozen = *self.data_memo.entry(key).or_insert(count);
        if self.data_global.get(lower).is_some_and(|&r| r < frozen) {
            return true;
        }
        if let Some(q) = class_qn.filter(|q| !q.is_empty()) {
            let prefix = q.to_lowercase();
            if self.data_own.get(&prefix).and_then(|m| m.get(lower)).is_some_and(|&r| r < frozen) {
                return true;
            }
        }
        false
    }

    /// captureValueRefScope (pascal targets `constant` only).
    fn capture_value_ref_scope(&mut self, row: usize, node: Node<'t>, sib: Option<Node<'t>>) {
        let n = &self.nodes[row];
        if n.kind == "constant" && util::utf16_len(&n.name) >= 3 && util::has_upper_or_underscore().is_match(&n.name) {
            let parent_kind = self.nodes[self.top()].kind;
            if matches!(parent_kind, "file" | "class" | "module" | "struct" | "enum") {
                let name = n.name.clone();
                self.fs_values.insert(name.clone(), row);
                *self.fs_value_counts.entry(name).or_insert(0) += 1;
            }
        }
        let n = &self.nodes[row];
        if matches!(n.kind, "function" | "method" | "constant" | "variable" | "component") {
            let sib = if node.kind() == "defProc" { None } else { sib };
            self.value_scopes.push(ValueScope { row, node, name: n.name.clone(), sib });
        }
    }

    fn inside_class_like(&self) -> bool {
        matches!(
            self.nodes[self.top()].kind,
            "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member"
        )
    }

    // --- languages/pascal.ts hooks -------------------------------------------------

    /// getVisibility: the innermost `declSection` ancestor's keyword (carried
    /// down the walk as `vis`).
    fn visibility(&self) -> Option<u8> {
        if self.vis == 0 {
            None
        } else {
            Some(self.vis)
        }
    }

    /// isStatic: a `kClass` child.
    fn is_static(&mut self, node: Node<'t>) -> bool {
        let kids = self.all_kids(node);
        let found = kids.iter().any(|c| c.kind() == "kClass");
        self.recycle(kids);
        found
    }

    /// getReturnType.
    fn return_type(&mut self, node: Node<'t>) -> Option<String> {
        let typeref = self.first_named(node, "typeref")?;
        let id = self.first_named(typeref, "identifier").unwrap_or(typeref);
        let name = util::js_trim(self.text(id));
        if is_ident(name) {
            Some(name.to_string())
        } else {
            None
        }
    }

    /// getSignature, read from the source as written.
    fn signature(&mut self, node: Node<'t>) -> Option<String> {
        let args = node.child_by_field_name("args");
        let ret = self.first_named(node, "typeref");
        if args.is_none() && ret.is_none() {
            return None;
        }
        let mut sig = String::new();
        if let Some(a) = args {
            sig.push_str(&self.written_text(a));
        }
        if let Some(r) = ret {
            sig.push_str(": ");
            sig.push_str(&self.written_text(r));
        }
        if sig.is_empty() {
            None
        } else {
            Some(sig)
        }
    }

    /// `getNodeText(node, this.signatureSource)`: the source as written when
    /// preParse changed it, read at the node's row and UTF-16 column.
    fn written_text(&mut self, node: Node<'t>) -> String {
        let Some(w) = self.written else {
            return self.text(node).to_string();
        };
        let start = (node.start_position().row, self.col_of(node));
        let end = (node.end_position().row, self.end_col_of(node));
        let index = self.written_index.get_or_insert_with(|| WrittenIndex::new(w));
        let range = match (index.byte_at(w, start), index.byte_at(w, end)) {
            (Some(s), Some(e)) if s <= e => Some((s, e)),
            _ => None,
        };
        match range {
            Some((s, e)) => w[s..e].to_string(),
            None => self.text(node).to_string(),
        }
    }

    /// extractName: the `name` field's text, else the first identifier-like
    /// named child, else `<anonymous>`.
    fn extract_name(&mut self, node: Node<'t>) -> String {
        if let Some(n) = node.child_by_field_name("name") {
            return self.text(n).to_string();
        }
        let kids = self.named_kids(node);
        let found = kids
            .iter()
            .find(|c| matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant"))
            .map(|c| self.text(*c).to_string());
        self.recycle(kids);
        found.unwrap_or_else(|| "<anonymous>".to_string())
    }

    /// docstringFor → getPrecedingDocstring: the run of comments right
    /// before the node among its parent's named children.
    fn docstring(&mut self, node: Node<'t>, sibs: Sibs<'_, 't>) -> Option<String> {
        let mut comments: Vec<Node<'t>> = Vec::new();
        match sibs {
            Some((kids, i)) => {
                let mut j = i;
                while j > 0 && is_comment_kind(kids[j - 1].kind()) {
                    comments.push(kids[j - 1]);
                    j -= 1;
                }
            }
            None => {
                let mut s = node.prev_named_sibling();
                while let Some(c) = s {
                    if !is_comment_kind(c.kind()) {
                        break;
                    }
                    comments.push(c);
                    s = c.prev_named_sibling();
                }
            }
        }
        if comments.is_empty() {
            return None;
        }
        comments.reverse();
        let joined = comments.iter().map(|c| clean_comment_markers(self.text(*c))).collect::<Vec<_>>().join("\n");
        Some(util::js_trim(&joined).to_string())
    }

    // --- the dispatcher (visitNode / dispatchNode) ---------------------------------

    fn visit_children(&mut self, node: Node<'t>) {
        stack_guard!();
        let kids = self.named_kids(node);
        self.anc.push(node);
        for i in 0..kids.len() {
            self.visit_node(kids[i], Some((kids.as_slice(), i)));
        }
        self.anc.pop();
        self.recycle(kids);
    }

    fn visit_node(&mut self, node: Node<'t>, sibs: Sibs<'_, 't>) {
        stack_guard!();
        if self.defer.is_some() {
            return;
        }
        if self.visit_pascal_node(node, sibs) {
            return;
        }
        let kind = node.kind();
        // Function-as-value capture (dispatchNode, before the ladder).
        self.maybe_capture_fn_refs(node, kind);
        match kind {
            // functionTypes / methodTypes.
            "declProc" => {
                if self.inside_class_like() {
                    self.extract_method(node, sibs);
                } else {
                    self.extract_function(node, sibs);
                }
                return;
            }
            // classTypes / interfaceTypes reached by the generic walk: the
            // reference's extractClass / extractInterface, which no clean
            // file of the gate corpus reaches (a declClass and a declIntf are
            // only ever under a declType, which the Pascal hook takes).
            "declClass" => {
                self.defer = Some("a declClass outside a declType (generic extractClass is not ported)");
                return;
            }
            "declIntf" => {
                self.defer = Some("a declIntf outside a declType (generic extractInterface is not ported)");
                return;
            }
            // enumTypes: extractEnum returns at once without a body field,
            // which this grammar's declEnum never has; the children are not
            // walked.
            "declEnum" => {
                if node.child_by_field_name("body").is_some() {
                    self.defer = Some("a declEnum with a body field");
                }
                return;
            }
            _ => {}
        }
        self.visit_children(node);
    }

    /// visitPascalNode. True when the node was handled (children skipped).
    fn visit_pascal_node(&mut self, node: Node<'t>, sibs: Sibs<'_, 't>) -> bool {
        stack_guard!();
        match node.kind() {
            "unit" | "program" | "library" => {
                let module_name = self.first_named(node, "moduleName");
                let name = module_name.map(|m| self.text(m).to_string()).unwrap_or_default();
                let name = if name.is_empty() {
                    let base = self.file_path.rsplit(['/', '\\']).next().unwrap_or(self.file_path);
                    // `.replace(/\.[^.]+$/, '')`
                    match base.rfind('.') {
                        Some(dot) if dot + 1 < base.len() => base[..dot].to_string(),
                        _ => base.to_string(),
                    }
                } else {
                    name
                };
                self.create_node("module", &name, node, Extra::default(), None);
                self.visit_children(node);
                true
            }
            "declType" => {
                self.extract_decl_type(node);
                true
            }
            "declUses" => {
                self.extract_uses(node);
                true
            }
            "declConsts" => {
                let kids = self.named_kids(node);
                for i in 0..kids.len() {
                    if kids[i].kind() == "declConst" {
                        self.extract_const(kids[i], kids.get(i + 1).copied());
                    }
                }
                self.recycle(kids);
                true
            }
            "declConst" => {
                let next = sibs.and_then(|(k, i)| k.get(i + 1).copied());
                self.extract_const(node, next);
                true
            }
            "declTypes" | "interface" | "implementation" => {
                self.visit_children(node);
                true
            }
            "declVars" => {
                let kids = self.named_kids(node);
                for i in 0..kids.len() {
                    let child = kids[i];
                    if child.kind() == "declVar" {
                        if let Some(name_node) = child.child_by_field_name("name") {
                            let name = self.text(name_node);
                            self.create_node("variable", name, child, Extra::default(), kids.get(i + 1).copied());
                        }
                    }
                }
                self.recycle(kids);
                true
            }
            "defProc" => {
                self.extract_def_proc(node);
                true
            }
            "declProp" | "declField" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    let name = self.text(name_node);
                    let kind = if node.kind() == "declProp" { "property" } else { "field" };
                    let extra = Extra { visibility: self.visibility(), ..Extra::default() };
                    self.create_node(kind, name, node, extra, None);
                }
                true
            }
            "declSection" => {
                let kids = self.all_kids(node);
                let own = kids
                    .iter()
                    .find_map(|c| match c.kind() {
                        "kPublic" | "kPublished" => Some(1u8),
                        "kPrivate" => Some(2),
                        "kProtected" => Some(3),
                        _ => None,
                    })
                    .unwrap_or(0);
                self.recycle(kids);
                let saved = self.vis;
                if own != 0 {
                    self.vis = own;
                }
                self.visit_children(node);
                self.vis = saved;
                true
            }
            "exprCall" => {
                self.extract_pascal_call(node, false);
                true
            }
            "block" | "blockTr" | "initialization" | "finalization" => {
                let outside = self.scopes.is_empty();
                if outside {
                    let mut locals = HashMap::new();
                    locals.insert("result".to_string(), None);
                    self.scopes.push(PScope { locals, class_qn: None, routine: None, start_line: 0 });
                }
                self.visit_pascal_block(node, node.kind() == "blockTr");
                if outside {
                    self.scopes.pop();
                }
                true
            }
            _ => false,
        }
    }

    // --- generic extractFunction / extractMethod for a declProc -----------------------

    fn extract_function(&mut self, node: Node<'t>, sibs: Sibs<'_, 't>) {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return;
        }
        let extra = Extra {
            docstring: self.docstring(node, sibs),
            signature: self.signature(node),
            visibility: self.visibility(),
            is_exported: Some(false),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type(node),
            ..Extra::default()
        };
        let sib = sibs.and_then(|(k, i)| k.get(i + 1).copied());
        self.create_node("function", &name, node, extra, sib);
    }

    fn extract_method(&mut self, node: Node<'t>, sibs: Sibs<'_, 't>) {
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: self.docstring(node, sibs),
            signature: self.signature(node),
            visibility: self.visibility(),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type(node),
            ..Extra::default()
        };
        let sib = sibs.and_then(|(k, i)| k.get(i + 1).copied());
        self.create_node("method", &name, node, extra, sib);
    }

    // --- declarations ------------------------------------------------------------------

    /// extractPascalDeclType (the swallowed-type-name case needs an ERROR
    /// node, so it never applies here).
    fn extract_decl_type(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let kids = self.named_kids(node);
        let decl_class = kids.iter().find(|c| c.kind() == "declClass").copied();
        let decl_helper = kids.iter().find(|c| c.kind() == "declHelper").copied();
        let decl_intf = kids.iter().find(|c| c.kind() == "declIntf").copied();
        let type_child = kids.iter().find(|c| c.kind() == "type").copied();
        self.recycle(kids);

        if decl_class.is_some() || decl_helper.is_some() {
            let body = decl_class.or(decl_helper).unwrap();
            // `declHelper ? { signature } : undefined` — a helper signature
            // whenever the declType holds a declHelper, even beside a class.
            let extra = match decl_helper {
                Some(h) => Extra { signature: Some(self.helper_signature(h)), ..Extra::default() },
                None => Extra::default(),
            };
            if let Some(row) = self.create_node("class", &name, node, extra, None) {
                if let Some(c) = decl_class {
                    self.extract_inheritance(c, row);
                } else {
                    self.extract_helper_types(decl_helper.unwrap(), row);
                }
                self.stack.push(row);
                let type_name = self.routine_name(Some(name_node));
                self.decl_type_names.push(type_name);
                self.anc.push(node);
                self.visit_children(body);
                self.anc.pop();
                self.decl_type_names.pop();
                self.stack.pop();
            }
        } else if let Some(intf) = decl_intf {
            if let Some(row) = self.create_node("interface", &name, node, Extra::default(), None) {
                self.stack.push(row);
                let type_name = self.routine_name(Some(name_node));
                self.decl_type_names.push(type_name);
                self.anc.push(node);
                self.visit_children(intf);
                self.anc.pop();
                self.decl_type_names.pop();
                self.stack.pop();
            }
        } else if let Some(t) = type_child {
            if let Some(decl_enum) = self.first_named(t, "declEnum") {
                if let Some(row) = self.create_node("enum", &name, node, Extra::default(), None) {
                    self.stack.push(row);
                    let kids = self.named_kids(decl_enum);
                    for c in kids.iter() {
                        if c.kind() == "declEnumValue" {
                            if let Some(m) = c.child_by_field_name("name") {
                                let member = self.text(m);
                                self.create_node("enum_member", member, *c, Extra::default(), None);
                            }
                        }
                    }
                    self.recycle(kids);
                    self.stack.pop();
                }
            } else {
                self.create_node("type_alias", &name, node, Extra::default(), None);
            }
        } else {
            self.create_node("type_alias", &name, node, Extra::default(), None);
        }
    }

    /// extractPascalUses. Every unit's node holds the whole clause as its
    /// signature, a copy each (the reference shares one string), so a clause
    /// of N units holds N times the clause until `emit`: each copy is charged
    /// before it is made, and past the budget the loop (which has no
    /// `stack_guard!()` of its own) stops copying.
    fn extract_uses(&mut self, node: Node<'t>) {
        let import_text = util::js_trim(self.text(node)).to_string();
        let kids = self.named_kids(node);
        for c in kids.iter() {
            if c.kind() == "moduleName" {
                let unit = self.text(*c).to_string();
                if !unit.is_empty() {
                    self.charge_names(import_text.len());
                }
                if self.name_bytes > self.name_budget {
                    break;
                }
                let extra = Extra { signature: Some(import_text.clone()), ..Extra::default() };
                self.create_node("import", &unit, *c, extra, None);
                let from = self.top();
                self.push_ref(from, "imports", unit, *c);
            }
        }
        self.recycle(kids);
    }

    /// extractPascalConst.
    fn extract_const(&mut self, node: Node<'t>, next: Option<Node<'t>>) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let name = self.text(name_node);
        let sig = self.first_named(node, "defaultValue").map(|d| self.text(d).to_string());
        self.create_node("constant", name, node, Extra { signature: sig, ..Extra::default() }, next);
    }

    /// extractPascalInheritance: the first `typeref` extends, the rest implement.
    fn extract_inheritance(&mut self, decl_class: Node<'t>, row: usize) {
        let kids = self.named_kids(decl_class);
        let mut i = 0;
        for c in kids.iter() {
            if c.kind() == "typeref" {
                let name = self.text(*c).to_string();
                self.push_ref(row, if i == 0 { "extends" } else { "implements" }, name, *c);
                i += 1;
            }
        }
        self.recycle(kids);
    }

    /// extractPascalHelperTypes.
    fn extract_helper_types(&mut self, decl_helper: Node<'t>, row: usize) {
        let kids = self.all_kids(decl_helper);
        let mut after_for = false;
        for c in kids.iter() {
            if c.kind() == "kFor" {
                after_for = true;
            } else if c.kind() == "typeref" {
                let name = self.text(*c).to_string();
                self.push_ref(row, if after_for { "references" } else { "extends" }, name, *c);
                if after_for {
                    break;
                }
            }
        }
        self.recycle(kids);
    }

    /// pascalHelperSignature.
    fn helper_signature(&mut self, decl_helper: Node<'t>) -> String {
        let kids = self.all_kids(decl_helper);
        let mut end = decl_helper.start_byte();
        let mut after_for = false;
        for c in kids.iter() {
            if c.kind() == "kFor" {
                after_for = true;
            } else if after_for && c.kind() == "typeref" {
                end = c.end_byte();
                break;
            }
        }
        self.recycle(kids);
        collapse_space_trim(&self.src[decl_helper.start_byte()..end])
    }

    // --- the routine index (#3453) ------------------------------------------------------

    /// pascalRoutineParams. One string per parameter name, each holding its
    /// group's type: `P(a0, …, aN: T)` holds T N times (and the candidate's
    /// signature joins them again), for the whole walk. Each is charged before
    /// it is made, and past the budget the list stops (the walk is being cut
    /// short, so its length no longer matters).
    fn routine_params(&mut self, header: Node<'t>) -> Vec<String> {
        let mut out = Vec::new();
        let Some(args) = header.child_by_field_name("args") else {
            return out;
        };
        let args_kids = self.named_kids(args);
        for arg in args_kids.iter() {
            if arg.kind() != "declArg" {
                continue;
            }
            let kids = self.named_kids(*arg);
            let modifier = kids
                .iter()
                .find(|c| matches!(c.kind(), "kConst" | "kVar" | "kOut"))
                .map(|c| c.kind())
                .unwrap_or("");
            let ty = self.type_tokens(arg.child_by_field_name("type"));
            for c in kids.iter() {
                if c.kind() == "identifier" {
                    self.charge_names(modifier.len() + 1 + ty.len());
                    if self.name_bytes > self.name_budget {
                        break;
                    }
                    out.push(format!("{modifier}:{ty}"));
                }
            }
            self.recycle(kids);
            if self.name_bytes > self.name_budget {
                break;
            }
        }
        self.recycle(args_kids);
        out
    }

    /// pascalRoutineResult.
    fn routine_result(&mut self, header: Node<'t>) -> String {
        let t = self.first_named2(header, "type", "typeref");
        self.type_tokens(t)
    }

    /// pascalDeclaresOverload.
    fn declares_overload(&mut self, header: Node<'t>) -> bool {
        let kids = self.named_kids(header);
        let mut found = false;
        for c in kids.iter() {
            if c.kind() == "procAttribute" && self.first_named(*c, "kOverload").is_some() {
                found = true;
                break;
            }
        }
        self.recycle(kids);
        found
    }

    /// pascalTypeTokens: the leaves' text, lowercased, comments and
    /// directives left out (a cursor walk in place of the recursion).
    fn type_tokens(&mut self, node: Option<Node<'t>>) -> String {
        let Some(node) = node else {
            return String::new();
        };
        let mut out = String::new();
        let c = &mut self.cursor;
        c.reset(node);
        loop {
            let n = c.node();
            let skip = matches!(n.kind(), "comment" | "pp");
            if !skip && n.child_count() > 0 {
                c.goto_first_child();
                continue;
            }
            if !skip {
                out.push_str(&self.src[n.byte_range()].to_lowercase());
            }
            // Next: a sibling, or up until one has a sibling.
            loop {
                if c.node() == node {
                    return out;
                }
                if c.goto_next_sibling() {
                    break;
                }
                if !c.goto_parent() {
                    return out;
                }
            }
        }
    }

    /// pascalRoutineName.
    fn routine_name(&mut self, node: Option<Node<'t>>) -> String {
        stack_guard!();
        let Some(node) = node else {
            return String::new();
        };
        match node.kind() {
            "genericTpl" => {
                let mut arity = 0usize;
                if let Some(args) = node.child_by_field_name("args") {
                    let kids = self.named_kids(args);
                    for a in kids.iter() {
                        if a.kind() == "genericArg" {
                            let inner = self.named_kids(*a);
                            arity += inner.iter().filter(|c| c.kind() == "identifier").count();
                            self.recycle(inner);
                        }
                    }
                    self.recycle(kids);
                }
                let entity = self.routine_name(node.child_by_field_name("entity"));
                format!("{entity}<{arity}>")
            }
            "genericDot" => {
                let lhs = self.routine_name(node.child_by_field_name("lhs"));
                let rhs = self.routine_name(node.child_by_field_name("rhs"));
                format!("{lhs}.{rhs}")
            }
            _ => util::js_trim(self.text(node)).to_lowercase(),
        }
    }

    /// indexPascalRoutine.
    fn index_routine(&mut self, row: usize, header: Node<'t>) {
        let mut parts: Vec<String> = self.decl_type_names.clone();
        let own = self.routine_name(header.child_by_field_name("name"));
        parts.push(own);
        let params = self.routine_params(header);
        let implementation = self.anc.last().copied().filter(|p| p.kind() == "defProc");
        let cand = Candidate {
            node: row,
            signature: params.join(";"),
            params,
            result: self.routine_result(header),
            implemented: implementation.is_some(),
            overloaded: self.declares_overload(header),
            body: implementation,
        };
        let ci = self.cands.len();
        self.cands.push(cand);
        let n = if self.nodes[row].kind == "method" { parts.len() - 1 } else { 1 };
        for i in 0..n {
            let key = parts[i..].join(".");
            self.routine_index.entry(key).or_default().push(ci);
        }
    }

    /// pascalDeclarationOf.
    fn declaration_of(&mut self, list: &[usize], header: Node<'t>) -> Option<usize> {
        if list.is_empty() {
            return None;
        }
        let params = self.routine_params(header);
        let signature = params.join(";");
        let result = self.routine_result(header);
        let exact: Vec<usize> =
            list.iter().copied().filter(|&c| self.cands[c].signature == signature && self.cands[c].result == result).collect();
        if !exact.is_empty() {
            return exact.iter().copied().find(|&c| !self.cands[c].implemented).or(Some(exact[0]));
        }
        if header.child_by_field_name("args").is_none() {
            if self.declares_overload(header) {
                return None;
            }
            let plain: Vec<usize> =
                if list.len() == 1 { list.to_vec() } else { list.iter().copied().filter(|&c| !self.cands[c].overloaded).collect() };
            if let Some(c) = plain.iter().copied().find(|&c| !self.cands[c].implemented) {
                return Some(c);
            }
            return if plain.len() == 1 && !self.cands[plain[0]].overloaded { Some(plain[0]) } else { None };
        }
        let open: Vec<usize> = list.iter().copied().filter(|&c| !self.cands[c].implemented).collect();
        if list.len() == 1 && open.len() == 1 && !self.cands[open[0]].overloaded {
            return Some(open[0]);
        }
        let type_of = |p: &str| -> String {
            let t = match p.find(':') {
                Some(i) => &p[i + 1..],
                None => p,
            };
            type_synonym(t).to_string()
        };
        let modifier_of = |p: &str| -> String {
            match p.find(':') {
                Some(i) => p[..i].to_string(),
                // `param.slice(0, -1)` when there is no `:`.
                None => {
                    let mut s = p.to_string();
                    s.pop();
                    s
                }
            }
        };
        let mut best: Option<usize> = None;
        let mut best_score: i64 = -1;
        let mut tied = false;
        for &c in &open {
            let cp = &self.cands[c].params;
            if cp.len() != params.len() {
                continue;
            }
            let mut types = 0usize;
            let mut modifiers = 0usize;
            for i in 0..params.len() {
                if type_of(&params[i]) == type_of(&cp[i]) {
                    types += 1;
                }
                if modifier_of(&params[i]) == modifier_of(&cp[i]) {
                    modifiers += 1;
                }
            }
            if types * 2 < params.len() {
                continue;
            }
            let score = (types * 4 + modifiers * 2) as i64 + if self.cands[c].result == result { 1 } else { 0 };
            if score > best_score {
                best = Some(c);
                best_score = score;
                tied = false;
            } else if score == best_score {
                tied = true;
            }
        }
        if tied {
            None
        } else {
            best
        }
    }

    /// pascalTwinImplementations: only directives and comments between the
    /// two among the children of `second`'s parent (the top of `anc`).
    fn twin_implementations(&mut self, first: Node<'t>, second: Node<'t>) -> bool {
        let Some(parent) = self.anc.last().copied() else {
            return false;
        };
        if self.twin_kids.as_ref().is_none_or(|(id, _)| *id != parent.id()) {
            let kids = self.all_kids(parent);
            if let Some((_, old)) = self.twin_kids.take() {
                self.recycle(old);
            }
            self.twin_kids = Some((parent.id(), kids));
        }
        let kids = &self.twin_kids.as_ref().unwrap().1;
        // The children are in source order: find `second` by its start (a
        // zero-width sibling may share it), not by a scan from the first.
        let from = kids.partition_point(|k| k.start_byte() < second.start_byte());
        let Some(at) = kids[from..].iter().position(|k| *k == second).map(|i| from + i) else {
            return false;
        };
        for j in (0..at).rev() {
            let s = kids[j];
            if s.start_byte() == first.start_byte() {
                return true;
            }
            if s.kind() != "pp" && s.kind() != "comment" {
                return false;
            }
        }
        false
    }

    /// locatePascalRoutine (a clean tree's implementation runs header to body
    /// end: the defProc's own range).
    fn locate_routine(&mut self, routine: usize, candidate: Option<usize>, node: Node<'t>) {
        let first = candidate.and_then(|c| self.cands[c].body);
        match first {
            Some(f) if f.start_byte() != node.start_byte() => {
                if !self.twin_implementations(f, node) {
                    return;
                }
            }
            _ => {
                self.nodes[routine].start_line = node.start_position().row as u32 + 1;
                self.nodes[routine].start_col = self.col_of(node);
            }
        }
        self.nodes[routine].end_line = node.end_position().row as u32 + 1;
        self.nodes[routine].end_col = self.end_col_of(node);
        if let Some(c) = candidate {
            self.cands[c].body = Some(node);
        }
    }

    /// extractPascalDefProc. `anc`'s top is the defProc's parent.
    fn extract_def_proc(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(decl_proc) = self.first_named(node, "declProc") else {
            return;
        };
        let Some(name_node) = decl_proc.child_by_field_name("name") else {
            return;
        };
        let full_name = util::js_trim(self.text(name_node)).to_string();
        let full_key = self.routine_name(Some(name_node));
        let short_key = strip_arity(full_key.rsplit('.').next().unwrap_or("")).to_string();
        let list = self.routine_index.get(&full_key).cloned().unwrap_or_default();
        let mut candidate = self.declaration_of(&list, decl_proc);
        let mut routine = candidate.map(|c| self.cands[c].node);

        if routine.is_none()
            && !full_key.contains('.')
            && (list.is_empty()
                || decl_proc.child_by_field_name("args").is_some()
                || list.iter().all(|&c| self.cands[c].implemented))
        {
            let signature = self.signature(decl_proc);
            let visibility = self.visibility();
            let kids = self.named_kids(node);
            let next = kids.iter().position(|k| *k == decl_proc).and_then(|i| kids.get(i + 1).copied());
            self.recycle(kids);
            self.anc.push(node);
            let row = self.create_node("function", &full_name, decl_proc, Extra { signature, visibility, ..Extra::default() }, next);
            self.anc.pop();
            if let Some(row) = row {
                routine = Some(row);
                candidate = self
                    .routine_index
                    .get(&full_key)
                    .and_then(|l| l.iter().copied().find(|&c| self.cands[c].node == row));
            }
        }

        if let Some(r) = routine {
            self.locate_routine(r, candidate, node);
        }
        if let Some(c) = candidate {
            self.cands[c].implemented = true;
        }
        let routine_row = routine.unwrap_or(self.top());

        // `TList<T>.Add` belongs to `TList`.
        let owner = if full_name.contains('.') {
            let stripped = strip_angle(&full_name);
            let parts: Vec<&str> = stripped.split('.').collect();
            Some(parts[..parts.len() - 1].join("::"))
        } else {
            None
        };
        let qualified_name = match routine {
            Some(r) => self.nodes[r].qn.clone(),
            None => strip_angle(&full_name).split('.').collect::<Vec<_>>().join("::"),
        };
        self.walk_routine(node, routine_row, owner.filter(|o| !o.is_empty()), short_key, qualified_name);
    }

    /// walkPascalRoutine. `anc`'s top is the routine's parent.
    fn walk_routine(&mut self, node: Node<'t>, routine_row: usize, class_qn: Option<String>, routine: String, qn: String) {
        stack_guard!();
        let locals = self.routine_locals(node, true);
        self.scopes.push(PScope {
            locals,
            class_qn: class_qn.clone(),
            routine: Some(routine),
            start_line: node.start_position().row as u32 + 1,
        });
        self.stack.push(routine_row);
        let kids = self.named_kids(node);
        self.anc.push(node);
        let mut block: Option<Node<'t>> = None;
        let mut misplaced: Vec<Node<'t>> = Vec::new();
        for &c in kids.iter() {
            match c.kind() {
                "declVars" | "declConsts" => {
                    let decls = self.named_kids(c);
                    for &d in decls.iter() {
                        let mut locals = std::mem::take(&mut self.scopes.last_mut().unwrap().locals);
                        self.declare_local(&mut locals, d);
                        self.scopes.last_mut().unwrap().locals = locals;
                    }
                    self.recycle(decls);
                }
                "defProc" => {
                    if block.is_some() {
                        misplaced.push(c);
                    } else {
                        self.extract_nested_routine(c, class_qn.clone(), &qn);
                    }
                }
                "block" if block.is_none() => block = Some(c),
                _ => {}
            }
        }
        if let Some(b) = block {
            self.visit_pascal_block(b, false);
        }
        self.anc.pop();
        self.recycle(kids);
        self.stack.pop();
        self.scopes.pop();
        for c in misplaced {
            self.anc.push(node);
            self.extract_def_proc(c);
            self.anc.pop();
        }
    }

    /// extractPascalNestedRoutine. `anc`'s top is the outer routine.
    fn extract_nested_routine(&mut self, node: Node<'t>, class_qn: Option<String>, outer_qn: &str) {
        stack_guard!();
        let Some(decl_proc) = self.first_named(node, "declProc") else {
            return;
        };
        let Some(name_node) = decl_proc.child_by_field_name("name").filter(|n| n.kind() == "identifier") else {
            return;
        };
        let name = self.text(name_node).to_string();
        let qn = format!("{outer_qn}::{name}");
        let signature = self.signature(decl_proc);
        let extra = Extra { qualified_name: Some(qn.clone()), signature, ..Extra::default() };
        let Some(row) = self.create_node("function", &name, node, extra, None) else {
            return;
        };
        self.walk_routine(node, row, class_qn, name.to_lowercase(), qn);
    }

    // --- locals ------------------------------------------------------------------------

    /// pascalRoutineLocals.
    fn routine_locals(&mut self, routine: Node<'t>, header_only: bool) -> HashMap<String, Option<String>> {
        let mut names = HashMap::new();
        let header = if routine.kind() == "lambda" { Some(routine) } else { self.first_named(routine, "declProc") };
        let result_type = header.and_then(|h| self.first_named(h, "typeref"));
        let result = self.type_name(result_type);
        names.insert("result".to_string(), result);
        if let Some(args) = header.and_then(|h| self.first_named(h, "declArgs")) {
            let kids = self.named_kids(args);
            for &a in kids.iter() {
                if a.kind() == "declArg" {
                    self.declare_local(&mut names, a);
                }
            }
            self.recycle(kids);
        }
        if header_only {
            return names;
        }
        let kids = self.named_kids(routine);
        for &c in kids.iter() {
            if c.kind() == "declVars" || c.kind() == "declConsts" {
                let decls = self.named_kids(c);
                for &d in decls.iter() {
                    self.declare_local(&mut names, d);
                }
                self.recycle(decls);
            }
        }
        self.recycle(kids);
        names
    }

    /// declarePascalLocal. Every name of `var a0, …, aN: T` holds its own copy
    /// of T in the scope table, for the routine's walk: each copy is charged
    /// before it is made, and past the budget the names stop.
    fn declare_local(&mut self, names: &mut HashMap<String, Option<String>>, decl: Node<'t>) {
        let t = self.first_named2(decl, "type", "typeref");
        let ty = self.local_type_name(t);
        let kids = self.named_kids(decl);
        for &c in kids.iter() {
            if c.kind() == "identifier" {
                self.charge_names(ty.as_ref().map_or(0, |t| t.len()));
                if self.name_bytes > self.name_budget {
                    break;
                }
                names.insert(self.text(c).to_lowercase(), ty.clone());
            }
        }
        self.recycle(kids);
    }

    /// pascalLocalTypeName.
    fn local_type_name(&mut self, t: Option<Node<'t>>) -> Option<String> {
        if let Some(t) = t {
            if t.kind() == "type" && t.named_child(0).is_some_and(|c| c.kind() == "declProcRef") {
                return Some(ROUTINE_TYPE.to_string());
            }
        }
        self.type_name(t)
    }

    /// pascalTypeName.
    fn type_name(&self, t: Option<Node<'t>>) -> Option<String> {
        let t = t?;
        let r = if t.kind() == "type" { t.named_child(0)? } else { t };
        if r.kind() != "typeref" {
            return None;
        }
        let mut r = r.named_child(0)?;
        if r.kind() == "typerefDot" {
            r = self.last_named(r)?;
        } else if r.kind() == "typerefTpl" {
            r = r.named_child(0)?;
        }
        if r.kind() == "identifier" {
            Some(self.text(r).to_string())
        } else {
            None
        }
    }

    /// declarePascalInline. `parent` is the node's parent.
    fn declare_inline(&mut self, node: Node<'t>, parent: Node<'t>) {
        if self.scopes.is_empty() {
            return;
        }
        let (id, ty): (Option<Node<'t>>, Option<String>) = match node.kind() {
            "varAssignDef" | "varDef" => {
                let t = self.first_named2(node, "typeref", "type");
                let mut ty = self.local_type_name(t);
                let value = if parent.kind() == "assignment" { self.last_named(parent) } else { None };
                if ty.as_deref().is_none_or(|s| s.is_empty()) {
                    if let Some(v) = value.filter(|v| v.kind() == "exprDot") {
                        let cls = v.named_child(0);
                        let ctor = self.last_named(v);
                        if let (Some(cls), Some(ctor)) = (cls, ctor) {
                            if cls.kind() == "identifier"
                                && ctor.kind() == "identifier"
                                && self.text(ctor).eq_ignore_ascii_case("create")
                            {
                                ty = Some(self.text(cls).to_string());
                            }
                        }
                    }
                }
                (self.first_named(node, "identifier"), ty)
            }
            "foreach" => (node.child_by_field_name("iterator"), None),
            "for" => (self.first_named(node, "assignment").and_then(|a| a.named_child(0)), None),
            "exceptionHandler" => {
                let t = self.first_named(node, "typeref");
                (node.child_by_field_name("variable"), self.type_name(t))
            }
            _ => return,
        };
        let Some(id) = id.filter(|i| i.kind() == "identifier") else {
            return;
        };
        let name = self.text(id).to_lowercase();
        let locals = &mut self.scopes.last_mut().unwrap().locals;
        if ty.is_some() || !locals.contains_key(&name) {
            locals.insert(name, ty);
        }
    }

    /// pascalLocalType: Some(declared type) when a routine in scope declares
    /// the name, None when none does.
    fn local_type(&self, lower: &str) -> Option<Option<String>> {
        for s in self.scopes.iter().rev() {
            if let Some(t) = s.locals.get(lower) {
                return Some(t.clone());
            }
        }
        None
    }

    /// pascalScopeAt (a clean tree: the innermost scope).
    fn scope_at(&self) -> Option<(Option<String>, Option<String>)> {
        self.scopes.last().map(|s| (s.class_qn.clone(), s.routine.clone()))
    }

    // --- calls -------------------------------------------------------------------------

    /// extractPascalCall. `anc`'s top is the call's parent.
    fn extract_pascal_call(&mut self, node: Node<'t>, receiver_link: bool) {
        stack_guard!();
        let caller = self.top();
        let Some(first) = node.named_child(0) else {
            return;
        };
        self.anc.push(node);
        let mut callee = String::new();
        if first.kind() == "exprDot" {
            let inner_call = self.first_named(first, "exprCall");
            let outer_id = self.last_identifier(first);
            let method = outer_id.map(|o| self.text(o)).unwrap_or("");
            if let (Some(inner), true) = (inner_call, is_word(method)) {
                let inner_first = inner.named_child(0);
                let inner_callee = match inner_first {
                    Some(f) if f.kind() == "exprDot" => self.identifiers_joined(f),
                    Some(f) if f.kind() == "identifier" => self.text(f).to_string(),
                    _ => String::new(),
                };
                if !inner_callee.is_empty() && is_type_like(&inner_callee) {
                    callee = format!("{inner_callee}().{method}");
                } else {
                    self.push_chain_call(first, "args", node);
                }
            } else if first.named_child(0).is_some_and(|c| c.kind() == "exprDot") {
                self.push_chain_call(first, "args", node);
            } else {
                callee = self.identifiers_joined(first);
            }
        } else if first.kind() == "identifier" {
            callee = self.text(first).to_string();
        } else if first.kind() == "inherited" {
            self.push_inherited_call(first);
        }

        let vague_link = receiver_link && first.kind() == "exprDot" && !callee.contains('.');
        let with_member = self.with_depth > 0 && first.kind() == "identifier" && is_system_name(&callee.to_lowercase());
        if !callee.is_empty() && !vague_link && !with_member {
            self.push_ref(caller, "calls", callee, node);
        }

        if first.kind() == "exprDot" {
            self.anc.push(first);
            self.extract_receiver_calls(first.named_child(0), true);
            self.anc.pop();
        } else if first.kind() != "identifier" && first.kind() != "inherited" {
            self.extract_receiver_calls(Some(first), true);
        }

        if let Some(args) = self.first_named(node, "exprArgs") {
            self.visit_pascal_block(args, false);
        }
        self.anc.pop();
    }

    /// extractPascalReceiverCalls. `anc`'s top is the node's parent.
    fn extract_receiver_calls(&mut self, node: Option<Node<'t>>, names: bool) {
        stack_guard!();
        let Some(node) = node else {
            return;
        };
        match node.kind() {
            "identifier" => {
                if names {
                    self.extract_parenless_name(node, None);
                }
            }
            "exprCall" => self.extract_receiver_call(node, true),
            "exprDot" => {
                if names {
                    self.extract_parenless_name(node, None);
                }
                self.anc.push(node);
                self.extract_receiver_calls(node.named_child(0), names);
                self.anc.pop();
            }
            "exprTpl" => {
                self.anc.push(node);
                self.extract_receiver_calls(node.named_child(0), false);
                self.anc.pop();
            }
            "inherited" => self.push_inherited_call(node),
            "exprSubscript" => {
                self.anc.push(node);
                self.extract_receiver_calls(node.named_child(0), names);
                if let Some(index) = self.first_named(node, "exprArgs") {
                    self.visit_pascal_block(index, false);
                }
                self.anc.pop();
            }
            _ => self.visit_pascal_block(node, false),
        }
    }

    /// extractPascalReceiverCall: a receiver call, then its arguments' function values.
    fn extract_receiver_call(&mut self, call: Node<'t>, receiver_link: bool) {
        stack_guard!();
        self.extract_pascal_call(call, receiver_link);
        if let Some(args) = self.first_named(call, "exprArgs") {
            self.maybe_capture_fn_refs(args, "exprArgs");
        }
    }

    /// extractPascalParenlessCall: a statement-level `exprDot`. `anc`'s top
    /// is its parent.
    fn extract_parenless_call(&mut self, node: Node<'t>) {
        stack_guard!();
        let caller = self.top();
        let receiver = node.named_child(0);
        let outer_id = self.last_identifier(node);
        let method = outer_id.map(|o| self.text(o)).unwrap_or("");
        if method.is_empty() {
            return;
        }
        self.anc.push(node);
        let mut callee = String::new();
        match receiver {
            Some(r) if (r.kind() == "exprDot" || r.kind() == "exprCall") && is_word(method) => {
                let inner_node = if r.kind() == "exprCall" { r.named_child(0) } else { Some(r) };
                let inner_callee = match inner_node {
                    None => String::new(),
                    Some(n) if n.kind() == "identifier" => self.text(n).to_string(),
                    Some(n) => self.identifiers_joined(n),
                };
                if !inner_callee.is_empty() && is_type_like(&inner_callee) {
                    callee = format!("{inner_callee}().{method}");
                    if r.kind() == "exprCall" {
                        self.extract_receiver_call(r, false);
                    } else {
                        self.extract_parenless_call(r);
                    }
                } else {
                    self.push_chain_call(node, "call", node);
                    self.extract_receiver_calls(Some(r), true);
                }
            }
            _ => {
                callee = self.identifiers_joined(node);
                self.extract_receiver_calls(receiver, true);
            }
        }
        self.anc.pop();
        if !callee.is_empty() {
            self.push_ref(caller, "calls", callee, node);
        }
    }

    /// pushPascalChainCall.
    fn push_chain_call(&mut self, callee: Node<'t>, mode: &str, at: Node<'t>) {
        let caller = self.top();
        let Some((class_qn, _)) = self.scope_at() else {
            return;
        };
        let Some(mut links) = self.chain_links(callee) else {
            return;
        };
        // The links are the rest of the chain, gathered once per link of it:
        // charge them whether or not a name is stored from them below (the
        // name, when one is, is charged only for what it adds to them).
        let gathered = Self::links_bytes(&links);
        self.charge_names(gathered);
        let head = links[0].to_lowercase();
        let local = self.local_type(&head);
        if self.with_depth > 0 && local.as_ref().is_none_or(|t| t.as_deref().is_none_or(|s| s.is_empty())) && head != "self" {
            return;
        }
        if let Some(t) = local {
            match t {
                None => return,
                Some(t) if t == ROUTINE_TYPE => return,
                Some(t) => links[0] = format!(":{t}"),
            }
        }
        let at_class = class_qn.map(|q| format!("@{q}")).unwrap_or_default();
        let name = format!("{{{mode}{at_class}}}.{}", links.join("."));
        self.push_ref_charged(caller, "references", name, at, gathered);
    }

    /// pascalChainLinks.
    fn chain_links(&self, node: Node<'t>) -> Option<Vec<String>> {
        let mut links: Vec<String> = Vec::new();
        let mut n = Some(node);
        while let Some(cur) = n {
            let k = cur.kind();
            let hat = k == "exprUnary" && self.last_named(cur).is_some_and(|l| l.kind() == "kHat");
            if !(k == "exprDot" || k == "exprCall" || hat) {
                break;
            }
            if k == "exprDot" {
                let last = self.last_named(cur)?;
                if last.kind() != "identifier" {
                    return None;
                }
                links.push(self.text(last).to_string());
            }
            n = cur.named_child(0);
        }
        let n = n?;
        if n.kind() != "identifier" {
            return None;
        }
        links.push(self.text(n).to_string());
        links.reverse();
        Some(links)
    }

    /// pushPascalInheritedCall. `anc`'s top is the `inherited` node's parent.
    fn push_inherited_call(&mut self, inherited: Node<'t>) {
        let caller = self.top();
        let Some((Some(class_qn), routine)) = self.scope_at() else {
            return;
        };
        let len = self.anc.len();
        let parent = self.anc.last().copied();
        let (target, target_parent) = match parent {
            Some(p) if p.kind() == "exprSubscript" => (p, if len >= 2 { Some(self.anc[len - 2]) } else { None }),
            _ => (inherited, parent),
        };
        if let Some(tp) = target_parent {
            if tp.kind() == "assignment" && tp.named_child(0) == Some(target) {
                return;
            }
        }
        let name;
        let mut arity = String::new();
        if let Some(id) = self.first_named(inherited, "identifier") {
            name = self.text(id).to_string();
        } else {
            let Some((n, a)) = self.routine_around(routine.as_deref()) else {
                return;
            };
            name = n;
            if let Some(a) = a {
                arity = format!("/{a}");
            }
        }
        let r = format!("{{inherited{arity}@{class_qn}}}.{name}");
        self.push_ref(caller, "calls", r, inherited);
    }

    /// pascalRoutineAround, over `anc`.
    fn routine_around(&mut self, routine: Option<&str>) -> Option<(String, Option<usize>)> {
        let routine = routine?;
        let mut i = self.anc.len();
        while i > 0 {
            i -= 1;
            let p = self.anc[i];
            if p.kind() == "lambda" {
                return None;
            }
            if p.kind() != "defProc" {
                continue;
            }
            let header = self.first_named(p, "declProc");
            let mut name = header.and_then(|h| h.child_by_field_name("name"));
            while let Some(n) = name.filter(|n| n.kind() == "genericDot" || n.kind() == "genericTpl") {
                name = n.child_by_field_name(if n.kind() == "genericDot" { "rhs" } else { "entity" });
            }
            let written = match name {
                Some(n) if n.kind() == "identifier" => self.text(n).to_string(),
                _ => String::new(),
            };
            if written.to_lowercase() != routine {
                break;
            }
            let arity = self.routine_params(header.unwrap()).len();
            return Some((written, Some(arity)));
        }
        Some((routine.to_string(), None))
    }

    // --- the body walk -------------------------------------------------------------------

    /// visitPascalBlock. `anc`'s top is the node's parent.
    fn visit_pascal_block(&mut self, node: Node<'t>, declarations: bool) {
        stack_guard!();
        let kids = self.named_kids(node);
        self.anc.push(node);
        for i in 0..kids.len() {
            let child = kids[i];
            let kind = child.kind();
            if declarations
                && (kind.starts_with("decl") || matches!(kind, "defProc" | "interface" | "implementation"))
            {
                self.visit_node(child, Some((kids.as_slice(), i)));
                continue;
            }
            self.maybe_capture_fn_refs(child, kind);
            self.declare_inline(child, node);
            self.learn_variable(child);
            match kind {
                "exprCall" => {
                    self.extract_pascal_call(child, false);
                    if let Some(args) = self.first_named(child, "exprArgs") {
                        self.maybe_capture_fn_refs(args, "exprArgs");
                    }
                }
                "exprDot" => {
                    if node.kind() == "statement" {
                        self.extract_parenless_call(child);
                    } else {
                        let receiver = child.named_child(0);
                        self.anc.push(child);
                        match receiver {
                            Some(r) if r.kind() == "exprCall" => self.extract_receiver_call(r, false),
                            _ => self.extract_receiver_calls(receiver, true),
                        }
                        self.anc.pop();
                        self.extract_parenless_name(child, Some(node));
                    }
                }
                "identifier" => self.extract_parenless_name(child, Some(node)),
                "inherited" => self.push_inherited_call(child),
                "with" => {
                    self.with_depth += 1;
                    self.visit_pascal_block(child, declarations);
                    self.with_depth -= 1;
                }
                "lambda" => {
                    let (class_qn, start_line) =
                        self.scopes.last().map(|s| (s.class_qn.clone(), s.start_line)).unwrap_or((None, 0));
                    let locals = self.routine_locals(child, false);
                    self.scopes.push(PScope { locals, class_qn, routine: None, start_line });
                    self.visit_pascal_block(child, declarations);
                    self.scopes.pop();
                }
                _ => self.visit_pascal_block(child, declarations && kind != "block"),
            }
        }
        self.anc.pop();
        self.recycle(kids);
    }

    /// extractPascalParenlessName. With a parent, `anc`'s top is that parent.
    fn extract_parenless_name(&mut self, name: Node<'t>, parent: Option<Node<'t>>) {
        let Some((class_qn, _)) = self.scope_at() else {
            return;
        };
        let caller = self.top();
        if name.kind() == "identifier" {
            let lower = self.text(name).to_lowercase();
            if is_not_routine(&lower) || self.local_type(&lower).is_some() {
                return;
            }
            if self.data_has(class_qn.as_deref(), &lower) {
                return;
            }
        }
        let mut mode = match parent {
            Some(p) => match self.name_mode(name, p) {
                Some(m) => m,
                None => return,
            },
            None => Mode::Recv,
        };
        if self.with_depth > 0 && (mode != Mode::Ref || name.kind() != "identifier") {
            return;
        }
        let mut target = String::new();
        if let Some(p) = parent.filter(|p| p.kind() == "assignment") {
            if self.with_depth == 0 {
                match self.assignment_target(p.named_child(0)) {
                    Some(AssignTarget::Mode(m)) => mode = m,
                    Some(AssignTarget::Target(t)) => target = format!("={t}"),
                    None => {}
                }
            }
        }
        let mut path: Vec<String> = if name.kind() == "identifier" {
            vec![self.text(name).to_string()]
        } else {
            match self.identifier_path(name) {
                Some(p) => p,
                None => return,
            }
        };
        // Gathered once per link of a dotted name: charged whether or not a
        // name is stored from it (see `charge_names`); the name, when one is,
        // is charged only for what it adds.
        let gathered = Self::links_bytes(&path);
        self.charge_names(gathered);
        let lower = path[0].to_lowercase();
        let local = self.local_type(&lower);
        let read = mode != Mode::Call && mode != Mode::Ref;
        if read && is_data_name(path.last().unwrap()) {
            return;
        }
        if path.len() == 1 {
            if is_not_routine(&lower) || local.is_some() {
                return;
            }
            if read && is_lower_word(&path[0]) {
                return;
            }
            if self.data_has(class_qn.as_deref(), &lower) {
                return;
            }
        } else if let Some(t) = local {
            match t {
                None => return,
                Some(t) => {
                    if t == ROUTINE_TYPE || mode == Mode::Recv || is_pointer_type(&t) {
                        return;
                    }
                    path[0] = format!(":{t}");
                }
            }
        } else if lower != "self" && is_not_routine(&lower) {
            return;
        }
        let at_class = class_qn.as_deref().map(|q| format!("@{q}")).unwrap_or_default();
        let ref_name = format!("{{{}{}{}}}.{}", mode.as_str(), target, at_class, path.join("."));
        self.charge_names(ref_name.len().saturating_sub(gathered));
        let r = RefRec {
            from: caller,
            kind: edge_kind_index("references").unwrap(),
            name: ref_name,
            line: self.line_of(name),
            col: self.col_of(name),
        };
        if path.len() == 1 && mode != Mode::Call {
            self.reads.push(PendingRead { r, scope: class_qn.unwrap_or_default(), name: lower });
        } else {
            self.refs.push(r);
        }
    }

    /// learnPascalVariable.
    fn learn_variable(&mut self, node: Node<'t>) {
        if self.with_depth > 0 {
            return;
        }
        let target = match node.kind() {
            "assignment" => node.named_child(0),
            "exprCall" => {
                let callee = node.named_child(0);
                match callee {
                    Some(c) if c.kind() == "identifier" && {
                        let t = self.text(c);
                        t.eq_ignore_ascii_case("inc") || t.eq_ignore_ascii_case("dec")
                    } =>
                    {
                        self.first_named(node, "exprArgs").and_then(|a| a.named_child(0))
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        let Some(target) = target.filter(|t| t.kind() == "identifier") else {
            return;
        };
        let Some((class_qn, routine)) = self.scope_at() else {
            return;
        };
        let name = self.text(target).to_lowercase();
        if routine.as_deref() == Some(name.as_str()) || self.local_type(&name).is_some() {
            return;
        }
        self.assigned.entry(class_qn.unwrap_or_default()).or_default().insert(name);
    }

    /// pascalNameMode. `anc`'s top is `parent`.
    fn name_mode(&mut self, name: Node<'t>, parent: Node<'t>) -> Option<Mode> {
        let is = |field: &str| parent.child_by_field_name(field) == Some(name);
        match parent.kind() {
            "statement" => {
                if parent.named_child_count() == 1 && name.kind() == "identifier" {
                    Some(Mode::Call)
                } else {
                    None
                }
            }
            "exprSubscript" => {
                if parent.named_child(0) == Some(name) {
                    Some(Mode::Recv)
                } else {
                    None
                }
            }
            "assignment" => {
                let target = parent.named_child(0)?;
                if target == name {
                    return None;
                }
                let last = if target.kind() == "exprDot" { self.last_identifier(target) } else { Some(target) };
                if last.is_some_and(|l| is_event_name(self.text(l))) {
                    Some(Mode::Ref)
                } else {
                    Some(Mode::Read)
                }
            }
            "exprArgs" => {
                let len = self.anc.len();
                let gp = if len >= 2 { Some(self.anc[len - 2]) } else { None };
                if gp.is_some_and(|g| matches!(g.kind(), "exprCall" | "exprSubscript" | "inherited")) {
                    Some(Mode::Read)
                } else {
                    None
                }
            }
            "exprBinary" => {
                let kids = self.named_kids(parent);
                let op = kids.iter().find(|c| **c != name && is_keyword_kind(c.kind())).copied();
                self.recycle(kids);
                match op {
                    Some(o) if (o.kind() == "kIs" || o.kind() == "kAs") && parent.named_child(0) != Some(name) => None,
                    _ => Some(Mode::Read),
                }
            }
            "exprUnary" => {
                if parent.child(0).is_some_and(|c| c.kind() == "kAt") {
                    if name.kind() == "exprDot" {
                        Some(Mode::Ref)
                    } else {
                        None
                    }
                } else {
                    Some(Mode::Read)
                }
            }
            "if" | "ifElse" | "while" | "repeat" => {
                if is("condition") {
                    Some(Mode::Read)
                } else {
                    None
                }
            }
            "case" | "exprParens" => Some(Mode::Read),
            "foreach" => {
                if is("iterable") {
                    Some(Mode::Read)
                } else {
                    None
                }
            }
            "for" => {
                if is("end") {
                    Some(Mode::Read)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    /// pascalAssignmentTarget (a clean tree has no text locals).
    fn assignment_target(&mut self, target: Option<Node<'t>>) -> Option<AssignTarget> {
        let target = target?;
        let mut links = match target.kind() {
            "identifier" => vec![self.text(target).to_string()],
            "exprDot" => self.identifier_path(target)?,
            _ => return None,
        };
        let local = self.local_type(&links[0].to_lowercase());
        if let Some(t) = local {
            let routine_or_none = t.as_deref().is_none_or(|s| s == ROUTINE_TYPE);
            if links.len() == 1 && routine_or_none {
                return Some(AssignTarget::Mode(if t.as_deref().is_some_and(|s| !s.is_empty()) { Mode::Ref } else { Mode::Read }));
            }
            if routine_or_none {
                return None;
            }
            links[0] = format!(":{}", t.unwrap());
        }
        Some(AssignTarget::Target(links.join(".")))
    }

    /// pascalIdentifierPath.
    fn identifier_path(&self, dot: Node<'t>) -> Option<Vec<String>> {
        let mut links: Vec<String> = Vec::new();
        let mut n = Some(dot);
        while let Some(cur) = n.filter(|c| c.kind() == "exprDot") {
            let last = self.last_named(cur)?;
            if last.kind() != "identifier" {
                return None;
            }
            links.push(self.text(last).to_string());
            n = cur.named_child(0);
        }
        let n = n?;
        if n.kind() != "identifier" {
            return None;
        }
        links.push(self.text(n).to_string());
        links.reverse();
        Some(links)
    }

    // --- function-as-value capture (#756, function-ref.ts PASCAL_SPEC) ------------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>, kind: &str) {
        let args_mode = match kind {
            "exprArgs" => true,
            "assignment" => false,
            _ => return,
        };
        let from = self.top();
        let mut values: Vec<Node<'t>> = Vec::new();
        if args_mode {
            let kids = self.named_kids(node);
            values.extend_from_slice(&kids);
            self.recycle(kids);
        } else if let Some(rhs) = node.child_by_field_name("rhs") {
            let lhs = node
                .child_by_field_name("left")
                .or_else(|| node.child_by_field_name("lhs"))
                .or_else(|| node.child_by_field_name("target"))
                .or_else(|| if node.named_child_count() >= 2 { node.named_child(0) } else { None });
            let lhs_text = lhs.map(|l| self.text(l)).unwrap_or("");
            let rhs_text = util::js_trim(self.text(rhs));
            if lhs_last_name(lhs_text).is_some_and(|l| l == rhs_text) {
                return;
            }
            values.push(rhs);
        }
        for v in values {
            let explicit = v.kind() != "identifier";
            let mut out: Vec<(String, Node<'t>)> = Vec::new();
            self.normalize_value(v, 0, &mut out);
            for (name, n) in out {
                if name.is_empty() || is_stoplisted(&name) {
                    continue;
                }
                let line = self.line_of(n);
                let col = self.col_of(n);
                self.fn_cands.push(FnCand { name, line, col, explicit, from });
            }
        }
    }

    /// normalizeValue: an identifier, or the operand of an `exprUnary`.
    fn normalize_value(&self, node: Node<'t>, depth: u32, out: &mut Vec<(String, Node<'t>)>) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match node.kind() {
            "identifier" => out.push((self.text(node).to_string(), node)),
            "exprUnary" => {
                if let Some(inner) = node.child_by_field_name("operand") {
                    self.normalize_value(inner, depth + 1, out);
                }
            }
            _ => {}
        }
    }

    /// flushFnRefCandidates.
    fn flush_fn_refs(&mut self) {
        let cands = std::mem::take(&mut self.fn_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        let mut defined: HashSet<&str> = HashSet::new();
        for n in &self.nodes {
            if n.kind == "function" || n.kind == "method" {
                defined.insert(n.name.as_str());
            }
        }
        let imports_kind = edge_kind_index("imports").unwrap();
        let mut imported: HashSet<String> = HashSet::new();
        for r in &self.refs {
            if r.kind != imports_kind {
                continue;
            }
            if util::simple_name().is_match(&r.name) {
                imported.insert(r.name.clone());
            } else if let Some(c) = util::qualified_import().captures(&r.name) {
                imported.insert(c[1].to_string());
            }
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut out: Vec<RefRec> = Vec::new();
        for c in cands {
            // addressOfOnly: a bare identifier never qualifies in the args and
            // rhs modes, the only two this spec captures in.
            if !c.explicit {
                continue;
            }
            if !c.name.starts_with("this.")
                && !c.name.contains("::")
                && !defined.contains(c.name.as_str())
                && !imported.contains(&c.name)
            {
                continue;
            }
            let key = format!("{}|{}", self.nodes[c.from].id, c.name);
            if !seen.insert(key) {
                continue;
            }
            out.push(RefRec { from: c.from, kind: FUNCTION_REF_CODE, name: c.name, line: c.line, col: c.col });
        }
        self.refs.extend(out);
    }

    // --- value references (flushValueRefs) -------------------------------------------------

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

        // Shadow prune: the declarator shapes this grammar has — declConst and
        // declVar bump their `name`, an `assignment` its left side (namedChild(0)):
        // an identifier, or each identifier named child of it.
        let mut decl_counts: HashMap<String, u32> = HashMap::new();
        let mut dstack: Vec<Node<'t>> = vec![root];
        let mut dvisited = 0usize;
        while let Some(n) = dstack.pop() {
            if dvisited >= MAX_VALUE_REF_NODES {
                break;
            }
            dvisited += 1;
            match n.kind() {
                "declConst" | "declVar" => {
                    if let Some(id) = n.child_by_field_name("name") {
                        self.bump(id, &targets, &mut decl_counts);
                    }
                }
                "assignment" => {
                    let left = n
                        .child_by_field_name("left")
                        .or_else(|| n.child_by_field_name("pattern"))
                        .or_else(|| n.named_child(0));
                    if let Some(l) = left {
                        if l.kind() == "identifier" {
                            self.bump(l, &targets, &mut decl_counts);
                        } else {
                            let kids = self.named_kids(l);
                            for &c in kids.iter() {
                                self.bump(c, &targets, &mut decl_counts);
                            }
                            self.recycle(kids);
                        }
                    }
                }
                _ => {}
            }
            let kids = self.named_kids(n);
            dstack.extend_from_slice(&kids);
            self.recycle(kids);
        }
        for (nm, c) in &decl_counts {
            if *c > counts.get(nm).copied().unwrap_or(1) {
                targets.remove(nm);
            }
        }
        if targets.is_empty() {
            return;
        }

        for scope in &scopes {
            // Keyed by id string, as the reference's `seen` is.
            let mut seen: HashSet<String> = HashSet::new();
            let mut stack: Vec<Node<'t>> = vec![scope.node];
            if let Some(sib) = scope.sib.filter(|s| s.kind() == "function_body" || s.kind() == "block") {
                stack.push(sib);
            }
            let mut visited = 0usize;
            while let Some(n) = stack.pop() {
                if visited >= MAX_VALUE_REF_NODES {
                    break;
                }
                visited += 1;
                if matches!(n.kind(), "identifier" | "constant" | "name" | "simple_identifier") {
                    let ref_name = self.text(n);
                    if let Some(&target) = targets.get(ref_name) {
                        // Ids compared as strings, as the reference does.
                        let target_id = &self.nodes[target].id;
                        if *target_id != self.nodes[scope.row].id && ref_name != scope.name && !seen.contains(target_id) {
                            seen.insert(target_id.clone());
                            self.value_edges.push((scope.row, target));
                        }
                    }
                }
                let kids = self.named_kids(n);
                stack.extend_from_slice(&kids);
                self.recycle(kids);
            }
        }
    }

    fn bump(&self, id: Node<'t>, targets: &HashMap<String, usize>, counts: &mut HashMap<String, u32>) {
        if id.kind() != "identifier" && id.kind() != "simple_identifier" {
            return;
        }
        let nm = self.text(id);
        if targets.contains_key(nm) {
            *counts.entry(nm.to_string()).or_insert(0) += 1;
        }
    }

    /// flushPascalReads: the bare names read, less those the file shows are
    /// variables of their class.
    fn flush_reads(&mut self) {
        let reads = std::mem::take(&mut self.reads);
        for p in reads {
            if !self.assigned.get(&p.scope).is_some_and(|s| s.contains(&p.name)) {
                self.refs.push(p.r);
            }
        }
    }

    // --- emission ------------------------------------------------------------------------

    fn emit(self, t0: std::time::Instant) -> EmitOut {
        let mut arena = Arena::default();
        let mut tables = Tables::default();
        let opt = |arena: &mut Arena, s: &Option<String>| -> StrRef {
            match s {
                Some(s) => arena.put(s),
                None => NONE_STR,
            }
        };
        for n in &self.nodes {
            let mut flags = BoolFlags::default();
            if let Some(v) = n.is_exported {
                flags.set(FLAG_IS_EXPORTED, v);
            }
            if let Some(v) = n.is_static {
                flags.set(FLAG_IS_STATIC, v);
            }
            let name = arena.put(&n.name);
            let qn = arena.put(&n.qn);
            let id = arena.put(&n.id);
            let docstring = opt(&mut arena, &n.docstring);
            let signature = opt(&mut arena, &n.signature);
            let return_type = opt(&mut arena, &n.return_type);
            tables.push_node(&NodeRow {
                kind: node_kind_index(n.kind).unwrap(),
                visibility: n.visibility.unwrap_or(0),
                flags,
                start_line: n.start_line,
                end_line: n.end_line,
                start_column: n.start_col,
                end_column: n.end_col,
                name,
                qualified_name: qn,
                id,
                docstring,
                signature,
                decorators: NONE_STR,
                type_parameters: NONE_STR,
                return_type,
                extra_json: NONE_STR,
            });
        }
        let contains = edge_kind_index("contains").unwrap();
        for &(s, t) in &self.contains {
            tables.push_edge(&EdgeRow {
                source_idx: s as u32,
                target_idx: t as u32,
                kind: contains,
                provenance: 0,
                line: NONE,
                column: NONE,
                metadata_json: NONE_STR,
                source_id_str: NONE_STR,
                target_id_str: NONE_STR,
            });
        }
        let references = edge_kind_index("references").unwrap();
        for &(s, t) in &self.value_edges {
            let meta = arena.put(r#"{"valueRef":true}"#);
            tables.push_edge(&EdgeRow {
                source_idx: s as u32,
                target_idx: t as u32,
                kind: references,
                provenance: 0,
                line: NONE,
                column: NONE,
                metadata_json: meta,
                source_id_str: NONE_STR,
                target_id_str: NONE_STR,
            });
        }
        for r in &self.refs {
            let name = arena.put(&r.name);
            tables.push_ref(&RefRow {
                from_idx: r.from as u32,
                kind: r.kind,
                line: r.line,
                column: r.col,
                reference_name: name,
                candidates: NONE_STR,
                from_id_str: NONE_STR,
            });
        }
        let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let meta = build_meta(&tables, arena.len(), NONE_STR, duration_ms);
        EmitOut { meta, nodes: tables.nodes, edges: tables.edges, refs: tables.refs, arena: arena.into_vec() }
    }
}

enum AssignTarget {
    Mode(Mode),
    Target(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regex_ports() {
        assert_eq!(strip_angle("TList<T>.Add"), "TList.Add");
        assert_eq!(strip_angle("a<b<c>d>"), "ad>");
        assert_eq!(strip_angle("a<b"), "a<b");
        assert_eq!(strip_arity("foo<2>"), "foo");
        assert_eq!(strip_arity("foo<>"), "foo<>");
        assert!(is_data_name("FCount") && is_data_name("TList") && is_data_name("MAX_PATH") && !is_data_name("Count"));
        assert!(is_event_name("OnClick") && is_event_name("FOnClick") && !is_event_name("Onclick"));
        assert_eq!(lhs_last_name("Self.FOnClick "), Some("FOnClick"));
        assert_eq!(collapse_space_trim(" class  helper\r\n for TFoo "), "class helper for TFoo");
    }

    #[test]
    fn extracts_a_unit_under_the_guard() {
        let src = "unit U;\ninterface\ntype\n  TFoo = class\n    procedure Bar;\n  end;\nimplementation\nprocedure TFoo.Bar;\nbegin\n  Baz(1);\nend;\nend.\n";
        let out = crate::stack::run_guarded(src.len(), || extract("U.pas", src, None)).expect("extracts");
        assert!(out.nodes.len() >= 4 * crate::buffers::NODE_ROW_SIZE);
    }

    /// `WrittenIndex::byte_at` finds what counting characters from the row's
    /// start finds, for every (row, column) of a text with one-, two-, three-
    /// and four-byte characters (a column inside a surrogate pair included),
    /// CRLF and CR, and columns past a row's end and the text's.
    #[test]
    fn written_index_matches_a_count_from_the_row_start() {
        let w = "a é😀b\r\nΣΑΣ x\rq\n\n😀😀 [ref] é\nend";
        let naive = |row: usize, col: u32| -> Option<usize> {
            let starts: Vec<usize> =
                std::iter::once(0).chain(w.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1)).collect();
            let mut pos = *starts.get(row)?;
            let mut units = 0u32;
            for c in w[pos..].chars() {
                if units >= col {
                    break;
                }
                units += c.len_utf16() as u32;
                pos += c.len_utf8();
            }
            Some(pos)
        };
        let index = WrittenIndex::new(w);
        for row in 0..7 {
            for col in 0..60 {
                assert_eq!(index.byte_at(w, (row, col)), naive(row, col), "row {row} col {col}");
            }
        }
        let ascii = "ab\ncd";
        let index = WrittenIndex::new(ascii);
        assert_eq!(index.byte_at(ascii, (1, 1)), Some(4));
        assert_eq!(index.byte_at(ascii, (1, 9)), Some(5));
        assert_eq!(index.byte_at(ascii, (2, 0)), None);
    }

    /// A long call chain names the rest of the chain at every link; charged
    /// as the walk builds them, the names pass the budget and the walk defers
    /// early instead of building them all.
    #[test]
    fn a_long_call_chain_defers_on_the_arena_budget() {
        let mut src = String::from("unit C;\ninterface\nimplementation\nprocedure TFoo.f;\nbegin\n  X := A");
        for i in 0..200 {
            src.push_str(&format!(".B{}()", i % 10));
        }
        src.push_str(";\nend;\nend.\n");
        let small = crate::stack::run_guarded_with_arena_budget(16 << 10, || extract("C.pas", &src, None));
        let err = small.err().expect("a chain past the budget defers");
        assert!(err.contains("arena budget"), "{err}");
        let full = crate::stack::run_guarded(src.len(), || extract("C.pas", &src, None));
        assert!(full.is_ok(), "the same file under the real budget extracts");
    }

    /// The walker's own result under `budget` (whether the walk itself stopped,
    /// before `emit`), and the guarded result.
    fn walk_under_budget(budget: usize, src: &str) -> (Result<(), String>, Result<(), String>) {
        let mut inner = Ok(());
        let outer = crate::stack::run_guarded_with_arena_budget(budget, || {
            let r = extract("U.pas", src, None);
            inner = r.as_ref().map(|_| ()).map_err(|e| e.clone());
            r
        });
        (inner, outer.map(|_| ()))
    }

    /// Strings held for the walk that are not bounded by their own text: past
    /// the budget the walk itself stops and defers (before the fix the walk
    /// built them all and only `emit` deferred, or, for the strings that never
    /// reach the arena, the file extracted with all of them held).
    fn assert_defers_early(what: &str, src: &str) {
        let (inner, outer) = walk_under_budget(16 << 10, src);
        assert_eq!(inner.err().as_deref(), Some("defer: the walk passed its arena budget"), "{what}: the walk must stop");
        let err = outer.err().unwrap_or_else(|| panic!("{what}: must defer"));
        assert!(err.contains("arena budget"), "{what}: {err}");
        let full = crate::stack::run_guarded(src.len(), || extract("U.pas", src, None));
        assert!(full.is_ok(), "{what}: the same file under the real budget extracts: {:?}", full.err());
    }

    /// Each unit of a `uses` clause holds the whole clause as its signature.
    #[test]
    fn a_long_uses_clause_defers_on_the_arena_budget() {
        let mut src = String::from("unit U;\ninterface\nuses\n");
        for i in 0..300 {
            src.push_str(&format!("  Unit{i},\n"));
        }
        src.push_str("  Last;\nimplementation\nend.\n");
        assert_defers_early("uses clause", &src);
    }

    /// A long type name repeated in every member's qualified name, and a long
    /// type repeated for every name of a parameter or local group.
    #[test]
    fn names_repeated_per_member_defer_on_the_arena_budget() {
        let long = format!("T{}", "a".repeat(2000));
        let names = |prefix: &str| (0..300).map(|i| format!("{prefix}{i}")).collect::<Vec<_>>();
        let enum_src = format!("unit U;\ninterface\ntype\n  {long} = ({});\nimplementation\nend.\n", names("e").join(", "));
        let fields: String = names("F").iter().map(|f| format!("    {f}: Integer;\n")).collect();
        let class_src = format!("unit U;\ninterface\ntype\n  {long} = class\n{fields}  end;\nimplementation\nend.\n");
        let params_src = format!("unit U;\ninterface\nprocedure P({}: {long});\nimplementation\nend.\n", names("a").join(", "));
        let locals_src = format!(
            "unit U;\ninterface\nimplementation\nprocedure P;\nvar\n  {}: {long};\nbegin\nend;\nend.\n",
            names("a").join(", ")
        );
        assert_defers_early("enum values", &enum_src);
        assert_defers_early("class fields", &class_src);
        assert_defers_early("parameter group", &params_src);
        assert_defers_early("local group", &locals_src);
    }
}
