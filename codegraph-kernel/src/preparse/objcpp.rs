//! Objective-C++: the parts of a `.mm` file that are C++
//! (src/extraction/languages/objcpp.ts), ported function by function under
//! the reference's names in snake case: `splitObjcpp` ([`split_objcpp`], its
//! one scan of the file with `atBlockEnd` and `scanItem`), `withoutObjcppItems`
//! ([`without_objcpp_items`]), `placeholder`, `directiveEnd`, `directiveName`,
//! `groupEnd`, and what it reads from cpp-brace-scopes.ts (`isBlank`,
//! `isWordStart`, `isDigit`, `isWordChar`, `lineCommentEnd`, `skipBlank`,
//! `wordEnd`, `quotedEnd`). The reader of the three parts and their merge
//! (`extractObjcpp`, objcpp-extractor.ts) is the document layer's,
//! `crate::doc::objcpp`.
//!
//! This is no hook a grammar's text goes through: it splits a file into the
//! text the C++ grammar reads, the text the Objective-C grammar reads its
//! message sends from, and the items and spans the merge places their
//! symbols by. It is ported here because it is written as the hooks are: a
//! scan on char codes.
//!
//! Every function works on a text of [`Unit`]s, the UTF-16 code units of the
//! text, or the bytes of a text all ASCII (which ARE its code units), so the
//! offsets are the reference's. `charCodeAt` past either end is NaN, which
//! equals nothing and is no word, blank or digit: [`at`] gives [`END`] there,
//! which every class below refuses. Every write is ASCII (a space, `0`, `(`,
//! `)`, `;`, `*`, `[]`, `[]{`, `: `, `auto`, `if`, `include`), and `spaces`
//! keeps `\n` and `\r` and writes a space over any other unit, each half of a
//! surrogate pair alone: a pair is kept or blanked whole (see
//! `no_output_holds_half_a_pair` below).
//!
//! The reference's scan keeps its state in closures over local variables
//! (the frames of the brackets open, the `#if` groups, the namespaces open);
//! the port keeps them in [`Split`]. Two of its passes over lists are counts
//! here, giving the same answers in one step each: `wrappers.includes(true)`
//! at every item (the count of `true`s), and `finish`'s loop over every open
//! `#if` group for one whose item is the current one (the count of the open
//! groups the current item pushed: an item's index is new when its scan
//! begins, so only that scan can push a group under it).
//!
//! A frame of a bracket is an object the reference SHARES between the stack
//! and the copies an `#if` group keeps (`stack.slice()` copies the array, not
//! the frames): a branch that changes a frame changes it for the next branch
//! too. The port keeps every frame in one arena for the whole scan and its
//! stacks as indexes into it, which shares them the same way (a group can
//! outlive the item it was opened in, and hand that item's frames to the next).

use super::ccpp::{at, find, find_pair, find_units, has, Unit, END};
use crate::jstext::is_space;
use std::collections::HashSet;

const NEWLINE: u32 = 10;
const CR: u32 = 13;
const QUOTE: u32 = 34;
const HASH: u32 = 35;
const AMP: u32 = 38;
const APOSTROPHE: u32 = 39;
const LPAREN: u32 = 40;
const RPAREN: u32 = 41;
const STAR: u32 = 42;
const PLUS: u32 = 43;
const COMMA: u32 = 44;
const MINUS: u32 = 45;
const DOT: u32 = 46;
const SLASH: u32 = 47;
const COLON: u32 = 58;
const SEMICOLON: u32 = 59;
const LT: u32 = 60;
const EQUALS: u32 = 61;
const GT: u32 = 62;
const AT: u32 = 64;
const LBRACKET: u32 = 91;
const BACKSLASH: u32 = 92;
const RBRACKET: u32 = 93;
const CARET: u32 = 94;
const LBRACE: u32 = 123;
const RBRACE: u32 = 125;
const TILDE: u32 = 126;
const BANG: u32 = 33;

/// `charCodeAt(i)` for an `i` that may be below 0 (NaN there: [`END`]).
#[inline]
fn at_i<T: Unit>(v: &[T], i: isize) -> u32 {
    if i < 0 {
        END
    } else {
        at(v, i as usize)
    }
}

/// `isBlank`: a space, a tab, `\r`, a form feed, a vertical tab.
#[inline]
pub fn is_blank(c: u32) -> bool {
    matches!(c, 32 | 9 | 13 | 12 | 11)
}

/// `isWordStart`: an ASCII letter, `_`, `$`, or any unit from U+0080 up (NaN
/// is none: `NaN >= 128` is false).
#[inline]
pub fn is_word_start(c: u32) -> bool {
    c < END && (matches!(c, 97..=122 | 65..=90 | 95 | 36) || c >= 128)
}

/// `isDigit`.
#[inline]
pub fn is_digit(c: u32) -> bool {
    matches!(c, 48..=57)
}

/// `isWordChar`.
#[inline]
pub fn is_word_char(c: u32) -> bool {
    is_word_start(c) || is_digit(c)
}

/// `lineCommentEnd(source, i)`: the end of a `//` comment, its `\n` (a `\`
/// before it, with a `\r` between or not, continues the comment).
pub fn line_comment_end<T: Unit>(v: &[T], mut i: usize) -> usize {
    loop {
        let Some(nl) = find(v, i, |c| c == 0x0A) else { return v.len() };
        let mut k = nl as isize - 1;
        if at_i(v, k) == CR {
            k -= 1;
        }
        if at_i(v, k) != BACKSLASH {
            return nl;
        }
        i = nl + 1;
    }
}

/// `source.indexOf('*/', from)`, or the text's length when there is none.
#[inline]
fn comment_close_or_end<T: Unit>(v: &[T], from: usize) -> usize {
    find_pair(v, from, b'*', b'/').map_or(v.len(), |e| e + 2)
}

/// `skipBlank(source, i)`: past blanks, line feeds and comments.
pub fn skip_blank<T: Unit>(v: &[T], mut i: usize) -> usize {
    let n = v.len();
    while i < n {
        let c = at(v, i);
        if is_blank(c) || c == NEWLINE {
            i += 1;
        } else if c == SLASH && at(v, i + 1) == SLASH {
            i = line_comment_end(v, i + 2);
        } else if c == SLASH && at(v, i + 1) == STAR {
            i = comment_close_or_end(v, i + 2);
        } else {
            break;
        }
    }
    i
}

/// `wordEnd(source, i)`: the end of the identifier at `i`, `None` for the
/// reference's -1.
pub fn word_end<T: Unit>(v: &[T], i: usize) -> Option<usize> {
    if !is_word_start(at(v, i)) {
        return None;
    }
    let mut j = i + 1;
    while j < v.len() && is_word_char(at(v, j)) {
        j += 1;
    }
    Some(j)
}

/// `quotedEnd(source, i)`: past the literal whose quote is at `i`; at a line
/// feed it does not close before, or at the end. A backslash takes the unit
/// after it (and `\r\n` whole), which may step past the end.
pub fn quoted_end<T: Unit>(v: &[T], i: usize) -> usize {
    let quote = at(v, i);
    let n = v.len();
    let mut j = i + 1;
    while j < n {
        let c = at(v, j);
        if c == BACKSLASH {
            j += if at(v, j + 1) == CR && at(v, j + 2) == NEWLINE { 3 } else { 2 };
        } else if c == quote {
            return j + 1;
        } else if c == NEWLINE {
            return j;
        } else {
            j += 1;
        }
    }
    n
}

/// `spaces(text)`: `text.replace(/[^\n\r]/g, ' ')`, appended to `out`. The
/// pattern has no `u` flag, so it replaces each code unit alone.
#[inline]
fn push_spaces<T: Unit>(out: &mut Vec<T>, v: &[T]) {
    let (nl, cr, sp) = (T::of(b'\n'), T::of(b'\r'), T::of(b' '));
    out.extend(v.iter().map(|&c| if c == nl || c == cr { c } else { sp }));
}

/// `spaces(text)` as ASCII, for an edit's replacement.
fn spaces_ascii<T: Unit>(v: &[T]) -> Vec<u8> {
    v.iter()
        .map(|c| match c.u() {
            0x0A => b'\n',
            0x0D => b'\r',
            _ => b' ',
        })
        .collect()
}

/// `placeholder(text)`: `(0 … )` of the length of `text`, a bracketed
/// expression, its line breaks kept: the units between its first and last
/// as `spaces` writes them, with a `0` over the first space (`inner.search(/
/// /)`: the first space, which `spaces` wrote over the first unit that is no
/// line break), in parentheses. `slice(1, -1)` of a text of one unit is
/// empty (the reference's `()` of two units; a span is never that short).
pub fn placeholder<T: Unit>(out: &mut Vec<T>, text: &[T]) {
    let inner = if text.len() >= 2 { &text[1..text.len() - 1] } else { &text[..0] };
    out.push(T::of(b'('));
    let from = out.len();
    push_spaces(out, inner);
    if let Some(k) = out[from..].iter().position(|&c| c == T::of(b' ')) {
        out[from + k] = T::of(b'0');
    }
    out.push(T::of(b')'));
}

