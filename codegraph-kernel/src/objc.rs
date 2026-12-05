//! Objective-C extraction — a faithful Rust port of `TreeSitterExtractor`'s
//! objc paths (src/extraction/tree-sitter.ts) plus languages/objc.ts and the
//! C helpers it borrows from languages/c-cpp.ts. Same porting contract as the
//! other walkers: behavior parity, bug-for-bug. The survey with every branch
//! and its file:line anchor is docs/design/objc-kernel-port-checklist.md —
//! read it before editing.
//!
//! The objc `preParse` (React Native extern shims, `NS_ENUM`-style macros,
//! lone macro lines) is NOT here: the TS route point (kernel/index.ts
//! `preParsedSource`) applies it before the kernel call, so this walker gets
//! the bytes the wasm extractor parses. Every rewrite keeps the UTF-16 length
//! and every line end. An Objective-C++ `.mm` file reaches this walker only
//! through `extractObjcpp`'s parts (or whole, when its splitter finds no C++):
//! the parse worker's undecoded fast path steps aside for `.mm` files.
//!
//! Quirks mirrored bug-for-bug (each pinned by the parity gates):
//!  - `@interface` (class_interface) mints the class; `@implementation`
//!    (class_implementation, the visitNode hook) REUSES the first class node
//!    of that name minted earlier in the file (a category's own `@interface
//!    Foo (Cat)` is a second class node named `Foo`), else mints a bare class
//!    (no docstring, no supertypes). Only its `implementation_definition`
//!    children are walked: an `@implementation`'s ivar block is not.
//!  - after the hook, the whole `@implementation` subtree is scanned for
//!    function-as-value candidates again, from the scope OUTSIDE it (the
//!    file): method bodies are not a halt (only function_definition is), so
//!    every candidate a method captured is captured a second time from the
//!    file, down to depth 12, and file-scope value/list candidates skip the
//!    gate. Different `fromNodeId`, so both survive the flush's dedup.
//!  - a protocol is kind `protocol`, which isInsideClassLikeNode does not
//!    count: an `@property` in a `@protocol` mints nothing, and a C
//!    declaration in one IS a variable (`P3::protoVar`).
//!  - functions carry their AST `static` storage class, and no returnType (extractObjcReturnType
//!    reads methods only); no recoverMangledName net (C's), no
//!    recoverSingleArgMacroDefinedName (C's resolveName), and a
//!    `preproc_function_def` is NOT a constant (that branch is c/cpp only).
//!  - variables: C's declarator rules, plus a BARE identifier declarator
//!    (objc keeps uninitialized globals); a declaration directly under an
//!    `implementation_definition` is file-scope C though a class is on the
//!    stack (`Foo::kImplKey`); hasFunctionAncestor sees function_definition
//!    only, so a declaration in an @interface inside a METHOD body is a
//!    variable.
//!  - property signature: the FIRST named child that is not a
//!    modifier/identifier/accessor (`(nonatomic, strong)` when attributes
//!    are written, else the whole `struct_declaration` with its `;`), a
//!    space, the name: `(nonatomic, strong) name`, `NSArray<NSString *>
//!    *items; items`. A block property names nothing (no property node).
//!  - message sends: `method` keywords joined with `:` when the send has a
//!    `:` token; `self`/`super` receivers dropped; a capitalized receiver also
//!    emits a `references` ref BEFORE the call; a class-factory chain
//!    `[[Foo shared] reload]` is `Foo.shared().reload` only for a unary outer
//!    selector. A call_expression on a field gets no C chain re-encode (objc
//!    is not in that list) and no template strip.
//!  - `@interface Foo<T> : NSObject <P>`: every `parameterized_arguments`
//!    entry is an `implements` ref — the generic parameter `T` included.
//!  - value refs, static-member reads and type annotations are dead for objc
//!    (not in VALUE_REF_LANGS / STATIC_MEMBER_LANGS /
//!    TYPE_ANNOTATION_LANGUAGES). Decorators are read as the reference reads
//!    them (`extract_decorators_for`), though the grammar's one decorator
//!    kind, `attribute`, sits under an `attribute_declaration` in every tree
//!    seen, never directly under a declaration.
//!
//! Structural differences, behavior-neutral:
//!  - the reference reads `.parent` (the docstring wrapper climb,
//!    definingDeclaration, isUnnamedMemberType, hasFunctionAncestor, the
//!    `implementation_definition` test) and `previousNamedSibling` (the
//!    docstring run). Native `parent()` / `prev_named_sibling()` re-scan a
//!    parent's children, which is quadratic over a wide `@implementation` or
//!    a file of thousands of functions, so the walker keeps the tree-ancestor
//!    path itself (`anc`, pushed on every descent including the hook's
//!    level-skipping ones) and reads each node's preceding comment run from a
//!    table built in one pass before the walk (`doc_runs`).
//!  - child scans go through a small pool of cursors (`take_cursor`), never a
//!    cursor or a Vec per node, and never `named_child(i)` in a loop.
//!  - JS whitespace (`\s`, `trim`) and JS `\w` / `\d` (ASCII) are spelled out
//!    rather than borrowed from the `regex` crate's Unicode classes.
//!
//! Files with parse errors are read here too (`tree::parse`, policy `All`:
//! tree-sitter-objc's scanner asks the platform nothing, so the UTF-16 tree is
//! the reference's), docs/design/kernel-error-trees.md. What a tree with an
//! error reaches that a clean one never did:
//!  - the hook's second path (`holdsBrokenImplementation` /
//!    `visitBrokenImplementations`): an `ERROR` node of a `.mm` file with an
//!    `@implementation` keyword among its children is read as the
//!    implementations it holds (`visit_broken_implementations`);
//!  - the reference's parse warning when no symbol survived
//!    (`tree::no_symbols_warning`; every node but the file node counts);
//!  - texts the reference tests for truth where the port tested a node: an
//!    inner selector that is one zero-width MISSING keyword names no chain.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use crate::tree::{Node, Parser, TreeCursor};

// --- JS text semantics ---------------------------------------------------------

/// JS `\s` / `String.prototype.trim` whitespace: WhiteSpace (TAB, VT, FF, SP,
/// NBSP, ZWNBSP/BOM, every Zs) + LineTerminator (LF, CR, LS, PS). Not Rust's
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

/// The JS `\s` class, for regexes ported from the reference.
const JS_S: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

fn re(pat: &str) -> Regex {
    Regex::new(&pat.replace("{S}", JS_S)).expect("objc regex")
}

/// extractCall's parenthesized-conversion normalization:
/// `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` (JS `\s`, ASCII `\w`).
fn paren_conversion_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"^\({S}*\*?{S}*([A-Za-z_][A-Za-z0-9_.]*){S}*\)$"))
}

/// captureFnRefCandidates' param-storage skip: the LHS's trailing name,
/// `/([A-Za-z_$][A-Za-z0-9_$]*)\s*$/`.
fn lhs_last_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"([A-Za-z_$][A-Za-z0-9_$]*){S}*$"))
}

/// C_STANDARD_TYPE_NAME (languages/c-cpp.ts), JS `\s` and ASCII `\d`.
fn c_standard_type_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        re(r"^(?:(?:::{S}*)?std{S}*::|(?:_Bool|_Complex|wchar_t|char(?:8|16|32)_t|u?intmax_t|u?int_(?:least|fast)[0-9]+_t|max_align_t|nullptr_t)$)")
    })
}

/// extractObjcReturnType's name test `/^[A-Za-z_]\w*$/` (ASCII `\w`).
fn is_plain_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `/^\w+$/` (ASCII): the chained-message outer selector test.
fn is_word(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `/^[A-Z][A-Za-z0-9_]*$/`: a class-message receiver.
fn is_capitalized_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// objc.ts isStatic: `/^\s*\+/.test(node.text)`.
fn starts_with_plus(text: &str) -> bool {
    text.trim_start_matches(is_js_space).starts_with('+')
}

/// OBJC_TYPE_QUALIFIERS (languages/objc.ts).
fn is_objc_type_qualifier(s: &str) -> bool {
    matches!(
        s,
        "nonnull" | "nullable" | "null_unspecified" | "null_resettable" | "_Nonnull" | "_Nullable"
            | "_Null_unspecified" | "__nonnull" | "__nullable" | "const" | "volatile" | "strong"
            | "weak" | "copy" | "assign" | "retain" | "oneway" | "__strong" | "__weak"
            | "__unsafe_unretained" | "__autoreleasing" | "__kindof"
    )
}

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts) — the whole set, as the TS code
/// tests membership; only a few of these kinds exist in this grammar.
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

/// DOCSTRING_WRAPPER_TYPES (tree-sitter-helpers.ts). Only
/// `implementation_definition` occurs in this grammar.
fn is_doc_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "export_statement" | "decorated_definition" | "lexical_declaration" | "variable_declaration"
            | "variable_declarator" | "ambient_declaration" | "implementation_definition"
    )
}

fn is_comment_kind(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment" | "documentation_comment")
}