/// `directiveEnd(source, i)`: the end of the preprocessor line whose `#` is
/// at `i`, through `\` continuations (a `\r` before the line feed or not),
/// comments and `"` strings (an apostrophe is no literal here).
pub fn directive_end<T: Unit>(v: &[T], i: usize) -> usize {
    let n = v.len();
    let mut j = i + 1;
    while j < n {
        let d = at(v, j);
        if d == NEWLINE {
            let mut k = j as isize - 1;
            if at_i(v, k) == CR {
                k -= 1;
            }
            if at_i(v, k) != BACKSLASH {
                break;
            }
            j += 1;
        } else if d == SLASH && at(v, j + 1) == SLASH {
            j = line_comment_end(v, j + 2);
        } else if d == SLASH && at(v, j + 1) == STAR {
            j = comment_close_or_end(v, j + 2);
        } else if d == QUOTE {
            j = quoted_end(v, j);
        } else {
            j += 1;
        }
    }
    j
}

/// `directiveName(source, i)`: the name of the directive whose `#` is at `i`,
/// as its range (empty for `''`): blanks skipped, then a word.
pub fn directive_name<T: Unit>(v: &[T], i: usize) -> (usize, usize) {
    let mut j = i + 1;
    while j < v.len() && is_blank(at(v, j)) {
        j += 1;
    }
    match word_end(v, j) {
        Some(end) => (j, end),
        None => (j, j),
    }
}

/// `groupEnd(source, i, open, close)`: past the bracket group opening at
/// `i`, strings, character literals and comments inside skipped; `None` (the
/// reference's -1) when it does not close, when a `;` or a `{` comes first,
/// or when a block comment does not close. `--depth` is read only at a
/// `close`, as the reference's `c === close && --depth === 0` evaluates it.
pub fn group_end<T: Unit>(v: &[T], i: usize, open: u32, close: u32) -> Option<usize> {
    let n = v.len();
    let mut depth: i64 = 0;
    let mut j = i;
    while j < n {
        let c = at(v, j);
        if c == QUOTE || c == APOSTROPHE {
            // `j = quotedEnd(source, j) - 1`, then the loop's `j++`.
            j = quoted_end(v, j);
            continue;
        } else if c == SLASH && at(v, j + 1) == SLASH {
            j = line_comment_end(v, j + 2);
            continue;
        } else if c == SLASH && at(v, j + 1) == STAR {
            let end = find_pair(v, j + 2, b'*', b'/')?;
            j = end + 2;
            continue;
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(j + 1);
            }
        } else if c == SEMICOLON || c == LBRACE {
            return None;
        }
        j += 1;
    }
    None
}

/// The words of a run `[start, end)` against an ASCII word.
#[inline]
fn eq<T: Unit>(v: &[T], (s, e): (usize, usize), word: &str) -> bool {
    e - s == word.len() && has(v, s, word.as_bytes())
}

#[inline]
fn one_of<T: Unit>(v: &[T], r: (usize, usize), words: &[&str]) -> bool {
    words.iter().any(|w| eq(v, r, w))
}

/// `NOT_A_VALUE`.
const NOT_A_VALUE: &[&str] = &[
    "return", "sizeof", "alignof", "case", "else", "do", "typedef", "static", "const", "unsigned", "signed", "struct",
    "union", "enum", "class", "new", "delete", "throw", "goto", "in", "typename", "extern", "inline", "volatile",
    "register", "co_return", "co_await", "co_yield",
];
/// `CPP_ONLY_WORDS`.
const CPP_ONLY_WORDS: &[&str] = &[
    "nullptr", "constexpr", "consteval", "constinit", "noexcept", "decltype", "static_cast", "dynamic_cast",
    "reinterpret_cast", "const_cast", "static_assert", "alignas", "thread_local", "typename", "co_await", "co_return",
    "co_yield", "this",
];
/// `BLOCK_WORDS`.
const BLOCK_WORDS: &[&str] = &["else", "do", "try", "__try", "__finally", "finally", "autoreleasepool", "const", "noexcept", "override", "final", "mutable"];
/// `OBJC_QUALIFIERS`.
const OBJC_QUALIFIERS: &[&str] = &[
    "__bridge", "__bridge_transfer", "__bridge_retained", "__weak", "__strong", "__block", "__unsafe_unretained",
    "__autoreleasing", "__kindof", "_Nullable", "_Nonnull", "_Null_unspecified", "__nullable", "__nonnull",
    "__null_unspecified",
];
const AT_BLOCKS: &[&str] = &["interface", "implementation", "protocol"];
const AT_CALLS: &[&str] = &["selector", "encode", "protocol", "available"];
const TYPEOF: &[&str] = &["typeof", "__typeof", "__typeof__"];
const CONDITIONAL_OPEN: &[&str] = &["if", "ifdef", "ifndef"];
const CONDITIONAL_NEXT: &[&str] = &["else", "elif", "elifdef", "elifndef"];

/// `RAW_STRING_PREFIX` (`/^(?:u8|[uUL])?R$/`) on a whole word: `R`, `uR`,
/// `UR`, `LR`, `u8R`.
fn raw_string_prefix<T: Unit>(v: &[T], r: (usize, usize)) -> bool {
    one_of(v, r, &["R", "uR", "UR", "LR", "u8R"])
}

/// `/^[A-Z][A-Z0-9_]+$/` on a word: a capital, then one or more capitals,
/// digits or underscores, to the end.
fn is_macro_name<T: Unit>(v: &[T], (s, e): (usize, usize)) -> bool {
    e - s >= 2 && matches!(at(v, s), 65..=90) && (s + 1..e).all(|k| matches!(at(v, k), 65..=90 | 48..=57 | 95))
}

/// `\w`, ASCII.
#[inline]
fn is_w(c: u32) -> bool {
    matches!(c, 48..=57 | 65..=90 | 97..=122 | 95)
}

/// `\s`, JavaScript's (no unit past the end is one).
#[inline]
fn is_s(c: u32) -> bool {
    c < END && is_space(c as u16)
}

/// `OPERATOR_NAME.test(source.slice(from, from + 64))`:
/// `/^\s*(?:(?:[-+*/%^&|~!<>=,]|->)+|\(\s*\)|\[\s*\]|""\s*\w+|[\w:\s*&<>]+?)\s*\(/`,
/// read on the 64 units from `from` (fewer at the end of the text).
///
/// Why this is the engine's answer: `^\s*` takes the leading run of spaces,
/// of length `w`, and can give any of it back. The first four alternatives
/// start with a unit no `\s` is, so they can match only after all `w`
/// spaces. The first (`->` is two units of its own class, so it adds
/// nothing) is a run of its class, and what follows a shorter run is a unit
/// of the class, neither a space nor a `(`: only the whole run can be
/// followed by `\s*\(`. The second and third are fixed but for a `\s*`
/// before a unit no space is. The fourth's `\w+` is followed by `\s*\(`, so
/// only the whole word run can be. The fifth, lazy, holds when some run of
/// its class from where `^\s*` stopped is followed by `\s*\(`; its class
/// holds `\s`, so that is the run of its class from the slice's start (the
/// spaces given back are in it) when it is not empty and the unit after it
/// is `(`: a `(` inside the run is impossible, since `(` is outside the
/// class, and the `\s*` before the `(` is part of the run.
pub fn operator_name<T: Unit>(v: &[T], from: usize) -> bool {
    let lim = (from + 64).min(v.len());
    let c = |k: usize| if k < lim { at(v, k) } else { END };
    let mut w = from;
    while is_s(c(w)) {
        w += 1;
    }
    let paren_after_spaces = |mut k: usize| {
        while is_s(c(k)) {
            k += 1;
        }
        c(k) == LPAREN
    };
    let op_class = |u: u32| matches!(u, 45 | 43 | 42 | 47 | 37 | 94 | 38 | 124 | 126 | 33 | 60 | 62 | 61 | 44);
    // 1. A run of operator units.
    if op_class(c(w)) {
        let mut k = w;
        while op_class(c(k)) {
            k += 1;
        }
        if paren_after_spaces(k) {
            return true;
        }
    }
    // 2. `(\s*)`, 3. `[\s*]`.
    for (open, close) in [(LPAREN, RPAREN), (LBRACKET, RBRACKET)] {
        if c(w) == open {
            let mut k = w + 1;
            while is_s(c(k)) {
                k += 1;
            }
            if c(k) == close && paren_after_spaces(k + 1) {
                return true;
            }
        }
    }
    // 4. `""\s*\w+`.
    if c(w) == QUOTE && c(w + 1) == QUOTE {
        let mut k = w + 2;
        while is_s(c(k)) {
            k += 1;
        }
        if is_w(c(k)) {
            while is_w(c(k)) {
                k += 1;
            }
            if paren_after_spaces(k) {
                return true;
            }
        }
    }
    // 5. `[\w:\s*&<>]+?` from the slice's start.
    let e_class = |u: u32| is_w(u) || is_s(u) || matches!(u, 58 | 42 | 38 | 60 | 62);
    let mut k = from;
    while e_class(c(k)) {
        k += 1;
    }
    k > from && c(k) == LPAREN
}

enum SplitHint {
    None,
    References,
    General,
}

/// splitObjcpp's first test, `/::|&|[\w>]\{|\b(?:namespace|template|class|
/// nullptr|constexpr|noexcept|decltype|operator|virtual|explicit|auto|using|
/// new|delete|try|catch|throw|this|\w+_cast)\b/`: a `::` or `&`, a `{` after a `\w`
/// unit or a `>`, or a word run that is one of the words, or of six units or
/// more ending in `_cast`. `\w` and `\b` are ASCII: a word alternative must
/// start where a run of `\w` starts (every alternative starts with a `\w`
/// unit, so its `\b` is a run's start) and end where it ends, so it is the
/// whole run; `\w+_cast\b` gives back from the greedy `\w+` until `_cast`
/// ends the run. Exact on a text's UTF-8 bytes as on its units: every unit
/// the pattern reads is ASCII, and no byte from 0x80 up is `\w`, `>`, `{`,
/// `:` or `&`, as no unit from U+0080 up is.
pub fn may_split<T: Unit>(v: &[T]) -> bool {
    !matches!(split_hint(v), SplitHint::None)
}

fn split_hint<T: Unit>(v: &[T]) -> SplitHint {
    // An ampersand alone only enables reference prototypes. A later C++
    // marker can still enable the usual classification for the whole file.
    let mut hint = SplitHint::None;
    const WORDS: &[&str] = &[
        "namespace", "template", "class", "nullptr", "constexpr", "noexcept", "decltype", "operator", "virtual",
        "explicit", "auto", "using", "new", "delete", "try", "catch", "throw", "this",
    ];
    let n = v.len();
    let mut i = 0;
    while i < n {
        let c = at(v, i);
        if is_w(c) {
            let s = i;
            while i < n && is_w(at(v, i)) {
                i += 1;
            }
            if one_of(v, (s, i), WORDS) || (i - s >= 6 && has(v, i - 5, b"_cast")) {
                return SplitHint::General;
            }
            continue;
        }
        if c == AMP {
            hint = SplitHint::References;
        }
        if c == COLON && at(v, i + 1) == COLON {
            return SplitHint::General;
        }
        if c == LBRACE && i > 0 && (is_w(at(v, i - 1)) || at(v, i - 1) == GT) {
            return SplitHint::General;
        }
        i += 1;
    }
    hint
}

/// `ObjcppItem`: where the item's text starts (its leading comments
/// included) and ends, past the `}` of the function body it ends with
/// (`body_end`, `None` for -1), and whether it names nothing of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Item {
    pub start: usize,
    pub end: usize,
    pub body_end: Option<usize>,
    pub bare: bool,
    pub reference_prototype: bool,
}

/// `ObjcppParts`: the C++ grammar's text, the message sends' text (`None`
/// when there are none), the C++ items, the outermost spans.
pub struct Parts<T> {
    pub cpp: Vec<T>,
    pub sends: Option<Vec<T>>,
    pub items: Vec<Item>,
    pub spans: Vec<(usize, usize)>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Value {
    None,
    Word,
    Literal,
    Paren,
    Bracket,
    Brace,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Body {
    None,
    Function,
    Wrapper,
    Data,
}

/// `Frame`, in the arena (see the module's header for why).
#[derive(Clone, Copy, Debug)]
struct Frame {
    ch: u32,
    at: usize,
    span_start: Option<usize>,
    last: Value,
    send: bool,
    weak_send: bool,
    subscript: bool,
    for_paren: bool,
    body: Body,
}

/// An open `#if` group: the brackets open at the `#if`, those open after its
/// first branch, and the item that holds the `#if` (-1: none; -2: one inside
/// an `@interface` / `@implementation` / `@protocol` block).
struct Group {
    at_if: Vec<usize>,
    after_first: Option<Vec<usize>>,
    item: i64,
}

/// The scan's state, the reference's closures' variables.
struct Split<'a, T: Unit> {
    cpp_file: bool,
    v: &'a [T],
    n: usize,
    exclude: Option<&'a HashSet<usize>>,
    items: Vec<Item>,
    edits: Vec<(usize, Vec<u8>)>,
    spans: Vec<(usize, usize)>,
    groups: Vec<Group>,
    /// The open groups whose item is the one being scanned.
    groups_of_item: usize,
    wrappers: Vec<bool>,
    /// How many of `wrappers` are `true`.
    wrappers_true: usize,
    item_count: usize,
    named: usize,
    failed: bool,
    frames: Vec<Frame>,
}

/// A token's kind: 0 none, 1 word, 2 literal, 3 anything else.
#[derive(Clone, Copy)]
struct Tok {
    kind: u8,
    start: usize,
    end: usize,
}

/// One item's scan state (`scanItem`'s locals).
struct ItemScan {
    edits_at: usize,
    spans_at: usize,
    stack: Vec<usize>,
    root: usize,
    tokens: usize,
    only_words: bool,
    cpp: bool,
    eligible: bool,
    saw_paren: bool,
    reference_head: bool,
    saw_typedef: bool,
    saw_assign: bool,
    aggregate: bool,
    paren_after_aggregate: bool,
    namespace_head: bool,
    using_head: bool,
    bare: bool,
    words_after_aggregate: i64,
    saw_brace: bool,
    after_operator: bool,
    pending_for: bool,
    body_end: Option<usize>,
    prev: Tok,
    prev2: Tok,
    last_end: usize,
    start: usize,
}

impl ItemScan {
    #[inline]
    fn top(&self) -> usize {
        *self.stack.last().unwrap_or(&self.root)
    }
    #[inline]
    fn token(&mut self, kind: u8, s: usize, e: usize) {
        self.prev2 = self.prev;
        self.prev = Tok { kind, start: s, end: e };
        self.tokens += 1;
        if kind != 1 {
            self.only_words = false;
        }
        self.last_end = e;
    }
}

impl<'a, T: Unit> Split<'a, T> {
    fn frame(&mut self, ch: u32, at: usize) -> usize {
        self.frames.push(Frame {
            ch,
            at,
            span_start: None,
            last: Value::None,
            send: false,
            weak_send: false,
            subscript: false,
            for_paren: false,
            body: Body::None,
        });
        self.frames.len() - 1
    }

    #[inline]
    fn c(&self, i: usize) -> u32 {
        at(self.v, i)
    }

    /// `prevChar()`: the last unit of the last token, 0 when there is none.
    #[inline]
    fn prev_char(&self, s: &ItemScan) -> u32 {
        if s.prev.kind == 0 {
            0
        } else {
            self.c(s.prev.end - 1)
        }
    }

    /// `value(kind)`.
    fn value(&mut self, s: &ItemScan, kind: Value) {
        let f = &mut self.frames[s.top()];
        if kind == Value::Word && f.ch == LBRACKET && f.last != Value::None {
            if f.last == Value::Paren {
                f.weak_send = true;
            } else {
                f.send = true;
            }
        }
        f.last = kind;
    }

    fn push_group(&mut self, group: Group, index: usize) {
        if group.item == index as i64 {
            self.groups_of_item += 1;
        }
        self.groups.push(group);
    }

    fn pop_group(&mut self, index: usize) -> Option<Group> {
        let g = self.groups.pop()?;
        if g.item == index as i64 {
            self.groups_of_item -= 1;
        }
        Some(g)
    }

    fn push_wrapper(&mut self, w: bool) {
        self.wrappers_true += usize::from(w);
        self.wrappers.push(w);
    }

    fn pop_wrapper(&mut self) -> Option<bool> {
        let w = self.wrappers.pop()?;
        self.wrappers_true -= usize::from(w);
        Some(w)
    }

    /// `atBlockEnd(at)`: the Objective-C block from the `@` at `at` through
    /// its `@end` (an `@end` followed by no word unit), the `#if` groups
    /// inside counted (an `#if` pushes a group of item -2, an `#endif` pops
    /// whatever group is on top).
    fn at_block_end(&mut self, at_: usize, index: usize) -> usize {
        let n = self.n;
        let mut line_start = false;
        let mut j = at_ + 1;
        while j < n {
            let c = self.c(j);
            if c == NEWLINE {
                line_start = true;
                j += 1;
            } else if is_blank(c) {
                j += 1;
            } else if c == SLASH && self.c(j + 1) == SLASH {
                j = line_comment_end(self.v, j + 2);
            } else if c == SLASH && self.c(j + 1) == STAR {
                j = comment_close_or_end(self.v, j + 2);
            } else if c == HASH && line_start {
                let name = directive_name(self.v, j);
                if one_of(self.v, name, CONDITIONAL_OPEN) {
                    self.push_group(Group { at_if: Vec::new(), after_first: None, item: -2 }, index);
                } else if eq(self.v, name, "endif") {
                    self.pop_group(index);
                }
                j = directive_end(self.v, j);
            } else {
                line_start = false;
                if c == QUOTE || c == APOSTROPHE {
                    j = quoted_end(self.v, j);
                } else if c == AT && has(self.v, j + 1, b"end") && !is_word_char(self.c(j + 4)) {
                    return j + 4;
                } else {
                    j += 1;
                }
            }
        }
        n
    }