/// isInsideClassLikeNode's kinds (tree-sitter.ts). `protocol` is not one.
fn is_class_like_scope(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member")
}

/// CLASS_LIKE_SPECIFIERS (languages/c-cpp.ts).
fn is_class_like_specifier(kind: &str) -> bool {
    matches!(kind, "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier")
}

/// isClassLikeDefinition (languages/c-cpp.ts).
fn is_class_like_definition(node: Node) -> bool {
    is_class_like_specifier(node.kind()) && node.child_by_field_name("body").is_some()
}

/// MEMBER_CONDITIONALS (languages/c-cpp.ts).
fn is_member_conditional(kind: &str) -> bool {
    matches!(kind, "preproc_if" | "preproc_ifdef" | "preproc_else" | "preproc_elif" | "preproc_elifdef")
}

/// stripCppTemplateArgs (languages/c-cpp.ts): depth-counted removal of every
/// balanced `<…>` group, then a JS trim.
fn strip_cpp_template_args(name: &str) -> String {
    if !name.contains('<') {
        return name.to_string();
    }
    let mut out = String::with_capacity(name.len());
    let mut depth = 0u32;
    for ch in name.chars() {
        if ch == '<' {
            depth += 1;
        } else if ch == '>' {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            out.push(ch);
        }
    }
    js_trim(&out).to_string()
}

// --- docstrings (getPrecedingDocstring / cleanCommentMarkers) -------------------

struct Cleaners {
    block_open: Regex,
    block_close: Regex,
    lua_open: Regex,
    lua_close: Regex,
    paren_star_open: Regex,
    paren_star_close: Regex,
    brace_open: Regex,
    brace_close: Regex,
    slashes: Regex,
    dashes: Regex,
    hash: Regex,
    percent: Regex,
    star_cont: Regex,
}

fn cleaners() -> &'static Cleaners {
    static C: OnceLock<Cleaners> = OnceLock::new();
    C.get_or_init(|| Cleaners {
        block_open: re(r"^/\*+!?"),
        block_close: re(r"\*+/$"),
        lua_open: re(r"^--\[=*\["),
        lua_close: re(r"\]=*\]$"),
        paren_star_open: re(r"^\(\*"),
        paren_star_close: re(r"\*\)$"),
        brace_open: re(r"^\{"),
        brace_close: re(r"\}$"),
        slashes: re(r"\A//[/!]?{S}?"),
        dashes: re(r"\A--{S}?"),
        hash: re(r"\A#{S}?"),
        percent: re(r"\A%+{S}?"),
        star_cont: re(r"\A{S}*\*{S}?"),
    })
}

/// JS multiline `^` anchors after `\n`, `\r`, U+2028 and U+2029.
fn is_js_line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// JS `str.replace(/^<pat>/gm, "")`: `pat` (`\A`-anchored) tried at 0 and
/// after every JS line terminator, resuming after each match's end.
fn js_multiline_strip(s: &str, pat: &Regex) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0usize;
    let mut pos = 0usize;
    while pos <= s.len() {
        let at_line_start = pos == 0 || s[..pos].chars().next_back().is_some_and(is_js_line_terminator);
        if at_line_start {
            if let Some(m) = pat.find(&s[pos..]) {
                if !m.is_empty() {
                    out.push_str(&s[last..pos]);
                    last = pos + m.end();
                    pos = last;
                    continue;
                }
            }
        }
        match s[pos..].chars().next() {
            Some(c) => pos += c.len_utf8(),
            None => break,
        }
    }
    out.push_str(&s[last..]);
    out
}

/// cleanCommentMarkers (tree-sitter-helpers.ts), with JS `trim` and `\s`.
fn clean_comment_markers(comment: &str) -> String {
    let c = cleaners();
    let mut s = js_trim(comment).to_string();
    if s.starts_with("/*") {
        s = c.block_open.replace(&s, "").into_owned();
        s = c.block_close.replace(&s, "").into_owned();
    } else if s.starts_with("--[") {
        s = c.lua_open.replace(&s, "").into_owned();
        s = c.lua_close.replace(&s, "").into_owned();
    } else if s.starts_with("(*") {
        s = c.paren_star_open.replace(&s, "").into_owned();
        s = c.paren_star_close.replace(&s, "").into_owned();
    } else if s.starts_with('{') {
        s = c.brace_open.replace(&s, "").into_owned();
        s = c.brace_close.replace(&s, "").into_owned();
    }
    s = js_multiline_strip(&s, &c.slashes);
    s = js_multiline_strip(&s, &c.dashes);
    s = js_multiline_strip(&s, &c.hash);
    s = js_multiline_strip(&s, &c.percent);
    s = js_multiline_strip(&s, &c.star_cont);
    js_trim(&s).to_string()
}

// --- walker state ----------------------------------------------------------------

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    is_exported: Option<bool>,
    is_static: Option<bool>,
    return_type: Option<String>,
    /// `endLine` / `endColumn` given in `extra` (visitBrokenImplementations),
    /// in place of the node's own end: the row and the byte offset it ends at.
    end: Option<(usize, usize)>,
}

/// Capture mode for a fn-ref candidate (cFamilySpec's dispatch).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Args,
    Rhs,
    Value,
    List,
    Varinit,
}