    /// `finish(end)`.
    fn finish(&mut self, s: &mut ItemScan, end: usize) -> usize {
        if !s.stack.is_empty() {
            s.eligible = false;
        }
        if self.groups_of_item > 0 {
            s.eligible = false;
        }
        // `typedef T &Fn();` declares a type. Only independent C++ markers should route it to C++.
        let reference_prototype = s.reference_head && !s.saw_typedef && !s.saw_brace && !s.saw_assign && self.prev_char(s) == SEMICOLON;
        if ((self.cpp_file && s.cpp) || reference_prototype) && s.eligible && s.tokens > 0 {
            // `using namespace std;`, `using std::string;`, `class Foo;`.
            if !s.saw_brace && !s.saw_paren && !s.saw_assign && (s.using_head || s.words_after_aggregate == 1) {
                s.bare = true;
            }
            self.items.push(Item { start: s.start, end, body_end: s.body_end, bare: s.bare, reference_prototype });
            if !s.bare {
                self.named += 1;
            }
        } else {
            self.edits.truncate(s.edits_at);
            self.spans.truncate(s.spans_at);
        }
        end
    }

    /// `scanItem(start, lineStart)`: one item from `start`, its first
    /// comment or token; returns its end.
    fn scan_item(&mut self, start: usize, mut line_start: bool) -> usize {
        let index = self.item_count;
        self.item_count += 1;
        self.groups_of_item = 0;
        let root = self.frame(0, start);
        let eligible = !self.exclude.is_some_and(|e| e.contains(&start));
        let none = Tok { kind: 0, start: 0, end: 0 };
        let mut s = ItemScan {
            edits_at: self.edits.len(),
            spans_at: self.spans.len(),
            stack: Vec::new(),
            root,
            tokens: 0,
            only_words: true,
            cpp: self.wrappers_true > 0,
            eligible,
            saw_paren: false,
            reference_head: false,
            saw_typedef: false,
            saw_assign: false,
            aggregate: false,
            paren_after_aggregate: false,
            namespace_head: false,
            using_head: false,
            bare: false,
            words_after_aggregate: -1,
            saw_brace: false,
            after_operator: false,
            pending_for: false,
            body_end: None,
            prev: none,
            prev2: none,
            last_end: start,
            start,
        };
        let n = self.n;
        let v = self.v;
        let mut saw_declarator_comma = false;
        let mut pending_angle_comma = false;
        let mut angle_depth = 0usize;
        let mut j = start;
        while j < n {
            let c = self.c(j);
            if c == NEWLINE {
                line_start = true;
                j += 1;
                continue;
            }
            if is_blank(c) {
                j += 1;
                continue;
            }
            if c == SLASH && self.c(j + 1) == SLASH {
                j = line_comment_end(v, j + 2);
                continue;
            }
            if c == SLASH && self.c(j + 1) == STAR {
                j = comment_close_or_end(v, j + 2);
                continue;
            }
            if c == HASH && line_start {
                // A macro alone on its lines is an item of its own.
                if s.tokens > 0 && s.stack.is_empty() && s.only_words {
                    let e = s.last_end;
                    return self.finish(&mut s, e);
                }
                let name = directive_name(v, j);
                let end = directive_end(v, j);
                let in_item = s.tokens > 0;
                if one_of(v, name, CONDITIONAL_OPEN) {
                    let item = if in_item { index as i64 } else { -1 };
                    self.push_group(Group { at_if: s.stack.clone(), after_first: None, item }, index);
                } else if one_of(v, name, CONDITIONAL_NEXT) && !self.groups.is_empty() {
                    let group = self.groups.last_mut().unwrap();
                    if in_item && group.item != index as i64 {
                        s.eligible = false;
                    }
                    if group.item != -2 {
                        let at_if = group.at_if.clone();
                        let live = std::mem::replace(&mut s.stack, at_if);
                        if group.after_first.is_none() {
                            group.after_first = Some(live);
                        }
                    }
                } else if eq(v, name, "endif") && !self.groups.is_empty() {
                    let group = self.pop_group(index).unwrap();
                    if in_item && group.item != index as i64 {
                        s.eligible = false;
                    }
                    if group.item != -2 {
                        if let Some(after) = group.after_first {
                            s.stack = after;
                        }
                    }
                } else if one_of(v, name, CONDITIONAL_NEXT) || eq(v, name, "endif") {
                    s.eligible = false;
                } else if eq(v, name, "import") && in_item {
                    // `source.indexOf('import', j)`: the directive's own name,
                    // which no blank before it can hold.
                    if let Some(at_) = find_units(v, j, &b"import".map(T::of)) {
                        if is_blank(self.c(at_ + 6)) {
                            self.edits.push((at_, b"include".to_vec()));
                        }
                    }
                }
                if !in_item {
                    s.cpp = false;
                    return self.finish(&mut s, end);
                }
                j = end;
                continue;
            }
            line_start = false;

            if c == QUOTE {
                // A raw string holds any bracket; its prefix ends at the quote.
                if s.prev.kind == 1 && s.prev.end == j && j - s.prev.start <= 3 && raw_string_prefix(v, (s.prev.start, j)) {
                    let paren = find(v, j + 1, |u| u == 0x28);
                    let delimiter = paren.map_or((j + 1, j + 1), |p| (j + 1, p));
                    let end = match paren {
                        Some(p) if delimiter.1 - delimiter.0 <= 16 => {
                            let mut pat: Vec<T> = Vec::with_capacity(delimiter.1 - delimiter.0 + 2);
                            pat.push(T::of(b')'));
                            pat.extend_from_slice(&v[delimiter.0..delimiter.1]);
                            pat.push(T::of(b'"'));
                            find_units(v, p + 1, &pat)
                        }
                        _ => None,
                    };
                    if let Some(end) = end {
                        let past = end + (delimiter.1 - delimiter.0) + 2;
                        s.cpp = true;
                        s.token(2, j, past);
                        j = past;
                        continue;
                    }
                }
                let end = quoted_end(v, j);
                self.value(&s, Value::Literal);
                s.token(2, j, end);
                j = end;
                continue;
            }
            if c == APOSTROPHE {
                let end = quoted_end(v, j);
                self.value(&s, Value::Literal);
                s.token(2, j, end);
                j = end;
                continue;
            }
            if is_digit(c) || (c == DOT && is_digit(self.c(j + 1))) {
                let mut end = j + 1;
                while end < n {
                    let d = self.c(end);
                    if is_word_char(d) || d == DOT {
                        end += 1;
                    } else if d == APOSTROPHE && is_word_char(self.c(end + 1)) {
                        end += 2;
                    } else if (d == PLUS || d == MINUS) && matches!(self.c(end - 1), 101 | 69 | 112 | 80) {
                        end += 1;
                    } else {
                        break;
                    }
                }
                self.value(&s, Value::Literal);
                s.token(2, j, end);
                j = end;
                continue;
            }

            if is_word_start(c) {
                let end = word_end(v, j).unwrap_or(j + 1);
                let word = (j, end);
                let after = skip_blank(v, end);
                let next = self.c(after);
                let f = s.top();
                let (f_ch, f_last, f_for) = (self.frames[f].ch, self.frames[f].last, self.frames[f].for_paren);
                // `[x class]`, `[db delete:row]`: a selector, whatever it spells.
                let selector = f_ch == LBRACKET && f_last != Value::None && (next == RBRACKET || (next == COLON && self.c(after + 1) != COLON));
                let before = self.prev_char(&s);
                let member = s.prev.kind == 3 && (before == DOT || (before == GT && at_i(v, s.prev.end as isize - 2) == MINUS));
                let at_word = s.prev.kind == 3 && before == AT && s.prev.end == j;

                if one_of(v, word, OBJC_QUALIFIERS) {
                    self.edits.push((j, vec![b' '; end - j]));
                    j = end;
                    continue;
                }
                if one_of(v, word, TYPEOF) && next == LPAREN && !member {
                    // `typeof(self) weakSelf = self;`: `auto` is the C++ for it.
                    if let Some(close) = group_end(v, after, LPAREN, RPAREN) {
                        let mut rep = b"auto".to_vec();
                        rep.extend(spaces_ascii(&v[(j + 4).min(close)..close]));
                        self.edits.push((j, rep));
                        self.value(&s, Value::Word);
                        s.token(1, j, close);
                        j = close;
                        continue;
                    }
                }
                if eq(v, word, "in") && f_for && f_last != Value::None {
                    // `for (id x in list)` is C++'s `for (id x : list)`.
                    self.edits.push((j, b": ".to_vec()));
                    self.frames[f].last = Value::None;
                    s.token(3, j, end);
                    j = end;
                    continue;
                }

                if !selector && !member && !at_word {
                    let next_is_word = is_word_start(next);
                    if one_of(v, word, CPP_ONLY_WORDS) {
                        s.cpp = true;
                    } else if eq(v, word, "namespace") {
                        if next_is_word || next == LBRACE {
                            s.cpp = true;
                        }
                        if s.stack.is_empty() && !s.using_head {
                            s.namespace_head = true;
                        }
                    } else if eq(v, word, "template") {
                        if next == LT {
                            s.cpp = true;
                            // Its parameters may hold a `=` or a `(` that is no part of the declaration's shape.
                            let mut depth: i64 = 0;
                            let mut k = after;
                            while k < n {
                                let d = self.c(k);
                                if d == LT {
                                    depth += 1;
                                } else if d == GT {
                                    depth -= 1;
                                    if depth == 0 {
                                        break;
                                    }
                                } else if d == QUOTE || d == APOSTROPHE {
                                    // `k = quotedEnd(source, k) - 1`, then the loop's `k++`.
                                    k = quoted_end(v, k);
                                    continue;
                                } else if d == SEMICOLON || d == LBRACE {
                                    break;
                                }
                                k += 1;
                            }
                            if k < n && self.c(k) == GT {
                                s.token(1, j, end);
                                s.token(3, k, k + 1);
                                j = k + 1;
                                continue;
                            }
                        }
                    } else if eq(v, word, "class") {
                        if next_is_word {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "using") {
                        if next_is_word {
                            s.cpp = true;
                        }
                        if s.stack.is_empty() {
                            s.using_head = true;
                        }
                    } else if eq(v, word, "typedef") {
                        if s.stack.is_empty() {
                            s.saw_typedef = true;
                        }
                    } else if eq(v, word, "new") {
                        if next_is_word || next == LPAREN {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "delete") {
                        if next_is_word || next == LBRACKET {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "auto") {
                        if next_is_word || next == AMP || next == STAR || next == LBRACKET {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "try") {
                        if next == LBRACE {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "catch") {
                        if next == LPAREN {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "throw") || eq(v, word, "mutable") {
                        if eq(v, word, "throw") || next_is_word || next == LBRACE {
                            s.cpp = true;
                        }
                    } else if one_of(v, word, &["explicit", "friend", "virtual"]) {
                        if next_is_word || next == TILDE {
                            s.cpp = true;
                        }
                    } else if one_of(v, word, &["public", "private", "protected"]) {
                        if next == COLON || next_is_word {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "override") {
                        if before == RPAREN {
                            s.cpp = true;
                        }
                    } else if eq(v, word, "operator") && operator_name(v, end) {
                        s.cpp = true;
                        s.after_operator = true;
                    }
                }
                if s.stack.is_empty() && s.words_after_aggregate >= 0 {
                    s.words_after_aggregate += 1;
                }
                if s.stack.is_empty() && one_of(v, word, &["struct", "union", "enum", "class"]) {
                    s.aggregate = true;
                    s.paren_after_aggregate = false;
                    s.words_after_aggregate = 0;
                }
                if eq(v, word, "for") && next == LPAREN {
                    s.pending_for = true;
                }
                if one_of(v, word, NOT_A_VALUE) && !selector && !member {
                    self.frames[f].last = Value::None;
                } else {
                    self.value(&s, Value::Word);
                }
                s.token(1, j, end);
                j = end;
                continue;
            }

            if c == AT {
                let next = self.c(j + 1);
                if is_word_start(next) {
                    let end = word_end(v, j + 1).unwrap_or(j + 2);
                    let word = (j + 1, end);
                    let after = skip_blank(v, end);
                    if eq(v, word, "end") || (one_of(v, word, AT_BLOCKS) && !(eq(v, word, "protocol") && self.c(after) == LPAREN)) {
                        let mut block = !eq(v, word, "end");
                        if eq(v, word, "protocol") {
                            // `@protocol A, B;` declares names; a definition runs to its `@end`.
                            let mut k = after;
                            while let Some(e) = word_end(v, k) {
                                k = skip_blank(v, e);
                                if self.c(k) != COMMA {
                                    break;
                                }
                                k = skip_blank(v, k + 1);
                            }
                            block = self.c(k) != SEMICOLON;
                        }
                        if block {
                            // A block keyword inside a body: the braces before it were misread.
                            if !s.stack.is_empty() {
                                self.failed = true;
                                return n;
                            }
                            s.cpp = false;
                            s.eligible = false;
                            let e = self.at_block_end(j, index);
                            return self.finish(&mut s, e);
                        }
                        s.eligible = false;
                    }
                    if s.tokens == 0 {
                        s.eligible = false; // `@class Foo;`, `@import UIKit;`
                    }
                    if one_of(v, word, AT_CALLS) && self.c(after) == LPAREN {
                        // `@selector(a:b:)`: an expression of its own, rewritten whole.
                        let open = self.frame(LPAREN, after);
                        self.frames[open].span_start = Some(j);
                        s.stack.push(open);
                        s.token(3, j, after + 1);
                        j = after + 1;
                        continue;
                    }
                    if eq(v, word, "autoreleasepool") || eq(v, word, "finally") {
                        self.edits.push((j, vec![b' '; end - j]));
                        let t = s.top();
                        self.frames[t].last = Value::None;
                        s.token(3, j, j + 1);
                        s.token(1, j + 1, end);
                        j = end;
                        continue;
                    }
                    if eq(v, word, "synchronized") {
                        let mut rep = b"if".to_vec();
                        rep.resize(end - j, b' ');
                        self.edits.push((j, rep));
                        let t = s.top();
                        self.frames[t].last = Value::None;
                        s.token(3, j, j + 1);
                        s.token(1, j + 1, end);
                        j = end;
                        continue;
                    }
                    // `@try`, `@catch`, `@throw`, `@YES`, and a macro written with an `@`.
                    self.edits.push((j, b" ".to_vec()));
                    let t = s.top();
                    self.frames[t].last = Value::None;
                    s.token(3, j, j + 1);
                    j += 1;
                    continue;
                }
                if next == LBRACKET || next == LBRACE {
                    // An array or a dictionary literal.
                    let open = self.frame(next, j + 1);
                    self.frames[open].span_start = Some(j);
                    s.stack.push(open);
                    s.token(3, j, j + 2);
                    j += 2;
                    continue;
                }
                // `@"…"`, `@(…)`, `@42`, `@'c'`.
                self.edits.push((j, b" ".to_vec()));
                s.token(3, j, j + 1);
                j += 1;
                continue;
            }

            // Punctuation.
            if c == LPAREN || c == LBRACKET || c == LBRACE {
                let parent = s.top();
                let open = self.frame(c, j);
                if c == LPAREN {
                    self.frames[open].for_paren = s.pending_for;
                    s.pending_for = false;
                    if s.stack.is_empty() {
                        // The first top-level `(` follows `& name` or `&& name`.
                        if !s.saw_paren && s.tokens >= 3 && s.prev.kind == 1 && s.prev2.kind == 3 && self.c(s.prev2.start) == AMP {
                            s.reference_head = !saw_declarator_comma && !pending_angle_comma;
                        }
                        s.saw_paren = true;
                        if s.aggregate {
                            s.paren_after_aggregate = true;
                        }
                    } else {
                        // A nested call can initialize a reference directly, as in `T& value(make(1));`.
                        s.reference_head = false;
                    }
                    s.after_operator = false;
                } else if c == LBRACKET {
                    self.frames[open].subscript = self.frames[parent].last != Value::None;
                } else {
                    s.saw_brace = true;
                    let before = self.prev_char(&s);
                    if s.prev.kind == 1 {
                        let word = (s.prev.start, s.prev.end);
                        // `Pair p{1, 2}`, `return {1, 2}`, `Block<int> b{}`: a name and a brace with nothing between them.
                        let before_word = if s.prev2.kind == 0 { 0 } else { self.c(s.prev2.end - 1) };
                        let head = (s.prev2.kind == 1).then_some((s.prev2.start, s.prev2.end));
                        let macro_ = is_macro_name(v, word);
                        let typed = head.is_some_and(|h| one_of(v, h, &["struct", "union", "enum", "class", "namespace"]));
                        if eq(v, word, "return")
                            || (!one_of(v, word, BLOCK_WORDS)
                                && !one_of(v, word, NOT_A_VALUE)
                                && !macro_
                                && !typed
                                && before_word != CARET
                                && before_word != AT
                                && before_word != COLON
                                && (!s.stack.is_empty() || !s.aggregate))
                        {
                            s.cpp = true;
                        }
                    } else if before == GT && at_i(v, s.prev.end as isize - 2) != MINUS && at_i(v, s.prev.end as isize - 2) != EQUALS {
                        s.cpp = true; // `std::vector<int>{1, 2}`
                    }
                    if s.stack.is_empty() {
                        let extern_ = s.prev.kind == 2 && s.prev2.kind == 1 && eq(v, (s.prev2.start, s.prev2.end), "extern");
                        self.frames[open].body = if s.namespace_head || extern_ {
                            Body::Wrapper
                        } else if s.saw_assign || (s.aggregate && !s.paren_after_aggregate) {
                            Body::Data
                        } else if s.saw_paren {
                            Body::Function
                        } else {
                            Body::Data
                        };
                    }
                }
                if self.frames[open].body == Body::Wrapper {
                    // What it holds are items of their own, and so is its `}`.
                    s.token(3, j, j + 1);
                    s.bare = true;
                    let end = self.finish(&mut s, j + 1);
                    let went = self.items.last().is_some_and(|it| it.end == end);
                    self.push_wrapper(went);
                    return end;
                }
                s.stack.push(open);
                s.token(3, j, j + 1);
                j += 1;
                continue;
            }
            if c == RPAREN || c == RBRACKET || c == RBRACE {
                let want = if c == RPAREN {
                    LPAREN
                } else if c == RBRACKET {
                    LBRACKET
                } else {
                    LBRACE
                };
                let open = s.stack.last().copied();
                if open.is_none_or(|o| self.frames[o].ch != want) {
                    if c == RBRACE && s.stack.is_empty() && s.tokens == 0 && !self.wrappers.is_empty() {
                        // The `}` of a namespace or a linkage block goes where its `{` went.
                        s.cpp = self.pop_wrapper().unwrap();
                        s.bare = true;
                        s.token(3, j, j + 1);
                        return self.finish(&mut s, j + 1);
                    }
                    // Brackets that don't pair: nothing here can be placed.
                    s.eligible = false;
                    s.token(3, j, j + 1);
                    j += 1;
                    if s.stack.is_empty() && s.tokens == 1 {
                        return self.finish(&mut s, j);
                    }
                    continue;
                }
                let open = open.unwrap();
                s.stack.pop();
                let after = skip_blank(v, j + 1);
                let next = self.c(after);
                // Check this argument list's close, not a later one in `T<Mask & bits()> make();`.
                if s.reference_head && c == RPAREN && s.stack.is_empty() && next != SEMICOLON {
                    let tail = if has(v, after, b"noexcept") { self.c(skip_blank(v, after + 8)) } else { 0 };
                    s.reference_head = tail == SEMICOLON || tail == LPAREN;
                }
                let o = self.frames[open];
                if let Some(span_start) = o.span_start {
                    self.spans.push((span_start, j + 1));
                } else if c == RBRACKET {
                    if o.send || (o.weak_send && !o.subscript) {
                        self.spans.push((o.at, j + 1));
                    } else if !o.subscript && !o.weak_send && (next == LPAREN || next == LBRACE) && self.c(o.at + 1) != LBRACKET {
                        // `[&](int x) { … }`, `[] { … }`: a lambda where an expression starts.
                        s.cpp = true;
                    }
                }
                let parent = s.top();
                // A value closed: `[(Foo *)x bar]` keeps `x` a word after a parenthesis.
                self.frames[parent].last = if c == RPAREN {
                    Value::Paren
                } else if c == RBRACKET {
                    Value::Bracket
                } else {
                    Value::Brace
                };
                s.token(3, j, j + 1);
                j += 1;
                if c == RBRACE && s.stack.is_empty() && o.body == Body::Function {
                    if next == SEMICOLON {
                        return self.finish(&mut s, after + 1);
                    }
                    // A constructor's initializers and a function `try` block's handlers.
                    if next == COMMA || next == LBRACE {
                        continue;
                    }
                    if has(v, after, b"catch") && !is_word_char(self.c(after + 5)) {
                        continue;
                    }
                    s.body_end = Some(j);
                    return self.finish(&mut s, j);
                }
                continue;
            }
            if c == SEMICOLON {
                s.token(3, j, j + 1);
                j += 1;
                if s.stack.is_empty() {
                    return self.finish(&mut s, j);
                }
                let t = s.top();
                self.frames[t].last = Value::None;
                continue;
            }
            if c == COLON && self.c(j + 1) == COLON {
                s.cpp = true;
                let t = s.top();
                self.frames[t].last = Value::None;
                s.token(3, j, j + 2);
                j += 2;
                continue;
            }
            if c == CARET && self.c(j + 1) != EQUALS && self.frames[s.top()].last == Value::None {
                // A block where an expression starts, or a block pointer's declarator.
                let after = skip_blank(v, j + 1);
                let next = self.c(after);
                let blank_before = j > start && matches!(self.c(j - 1), 32 | 9);
                if next == RPAREN {
                    self.edits.push((j, b"*".to_vec())); // `void (^)(void)`
                } else if next == LBRACE || next == LPAREN {
                    if blank_before {
                        self.edits.push((j - 1, b"[]".to_vec()));
                    } else if next == LBRACE && after == j + 1 && matches!(self.c(after + 1), 32 | 9) {
                        self.edits.push((j, b"[]{".to_vec()));
                    }
                } else if is_word_start(next) {
                    // `(^name)(int)` is a declarator; `^BOOL(id x) { … }` a block with its return type.
                    let mut k = after;
                    loop {
                        if let Some(e) = word_end(v, k) {
                            k = skip_blank(v, e);
                        } else if self.c(k) == STAR {
                            k = skip_blank(v, k + 1);
                        } else {
                            break;
                        }
                    }
                    let stop = self.c(k);
                    if stop != LPAREN && stop != LBRACE {
                        self.edits.push((j, b"*".to_vec()));
                    } else if after == j + 1 {
                        let mut rep = b"[]".to_vec();
                        rep.extend(spaces_ascii(&v[(j + 2).min(k)..k]));
                        self.edits.push((j, rep));
                    }
                }
                s.token(3, j, j + 1);
                j += 1;
                continue;
            }
            if c == EQUALS && self.c(j + 1) == EQUALS {
                let t = s.top();
                self.frames[t].last = Value::None;
                s.token(3, j, j + 2);
                j += 2;
                continue;
            }
            // A comma before the first argument list can separate declarators (`T a, &f();`)
            // or template arguments in the return type (`Pair<T, U> &f();`).
            // `<` and `<<` in expressions can inflate the depth. A template comma
            // still needs a later `>` before the first `(`, unlike `Slot<1 << 2> a, &f();`.
            if !s.saw_paren && s.stack.is_empty() {
                if c == LT {
                    angle_depth += 1;
                } else if c == GT && angle_depth > 0 {
                    angle_depth -= 1;
                    pending_angle_comma = false;
                } else if c == COMMA {
                    if angle_depth == 0 {
                        saw_declarator_comma = true;
                    } else {
                        pending_angle_comma = true;
                    }
                }
            }
            if c == EQUALS && s.stack.is_empty() && !s.after_operator {
                let before = at_i(v, j as isize - 1);
                // `<=`, `>=`, `!=` and the compound assignments are no initializer's `=`.
                if before != LT && before != GT && before != BANG {
                    s.saw_assign = true;
                }
            }
            let t = s.top();
            self.frames[t].last = Value::None;
            s.token(3, j, j + 1);
            j += 1;
        }
        s.eligible = s.eligible && s.stack.is_empty();
        self.finish(&mut s, n)
    }
}

/// `splitObjcpp(source, exclude)`: `None` when no part of the file is C++
/// (the first test, no item named), or when a block keyword turns up inside
/// a body (`failed`). An item that starts at an offset in `exclude` stays
/// with the Objective-C grammar whatever it holds.
pub fn split_objcpp<T: Unit>(v: &[T], exclude: Option<&HashSet<usize>>) -> Option<Parts<T>> {
    let cpp_file = match split_hint(v) {
        SplitHint::None => return None,
        SplitHint::References => false,
        SplitHint::General => true,
    };
    let n = v.len();
    let mut sp = Split {
        cpp_file,
        v,
        n,
        exclude,
        items: Vec::new(),
        edits: Vec::new(),
        spans: Vec::new(),
        groups: Vec::new(),
        groups_of_item: 0,
        wrappers: Vec::new(),
        wrappers_true: 0,
        item_count: 0,
        named: 0,
        failed: false,
        frames: Vec::new(),
    };
    let mut i = usize::from(at(v, 0) == 0xFEFF);
    let mut first = true;
    loop {
        // A comment that ends the line of the item before it is that item's.
        let mut same_line = !first;
        first = false;
        loop {
            let c = at(v, i);
            if c == NEWLINE {
                same_line = false;
            } else if same_line && c == SLASH && at(v, i + 1) == SLASH {
                i = line_comment_end(v, i + 2);
                continue;
            } else if !is_blank(c) {
                break;
            }
            i += 1;
        }
        if i >= n {
            break;
        }
        let end = sp.scan_item(i, !same_line);
        if sp.failed {
            return None;
        }
        i = if end > i { end } else { i + 1 };
    }
    if sp.named == 0 {
        return None;
    }

    // Only the outermost of nested expressions is rewritten; they nest or lie apart.
    let mut spans = std::mem::take(&mut sp.spans);
    spans.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    let mut outer: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for span in spans {
        if outer.last().is_none_or(|o| span.0 >= o.1) {
            outer.push(span);
        }
    }
    let spans = outer;
    // A stable sort by position, as `Array.prototype.sort` is.
    let mut edits = std::mem::take(&mut sp.edits);
    edits.sort_by_key(|e| e.0);
    let items = std::mem::take(&mut sp.items);

    let mut cpp: Vec<T> = Vec::with_capacity(n);
    let (mut at_, mut edit, mut span) = (0usize, 0usize, 0usize);
    // `slice(a, b)` is empty when `a >= b`.
    let slice = |a: usize, b: usize| -> &[T] {
        let b = b.min(n);
        if a >= b {
            &v[..0]
        } else {
            &v[a..b]
        }
    };
    for item in &items {
        push_spaces(&mut cpp, slice(at_, item.start));
        // The item's text for the C++ grammar: spans whole, edits in place.
        let mut from = item.start;
        while edit < edits.len() && edits[edit].0 < item.start {
            edit += 1;
        }
        while span < spans.len() && spans[span].0 < item.start {
            span += 1;
        }
        loop {
            let next_edit = (edit < edits.len() && edits[edit].0 < item.end).then_some(edit);
            let next_span = (span < spans.len() && spans[span].0 < item.end).then(|| spans[span]);
            if let Some(ns) = next_span.filter(|ns| next_edit.is_none_or(|e| ns.0 <= edits[e].0)) {
                if ns.0 >= from {
                    cpp.extend_from_slice(slice(from, ns.0));
                    placeholder(&mut cpp, slice(ns.0, ns.1));
                    from = ns.1;
                }
                span += 1;
            } else if let Some(e) = next_edit {
                let (pos, rep) = (&edits[e].0, &edits[e].1);
                if *pos >= from {
                    cpp.extend_from_slice(slice(from, *pos));
                    cpp.extend(rep.iter().map(|&b| T::of(b)));
                    from = pos + rep.len();
                }
                edit += 1;
            } else {
                break;
            }
        }
        cpp.extend_from_slice(slice(from, item.end));
        at_ = item.end;
    }
    push_spaces(&mut cpp, slice(at_, n));

    // Each expression is a statement of its own for the Objective-C grammar:
    // a `;` goes in the first blanked place after it.
    let sends = if spans.is_empty() {
        None
    } else {
        let mut out: Vec<T> = Vec::with_capacity(n);
        let mut at_ = 0usize;
        for (k, &(from, to)) in spans.iter().enumerate() {
            push_spaces(&mut out, slice(at_, from));
            out.extend_from_slice(slice(from, to));
            at_ = to;
            let limit = spans.get(k + 1).map_or(n, |s| s.0);
            let mut semi = to;
            while semi < limit && matches!(at(v, semi), NEWLINE | CR) {
                semi += 1;
            }
            if semi < limit {
                out.extend_from_slice(slice(to, semi));
                out.push(T::of(b';'));
                at_ = semi + 1;
            }
        }
        push_spaces(&mut out, slice(at_, n));
        Some(out)
    };
    Some(Parts { cpp, sends, items, spans })
}

/// `withoutObjcppItems(source, items)`: the file for the Objective-C
/// grammar, each item (in order) blanked with a `;` where it started.
pub fn without_objcpp_items<T: Unit>(v: &[T], items: &[Item]) -> Vec<T> {
    let n = v.len();
    let slice = |a: usize, b: usize| -> &[T] {
        let b = b.min(n);
        if a >= b {
            &v[..0]
        } else {
            &v[a..b]
        }
    };
    let mut out: Vec<T> = Vec::with_capacity(n);
    let mut at_ = 0usize;
    for item in items {
        out.extend_from_slice(slice(at_, item.start));
        out.push(T::of(b';'));
        push_spaces(&mut out, slice(item.start + 1, item.end));
        at_ = item.end;
    }
    out.extend_from_slice(slice(at_, n));
    out
}

/// The text of `units` (a Rust string), or the `defer:` of
/// [`super::ILL_FORMED`] for units that are not well-formed UTF-16.
pub fn text_of<T: Unit>(units: &[T]) -> Result<String, String> {
    let u: Vec<u16> = units.iter().map(|c| c.u()).collect();
    super::units_to_string(&u)
}

/// The names of the functions `debug_step` answers.
pub const STEPS: &[&str] = &[
    "split_objcpp",
    "without_objcpp_items",
    "placeholder",
    "directive_end",
    "directive_name",
    "group_end",
    "may_split",
    "may_split_bytes",
    "operator_name",
    "split_objcpp_bytes",
    "check_cpp_pass",
    "line_of",
    "split_objcpp_time",
];

fn json_units<T: Unit>(units: &[T]) -> Result<String, String> {
    let mut out = String::new();
    crate::doc::values::push_json_str(&mut out, &text_of(units)?);
    Ok(out)
}

/// The parts as JSON, keyed as the reference's object (`bodyEnd` -1 for none).
pub fn parts_json<T: Unit>(parts: &Option<Parts<T>>) -> Result<String, String> {
    let Some(p) = parts else { return Ok("null".to_string()) };
    let mut out = String::from("{\"cpp\":");
    out.push_str(&json_units(&p.cpp)?);
    out.push_str(",\"sends\":");
    match &p.sends {
        Some(s) => out.push_str(&json_units(s)?),
        None => out.push_str("null"),
    }
    out.push_str(",\"items\":[");
    for (k, it) in p.items.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        let body_end = it.body_end.map_or(-1, |b| b as i64);
        out.push_str(&format!("{{\"start\":{},\"end\":{},\"bodyEnd\":{},\"bare\":{},\"referencePrototype\":{}}}", it.start, it.end, body_end, it.bare, it.reference_prototype));
    }
    out.push_str("],\"spans\":[");
    for (k, (a, b)) in p.spans.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        out.push_str(&format!("[{a},{b}]"));
    }
    out.push_str("]}");
    Ok(out)
}

/// Whole numbers from `arg` (separated by anything else).
fn numbers(arg: &str) -> Vec<usize> {
    arg.split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty()).filter_map(|s| s.parse().ok()).collect()
}

/// One function alone, on `text`'s UTF-16 units, as JSON. `arg`:
/// `split_objcpp` the excluded offsets (any separator); `without_objcpp_items`
/// the items as `start end` pairs; `directive_end` / `directive_name` the
/// `#`'s position; `group_end` `i open close` (char codes); `operator_name`
/// the position after `operator`. `_bytes`: on the bytes of an all-ASCII text.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let v: Vec<u16> = text.encode_utf16().collect();
    let pos = || numbers(arg).first().copied().ok_or_else(|| format!("{name}: no position in {arg:?}"));
    let exclude = || -> HashSet<usize> { numbers(arg).into_iter().collect() };
    match name {
        "split_objcpp" => {
            let ex = exclude();
            parts_json(&split_objcpp(&v, (!arg.trim().is_empty()).then_some(&ex)))
        }
        "split_objcpp_bytes" => {
            if !text.is_ascii() {
                return Err("a _bytes step reads an all-ASCII text only".to_string());
            }
            let ex = exclude();
            parts_json(&split_objcpp(text.as_bytes(), (!arg.trim().is_empty()).then_some(&ex)))
        }
        "without_objcpp_items" => {
            let nums = numbers(arg);
            let items: Vec<Item> = nums.chunks(2).filter(|c| c.len() == 2).map(|c| Item { start: c[0], end: c[1], body_end: None, bare: false, reference_prototype: false }).collect();
            json_units(&without_objcpp_items(&v, &items))
        }
        "placeholder" => {
            let mut out = Vec::new();
            placeholder(&mut out, &v);
            json_units(&out)
        }
        "directive_end" => Ok(directive_end(&v, pos()?).to_string()),
        "directive_name" => {
            let (a, b) = directive_name(&v, pos()?);
            json_units(&v[a..b])
        }
        "group_end" => {
            let nums = numbers(arg);
            if nums.len() < 3 {
                return Err(format!("group_end: `i open close`, not {arg:?}"));
            }
            Ok(group_end(&v, nums[0], nums[1] as u32, nums[2] as u32).map_or("-1".to_string(), |e| e.to_string()))
        }
        "may_split" => Ok(may_split(&v).to_string()),
        "may_split_bytes" => Ok(may_split(text.as_bytes()).to_string()),
        "operator_name" => Ok(operator_name(&v, pos()?).to_string()),
        // The milliseconds of the split as the document makes it (its first
        // test on the bytes, a text all ASCII read as its bytes, any other
        // converted to units first), the least of `arg` runs: its speed alone.
        "split_objcpp_time" => {
            let repeat = numbers(arg).first().copied().unwrap_or(1).max(1);
            let mut best = f64::INFINITY;
            for _ in 0..repeat {
                let t0 = std::time::Instant::now();
                // The texts as the document hands them to its reads (Rust strings) included.
                let texts = |p: Option<Parts<_>>| p.map(|p: Parts<_>| (text_of(&p.cpp).map(|t| t.len()), p.sends.map(|s| text_of(&s).map(|t| t.len()))));
                let parts = if !may_split(text.as_bytes()) {
                    None
                } else if text.is_ascii() {
                    texts(split_objcpp(text.as_bytes(), None))
                } else {
                    let units = super::units_of(text);
                    split_objcpp(&units, None).map(|p| (text_of(&p.cpp).map(|t| t.len()), p.sends.map(|s| text_of(&s).map(|t| t.len()))))
                };
                std::hint::black_box(parts);
                best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            }
            Ok(best.to_string())
        }
        // `extractObjcpp`'s own (objcpp-extractor.ts), in the document layer.
        "check_cpp_pass" => crate::doc::objcpp::debug_check_cpp_pass(text, arg),
        "line_of" => crate::doc::objcpp::debug_line_of(text, arg),
        other => Err(format!("no Objective-C++ step {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn split(s: &str) -> Option<Parts<u16>> {
        split_objcpp(&u(s), None)
    }

    fn txt(v: &[u16]) -> String {
        String::from_utf16(v).unwrap()
    }

    /// The first test: every word of the list whole, `_cast` at a run's end
    /// with a unit before it, `::`, a `{` after `\w` or `>`; nothing else.
    #[test]
    fn the_first_test() {
        for (t, want) in [
            ("a::b", true),
            ("a :b", false),
            ("x{", true),
            ("x {", false),
            ("T<int>{", true),
            ("namespace", true),
            ("namespaces", false),
            ("_namespace", false),
            ("1new", false),
            ("new1", false),
            ("é new", true),
            ("newé", true),
            ("static_cast", true),
            ("x_cast", true),
            ("_cast", false),
            ("a_cast_cast", true),
            ("a_castb", false),
            ("9_cast", true),
            ("this", true),
            ("self", false),
            ("", false),
            ("{", false),
            ("é{", false),
        ] {
            assert_eq!(may_split(&u(t)), want, "{t:?}");
            assert_eq!(may_split(t.as_bytes()), want, "{t:?} bytes");
        }
    }

    /// `OPERATOR_NAME` on the shapes of each alternative and their edges.
    #[test]
    fn the_operator_name() {
        for (t, want) in [
            ("<<(", true),
            ("<< (", true),
            (" == (", true),
            ("->(", true),
            ("+=x(", false),
            ("()(", true),
            ("( ) (", true),
            ("()", false),
            ("[](", true),
            ("[ ](", true),
            ("\"\"_km(", true),
            ("\"\" _km (", true),
            ("\"\"(", false),
            (" bool(", true),
            ("bool(", true),
            ("std::string&(", true),
            ("T*(", true),
            ("(", false),
            ("   (", true),
            ("\u{A0}(", true),
            ("\u{85}(", false),
            ("new[](", false),
            (";(", false),
            ("", false),
        ] {
            let text = format!("operator{t}");
            assert_eq!(operator_name(&u(&text), 8), want, "{text:?}");
        }
        // The slice is 64 units: a `(` past it is not seen.
        assert!(!operator_name(&u(&format!("operator{}(", " ".repeat(64))), 8));
        assert!(operator_name(&u(&format!("operator{}(", " ".repeat(63))), 8));
    }

    #[test]
    fn a_file_with_no_cpp_is_none() {
        assert!(split("@interface A\n- (void)m;\n@end\n").is_none());
        assert!(split("").is_none());
        // `using` alone names nothing.
        assert!(split("using namespace std;\n").is_none());
    }

    #[test]
    fn a_class_in_a_namespace() {
        let text = "namespace n {\nclass C { int x; };\n}\n@interface A\n@end\n";
        let p = split(text).unwrap();
        let items: Vec<_> = p.items.iter().map(|i| (i.start, i.end, i.body_end, i.bare)).collect();
        assert_eq!(items, vec![(0, 13, None, true), (14, 33, None, false), (34, 35, None, true)]);
        assert_eq!(txt(&p.cpp), "namespace n {\nclass C { int x; };\n}\n            \n    \n");
        assert!(p.sends.is_none());
    }

    #[test]
    fn a_send_in_a_function() {
        let text = "void f(int x) { auto y = [obj run:x]; }\n";
        let p = split(text).unwrap();
        assert_eq!(p.spans, vec![(25, 36)]);
        assert_eq!(txt(&p.cpp), "void f(int x) { auto y = (0        ); }\n");
        assert_eq!(txt(p.sends.as_ref().unwrap()), "                         [obj run:x];  \n");
        assert_eq!(p.items[0].body_end, Some(39));
    }

    #[test]
    fn placeholder_keeps_line_breaks() {
        let mut out = Vec::new();
        placeholder(&mut out, &u("[a\n b]"));
        assert_eq!(txt(&out), "(0\n  )");
        out.clear();
        placeholder(&mut out, &u("[\n\r]"));
        assert_eq!(txt(&out), "(\n\r)");
        out.clear();
        placeholder(&mut out, &u("x"));
        assert_eq!(txt(&out), "()");
    }

    #[test]
    fn group_end_and_directives() {
        let v = u("(a (b) \")\" /*)*/ c)");
        assert_eq!(group_end(&v, 0, LPAREN, RPAREN), Some(v.len()));
        assert_eq!(group_end(&u("(a; b)"), 0, LPAREN, RPAREN), None);
        assert_eq!(group_end(&u("(a /* b"), 0, LPAREN, RPAREN), None);
        assert_eq!(group_end(&u("(a"), 0, LPAREN, RPAREN), None);
        let d = u("#if A \\\n B // c\nint x;");
        assert_eq!(directive_end(&d, 0), 15);
        assert_eq!(directive_name(&d, 0), (1, 3));
        assert_eq!(directive_name(&u("# \t endif"), 0), (4, 9));
        assert_eq!(directive_name(&u("#\nif"), 0), (1, 1));
        assert_eq!(directive_end(&u("#define A \"x\ny\"\n"), 0), 12);
    }

    /// The scanners at the text's ends: `charCodeAt` past the end is NaN.
    #[test]
    fn reads_at_the_ends() {
        assert_eq!(quoted_end(&u("\"ab\\"), 0), 4);
        assert_eq!(quoted_end(&u("'a\\\r\n'"), 0), 6);
        assert_eq!(line_comment_end(&u("// a\\\n b\n c"), 2), 8);
        assert_eq!(line_comment_end(&u("// a\\\r\n b"), 2), 9);
        assert_eq!(skip_blank(&u("  /* x"), 0), 6);
        assert_eq!(word_end(&u("é1"), 0), Some(2));
        assert_eq!(word_end(&u("1a"), 0), None);
        assert!(!is_word_start(END) && !is_blank(END) && !is_digit(END));
    }

    /// Bytes and units read an all-ASCII text alike.
    #[test]
    fn bytes_are_units() {
        for text in [
            "namespace n {\nclass C { void f() { [self m:@[a, b]]; } };\n}\n",
            "#if X\nint f() { return [a b]; }\n#else\nint f() { return 0; }\n#endif\n",
            "template <typename T> T g(T x) { return x; }\nstatic auto h = ^(int x) { return x; };\n",
        ] {
            let a = parts_json(&split_objcpp(text.as_bytes(), None)).unwrap();
            let b = parts_json(&split_objcpp(&u(text), None)).unwrap();
            assert_eq!(a, b, "{text:?}");
        }
    }

    /// No output holds half of a surrogate pair: a pair is kept whole in an
    /// item's text, blanked whole by `spaces`, and the `;` of an item or of a
    /// send stands over a unit whose mate is then blanked.
    #[test]
    fn no_output_holds_half_a_pair() {
        let pair = "\u{1F600}";
        for shape in [
            "😀 x = 1;\nint 😀f() { return [😀a 😀b:@\"😀\"]; }\n😀",
            "namespace 😀 {\nclass 😀C { int 😀x; };\n}\n",
            "void f() { [a b]😀; }\n😀",
            "void f() { [a b]\n😀 }\nint g();",
        ] {
            for text in [shape.to_string(), format!("{pair}{shape}{pair}")] {
                let v = u(&text);
                if let Some(p) = split_objcpp(&v, None) {
                    assert!(text_of(&p.cpp).is_ok(), "{text:?}");
                    if let Some(s) = &p.sends {
                        assert!(text_of(s).is_ok(), "{text:?}");
                    }
                    assert!(text_of(&without_objcpp_items(&v, &p.items)).is_ok(), "{text:?}");
                }
            }
        }
    }
}