struct Cand {
    from: u32,
    name: String,
    mode: Mode,
    line: u32,
    column_byte: usize,
    row: usize,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    /// The file is an Objective-C++ `.mm` (holdsBrokenImplementation's test).
    is_mm: bool,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// Node id per emitted row (the flush's file-scope test and dedup key).
    node_ids: Vec<String>,
    /// The first `class` node minted for each name (the hook's `ctx.nodes.find`).
    first_class_row: HashMap<String, u32>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    /// Tree ancestors of the node being processed, root first.
    anc: Vec<Node<'t>>,
    /// How many of `anc` are `function_definition`s (hasFunctionAncestor).
    fn_def_ancestors: usize,
    /// For each named node that comments immediately precede (its
    /// previousNamedSibling run), the run in `comments`: (start, len).
    doc_runs: HashMap<usize, (u32, u32)>,
    comments: Vec<Node<'t>>,
    /// Reused cursors for child scans (see take_cursor).
    cursors: Vec<TreeCursor<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("objc").ok_or("no objc grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(objc) failed: {e}"))?;
    // Policy `All`, UTF-16 only (tree::first_parse_for): every text is parsed
    // once, as UTF-16, the reference's own tree, clean or not.
    let tree = crate::tree::parse(&mut parser, source, "objc")?;

    let b = file_path.as_bytes();
    let mut w = Walker {
        src: source,
        file_path,
        // holdsBrokenImplementation's `/\.mm$/i`.
        is_mm: b.len() >= 3
            && b[b.len() - 3] == b'.'
            && b[b.len() - 2].eq_ignore_ascii_case(&b'm')
            && b[b.len() - 1].eq_ignore_ascii_case(&b'm'),
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        node_ids: Vec::new(),
        first_class_row: HashMap::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        anc: Vec::new(),
        fn_def_ancestors: 0,
        doc_runs: HashMap::new(),
        comments: Vec::new(),
        cursors: Vec::new(),
    };
    // A comment is `//` or `/*` somewhere in the file; without one there is
    // no docstring to find.
    if source.contains("//") || source.contains("/*") {
        w.index_comment_runs(tree.root_node());
    }

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, false);
    let file_id = ids::file_node_id(file_path);
    let file_id_ref = w.arena.put(&file_id);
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
        id: file_id_ref,
        docstring: NONE_STR,
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    w.node_ids.push(file_id);
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit_node(tree.root_node());
    w.flush_fn_ref_candidates();
    // (flushValueRefs: objc is not in VALUE_REF_LANGS.)
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (an import too); Objective-C has no re-export imports.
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

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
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
    /// isInsideClassLikeNode: the scope on top is a class-like kind.
    fn inside_class_like(&self) -> bool {
        self.stack.last().map(|s| is_class_like_scope(s.kind)).unwrap_or(false)
    }

    // --- ancestors and cursors ------------------------------------------------

    fn push_anc(&mut self, node: Node<'t>) {
        if node.kind() == "function_definition" {
            self.fn_def_ancestors += 1;
        }
        self.anc.push(node);
    }

    fn pop_anc(&mut self) {
        if let Some(node) = self.anc.pop() {
            if node.kind() == "function_definition" {
                self.fn_def_ancestors -= 1;
            }
        }
    }

    /// A cursor at `node` from the pool (a fresh one only while the pool is
    /// shorter than the current nesting of child scans).
    fn take_cursor(&mut self, node: Node<'t>) -> TreeCursor<'t> {
        match self.cursors.pop() {
            Some(mut c) => {
                c.reset(node);
                c
            }
            None => node.walk(),
        }
    }

    fn give_cursor(&mut self, cursor: TreeCursor<'t>) {
        self.cursors.push(cursor);
    }

    /// The named children of `node`, in order, into `out` (cleared first).
    fn named_children_into(&mut self, node: Node<'t>, out: &mut Vec<Node<'t>>) {
        out.clear();
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    out.push(n);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
    }

    /// The first named child of `node` of `kind` (`namedChildren.find`).
    fn first_named_of_kind(&mut self, node: Node<'t>, kind: &str) -> Option<Node<'t>> {
        let mut c = self.take_cursor(node);
        let mut found = None;
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() && n.kind() == kind {
                    found = Some(n);
                    break;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        found
    }

    /// visitNode on each named child of `node`, `node` on the ancestor path.
    fn visit_named_children(&mut self, node: Node<'t>) {
        stack_guard!();
        let mut c = self.take_cursor(node);
        self.push_anc(node);
        if c.goto_first_child() {
            loop {
                let child = c.node();
                if child.is_named() {
                    self.visit_node(child);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.pop_anc();
        self.give_cursor(c);
    }

    // --- docstrings ---------------------------------------------------------------

    /// One pass over the tree: for each named non-comment node, the comments
    /// that are its previous named siblings up to the first non-comment one.
    fn index_comment_runs(&mut self, root: Node<'t>) {
        let mut c = root.walk();
        // Iterative pre-order over every node, scanning each one's children.
        let mut todo: Vec<Node<'t>> = vec![root];
        while let Some(parent) = todo.pop() {
            c.reset(parent);
            if !c.goto_first_child() {
                continue;
            }
            let mut run_start = self.comments.len() as u32;
            let mut run_len = 0u32;
            loop {
                let n = c.node();
                if n.child_count() > 0 {
                    todo.push(n);
                }
                if n.is_named() {
                    if is_comment_kind(n.kind()) {
                        if run_len == 0 {
                            run_start = self.comments.len() as u32;
                        }
                        self.comments.push(n);
                        run_len += 1;
                    } else {
                        if run_len > 0 {
                            self.doc_runs.insert(n.id(), (run_start, run_len));
                        }
                        run_len = 0;
                    }
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// definingDeclaration (languages/c-cpp.ts) with the parent handed in.
    fn defining_declaration(&self, node: Node<'t>, parent: Option<Node<'t>>) -> Option<Node<'t>> {
        if !is_class_like_definition(node) {
            return None;
        }
        let parent = parent?;
        let is_type = parent.child_by_field_name("type").map(|t| t.id()) == Some(node.id());
        (parent.kind() == "declaration" && is_type).then_some(parent)
    }

    /// docstringFor for `node`, whose ancestors are `self.anc`: the anchor is
    /// the declaration a class-like type is defined in (objc's
    /// getDeclarationWrapper), climbed out of any wrapper parent
    /// (getPrecedingDocstring), and its preceding comment run is cleaned and
    /// joined.
    fn docstring_for(&self, node: Node<'t>) -> Option<String> {
        let n = self.anc.len();
        let mut anchor = node;
        let mut pos = n; // the anchor's index in anc + [node]; its parent is pos - 1
        if let Some(decl) = self.defining_declaration(node, self.anc.last().copied()) {
            anchor = decl;
            pos = n - 1;
        }
        while pos > 0 && is_doc_wrapper(self.anc[pos - 1].kind()) {
            anchor = self.anc[pos - 1];
            pos -= 1;
        }
        let &(start, len) = self.doc_runs.get(&anchor.id())?;
        let cleaned: Vec<String> = self.comments[start as usize..(start + len) as usize]
            .iter()
            .map(|c| clean_comment_markers(self.text(*c)))
            .collect();
        Some(js_trim(&cleaned.join("\n")).to_string())
    }

    // --- nodes and refs -------------------------------------------------------------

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

    /// createNode (tree-sitter.ts). The endLine extension for a function or
    /// method whose body is a sibling never fires here: objc's resolveBody
    /// finds a child (the `body` field or the first compound_statement).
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
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
        let ret_ref = opt_str(&mut self.arena, extra.return_type.as_deref());
        let (end_line, end_column) = match extra.end {
            Some((row, byte)) => (row as u32 + 1, util::col16(self.src, &self.line_starts, row, byte)),
            None => (node.end_position().row as u32 + 1, self.end_col_of(node)),
        };
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags,
            start_line,
            end_line,
            start_column: column,
            end_column,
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
        if kind == "class" && !self.first_class_row.contains_key(name) {
            self.first_class_row.insert(name.to_string(), row);
        }
        Some(row)
    }

    // --- names -------------------------------------------------------------------

    /// extractName for the objc config: resolveName (the method selector, or
    /// an unnamed specifier's first variable), then the `declarator` field,
    /// then the first identifier-like named child. No recoverMangledName.
    /// `node`'s ancestors are `self.anc`.
    fn extract_name(&mut self, node: Node<'t>) -> String {
        // `extractObjcMethodName(…) ?? unnamedTypeVariableName(…)`, used when truthy.
        let hook = match self.objc_method_name(node) {
            Some(name) => Some(name),
            None => self.unnamed_type_variable_name(node),
        };
        if let Some(name) = hook {
            if !name.is_empty() {
                return name;
            }
        }
        if let Some(name_node) = node.child_by_field_name("declarator") {
            let mut resolved = name_node;
            while matches!(resolved.kind(), "pointer_declarator" | "reference_declarator") {
                match resolved.child_by_field_name("declarator").or_else(|| resolved.named_child(0)) {
                    Some(i) => resolved = i,
                    None => break,
                }
            }
            if resolved.kind() == "operator_cast" {
                return match resolved.named_child(0) {
                    Some(t) => format!("operator {}", js_trim(self.text(t))),
                    None => self.text(resolved).to_string(),
                };
            }
            if resolved.kind() == "function_declarator" || resolved.kind() == "declarator" {
                return match resolved.child_by_field_name("declarator").or_else(|| resolved.named_child(0)) {
                    Some(i) => self.text(i).to_string(),
                    None => self.text(resolved).to_string(),
                };
            }
            if resolved.kind() == "dot_index_expression" {
                if let Some(f) = resolved.child_by_field_name("field") {
                    return self.text(f).to_string();
                }
            }
            if resolved.kind() == "method_index_expression" {
                if let Some(m) = resolved.child_by_field_name("method") {
                    return self.text(m).to_string();
                }
            }
            return self.text(resolved).to_string();
        }
        let mut c = self.take_cursor(node);
        let mut found = None;
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named()
                    && matches!(n.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant")
                {
                    found = Some(n);
                    break;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        match found {
            Some(n) => self.text(n).to_string(),
            None => "<anonymous>".to_string(),
        }
    }

    /// extractObjcMethodName (languages/objc.ts): `greet`, `doThing:`,
    /// `doThing:with:` — the identifier children, each with `:` when the
    /// method has a parameter.
    fn objc_method_name(&mut self, node: Node<'t>) -> Option<String> {
        if node.kind() != "method_definition" && node.kind() != "method_declaration" {
            return None;
        }
        let mut ids: Vec<&'t str> = Vec::new();
        let mut has_parameters = false;
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    if n.kind() == "identifier" {
                        ids.push(self.text(n));
                    } else if n.kind() == "method_parameter" {
                        has_parameters = true;
                    }
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        let first = *ids.first()?;
        if !has_parameters {
            return Some(first.to_string());
        }
        Some(ids.iter().map(|id| format!("{id}:")).collect())
    }

    /// unnamedTypeVariableName (languages/c-cpp.ts): an unnamed class-like
    /// type defined in a declaration takes its first variable's name.
    fn unnamed_type_variable_name(&mut self, node: Node<'t>) -> Option<String> {
        if !is_class_like_specifier(node.kind()) || node.child_by_field_name("name").is_some() {
            // (definingDeclaration is null for anything but a class-like specifier.)
            return None;
        }
        let declaration = self.defining_declaration(node, self.anc.last().copied())?;
        let identifier = self
            .field_children(declaration, "declarator")
            .into_iter()
            .find_map(c_declarator_identifier)?;
        Some(self.text(identifier).to_string())
    }

    /// extractObjcReturnType (languages/objc.ts): the first type identifier
    /// of the `method_type` that is no nullability/ARC qualifier, unless it is
    /// `void`, `id`, `instancetype` or not a plain name.
    fn objc_return_type(&mut self, node: Node<'t>) -> Option<String> {
        if node.kind() != "method_definition" && node.kind() != "method_declaration" {
            return None;
        }
        let method_type = self.first_named_of_kind(node, "method_type")?;
        let mut ids: Vec<&'t str> = Vec::new();
        self.collect_type_identifiers(method_type, &mut ids);
        let name = ids.into_iter().find(|n| !is_objc_type_qualifier(n))?;
        if !is_plain_identifier(name) || name == "void" || name == "id" || name == "instancetype" {
            return None;
        }
        Some(name.to_string())
    }

    fn collect_type_identifiers(&mut self, node: Node<'t>, out: &mut Vec<&'t str>) {
        stack_guard!();
        if node.kind() == "type_identifier" {
            out.push(js_trim(self.text(node)));
        }
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    self.collect_type_identifiers(n, out);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
    }

    /// Methods use `+`; C-linkage definitions use their AST storage class.
    fn is_static(&mut self, node: Node<'t>) -> bool {
        if node.kind() == "function_definition" {
            let mut c = self.take_cursor(node);
            let found = node.named_children(&mut c).any(|child| {
                child.kind() == "storage_class_specifier" && self.text(child) == "static"
            });
            self.give_cursor(c);
            found
        } else {
            starts_with_plus(self.text(node))
        }
    }

    /// The visitNode hook reads only a file-scope declaration's own
    /// declarators, never callback parameters or function-pointer variables.
    fn extract_function_prototypes(&mut self, node: Node<'t>) {
        let prefix = node.child_by_field_name("type").map(|n| self.text(n)).unwrap_or("");
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        let is_static = children.iter().any(|child| {
            child.kind() == "storage_class_specifier" && self.text(*child) == "static"
        });
        for child in children {
            if let Some(identifier) = function_prototype_identifier(child) {
                let name = self.text(identifier);
                let signature = format!("{};", js_trim(&format!("{} {}", prefix, self.text(child))));
                self.create_node("function", name, child, Extra {
                    signature: Some(signature),
                    is_static: Some(is_static),
                    ..Extra::default()
                });
            }
        }
    }

    /// objc.ts resolveBody: the `body` field, else the first named
    /// compound_statement child.
    fn resolve_body(&mut self, node: Node<'t>) -> Option<Node<'t>> {
        node.child_by_field_name("body").or_else(|| self.first_named_of_kind(node, "compound_statement"))
    }

    // --- visitNode (dispatchNode) ----------------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();

        if kind == "declaration" && self.stack.len() == 1 {
            self.extract_function_prototypes(node);
        }

        // objc.ts visitNode hook: `@implementation`. Its subtree is then
        // scanned for function-as-value candidates (dispatchNode, `handled`).
        if kind == "class_implementation" {
            self.visit_class_implementation(node);
            self.scan_fn_ref_subtree(node, 0, None);
            return;
        }
        // The hook's other branch: what the parser left of an Objective-C++
        // `@implementation` it gave up on (holdsBrokenImplementation).
        if kind == "ERROR" && self.is_mm && self.holds_broken_implementation(node) {
            self.visit_broken_implementations(node);
            self.scan_fn_ref_subtree(node, 0, None);
            return;
        }

        self.maybe_capture_fn_refs(node);

        let mut skip_children = false;
        match kind {
            // functionTypes; methodTypes holds no function_definition, so a C
            // function in a class is a function.
            "function_definition" => {
                self.extract_function(node);
                skip_children = true;
            }
            "class_interface" => {
                self.extract_class(node);
                skip_children = true;
            }
            "method_definition" => {
                self.extract_method(node);
                skip_children = true;
            }
            "protocol_declaration" => {
                self.extract_interface(node);
                skip_children = true;
            }
            "struct_specifier" => {
                self.extract_aggregate(node, "struct");
                skip_children = true;
            }
            "union_specifier" => {
                self.extract_aggregate(node, "union");
                skip_children = true;
            }
            "enum_specifier" => {
                self.extract_enum(node);
                skip_children = true;
            }
            "type_definition" => {
                skip_children = self.extract_type_alias(node);
            }
            "property_declaration" if self.inside_class_like() => {
                self.extract_property(node);
                // propertyBodies is [] for objc: the whole declaration is scanned.
                self.scan_fn_ref_subtree(node, 0, None);
                skip_children = true;
            }
            "declaration"
                if !self.inside_class_like()
                    || self.anc.last().map(|p| p.kind()) == Some("implementation_definition") =>
            {
                // walkDeclaredTypes is always on for objc.
                let defined = node.child_by_field_name("type").filter(|t| is_class_like_definition(*t));
                if let Some(t) = defined {
                    self.push_anc(node);
                    self.visit_node(t);
                    self.pop_anc();
                }
                self.extract_variable(node);
                self.scan_fn_ref_subtree(node, 0, defined.map(|t| t.id()));
                skip_children = true;
            }
            "preproc_include" => {
                self.extract_import(node);
            }
            "call_expression" | "message_expression" => {
                self.extract_call(node);
            }
            _ => {}
        }

        if !skip_children {
            self.visit_named_children(node);
        }
    }

    /// objc.ts visitNode for `class_implementation`: reuse the first class of
    /// that name minted so far, else mint one; walk only the
    /// `implementation_definition` children, with the class on the stack.
    fn visit_class_implementation(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(name_node) = self.first_named_of_kind(node, "identifier") else { return };
        let class_name = self.text(name_node).to_string();
        let row = match self.first_class_row.get(&class_name) {
            Some(&row) => row,
            None => match self.create_node("class", &class_name, node, Extra::default()) {
                Some(row) => row,
                None => return,
            },
        };
        self.stack.push(Scope { row, kind: "class", name: class_name });
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        self.push_anc(node);
        for child in children {
            if child.kind() == "implementation_definition" {
                self.visit_named_children(child);
            }
        }
        self.pop_anc();
        self.stack.pop();
    }

    /// holdsBrokenImplementation (languages/objc.ts) past its kind and path
    /// tests: an `@implementation` keyword among `node`'s children, named or not.
    fn holds_broken_implementation(&mut self, node: Node<'t>) -> bool {
        let mut c = self.take_cursor(node);
        let mut found = false;
        if c.goto_first_child() {
            loop {
                if c.node().kind() == "@implementation" {
                    found = true;
                    break;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        found
    }

    /// visitBrokenImplementations (languages/objc.ts): each method definition
    /// between an `@implementation Name` and its `@end` is that class's (the
    /// first class of that name, else one minted at the keyword, ending where
    /// the class does); everything else recovery left there is walked as it
    /// was, in the scope the ERROR node is in, but an `instance_variables`
    /// block inside a class.
    fn visit_broken_implementations(&mut self, node: Node<'t>) {
        stack_guard!();
        // `node.children`: every child, named or not.
        let mut children: Vec<Node<'t>> = Vec::new();
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                children.push(c.node());
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        self.push_anc(node);
        // The open class: its row and name (`classId`).
        let mut class: Option<(u32, String)> = None;
        let mut k = 0;
        while k < children.len() {
            let child = children[k];
            let kind = child.kind();
            if kind == "@implementation" {
                class = None;
                // `children[k + 1]`: the very next child, whatever it is.
                if let Some(&name) = children.get(k + 1).filter(|n| n.kind() == "identifier") {
                    k += 1;
                    let class_name = self.text(name).to_string();
                    // The class ends at its `@end`, or where the last
                    // definition before the next block does.
                    let mut last = name;
                    for &next in &children[k + 1..] {
                        let t = next.kind();
                        if t == "@implementation" {
                            break;
                        }
                        if t == "implementation_definition" || t == "@end" {
                            last = next;
                        }
                        if t == "@end" {
                            break;
                        }
                    }
                    let row = match self.first_class_row.get(&class_name) {
                        Some(&row) => Some(row),
                        None => {
                            let end = Some((last.end_position().row, last.end_byte()));
                            self.create_node("class", &class_name, child, Extra { end, ..Extra::default() })
                        }
                    };
                    class = row.map(|row| (row, class_name));
                }
            } else if kind == "@end" {
                class = None;
            } else if !child.is_named() {
                // skipped
            } else if let (Some((class_row, class_name)), "implementation_definition") = (&class, kind) {
                // Only a method is given to the class: recovery can put the
                // rest of the file, the next class with it, under one definition.
                let (class_row, class_name) = (*class_row, class_name.clone());
                let mut impl_children = Vec::new();
                self.named_children_into(child, &mut impl_children);
                self.push_anc(child);
                for impl_child in impl_children {
                    if impl_child.kind() != "method_definition" {
                        self.visit_node(impl_child);
                        continue;
                    }
                    self.stack.push(Scope { row: class_row, kind: "class", name: class_name.clone() });
                    self.visit_node(impl_child);
                    self.stack.pop();
                }
                self.pop_anc();
            } else if class.is_none() || kind != "instance_variables" {
                self.visit_node(child);
            }
            k += 1;
        }
        self.pop_anc();
    }

    // --- extractors ------------------------------------------------------------------

    fn extract_function(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let body = self.resolve_body(node);
        if name == "<anonymous>" {
            if let Some(body) = body {
                self.push_anc(node);
                self.visit_function_body(body);
                self.pop_anc();
            }
            return;
        }
        let extra = Extra {
            docstring: self.docstring_for(node),
            is_static: Some(self.is_static(node)),
            return_type: self.objc_return_type(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        // (extractTypeAnnotations: a no-op for objc.)
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "function", name });
        if let Some(body) = body {
            self.push_anc(node);
            self.visit_function_body(body);
            self.pop_anc();
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        if !self.inside_class_like() {
            // (No object-literal parent in this grammar.) A function.
            self.extract_function(node);
            return;
        }
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: self.docstring_for(node),
            is_static: Some(self.is_static(node)),
            return_type: self.objc_return_type(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        // (extractTypeAnnotations: a no-op for objc.)
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        if let Some(body) = self.resolve_body(node) {
            self.push_anc(node);
            self.visit_function_body(body);
            self.pop_anc();
        }
        self.stack.pop();
    }

    /// extractClass for `@interface`: the superclass and protocol list as
    /// supertypes, then the body (resolveBody: a compound_statement child,
    /// which no `@interface` holds; else the node itself) walked.
    /// (extractCMemberTypeRefs is a no-op: a class_interface has no `name` or
    /// `body` field in this grammar.)
    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let resolved_body = self.resolve_body(node);
        let name = self.extract_name(node);
        let extra = Extra { docstring: self.docstring_for(node), ..Extra::default() };
        let Some(row) = self.create_node("class", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "class", name });
        match resolved_body {
            Some(body) => {
                self.push_anc(node);
                self.visit_named_children(body);
                self.pop_anc();
            }
            None => self.visit_named_children(node),
        }
        self.stack.pop();
    }

    /// extractDecoratorsFor (tree-sitter.ts) in this grammar, which has
    /// `attribute` (`[[nodiscard]]`, under an `attribute_declaration` in every
    /// tree seen) and none of `decorator`, `annotation`, `marker_annotation`,
    /// `modifier_invocation` or `modifiers`: so only a direct `attribute`
    /// child of the declaration can decorate it, and the walk back over its
    /// preceding siblings stops at the first.
    fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32) {
        let mut children = Vec::new();
        self.named_children_into(decl, &mut children);
        let mut inner = Vec::new();
        for n in children {
            if n.kind() != "attribute" {
                continue;
            }
            // The leading name: a call's callee, else the first name-like child.
            self.named_children_into(n, &mut inner);
            let mut target = None;
            for &child in &inner {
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
            let Some(target) = target else { continue };
            let mut name = self.text(target);
            // `name.indexOf('<') > 0`: generic arguments cut.
            if let Some(lt) = name.find('<').filter(|&lt| lt > 0) {
                name = &name[..lt];
            }
            let last_dot = match (name.rfind('.'), name.rfind("::")) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            if let Some(d) = last_dot {
                name = &name[d + 1..];
                name = name.strip_prefix([':', '.']).unwrap_or(name);
            }
            let name = js_trim(name);
            if name.is_empty() {
                continue;
            }
            self.push_ref_at(decorated_row, name, edge_kind_index("decorates").unwrap(), n);
        }
    }

    /// extractInterface for `@protocol`: kind `protocol`, its children walked.
    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra { docstring: self.docstring_for(node), ..Extra::default() };
        let Some(row) = self.create_node("protocol", &name, node, extra) else { return };
        // (extractInheritance finds no clause kind of its in a protocol.)
        self.stack.push(Scope { row, kind: "protocol", name });
        let body = self.resolve_body(node).unwrap_or(node);
        if body.id() == node.id() {
            self.visit_named_children(node);
        } else {
            self.push_anc(node);
            self.visit_named_children(body);
            self.pop_anc();
        }
        self.stack.pop();
    }

    /// extractInheritance — only `@interface` emits: its `superclass` field
    /// (`extends`) and each `parameterized_arguments` entry's first type
    /// name (`implements`). Every other branch's clause kinds are absent from
    /// this grammar or gated to other languages.
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        if node.kind() != "class_interface" {
            return;
        }
        if let Some(superclass) = node.child_by_field_name("superclass") {
            let name = self.text(superclass).to_string();
            self.push_ref_at(class_row, &name, edge_kind_index("extends").unwrap(), superclass);
        }
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        let implements = edge_kind_index("implements").unwrap();
        let mut entries = Vec::new();
        for arg_list in children {
            if arg_list.kind() != "parameterized_arguments" {
                continue;
            }
            self.named_children_into(arg_list, &mut entries);
            for type_name in entries.clone() {
                let mut c = self.take_cursor(type_name);
                let mut type_id = None;
                if c.goto_first_child() {
                    loop {
                        let n = c.node();
                        if n.is_named() && matches!(n.kind(), "type_identifier" | "identifier") {
                            type_id = Some(n);
                            break;
                        }
                        if !c.goto_next_sibling() {
                            break;
                        }
                    }
                }
                self.give_cursor(c);
                if let Some(type_id) = type_id {
                    let name = self.text(type_id).to_string();
                    self.push_ref_at(class_row, &name, implements, type_id);
                }
            }
        }
    }

    /// extractAggregate for struct / union: a bodiless one is skipped.
    fn extract_aggregate(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let Some(body) = self.resolve_body(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra { docstring: self.docstring_for(node), ..Extra::default() };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };
        let parent_kind = self.anc.last().map(|p| p.kind());
        if !is_unnamed_member_type(node, parent_kind) {
            let names = self.member_type_names(node, &name);
            self.push_type_refs(names, row);
        }
        self.stack.push(Scope { row, kind, name });
        if body.id() == node.id() {
            self.visit_named_children(node);
        } else {
            self.push_anc(node);
            self.visit_named_children(body);
            self.pop_anc();
        }
        self.stack.pop();
    }

    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = self.resolve_body(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra { docstring: self.docstring_for(node), ..Extra::default() };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        self.stack.push(Scope { row, kind: "enum", name });
        self.walk_enum_body(node, body);
        self.stack.pop();
    }

    /// An enum body's named children: each `enumerator` a member, anything
    /// else visited. `owner` is the body's parent.
    fn walk_enum_body(&mut self, owner: Node<'t>, body: Node<'t>) {
        stack_guard!();
        let mut children = Vec::new();
        self.named_children_into(body, &mut children);
        self.push_anc(owner);
        self.push_anc(body);
        for child in children {
            if child.kind() == "enumerator" {
                self.extract_enum_members(child);
            } else {
                self.visit_node(child);
            }
        }
        self.pop_anc();
        self.pop_anc();
    }

    /// extractEnumMembers: the `name` field (every enumerator here has one;
    /// the fallbacks are kept as the TS has them).
    fn extract_enum_members(&mut self, node: Node<'t>) {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
            return;
        }
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        let mut found = false;
        for child in &children {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(*child).to_string();
                self.create_node("enum_member", &name, *child, Extra::default());
                found = true;
            }
        }
        if !found && children.is_empty() {
            let name = self.text(node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
        }
    }

    /// extractTypeAlias for `typedef`. True when its children were consumed.
    fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let docstring = self.docstring_for(node);

        // resolveTypeAliasKind: the first enum/struct/union child with a body.
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        let mut resolved: Option<&'static str> = None;
        for child in &children {
            if child.child_by_field_name("body").is_none() {
                continue;
            }
            match child.kind() {
                "enum_specifier" => resolved = Some("enum"),
                "struct_specifier" => resolved = Some("struct"),
                "union_specifier" => resolved = Some("union"),
                _ => continue,
            }
            break;
        }

        if let Some(kind @ ("struct" | "union")) = resolved {
            let Some(row) = self.create_node(kind, &name, node, Extra { docstring, ..Extra::default() }) else {
                return true;
            };
            self.stack.push(Scope { row, kind, name: name.clone() });
            let wanted = if kind == "union" { "union_specifier" } else { "struct_specifier" };
            let type_child = node
                .child_by_field_name("type")
                .or_else(|| children.iter().copied().find(|c| c.kind() == wanted));
            if let Some(tc) = type_child {
                // (extractInheritance: nothing in a struct.)
                if !is_unnamed_member_type(tc, Some(node.kind())) {
                    let names = self.member_type_names(tc, &name);
                    self.push_type_refs(names, row);
                }
                let body = tc.child_by_field_name("body").unwrap_or(tc);
                self.push_anc(node);
                if body.id() == tc.id() {
                    self.visit_named_children(tc);
                } else {
                    self.push_anc(tc);
                    self.visit_named_children(body);
                    self.pop_anc();
                }
                self.pop_anc();
            }
            self.stack.pop();
            return true;
        }

        if resolved == Some("enum") {
            let Some(row) = self.create_node("enum", &name, node, Extra { docstring, ..Extra::default() }) else {
                return true;
            };
            self.stack.push(Scope { row, kind: "enum", name });
            if let Some(inner) = children.iter().copied().find(|c| c.kind() == "enum_specifier") {
                self.push_anc(node);
                if let Some(body) = self.resolve_body(inner) {
                    self.walk_enum_body(inner, body);
                }
                self.pop_anc();
            }
            self.stack.pop();
            return true;
        }

        if let Some(row) = self.create_node("type_alias", &name, node, Extra { docstring, ..Extra::default() }) {
            let names = self.alias_type_names(node, &name);
            self.push_type_refs(names, row);
        }
        false
    }

    /// extractProperty with objc's extractPropertyName.
    fn extract_property(&mut self, node: Node<'t>) {
        let docstring = self.docstring_for(node);
        let is_static = self.is_static(node);
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        let name: String = match self.objc_property_name(&children) {
            Some(n) => n,
            None => {
                let name_node = node
                    .child_by_field_name("name")
                    .or_else(|| node.child_by_field_name("property"))
                    .or_else(|| children.iter().copied().find(|c| c.kind() == "identifier"));
                match name_node {
                    Some(n) => self.text(n).to_string(),
                    None => return,
                }
            }
        };
        if name.is_empty() {
            return;
        }
        let type_node = children.iter().copied().find(|c| {
            !matches!(
                c.kind(),
                "modifier" | "modifiers" | "identifier" | "accessor_list" | "accessors" | "equals_value_clause"
            )
        });
        let type_text = type_node.map(|t| {
            // `.replace(/^:\s*/, '')`
            let text = self.text(t);
            match text.strip_prefix(':') {
                Some(rest) => rest.trim_start_matches(is_js_space),
                None => text,
            }
        });
        let signature = match type_text {
            Some(t) if !t.is_empty() => format!("{t} {name}"),
            _ => name.clone(),
        };
        let row = self.create_node(
            "property",
            &name,
            node,
            Extra { docstring, signature: Some(signature), is_static: Some(is_static), ..Extra::default() },
        );
        if let Some(row) = row {
            self.extract_decorators_for(node, row);
            // (extractTypeAnnotations: a no-op for objc.)
        }
    }

    /// extractObjcPropertyName (languages/objc.ts): through the first
    /// struct_declaration's first struct_declarator, down `declarator`
    /// fields (or the first identifier / pointer_declarator), to an
    /// identifier.
    fn objc_property_name(&mut self, children: &[Node<'t>]) -> Option<String> {
        let struct_decl = children.iter().copied().find(|c| c.kind() == "struct_declaration")?;
        let mut current = self.first_named_of_kind(struct_decl, "struct_declarator")?;
        loop {
            let inner = match current.child_by_field_name("declarator") {
                Some(d) => Some(d),
                None => {
                    let mut c = self.take_cursor(current);
                    let mut found = None;
                    if c.goto_first_child() {
                        loop {
                            let n = c.node();
                            if n.is_named() && matches!(n.kind(), "identifier" | "pointer_declarator") {
                                found = Some(n);
                                break;
                            }
                            if !c.goto_next_sibling() {
                                break;
                            }
                        }
                    }
                    self.give_cursor(c);
                    found
                }
            };
            let inner = inner?;
            if inner.kind() == "identifier" {
                return Some(self.text(inner).to_string());
            }
            current = inner;
        }
    }

    /// extractVariable's C/objc branch: file-scope declarators only (no
    /// function_definition ancestor); init / pointer / array declarators and,
    /// for objc, a bare identifier.
    fn extract_variable(&mut self, node: Node<'t>) {
        let is_const = self.is_const_declaration(node);
        let kind: &'static str = if is_const { "constant" } else { "variable" };
        let docstring = self.docstring_for(node);
        if self.fn_def_ancestors > 0 {
            return;
        }
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        for child in children {
            if !matches!(child.kind(), "init_declarator" | "pointer_declarator" | "array_declarator" | "identifier") {
                continue;
            }
            let Some(name_node) = c_declarator_identifier(child) else { continue };
            let name = self.text(name_node);
            if name.is_empty() {
                continue;
            }
            let value_node = if child.kind() == "init_declarator" { child.child_by_field_name("value") } else { None };
            // initSignature: undefined for no (or empty) text.
            let signature = value_node.and_then(|v| util::init_signature(self.text(v)));
            self.create_node(
                kind,
                name,
                child,
                Extra { docstring: docstring.clone(), signature, is_exported: Some(false), ..Extra::default() },
            );
        }
    }

    /// isConstDeclaration (languages/c-cpp.ts): a direct `type_qualifier`
    /// child reading `const`.
    fn is_const_declaration(&mut self, node: Node<'t>) -> bool {
        let mut c = self.take_cursor(node);
        let mut found = false;
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() && n.kind() == "type_qualifier" && self.text(n) == "const" {
                    found = true;
                    break;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        found
    }

    /// extractImport with objc's hook: `#import <Sys/Sys.h>` / `"Local.h"`. A
    /// hook miss (`#import MACRO`) extracts nothing.
    fn extract_import(&mut self, node: Node<'t>) {
        let import_text = js_trim(self.text(node)).to_string();
        let module_name: Option<String> = if let Some(sys) = self.first_named_of_kind(node, "system_lib_string") {
            let t = self.text(sys);
            let t = t.strip_prefix('<').unwrap_or(t);
            let t = t.strip_suffix('>').unwrap_or(t);
            Some(t.to_string())
        } else if let Some(lit) = self.first_named_of_kind(node, "string_literal") {
            self.first_named_of_kind(lit, "string_content").map(|sc| self.text(sc).to_string())
        } else {
            None
        };
        let Some(module_name) = module_name else { return };
        self.create_node("import", &module_name, node, Extra { signature: Some(import_text), ..Extra::default() });
        if !module_name.is_empty() {
            let parent = self.top_row();
            self.push_ref_at(parent, &module_name, edge_kind_index("imports").unwrap(), node);
        }
    }

    // --- calls ---------------------------------------------------------------------

    /// The selector a message send names: its `method` keywords, each with
    /// `:` when the send has a `:` token, else the first alone.
    fn message_selector(&mut self, node: Node<'t>) -> Option<String> {
        let mut keywords: Vec<&'t str> = Vec::new();
        let mut has_colon = false;
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    if c.field_name() == Some("method") {
                        keywords.push(self.text(n));
                    }
                } else if n.kind() == ":" {
                    has_colon = true;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        let first = *keywords.first()?;
        Some(if has_colon { keywords.iter().map(|k| format!("{k}:")).collect() } else { first.to_string() })
    }

    /// extractCall for call_expression and message_expression. (The
    /// `name`/`object` method-invocation branch needs fields neither kind has.)
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller_row = self.top_row();
        let calls_kind = edge_kind_index("calls").unwrap();
        let mut callee_name = String::new();

        if node.kind() == "message_expression" {
            if let Some(method_name) = self.message_selector(node) {
                let receiver = node.child_by_field_name("receiver");
                match receiver {
                    Some(r) if r.kind() != "message_expression" => {
                        let receiver_name = self.text(r);
                        if !receiver_name.is_empty() && receiver_name != "self" && receiver_name != "super" {
                            callee_name = format!("{receiver_name}.{method_name}");
                            if is_capitalized_name(receiver_name) {
                                self.push_ref_at(caller_row, receiver_name, edge_kind_index("references").unwrap(), r);
                            }
                        } else {
                            callee_name = method_name;
                        }
                    }
                    Some(r) if is_word(&method_name) => {
                        // `[[Foo create] doIt]`: a class-factory chain.
                        let inner_recv = r.child_by_field_name("receiver");
                        let inner_name = inner_recv.map(|n| self.text(n)).unwrap_or("");
                        if inner_recv.map(|n| n.kind()) == Some("identifier")
                            && inner_name.starts_with(|c: char| c.is_ascii_uppercase())
                        {
                            // `innerSelector ? … : methodName`: an inner
                            // selector of one zero-width MISSING keyword is ''.
                            callee_name = match self.message_selector(r) {
                                Some(inner) if !inner.is_empty() => format!("{inner_name}.{inner}().{method_name}"),
                                _ => method_name,
                            };
                        } else {
                            callee_name = method_name;
                        }
                    }
                    _ => callee_name = method_name,
                }
            }
        } else {
            let func = node.child_by_field_name("function").or_else(|| node.named_child(0));
            if let Some(func) = func {
                if matches!(
                    func.kind(),
                    "member_expression" | "attribute" | "selector_expression" | "navigation_expression" | "field_expression"
                ) {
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
                                return; // #1230: a literal's methods are builtins
                            }
                        }
                        callee_name = match receiver {
                            Some(r) if matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier") => {
                                let receiver_name = self.text(r);
                                if matches!(receiver_name, "self" | "this" | "cls" | "super") {
                                    method_name.to_string()
                                } else {
                                    format!("{receiver_name}.{method_name}")
                                }
                            }
                            // objc is in none of the receiver-chain branches.
                            _ => method_name.to_string(),
                        };
                    }
                } else {
                    callee_name = self.text(func).to_string();
                }
            }
        }

        // `(*fp)(x)` → `fp`.
        if !callee_name.is_empty() {
            if let Some(c) = paren_conversion_re().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
        }
        // (The template-argument strip and the local fn-pointer fan-out are c/cpp only.)
        if !callee_name.is_empty() {
            self.push_ref_at(caller_row, &callee_name, calls_kind, node);
        }
    }

    // --- function bodies ---------------------------------------------------------------

    /// visitFunctionBody: `body`'s ancestors are `self.anc`.
    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        if kind == "call_expression" || kind == "message_expression" {
            self.extract_call(node);
        }
        // (extractStaticMemberRef, member reads and type annotations: not objc.)

        if kind == "function_definition" {
            let nested = self.extract_name(node);
            if !nested.is_empty() && nested != "<anonymous>" {
                self.extract_function(node);
                return;
            }
            // (The hook-bound / declarator-bound / prototype-member names
            // apply to TS/JS function kinds only.)
        }

        match kind {
            "class_interface" => {
                self.extract_class(node);
                return;
            }
            "struct_specifier" => {
                self.extract_aggregate(node, "struct");
                return;
            }
            "union_specifier" => {
                self.extract_aggregate(node, "union");
                return;
            }
            "enum_specifier" => {
                self.extract_enum(node);
                return;
            }
            "protocol_declaration" => {
                self.extract_interface(node);
                return;
            }
            _ => {}
        }

        let mut c = self.take_cursor(node);
        self.push_anc(node);
        if c.goto_first_child() {
            loop {
                let child = c.node();
                if child.is_named() {
                    self.visit_for_calls_and_structure(child);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.pop_anc();
        self.give_cursor(c);
    }

    // --- the types members and aliases are declared with ---------------------------------

    fn push_type_refs(&mut self, names: Vec<(String, Node<'t>)>, row: u32) {
        let references = edge_kind_index("references").unwrap();
        for (name, node) in names {
            self.push_ref_at(row, &name, references, node);
        }
    }

    /// cMemberTypeNames (languages/c-cpp.ts).
    fn member_type_names(&mut self, specifier: Node<'t>, own_name: &str) -> Vec<(String, Node<'t>)> {
        let mut names = Vec::new();
        let mut own = HashSet::from([own_name.to_string()]);
        if let Some(tag) = specifier.child_by_field_name("name") {
            own.insert(strip_cpp_template_args(self.text(tag)));
        }
        if let Some(body) = specifier.child_by_field_name("body") {
            self.collect_member_type_names(body, &own, &mut names);
        }
        names
    }

    /// cAliasTypeNames (languages/c-cpp.ts).
    fn alias_type_names(&mut self, alias: Node<'t>, own_name: &str) -> Vec<(String, Node<'t>)> {
        let mut names = Vec::new();
        let own = HashSet::from([own_name.to_string()]);
        if let Some(ty) = alias.child_by_field_name("type") {
            self.collect_type_names(ty, &own, &mut names);
        }
        for declarator in self.field_children(alias, "declarator") {
            self.collect_declarator_type_names(declarator, &own, &mut names);
        }
        names
    }

    /// `childrenForFieldName(field)`, in order.
    fn field_children(&mut self, node: Node<'t>, field: &str) -> Vec<Node<'t>> {
        let mut out = Vec::new();
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                if c.field_name() == Some(field) {
                    out.push(c.node());
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
        out
    }

    fn collect_member_type_names(&mut self, list: Node<'t>, own: &HashSet<String>, names: &mut Vec<(String, Node<'t>)>) {
        stack_guard!();
        let mut children = Vec::new();
        self.named_children_into(list, &mut children);
        for child in children {
            if is_member_conditional(child.kind()) {
                self.collect_member_type_names(child, own, names);
                continue;
            }
            if child.kind() != "field_declaration" {
                continue;
            }
            let Some(ty) = child.child_by_field_name("type") else { continue };
            let declarators = self.field_children(child, "declarator");
            let unnamed_body = if is_class_like_specifier(ty.kind()) && ty.child_by_field_name("name").is_none() {
                ty.child_by_field_name("body")
            } else {
                None
            };
            if let Some(body) = unnamed_body {
                self.collect_member_type_names(body, own, names);
            } else if !declarators.is_empty() {
                self.collect_type_names(ty, own, names);
            }
            for declarator in declarators {
                if !declares_member_function(declarator) {
                    self.collect_declarator_type_names(declarator, own, names);
                }
            }
        }
    }

    /// collectDeclaratorTypeNames (languages/c-cpp.ts): a function pointer's parameters.
    fn collect_declarator_type_names(&mut self, declarator: Node<'t>, own: &HashSet<String>, names: &mut Vec<(String, Node<'t>)>) {
        stack_guard!();
        if declarator.kind() == "function_declarator" {
            if let Some(parameters) = declarator.child_by_field_name("parameters") {
                self.collect_type_names(parameters, own, names);
            }
        }
        if !declarator.kind().ends_with("declarator") {
            return;
        }
        if let Some(inner) = inner_declarator(declarator) {
            self.collect_declarator_type_names(inner, own, names);
        }
    }

    /// collectCTypeNames (languages/c-cpp.ts).
    fn collect_type_names(&mut self, node: Node<'t>, own: &HashSet<String>, names: &mut Vec<(String, Node<'t>)>) {
        stack_guard!();
        if matches!(node.kind(), "decltype" | "placeholder_type_specifier") {
            return;
        }
        if matches!(node.kind(), "type_identifier" | "qualified_identifier" | "template_type") {
            let name = js_trim(&strip_cpp_template_args(self.text(node))).to_string();
            if !name.is_empty() && !own.contains(&name) && !c_standard_type_name_re().is_match(&name) {
                names.push((name, node));
            }
            self.collect_template_arguments(node, own, names);
            return;
        }
        if is_class_like_specifier(node.kind()) {
            if let Some(tag) = node.child_by_field_name("name") {
                self.collect_type_names(tag, own, names);
                return;
            }
        }
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        for c in children {
            self.collect_type_names(c, own, names);
        }
    }

    /// collectTemplateArguments (languages/c-cpp.ts).
    fn collect_template_arguments(&mut self, node: Node<'t>, own: &HashSet<String>, names: &mut Vec<(String, Node<'t>)>) {
        stack_guard!();
        let mut children = Vec::new();
        self.named_children_into(node, &mut children);
        for c in children {
            match c.kind() {
                "template_argument_list" => self.collect_type_names(c, own, names),
                "qualified_identifier" | "template_type" => self.collect_template_arguments(c, own, names),
                _ => {}
            }
        }
    }

    // --- fn-ref capture (#756, cFamilySpec with the selector special) ---------------------

    /// maybeCaptureFnRefs + captureFnRefCandidates for cFamilySpec's
    /// dispatch: argument_list (args), assignment_expression (rhs: right),
    /// init_declarator (varinit: value), initializer_list (list),
    /// initializer_pair (value: value).
    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        let mode = match node.kind() {
            "argument_list" => Mode::Args,
            "assignment_expression" => Mode::Rhs,
            "init_declarator" => Mode::Varinit,
            "initializer_list" => Mode::List,
            "initializer_pair" => Mode::Value,
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();
        let mut values: Vec<Node<'t>> = Vec::new();
        match mode {
            Mode::Args | Mode::List => self.named_children_into(node, &mut values),
            Mode::Rhs => {
                if let Some(rhs) = node.child_by_field_name("right") {
                    // Param-storage skip: `o->cb = cb`.
                    let lhs = node
                        .child_by_field_name("left")
                        .or_else(|| node.child_by_field_name("lhs"))
                        .or_else(|| node.child_by_field_name("target"))
                        .or_else(|| if node.named_child_count() >= 2 { node.named_child(0) } else { None });
                    let lhs_text = lhs.map(|l| self.text(l)).unwrap_or("");
                    let lhs_last = lhs_last_name_re().captures(lhs_text).and_then(|c| c.get(1)).map(|m| m.as_str());
                    let rhs_text = js_trim(self.text(rhs));
                    if !(lhs_last.is_some() && lhs_last == Some(rhs_text)) {
                        values.push(rhs);
                    }
                }
            }
            Mode::Value => {
                let v = node.child_by_field_name("value").or_else(|| {
                    let n = node.named_child_count();
                    if n > 0 {
                        node.named_child(n - 1)
                    } else {
                        None
                    }
                });
                if let Some(v) = v {
                    values.push(v);
                }
            }
            Mode::Varinit => {
                // (init_declarator has no name/pattern field.)
                if let Some(v) = node.child_by_field_name("value") {
                    values.push(v);
                }
            }
        }
        for v in values {
            self.normalize_fn_ref_value(v, from, mode, 0);
        }
    }

    /// normalizeValue for cFamilySpec + `selector_expression`: a bare
    /// identifier, `&fn` (never `*p`), and `@selector(name)`.
    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, mode: Mode, depth: u32) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            "identifier" => {
                let name = self.text(v);
                if !name.is_empty() && !is_stoplisted(name) {
                    self.push_fn_ref_cand(from, name.to_string(), mode, v);
                }
            }
            "pointer_expression" => {
                if v.child(0).map(|c| c.kind() != "&").unwrap_or(true) {
                    return;
                }
                let Some(inner) = v.child_by_field_name("argument") else { return };
                // (`&Cls::m` keeps its qualified name: no qualified_identifier here.)
                self.normalize_fn_ref_value(inner, from, mode, depth + 1);
            }
            "selector_expression" => {
                // normalizeSpecial: no `field` here; the first named child, an
                // identifier by name, else its text (no simple_identifier).
                let Some(inner) = v.named_child(0) else { return };
                let name = if matches!(inner.kind(), "identifier" | "simple_identifier") {
                    self.text(inner)
                } else {
                    js_trim(self.text(inner))
                };
                if !name.is_empty() && !is_stoplisted(name) {
                    self.push_fn_ref_cand(from, name.to_string(), mode, inner);
                }
            }
            _ => {}
        }
    }

    fn push_fn_ref_cand(&mut self, from: u32, name: String, mode: Mode, node: Node) {
        let p = node.start_position();
        self.fn_ref_cands.push(Cand {
            from,
            name,
            mode,
            line: p.row as u32 + 1,
            column_byte: node.start_byte(),
            row: p.row,
        });
    }

    /// scanFnRefSubtree: capture-only walk; halts below depth 12 and at
    /// nested function_definitions (objc's functionTypes), skipping `skip`.
    fn scan_fn_ref_subtree(&mut self, node: Node<'t>, depth: u32, skip: Option<usize>) {
        stack_guard!();
        if depth > 12 || skip == Some(node.id()) {
            return;
        }
        if depth > 0 && node.kind() == "function_definition" {
            return;
        }
        self.maybe_capture_fn_refs(node);
        let mut c = self.take_cursor(node);
        if c.goto_first_child() {
            loop {
                let child = c.node();
                if child.is_named() {
                    self.scan_fn_ref_subtree(child, depth + 1, skip);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        self.give_cursor(c);
    }

    /// flushFnRefCandidates for cFamilySpec: value/list candidates at FILE
    /// scope skip the gate; the rest need a same-file function or method of
    /// that name or an imported name. One per (from, name), first kept.
    fn flush_fn_ref_candidates(&mut self) {
        let cands = std::mem::take(&mut self.fn_ref_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for c in cands {
            let at_file_scope = self.node_ids[c.from as usize].starts_with("file:");
            if !c.name.starts_with("this.") && !c.name.contains("::") {
                let skip_gate = matches!(c.mode, Mode::Value | Mode::List) && at_file_scope;
                if !skip_gate && !self.defined_fn_names.contains(&c.name) && !self.imported_names.contains(&c.name) {
                    continue;
                }
            }
            // Keyed on the node's id, as the TS is (`${fromNodeId}|${name}`).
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
}

// --- free helpers --------------------------------------------------------------------

/// Follow the binding at the identifier: `f()` declares a function;
/// `(*f)()` declares a pointer, while `(*f())()` is a function again.
fn function_prototype_identifier(node: Node) -> Option<Node> {
    let mut current = Some(node);
    let mut binds_function = false;
    while let Some(n) = current {
        let kind = n.kind();
        match kind {
            "identifier" => return binds_function.then_some(n),
            "init_declarator" => return None,
            "function_declarator" => binds_function = true,
            "pointer_declarator" | "block_pointer_declarator" | "array_declarator" => binds_function = false,
            _ => {}
        }
        current = n.child_by_field_name("declarator").or_else(|| {
            (kind == "parenthesized_declarator").then(|| n.named_child(0)).flatten()
        });
    }
    None
}

/// cDeclaratorIdentifier (languages/c-cpp.ts): through init / pointer / array
/// / parenthesized declarators to the identifier; a function_declarator (a
/// prototype, a function pointer) has none. (parenthesized_declarator has no
/// `declarator` field in this grammar, so that arm ends there.)
fn c_declarator_identifier(node: Node) -> Option<Node> {
    let mut cur = Some(node);
    let mut guard = 0;
    while let Some(n) = cur {
        guard += 1;
        if guard > 12 {
            return None;
        }
        match n.kind() {
            "identifier" => return Some(n),
            "function_declarator" => return None,
            "init_declarator" | "pointer_declarator" | "array_declarator" | "parenthesized_declarator" => {
                cur = n.child_by_field_name("declarator");
            }
            _ => return None,
        }
    }
    None
}

/// isUnnamedMemberType (languages/c-cpp.ts), with the parent's kind handed in.
fn is_unnamed_member_type(specifier: Node, parent_kind: Option<&str>) -> bool {
    specifier.child_by_field_name("name").is_none() && parent_kind == Some("field_declaration")
}

/// innerDeclarator (languages/c-cpp.ts).
fn inner_declarator(declarator: Node) -> Option<Node> {
    declarator.child_by_field_name("declarator").or_else(|| declarator.named_child(0))
}

/// declaresMemberFunction (languages/c-cpp.ts).
fn declares_member_function(declarator: Node) -> bool {
    let mut d = Some(declarator);
    while let Some(n) = d.filter(|n| matches!(n.kind(), "pointer_declarator" | "reference_declarator")) {
        d = inner_declarator(n);
    }
    d.filter(|n| n.kind() == "function_declarator")
        .map(|n| n.child_by_field_name("declarator").map(|i| i.kind()) != Some("parenthesized_declarator"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_budget::{parse_unless_in_error, with_budget};

    fn objc_parser() -> Parser {
        let mut parser = Parser::new();
        parser.set_language(&crate::langs::grammar_for("objc").expect("objc grammar")).expect("set_language");
        parser
    }

    /// A React Native legacy bridge module of fifty `RCT_EXPORT_METHOD`s
    /// (rn/legacy-bridge's shape), the same text kernel-objc-parity.test.ts
    /// pins. tree-sitter reports progress every 100 operations, so the stop
    /// comes at the first report that finds every version in error; a module
    /// of two or three methods can end before one does. Kept out of
    /// `__tests__/fixtures`, which node-id-kind.test.ts indexes whole, where
    /// the React Native bridge's own `rn-export:` ids fail its rule.
    fn rn_bridge() -> String {
        let mut s = String::from(
            "#import <React/RCTBridgeModule.h>\n\n@interface Bridge : NSObject <RCTBridgeModule>\n@end\n\n@implementation Bridge\nRCT_EXPORT_MODULE(Bridge)\n\n",
        );
        for i in 0..50 {
            s.push_str(&format!(
                "RCT_EXPORT_METHOD(thing{i}:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve) {{\n  [self helper:name];\n}}\n\n"
            ));
        }
        s.push_str("- (void)helper:(NSString *)name {\n  NSLog(@\"%@\", name);\n}\n\n@end\n");
        s
    }

    /// Policy `All`: the UTF-8 parse of a text sure to hold an error stops
    /// early, and the text is read from its UTF-16 tree, not deferred.
    #[test]
    fn a_parse_sure_to_hold_an_error_stops_and_the_file_is_read() {
        for bridge in [rn_bridge(), rn_bridge().replace('\n', "\r\n")] {
            assert!(parse_unless_in_error(&mut objc_parser(), &bridge).expect("no timeout").is_none());
            assert!(objc_parser().parse(&bridge, None).expect("parses").root_node().has_error());
            let out = extract("x.m", &bridge).expect("read, not deferred");
            // The meta table's node count (after the ABI byte and padding):
            // the file, the import, the class, its methods.
            let nodes = u32::from_le_bytes(out.meta[4..8].try_into().expect("four bytes"));
            assert!(nodes > 3, "{nodes} nodes");
        }
    }

    #[test]
    fn a_parse_that_does_not_stop_builds_the_same_tree() {
        let clean = "@interface A : NSObject\n- (void)m;\n@end\n@implementation A\n- (void)m { [self n]; f(1); }\n@end\n";
        let full = objc_parser().parse(clean, None).expect("parses");
        assert!(!full.root_node().has_error());
        for tree in [
            parse_unless_in_error(&mut objc_parser(), clean).expect("no timeout"),
            with_budget(Some(60_000), || parse_unless_in_error(&mut objc_parser(), clean)).expect("no timeout"),
        ] {
            assert_eq!(tree.expect("not stopped").root_node().to_sexp(), full.root_node().to_sexp());
        }
    }

    #[test]
    fn every_stop_is_a_tree_that_holds_an_error() {
        let bridge = rn_bridge();
        let sources = [
            bridge.as_str(),
            include_str!("../../__tests__/fixtures/kernel-parity/torture.m"),
            include_str!("../../__tests__/fixtures/kernel-parity/torture-objc.h"),
            include_str!("../../__tests__/fixtures/kernel-parity/torture-plain.mm"),
            include_str!("../../__tests__/fixtures/kernel-parity/torture-objcpp.mm"),
            "@implementation A\n- (void)m { [self n] }\n@end\n",
            "enum E {\n  A,\n#if X\n  B,\n#endif\n};\n@interface Foo : NSObject\n- (void)bar;\n@end\n",
            "@interface @end ] [ ( { int x = ;;; @implementation\n",
            "int main(void) { return 0; }\nRLM_HEADER_AUDIT_BEGIN(nullability, sendability)\n@interface B\n@end\n",
        ];
        for source in sources {
            let full = objc_parser().parse(source, None).expect("parses");
            match parse_unless_in_error(&mut objc_parser(), source).expect("no timeout") {
                None => assert!(full.root_node().has_error(), "stopped on a clean tree:\n{source}"),
                Some(tree) => assert_eq!(tree.root_node().to_sexp(), full.root_node().to_sexp()),
            }
        }
    }
}
