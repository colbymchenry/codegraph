//! `rust-scopes.ts` (src/resolution/rust-scopes.ts): a Rust file's text read into its scopes and
//! bindings, for the name matcher's Rust rules (docs/design/kernel-resolution.md, "Rust scopes").
//!
//! Ported statement for statement: `blankRustCode`, `readRustScopes`, `rustInnerBlockAt`,
//! `rustImplAt`, `splitRustTopLevel`, `rustBoundsOf`, `rustBindingAt`, `rustBindsNameAt`,
//! `rustFnAt`, with everything they reach: `isIdentChar`, `pairBrackets`, `skipSpace`,
//! `identAt`, `angleClose`, `walkTop`, `splitTop`, `topColon`, `wordAt`, `PATTERN_WORDS`,
//! `isBindingName`, `readPath`, `walkPattern`, `blockAt`, `opensClosure`, `expressionEnd`,
//! `chainStart`, `closureCallee` and `readRustBindings`. Nothing is routed: a later port (Rust's
//! name matching) calls these functions from Rust.
//!
//! **Text.** The source arrives as UTF-16 code units and every offset and length is a unit, as
//! the reference counts them; a lone surrogate is a unit like any other. The strings of an answer
//! are pieces of the blanked text ([`RustStr`]): `generics`, `where`, a type, a `let`'s value
//! and a scrutinee are slices of it (trimmed where the reference trims), a closure's receiver is
//! a slice read with its white space collapsed (`replace(/\s+/g, ' ').trim()`), read when it is
//! asked for ([`RustScopes::text`]). So an answer holds no copy of the text, a lone surrogate
//! needs no deferral, and a piece the reference shares between bindings (a `for`'s scrutinee) is
//! not copied once per binding. A name, a pattern's path and field, and a method are ASCII by
//! their patterns, and are `String`s.
//!
//! **Patterns.** Every regular expression of the module is written out by hand beside its
//! JavaScript source (each one's comment says why it is the specification's reading); none goes
//! through the regex layer: each runs once per unit, per keyword or per binding, where the layer
//! would cost more than the test, and none needs more than a few comparisons. None is built at
//! run time. They read no Unicode data: `\s` and `trim()` are JavaScript's fixed set of white
//! space (`jstext::is_space`, held equal in every Unicode version the kernel holds), `\w`, `\b`
//! and `[A-Za-z_]` are ASCII without the `u` flag, and `isIdentChar` counts every unit above 127.
//! So nothing here depends on the Unicode or the V8 version, and nothing answers "not exact" for
//! either.
//!
//! **Not exact.** One thing: `walkPattern` recurses once per nested tuple, slice, tuple-struct
//! or struct pattern, and the reference meets V8's stack limit (a `RangeError` out of
//! `rustBindingAt`) on a pattern nested deep enough. The port reads a file's bindings only while
//! no pattern is nested deeper than [`MAX_PATTERN_DEPTH`] (far below the depth at which the
//! reference throws: see the constant); past it `rust_binding_at` and `rust_binds_name_at`
//! answer `None` (not exact) and the caller defers to the reference. Every other function always
//! answers.
//!
//! **Where the reference reads more than the text.** Each of these gives the reference's answer
//! and is linear in the port; the reference is not changed (the growth table of the design page
//! measures it):
//! - the walks that run to the end of the text when nothing stops them (`angleClose`; the body
//!   and `where` search of a function and of an `impl` or `trait`; every `walkTop` to the end in
//!   `readRustBindings`; `expressionEnd`): each scans as the reference does until its scans have
//!   read twice the text, then answers from a table of the first stop from every position, built
//!   by one backward pass ([`Walker`]; the walk that counts `<` and `>` reads the depth through
//!   the first later point where it falls back, see [`build_angle_walk`]);
//! - the backward bracket matches (`chainStart`'s `)` and `]`, `closureCallee`'s turbofish) and
//!   `angleClose`: the same, with a table from one pass of a stack ([`Matcher`], [`AngleClose`]);
//! - `chainStart`, kept per position it steps through (a chain of calls with a closure each is
//!   read back once, not once per closure); `closureCallee`'s receiver and method kept per
//!   argument list, its count of the commas before a closure carried on from the last closure of
//!   the same list, and its search for the bracket a closure stands in (up to 4,000 units back)
//!   made by one forward pass of a stack as the closures come ([`Enclosing`]);
//! - `indexOf('{')` after a closure's `->`, carried on from where it last looked ([`NextOf`]);
//! - the trims of slices that share an end (overlapping `let`s), kept by position;
//! - the walk at the top of a pattern, which goes on from each place the same way whatever it
//!   started from: the walks that end at one offset are recorded together, so a run of `let`s,
//!   `for`s or conditions whose patterns end at one `=` or `in` is walked once
//!   ([`PatternWalks`]); a `match` body's arms are read once for a run of `match`es before it;
//! - `rustFnAt`, `rustImplAt` and `rustBindingAt` look at every function, block or binding of
//!   the name; the port answers an integer offset from an index built once (the answer is a step
//!   function of the offset), and `rustBindsNameAt` from a set.
//!
//! Where the answer itself grows faster than the text, the port does too: a run of `let`s with
//! no `=` between them (`let let let … x = 1`) binds every later `let` once per earlier one, and a
//! run of `match`es before one body binds its arms' names once per `match`. One bound is kept as
//! the reference has it: a closure's parameter list is looked for up to 2,000 units on from each
//! `|` that may open one (linear, with that constant: `=|<` repeated reads 2,000 units a `|`).
//!
//! **Quirks kept** (each is the reference's; none is fixed here):
//! - `blankRustCode`: a `"` closes a string only unescaped (a `\` skips the next unit, a `\n`
//!   too); a raw string's opener is `r` (after `b` or `c` too) with no identifier unit before
//!   it, its closer is the first `"` followed by as many `#` as it opened with, and an unclosed
//!   one blanks to the end; `'\…'` is a character only when its closing `'` is within 12 units;
//!   `'x'` needs any unit but `\n` between the quotes, a lead surrogate and its unit before the
//!   closer; anything else after `'` is a lifetime or a label; block comments nest. A `'` or `"`
//!   inside a comment starts nothing, and a `/` inside a string starts nothing.
//! - Keywords are found with ASCII `\b` (`éfn` is a `fn`), but `wordAt` and `isIdentChar` take
//!   every unit above 127 as an identifier's (U+00A0 and U+2028 among them), so `wordAt` and
//!   `\b` disagree beside them.
//! - `angleClose` stops at `;`, `{` or `}`; `->` and `=>` close nothing, in every `<…>` reading
//!   but `closureCallee`'s turbofish, which counts every `>`.
//! - `walkTop`'s depth of `<` never goes below zero (a `>` at depth 0 is passed), and a bracket
//!   group that is not closed before the walk's end ends the walk there.
//! - A `fn` is a function with a body when the first `{` past its parameters (outside `(…)` and
//!   `[…]`) comes before any `;` or `}`; its `where` is the first whole word `where` on the way.
//!   `fn` before a non-name, and a name followed by anything but `(` or `<…>(`, is skipped.
//! - `impl` counts as an item after `{`, `}`, `;`, `]`, the start of the text, or `unsafe` /
//!   `default` read with `\b` in the 8 units ending there; `trait` always does, when a name
//!   follows. An `impl`'s generics are read with no white space skipped after them.
//! - The window looks: `opensClosure` reads the last word in the 9 units ending before the `|`
//!   (`9move` reads `move`); a `let` is a condition's when `if`, `while` (with `\b` measured from
//!   the window's start) or `&&` ends the 16 units before it; `else` ends a `let`'s value unless
//!   a `}` ends the 64 units before it.
//! - A name a pattern binds is any `[a-z_][A-Za-z0-9_]*` that is not `ref`, `mut`, `box`,
//!   `true`, `false`, `self`, `Self`, `crate`, `super` or `_`: keywords such as `let`, `in` and
//!   `if` inside a pattern's span are bound.
//! - A destructuring `let` passes its value as the bindings' `scrutinee`; a `let` whose pattern
//!   is a name keeps its value as `init` only when it writes no type.
//! - A closure's parameter list ends at the first `|` at `<` depth 0 or below within 2,000 units,
//!   jumping over bracket groups; its callee is read within the 4,000 units before it; its
//!   receiver's chain steps over white space and `?`, matching `)` and `]` by their own kind
//!   alone.
//! - `rustBoundsOf` reads `T::A: B` in a `where` as `T` bounded by `:A: B`, and drops a `for<…>`
//!   prefix only before the first `>`.
//!
//! **Order.** The bindings are read in the reference's order (parameters by function, closures,
//! `let`, `for`, `match`), each name's list in the order its bindings were made, the names in the
//! order of their first binding (a `Map`); `close` in the order the closers come (the order
//! `pairBrackets` sets them). Nothing sorts with a comparator that ties, formats a number other
//! than an integer, or calls `split`, `indexOf` or `slice` with anything but an integer in range
//! (each written out where the reference calls it).

use crate::jstext::{is_boundary, is_space, is_word};
use std::borrow::Cow;
use std::cell::{Cell, OnceCell};
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::rc::Rc;

const NONE: u32 = u32::MAX;

/// The deepest nesting of patterns the port reads (a tuple in a tuple in a slice …); a file with
/// a deeper one has its bindings answered "not exact". The reference recurses once per level
/// (`walkPattern`) and throws `RangeError` past V8's stack. Measured on Node 22.22.0 (V8 12.4) on
/// macOS, the call made from the top of the main thread's stack: it throws from 1,785 levels of
/// tuples, 1,784 of slices, 1,954 of tuple-struct patterns; with the stack cut to 200 KB
/// (`--stack-size=200`), from 391. A resolver's call sits deeper in its stack than a probe's, so
/// the limit is held well below the first figure. No real pattern nests a tenth as deep.
pub const MAX_PATTERN_DEPTH: usize = 256;

// ---------------------------------------------------------------------------
// The shapes

/// A piece of text of an answer, read from the scopes' blanked text (`RustScopes::code`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RustStr {
    /// `code.slice(start, end)`.
    Code(u32, u32),
    /// `code.slice(start, end).replace(/\s+/g, ' ').trim()`: a closure's receiver.
    Collapsed(u32, u32),
}

/// Where a name sits in a tuple-struct, variant or struct pattern (`RustPatternSite`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustPatternSite {
    /// The pattern's path as written (`Commands::Build`); '' for a tuple's own `(a, b)`.
    pub path: String,
    /// The name's position among a tuple pattern's fields.
    pub index: Option<u32>,
    /// The field a struct pattern binds the name from.
    pub field: Option<String>,
}

/// The method call a closure is handed to (`RustClosureCallee`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustClosureCallee {
    pub receiver: RustStr,
    pub method: String,
    pub arg: u32,
}

/// `RustBinding['kind']`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BindingKind {
    Param,
    Closure,
    Let,
    Cond,
    For,
    Arm,
}

impl BindingKind {
    pub fn name(self) -> &'static str {
        match self {
            BindingKind::Param => "param",
            BindingKind::Closure => "closure",
            BindingKind::Let => "let",
            BindingKind::Cond => "cond",
            BindingKind::For => "for",
            BindingKind::Arm => "arm",
        }
    }
}

/// A local binding (`RustBinding`). An absent field is the reference's `undefined` (the
/// reference's object may still hold the key: `bindPattern`'s bindings hold `site`, `scrutinee`
/// and `callee` keys, the simple ones `type` and `callee` or `init`; JSON leaves undefined out,
/// and nothing the name matcher does tells them apart).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustBinding {
    pub at: u32,
    pub kind: BindingKind,
    pub from: u32,
    pub to: u32,
    pub ty: Option<RustStr>,
    pub init: Option<RustStr>,
    /// Shared at least by every name of the same sub-pattern, as the reference's one object is
    /// (and by every walk that reads a recorded pattern walk: which share one is no part of the
    /// answer).
    pub site: Option<Rc<RustPatternSite>>,
    pub scrutinee: Option<RustStr>,
    /// Shared by every binding of the same closure, as the reference's one object is.
    pub callee: Option<Rc<RustClosureCallee>>,
}

/// A function with a body (`RustFn`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustFn {
    pub at: u32,
    pub generics: RustStr,
    pub where_: RustStr,
    pub from: u32,
    pub to: u32,
    pub params_end: u32,
    pub body: u32,
}

/// `RustImplBlock['kind']`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImplKind {
    Impl,
    Trait,
}

/// An `impl` or `trait` block (`RustImplBlock`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustImplBlock {
    pub at: u32,
    pub kind: ImplKind,
    pub generics: RustStr,
    pub where_: RustStr,
    pub from: u32,
    pub to: u32,
}

/// `close`: each `(`, `[` and `{` → the bracket closing it, in the order the closers come.
pub struct Close {
    /// (opener, closer), in the reference's `Map` order.
    pub pairs: Vec<(u32, u32)>,
    /// The closer of each offset, `NONE` for no opener or one never closed.
    of: Vec<u32>,
}

impl Close {
    /// `close.get(at)`.
    #[inline]
    pub fn get(&self, at: usize) -> Option<usize> {
        match self.of.get(at) {
            Some(&c) if c != NONE => Some(c as usize),
            _ => None,
        }
    }
}

/// A file's bindings: the names in the order of their first binding, each with its list.
pub struct Bindings {
    pub names: Vec<(String, Vec<RustBinding>)>,
    by_name: HashMap<String, usize>,
    /// Per name: where its answer changes (`rustBindingAt` at an integer offset).
    steps: Vec<Steps>,
    /// Per name: the offsets a binding of it is at (`rustBindsNameAt`).
    ats: Vec<HashSet<u32>>,
    /// Per name: how many of its bindings share each (from, to, kind) (`ambiguous`).
    shared: Vec<HashMap<(u32, u32, BindingKind), u32>>,
}

impl Bindings {
    /// `bindings.get(name)`.
    pub fn get(&self, name: &str) -> Option<&[RustBinding]> {
        self.by_name.get(name).map(|&k| self.names[k].1.as_slice())
    }
}

/// A file read by `readRustScopes` (`RustScopes`).
pub struct RustScopes {
    /// The source with its comments and the contents of its strings and characters blanked.
    pub code: Vec<u16>,
    pub line_starts: Vec<u32>,
    pub fns: Vec<RustFn>,
    pub impls: Vec<RustImplBlock>,
    pub close: Close,
    /// Offsets of every `{` and `}`, with the innermost block open after each (`-1`: none).
    pub events: Vec<u32>,
    pub open_after: Vec<i64>,
    /// The bindings, read on the first lookup; `None` inside: not exact (a pattern nested past
    /// `MAX_PATTERN_DEPTH`).
    bindings: OnceCell<Option<Bindings>>,
    fn_steps: OnceCell<Steps>,
    impl_steps: OnceCell<Steps>,
}

impl RustScopes {
    /// The units a piece of an answer stands for.
    pub fn text(&self, s: &RustStr) -> Cow<'_, [u16]> {
        match *s {
            RustStr::Code(a, b) => Cow::Borrowed(&self.code[a as usize..b as usize]),
            RustStr::Collapsed(a, b) => Cow::Owned(collapse(&self.code[a as usize..b as usize])),
        }
    }

    /// `scopes.bindings` once a lookup has read them: `None` before; `Some(None)` not exact.
    pub fn bindings_read(&self) -> Option<Option<&Bindings>> {
        self.bindings.get().map(Option::as_ref)
    }

    /// The bindings, read now if no lookup has yet (`scopes.bindings ??= readRustBindings(scopes)`).
    pub fn bindings(&self) -> Option<&Bindings> {
        self.bindings.get_or_init(|| read_rust_bindings(self)).as_ref()
    }
}

/// `text.replace(/\s+/g, ' ').trim()`.
fn collapse(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if is_space(t[i]) {
            while i < t.len() && is_space(t[i]) {
                i += 1;
            }
            out.push(0x20);
        } else {
            out.push(t[i]);
            i += 1;
        }
    }
    let (a, b) = crate::jsstring::trim(&out);
    out[a..b].to_vec()
}

// ---------------------------------------------------------------------------
// Units

const LPAREN: u16 = b'(' as u16;
const RPAREN: u16 = b')' as u16;
const LBRACK: u16 = b'[' as u16;
const RBRACK: u16 = b']' as u16;
const LBRACE: u16 = b'{' as u16;
const RBRACE: u16 = b'}' as u16;
const LT: u16 = b'<' as u16;
const GT: u16 = b'>' as u16;
const COLON: u16 = b':' as u16;
const SEMI: u16 = b';' as u16;
const COMMA: u16 = b',' as u16;
const EQ: u16 = b'=' as u16;
const DOT: u16 = b'.' as u16;
const BAR: u16 = b'|' as u16;
const AMP: u16 = b'&' as u16;
const MINUS: u16 = b'-' as u16;
const QUOTE: u16 = b'"' as u16;
const APOS: u16 = b'\'' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const BSLASH: u16 = b'\\' as u16;
const HASH: u16 = b'#' as u16;
const NL: u16 = b'\n' as u16;
const SPACE: u16 = b' ' as u16;

/// `code[i]` (`undefined` past the end).
#[inline]
fn at(code: &[u16], i: usize) -> Option<u16> {
    code.get(i).copied()
}

/// `code[i - 1]` (`undefined` at 0).
#[inline]
fn before(code: &[u16], i: usize) -> Option<u16> {
    if i == 0 {
        None
    } else {
        code.get(i - 1).copied()
    }
}

#[inline]
fn is(code: &[u16], i: usize, u: u16) -> bool {
    at(code, i) == Some(u)
}

#[inline]
fn is_opener(u: u16) -> bool {
    u == LPAREN || u == LBRACK || u == LBRACE
}

/// `/[A-Za-z_]/.test(c)`.
#[inline]
fn ident_start(u: u16) -> bool {
    crate::jstext::is_ascii_letter(u) || u == b'_' as u16
}

/// `isIdentChar(c)`: `c !== undefined && (/[A-Za-z0-9_]/.test(c) || c.charCodeAt(0) > 127)`.
#[inline]
fn is_ident_char(u: Option<u16>) -> bool {
    matches!(u, Some(c) if is_word(c) || c > 127)
}

/// `code.startsWith(word, i)` for an ASCII word.
#[inline]
fn starts_with(code: &[u16], i: usize, word: &[u8]) -> bool {
    i <= code.len() && code.len() - i >= word.len() && word.iter().enumerate().all(|(k, &b)| code[i + k] == b as u16)
}

/// `skipSpace`: past spaces, `\n`, `\r`, `\t`, `\f` and `\v` only (`charCodeAt` past the end is
/// NaN, which stops it).
#[inline]
fn skip_space(code: &[u16], mut at: usize) -> usize {
    while let Some(&c) = code.get(at) {
        if matches!(c, 32 | 10 | 13 | 9 | 12 | 11) {
            at += 1;
        } else {
            break;
        }
    }
    at
}

/// `identAt`: `/[A-Za-z_]\w*/y` at `at`; the identifier's end. A sticky match is at `at` or not
/// at all, and the greedy `\w*` takes the whole run (nothing after it is asked).
#[inline]
fn ident_at(code: &[u16], at: usize) -> Option<usize> {
    match code.get(at) {
        Some(&c) if ident_start(c) => {
            let mut e = at + 1;
            while e < code.len() && is_word(code[e]) {
                e += 1;
            }
            Some(e)
        }
        _ => None,
    }
}

/// `wordAt(code, i, word)`.
#[inline]
fn word_at(code: &[u16], i: usize, word: &[u8]) -> bool {
    starts_with(code, i, word) && !is_ident_char(before(code, i)) && !is_ident_char(at(code, i + word.len()))
}

/// The offsets of `code.matchAll(/\b<word>\b/g)` for an ASCII word of word units (no word can
/// overlap itself and still have a boundary on both sides, so every occurrence is a match).
fn keyword_offsets(code: &[u16], word: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    let first = word[0] as u16;
    let mut i = 0;
    while i + word.len() <= code.len() {
        if code[i] == first && starts_with(code, i, word) && is_boundary(code, i) && is_boundary(code, i + word.len()) {
            out.push(i);
            i += word.len();
        } else {
            i += 1;
        }
    }
    out
}

/// `PATTERN_WORDS`.
const PATTERN_WORDS: [&[u8]; 10] = [b"ref", b"mut", b"box", b"true", b"false", b"self", b"Self", b"crate", b"super", b"_"];

/// `isBindingName(id)`: `/^[a-z_][A-Za-z0-9_]*$/.test(id) && !PATTERN_WORDS.has(id)`, on an
/// identifier `identAt` or one of the name patterns read (`[A-Za-z_]\w*`, so only the first unit
/// needs a look).
fn is_binding_name(id: &[u16]) -> bool {
    match id.first() {
        Some(&c) if (b'a' as u16..=b'z' as u16).contains(&c) || c == b'_' as u16 => {}
        _ => return false,
    }
    !PATTERN_WORDS.iter().any(|w| w.len() == id.len() && w.iter().zip(id).all(|(&a, &b)| a as u16 == b))
}

fn ascii(u: &[u16]) -> String {
    u.iter().map(|&c| c as u8 as char).collect()
}

/// The names patterns: `/^\s*(?:ref\s+)?(?:mut\s+)?([A-Za-z_]\w*)\s*$/` (`with_ref`) and
/// `/^\s*(?:mut\s+)?([A-Za-z_]\w*)\s*$/` on `code.slice(a, b)`: the name's span, if it matches.
///
/// The engine's order: `\s*` takes the whole leading run (a unit given back is white space,
/// which none of `ref`, `mut` or a name starts with); each optional group is tried taken, then
/// skipped; a taken group's `\s+` takes its whole run (the same reason); the name's `\w*` takes
/// its whole run (a unit given back is a word unit, which neither `\s` nor the end is); then
/// only white space may remain. The first of the (at most four) paths that reaches the end wins.
/// `lastIndexOf(name)` on the same slice is the name's start: the name ends the slice's
/// non-white text, so a later occurrence would end in the trailing white space.
fn simple_name(code: &[u16], a: usize, b: usize, with_ref: bool) -> Option<(usize, usize)> {
    if a >= b {
        return None;
    }
    let t = &code[a..b];
    let ws = |mut i: usize| {
        while i < t.len() && is_space(t[i]) {
            i += 1;
        }
        i
    };
    // `<word>\s+` at `i`: the position past the run.
    let group = |i: usize, w: &[u8]| -> Option<usize> {
        if starts_with(t, i, w) && t.get(i + w.len()).is_some_and(|&c| is_space(c)) {
            Some(ws(i + w.len()))
        } else {
            None
        }
    };
    // A name at `i` and only white space after it.
    let name = |i: usize| -> Option<(usize, usize)> {
        let e = ident_at(t, i)?;
        if ws(e) == t.len() {
            Some((i, e))
        } else {
            None
        }
    };
    let s = ws(0);
    let mut starts: Vec<usize> = Vec::with_capacity(4);
    let refs: Vec<usize> = if with_ref { group(s, b"ref").into_iter().chain(std::iter::once(s)).collect() } else { vec![s] };
    for r in refs {
        if let Some(m) = group(r, b"mut") {
            starts.push(m);
        }
        starts.push(r);
    }
    for st in starts {
        if let Some((x, y)) = name(st) {
            return Some((a + x, a + y));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// blankRustCode

/// `blankRustCode(src)`: comments and the contents of strings, raw strings and character
/// literals as spaces, every `\n` kept (`/[^\n]/g` → ' ' over each blanked range, and
/// `' '.repeat(…)` for a range with no `\n`, which is the same).
pub fn blank_rust_code(src: &[u16]) -> Vec<u16> {
    let n = src.len();
    let mut out = src.to_vec();
    let blank = |out: &mut Vec<u16>, from: usize, to: usize| {
        if to <= from {
            return;
        }
        for u in &mut out[from..to] {
            if *u != NL {
                *u = SPACE;
            }
        }
    };
    // `special = /[/"']/g`, exec'd from its lastIndex.
    let mut last_index = 0usize;
    loop {
        let Some(k) = src.get(last_index..).and_then(|r| r.iter().position(|&c| c == SLASH || c == QUOTE || c == APOS)) else { break };
        let i = last_index + k;
        last_index = i + 1;
        let c = src[i];
        let d = at(src, i + 1);
        if c == SLASH {
            if d == Some(SLASH) {
                let to = src[i..].iter().position(|&u| u == NL).map_or(n, |e| i + e);
                blank(&mut out, i, to);
                last_index = to;
            } else if d == Some(STAR) {
                let mut depth = 1;
                let mut j = i + 2;
                while j < n && depth > 0 {
                    if src[j] == SLASH && at(src, j + 1) == Some(STAR) {
                        depth += 1;
                        j += 2;
                    } else if src[j] == STAR && at(src, j + 1) == Some(SLASH) {
                        depth -= 1;
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                blank(&mut out, i, j);
                last_index = j;
            }
            continue;
        }
        if c == QUOTE {
            // A raw string: `r"…"`, `r#"…"#`, also after `b` or `c`, the `r` no end of a longer name.
            let mut k = i as isize - 1;
            while k >= 0 && src[k as usize] == HASH {
                k -= 1;
            }
            let mut p = k - 1;
            let unit = |x: isize| if x >= 0 { at(src, x as usize) } else { None };
            if unit(p) == Some(b'b' as u16) || unit(p) == Some(b'c' as u16) {
                p -= 1;
            }
            if unit(k) == Some(b'r' as u16) && (p < 0 || !is_ident_char(unit(p))) {
                let hashes = (i as isize - 1 - k) as usize;
                let end = find_raw_close(src, i + 1, hashes);
                let to = end.unwrap_or(n);
                blank(&mut out, i + 1, to);
                last_index = n.min(to + 1 + hashes);
                continue;
            }
            let mut j = i + 1;
            while j < n && src[j] != QUOTE {
                j += if src[j] == BSLASH { 2 } else { 1 };
            }
            blank(&mut out, i + 1, j.min(n));
            last_index = n.min(j + 1);
            continue;
        }
        // `'\n'`, `'\u{1F600}'`; `'x'`; a character outside the BMP; else a lifetime or a label.
        if d == Some(BSLASH) {
            // `src.indexOf("'", i + 3)` taken only when `end - i <= 12`: the first `'` from
            // i + 3 to i + 12, if there is one there.
            let end = (i + 3..(i + 13).min(n)).find(|&x| src[x] == APOS);
            if let Some(end) = end {
                blank(&mut out, i + 1, end);
                last_index = end + 1;
            }
        } else if at(src, i + 2) == Some(APOS) && d.is_some() && d != Some(NL) {
            blank(&mut out, i + 1, i + 2);
            last_index = i + 3;
        } else if matches!(d, Some(0xD800..=0xDBFF)) && at(src, i + 3) == Some(APOS) {
            blank(&mut out, i + 1, i + 3);
            last_index = i + 4;
        }
    }
    out
}

/// `src.indexOf('"' + '#'.repeat(hashes), from)`: each `"` is tried with the run of `#` after
/// it, counted to `hashes` at most (a run belongs to the one `"` before it, so the search reads
/// each unit a bounded number of times).
fn find_raw_close(src: &[u16], from: usize, hashes: usize) -> Option<usize> {
    let mut x = from;
    while x < src.len() {
        if src[x] == QUOTE {
            let mut h = 0;
            while h < hashes && at(src, x + 1 + h) == Some(HASH) {
                h += 1;
            }
            if h == hashes {
                return Some(x);
            }
            x += 1 + h;
        } else {
            x += 1;
        }
    }
    None
}

// ---------------------------------------------------------------------------
// The walks

/// How the walks that may read to the end answer: as the reference scans until the scans of a
/// walk have read twice the text, then from its table (`Auto`); always from the table; or never,
/// with every search, chain, count and trim also done as the reference does it, nothing kept
/// (`Never`). The last two are for tests and the proof, so each path is held to the reference on
/// every text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tables {
    Auto,
    Always,
    Never,
}

thread_local! {
    static TABLES: Cell<Tables> = const { Cell::new(Tables::Auto) };
}

/// Set how the walks answer on this thread (test support); answers the mode it replaced.
pub fn set_tables(t: Tables) -> Tables {
    TABLES.with(|c| c.replace(t))
}

fn tables_mode() -> Tables {
    TABLES.with(Cell::get)
}

/// What a walk's scans may read before it builds its table.
fn budget(n: usize) -> usize {
    2 * n + 1024
}

/// The text and its brackets, as the walks read them.
struct Cx<'a> {
    code: &'a [u16],
    close: &'a Close,
    n: usize,
}

/// `walkTop(code, from, to, close, angles, stop)`, as written; `steps` counts the units it reads.
fn walk_top(cx: &Cx, from: usize, to: usize, angles: bool, stop: &dyn Fn(usize) -> bool, steps: &mut usize) -> usize {
    let code = cx.code;
    let mut depth: i64 = 0;
    let mut i = from;
    while i < to {
        *steps += 1;
        let c = at(code, i);
        if depth == 0 && stop(i) {
            return i;
        }
        if matches!(c, Some(u) if is_opener(u)) {
            match cx.close.get(i) {
                Some(end) if end < to => {
                    i = end + 1;
                    continue;
                }
                _ => return to,
            }
        }
        if angles && c == Some(LT) {
            depth += 1;
        } else if angles && c == Some(GT) && before(code, i) != Some(MINUS) && before(code, i) != Some(EQ) && depth > 0 {
            depth -= 1;
        }
        i += 1;
    }
    to
}

type Stop = fn(&[u16], usize) -> bool;

/// A walk to the end of the text (`walkTop(code, from, n, close, angles, stop)` for one `stop`):
/// it scans as the reference does until its scans have read twice the text, then answers every
/// later start from its table, the first stop from each position.
struct Walker {
    stop: Stop,
    angles: bool,
    steps: usize,
    table: Option<Vec<u32>>,
}

impl Walker {
    fn new(stop: Stop, angles: bool) -> Walker {
        Walker { stop, angles, steps: 0, table: None }
    }

    fn find(&mut self, cx: &Cx, from: usize) -> usize {
        if from >= cx.n {
            return cx.n;
        }
        let mode = tables_mode();
        if self.table.is_none() && (mode == Tables::Always || (mode == Tables::Auto && self.steps > budget(cx.n))) {
            self.table = Some(if self.angles { build_angle_walk(cx, self.stop) } else { build_walk(cx, self.stop) });
        }
        if let Some(t) = &self.table {
            return t[from] as usize;
        }
        let stop = self.stop;
        let code = cx.code;
        walk_top(cx, from, cx.n, self.angles, &|i| stop(code, i), &mut self.steps)
    }
}

/// The first stop from every position, for a walk with no `<` depth: a stop is where it stops; an
/// opener closed goes on past its closer, one never closed ends the walk; anything else goes on
/// at the next unit.
fn build_walk(cx: &Cx, stop: Stop) -> Vec<u32> {
    let n = cx.n;
    let mut f = vec![n as u32; n + 1];
    for x in (0..n).rev() {
        f[x] = if stop(cx.code, x) {
            x as u32
        } else if is_opener(cx.code[x]) {
            match cx.close.get(x) {
                Some(e) => f[e + 1],
                None => n as u32,
            }
        } else {
            f[x + 1]
        };
    }
    f
}

/// The first stop from every position, for a walk that counts `<` and `>` (`angles`).
///
/// The walk's path from a position is fixed (`next`: the next unit, past a closed group's closer,
/// or the end at an unclosed opener) and its depth is the count of `<` less the counted `>` along
/// it, never below zero. A stop counts only at depth 0. So at depth 0 the walk at a `<` goes on
/// at the first later point of its path where the depth is 0 again, and anywhere else as
/// `build_walk`. That point is found through `rec[y]`: the first point after `y` on its path
/// where the count (`Φ`) falls below its value at `y` (`Φ(next(y)) = Φ(y) + delta(y)`, a step of
/// at most one, so the first point below is exactly one below): a `>` (`delta` -1) gives the next
/// point; a unit of no count gives the next point's own `rec`; a `<` gives `rec` of the next
/// point's `rec`. The depth after a `<` at `x` is 0 again at `rec[x + 1]`. A path that reaches
/// the end or an unclosed opener first has none, and the walk then ends at the text's end.
fn build_angle_walk(cx: &Cx, stop: Stop) -> Vec<u32> {
    let n = cx.n;
    let code = cx.code;
    let next = |y: usize| -> Option<usize> {
        if is_opener(code[y]) {
            cx.close.get(y).map(|e| e + 1)
        } else {
            Some(y + 1)
        }
    };
    let mut rec = vec![NONE; n + 1];
    for y in (0..n).rev() {
        rec[y] = match next(y) {
            Some(w) if w < n => {
                let u = code[y];
                if u == GT && before(code, y) != Some(MINUS) && before(code, y) != Some(EQ) {
                    w as u32
                } else if u == LT {
                    let r = rec[w];
                    if r == NONE {
                        NONE
                    } else {
                        rec[r as usize]
                    }
                } else {
                    rec[w]
                }
            }
            _ => NONE,
        };
    }
    let mut f = vec![n as u32; n + 1];
    for x in (0..n).rev() {
        f[x] = if stop(code, x) {
            x as u32
        } else if code[x] == LT {
            let j = if x + 1 < n { rec[x + 1] } else { NONE };
            if j == NONE {
                n as u32
            } else {
                f[j as usize]
            }
        } else if is_opener(code[x]) {
            match cx.close.get(x) {
                Some(e) => f[e + 1],
                None => n as u32,
            }
        } else {
            f[x + 1]
        };
    }
    f
}

/// The search for a function's or an `impl`'s body and `where` (readRustScopes's two loops):
/// from `from`, the first `{` before any `;` or `}`, jumping over `(…)` and `[…]` groups (an
/// unclosed one ends the search), and the first whole word `where` on the way.
struct BodyWalk {
    steps: usize,
    table: Option<(Vec<u32>, Vec<u32>)>,
}

impl BodyWalk {
    fn find(&mut self, code: &[u16], close: &Close, from: usize) -> (Option<usize>, Option<usize>) {
        let n = code.len();
        let mode = tables_mode();
        if self.table.is_none() && (mode == Tables::Always || (mode == Tables::Auto && self.steps > budget(n))) {
            let mut body = vec![NONE; n + 1];
            let mut wh = vec![NONE; n + 1];
            for x in (0..n).rev() {
                let c = code[x];
                if c == LBRACE {
                    body[x] = x as u32;
                } else if c == SEMI || c == RBRACE {
                } else if c == LPAREN || c == LBRACK {
                    if let Some(e) = close.get(x) {
                        body[x] = body[e + 1];
                        wh[x] = wh[e + 1];
                    }
                } else {
                    body[x] = body[x + 1];
                    wh[x] = if c == b'w' as u16 && word_at(code, x, b"where") { x as u32 } else { wh[x + 1] };
                }
            }
            self.table = Some((body, wh));
        }
        if let Some((body, wh)) = &self.table {
            if from >= n {
                return (None, None);
            }
            let b = body[from];
            let w = wh[from];
            return ((b != NONE).then_some(b as usize), (w != NONE).then_some(w as usize));
        }
        let mut body = None;
        let mut wh = None;
        let mut q = from;
        while q < n {
            self.steps += 1;
            let c = code[q];
            if c == LBRACE {
                body = Some(q);
                break;
            }
            if c == SEMI || c == RBRACE {
                break;
            }
            if c == LPAREN || c == LBRACK {
                q = close.get(q).unwrap_or(n) + 1;
                continue;
            }
            if wh.is_none() && c == b'w' as u16 && word_at(code, q, b"where") {
                wh = Some(q);
            }
            q += 1;
        }
        (body, wh)
    }
}

/// `angleClose(code, at)` (the `>` closing the `<` at `at`, or none): it scans as the reference
/// does until its scans have read twice the text, then answers from a table made by one pass of
/// a stack of `<` (a counted `>` closes the top one; `;`, `{` and `}` leave every open one
/// unclosed).
struct AngleClose {
    steps: usize,
    table: Option<Vec<u32>>,
}

impl AngleClose {
    fn find(&mut self, code: &[u16], at: usize) -> Option<usize> {
        let n = code.len();
        let mode = tables_mode();
        if self.table.is_none() && (mode == Tables::Always || (mode == Tables::Auto && self.steps > budget(n))) {
            let mut t = vec![NONE; n];
            let mut stack: Vec<usize> = Vec::new();
            for i in 0..n {
                let c = code[i];
                if c == LT {
                    stack.push(i);
                } else if c == GT && before(code, i) != Some(MINUS) && before(code, i) != Some(EQ) {
                    if let Some(o) = stack.pop() {
                        t[o] = i as u32;
                    }
                } else if c == SEMI || c == LBRACE || c == RBRACE {
                    stack.clear();
                }
            }
            self.table = Some(t);
        }
        if let Some(t) = &self.table {
            return t.get(at).and_then(|&c| (c != NONE).then_some(c as usize));
        }
        let mut depth: i64 = 0;
        for i in at..n {
            self.steps += 1;
            let c = code[i];
            if c == LT {
                depth += 1;
            } else if c == GT && before(code, i) != Some(MINUS) && before(code, i) != Some(EQ) {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            } else if c == SEMI || c == LBRACE || c == RBRACE {
                return None;
            }
        }
        None
    }
}

/// A match read backwards from a closer to its opener, counting those two units alone
/// (`chainStart`'s `)` and `]`, `closureCallee`'s `>`): the scan as written until the scans have
/// read twice the text, then a table from one forward pass of a stack (the opener a closer pops;
/// none when the stack is empty, where the backward count never returns to zero).
struct Matcher {
    open: u16,
    close: u16,
    steps: usize,
    table: Option<Vec<u32>>,
}

impl Matcher {
    fn new(open: u16, close: u16) -> Matcher {
        Matcher { open, close, steps: 0, table: None }
    }

    /// The opener matching the closer at `from`, reading back from it (-1 in the reference: None).
    fn find(&mut self, code: &[u16], from: usize) -> Option<usize> {
        let n = code.len();
        let mode = tables_mode();
        if self.table.is_none() && (mode == Tables::Always || (mode == Tables::Auto && self.steps > budget(n))) {
            let mut t = vec![NONE; n];
            let mut stack: Vec<usize> = Vec::new();
            for i in 0..n {
                if code[i] == self.open {
                    stack.push(i);
                } else if code[i] == self.close {
                    if let Some(o) = stack.pop() {
                        t[i] = o as u32;
                    }
                }
            }
            self.table = Some(t);
        }
        if let Some(t) = &self.table {
            return t.get(from).and_then(|&c| (c != NONE).then_some(c as usize));
        }
        let mut depth: i64 = 0;
        let mut k = from as isize;
        while k >= 0 {
            self.steps += 1;
            let c = code[k as usize];
            if c == self.close {
                depth += 1;
            } else if c == self.open {
                depth -= 1;
                if depth == 0 {
                    return Some(k as usize);
                }
            }
            k -= 1;
        }
        None
    }
}

/// `code.indexOf(unit, from)`, remembering where it last looked and what it found: a later
/// search from between the two has the same answer.
struct NextOf {
    unit: u16,
    from: usize,
    found: Option<Option<usize>>,
}

impl NextOf {
    fn find(&mut self, code: &[u16], from: usize) -> Option<usize> {
        if let Some(found) = self.found {
            if from >= self.from && found.is_none_or(|f| from <= f) && tables_mode() != Tables::Never {
                return found;
            }
        }
        let r = code.get(from..).and_then(|t| t.iter().position(|&c| c == self.unit)).map(|k| from + k);
        self.from = from;
        self.found = Some(r);
        r
    }
}

/// `code.slice(a, b).trim()` as a span; the white space before each `b` and after each `a` is
/// read once (slices of overlapping `let`s share their ends).
#[derive(Default)]
struct Trims {
    ends: HashMap<usize, usize>,
    starts: HashMap<usize, usize>,
}

impl Trims {
    fn trim(&mut self, code: &[u16], a: usize, b: usize) -> RustStr {
        if a >= b {
            return RustStr::Code(a.min(b) as u32, a.min(b) as u32);
        }
        if tables_mode() == Tables::Never {
            let (x, y) = trim_span(code, a, b);
            return RustStr::Code(x as u32, y as u32);
        }
        // The end of the last unit before `b` that is no white space (0: none).
        let last = *self.ends.entry(b).or_insert_with(|| {
            let mut e = b;
            while e > 0 && is_space(code[e - 1]) {
                e -= 1;
            }
            e
        });
        if last <= a {
            return RustStr::Code(a as u32, a as u32);
        }
        let first = *self.starts.entry(a).or_insert_with(|| {
            let mut s = a;
            while s < code.len() && is_space(code[s]) {
                s += 1;
            }
            s
        });
        RustStr::Code(first as u32, last as u32)
    }
}

/// Whether `code.slice(a, b).trim() !== ''`.
fn has_text(code: &[u16], a: usize, b: usize) -> bool {
    a < b && code[a..b].iter().any(|&c| !is_space(c))
}

// ---------------------------------------------------------------------------
// readRustScopes

/// `pairBrackets(code)`.
fn pair_brackets(code: &[u16]) -> Close {
    let mut of = vec![NONE; code.len()];
    let mut pairs = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for (i, &c) in code.iter().enumerate() {
        if is_opener(c) {
            stack.push(i);
            continue;
        }
        let want = match c {
            RPAREN => LPAREN,
            RBRACK => LBRACK,
            RBRACE => LBRACE,
            _ => continue,
        };
        // A stray closer (a macro's unbalanced tokens) closes nothing.
        if let Some(&top) = stack.last() {
            if code[top] == want {
                stack.pop();
                of[top] = i as u32;
                pairs.push((top as u32, i as u32));
            }
        }
    }
    Close { pairs, of }
}

/// `readRustScopes(source)`: the blanked text, its line starts, its functions with bodies, its
/// `impl` and `trait` blocks, its brackets and its braces; the bindings are read on the first
/// lookup.
pub fn read_rust_scopes(source: &[u16]) -> RustScopes {
    let code = blank_rust_code(source);
    let n = code.len();
    let mut line_starts = vec![0u32];
    for (i, &c) in code.iter().enumerate() {
        if c == NL {
            line_starts.push(i as u32 + 1);
        }
    }
    let close = pair_brackets(&code);
    let mut angles = AngleClose { steps: 0, table: None };
    let mut walk = BodyWalk { steps: 0, table: None };

    let mut fns = Vec::new();
    for m in keyword_offsets(&code, b"fn") {
        let mut p = skip_space(&code, m + 2);
        let Some(name_end) = ident_at(&code, p) else { continue };
        p = skip_space(&code, name_end);
        let mut generics = RustStr::Code(0, 0);
        if is(&code, p, LT) {
            let Some(end) = angles.find(&code, p) else { continue };
            generics = RustStr::Code(p as u32 + 1, end as u32);
            p = skip_space(&code, end + 1);
        }
        if !is(&code, p, LPAREN) {
            continue;
        }
        let Some(params_end) = close.get(p) else { continue };
        // The body: the first `{` past the return type and `where` clause; a `;` first is a
        // declaration, which binds nothing.
        let (body, wh) = walk.find(&code, &close, params_end + 1);
        let Some(body) = body else { continue };
        fns.push(RustFn {
            at: m as u32,
            generics,
            where_: match wh {
                Some(w) => RustStr::Code(w as u32 + 5, body as u32),
                None => RustStr::Code(0, 0),
            },
            from: p as u32,
            to: close.get(body).unwrap_or(n) as u32,
            params_end: params_end as u32,
            body: body as u32,
        });
    }

    // `impl<T: Bound> … {` and `trait Name<T>: Super where … {`: an item, not the `impl Trait` of
    // a type.
    let mut impls = Vec::new();
    let mut found: Vec<(usize, ImplKind)> = Vec::new();
    {
        // `code.matchAll(/\b(impl|trait)\b/g)`: the two words cannot overlap.
        let mut i = 0;
        while i < n {
            let c = code[i];
            if c == b'i' as u16 && starts_with(&code, i, b"impl") && is_boundary(&code, i) && is_boundary(&code, i + 4) {
                found.push((i, ImplKind::Impl));
                i += 4;
            } else if c == b't' as u16 && starts_with(&code, i, b"trait") && is_boundary(&code, i) && is_boundary(&code, i + 5) {
                found.push((i, ImplKind::Trait));
                i += 5;
            } else {
                i += 1;
            }
        }
    }
    for (m, kind) in found {
        if kind == ImplKind::Impl {
            let mut k = m as isize - 1;
            while k >= 0 && is_space(code[k as usize]) {
                k -= 1;
            }
            if k >= 0 {
                let ku = k as usize;
                let c = code[ku];
                if !matches!(c, LBRACE | RBRACE | SEMI | RBRACK) && !unsafe_or_default_ends(&code, ku) {
                    continue;
                }
            }
        }
        let len = if kind == ImplKind::Impl { 4 } else { 5 };
        let mut p = skip_space(&code, m + len);
        if kind == ImplKind::Trait {
            let Some(name_end) = ident_at(&code, p) else { continue };
            p = skip_space(&code, name_end);
        }
        let mut generics = RustStr::Code(0, 0);
        if is(&code, p, LT) {
            let Some(end) = angles.find(&code, p) else { continue };
            generics = RustStr::Code(p as u32 + 1, end as u32);
            p = end + 1;
        }
        let (open, wh) = walk.find(&code, &close, p);
        let Some(open) = open else { continue };
        impls.push(RustImplBlock {
            at: m as u32,
            kind,
            generics,
            where_: match wh {
                Some(w) => RustStr::Code(w as u32 + 5, open as u32),
                None => RustStr::Code(0, 0),
            },
            from: open as u32,
            to: close.get(open).unwrap_or(n) as u32,
        });
    }

    // `{` / `}` offsets, and the innermost block open after each.
    let mut events = Vec::new();
    let mut open_after = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for (i, &c) in code.iter().enumerate() {
        if c == LBRACE {
            stack.push(i);
        } else if c == RBRACE {
            stack.pop();
        } else {
            continue;
        }
        events.push(i as u32);
        open_after.push(stack.last().map_or(-1, |&o| o as i64));
    }

    RustScopes {
        code,
        line_starts,
        fns,
        impls,
        close,
        events,
        open_after,
        bindings: OnceCell::new(),
        fn_steps: OnceCell::new(),
        impl_steps: OnceCell::new(),
    }
}

/// `/\b(?:unsafe|default)$/.test(code.slice(Math.max(0, k - 7), k + 1))`: the window ends with
/// either word, with a boundary before it (the window's start, or a unit that is no word unit).
fn unsafe_or_default_ends(code: &[u16], k: usize) -> bool {
    let ws = k.saturating_sub(7);
    let e = k + 1;
    [b"unsafe".as_slice(), b"default".as_slice()].iter().any(|w| {
        e >= ws + w.len() && starts_with(code, e - w.len(), w) && (e - w.len() == ws || !is_word(code[e - w.len() - 1]))
    })
}

// ---------------------------------------------------------------------------
// Blocks

/// `blockAt(events, open, close, codeLength, offset)`: the innermost `{…}` holding `offset`.
fn block_at(scopes: &RustScopes, offset: f64) -> Option<(usize, usize)> {
    let events = &scopes.events;
    let mut lo: isize = 0;
    let mut hi: isize = events.len() as isize - 1;
    let mut found: isize = -1;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        if (events[mid as usize] as f64) < offset {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    let o = if found < 0 { -1 } else { scopes.open_after[found as usize] };
    if o < 0 {
        None
    } else {
        Some((o as usize, scopes.close.get(o as usize).unwrap_or(scopes.code.len())))
    }
}

/// `rustInnerBlockAt(scopes, offset)`: `[open, close]`, or `null` outside every block.
pub fn rust_inner_block_at(scopes: &RustScopes, offset: f64) -> Option<(usize, usize)> {
    block_at(scopes, offset)
}

// ---------------------------------------------------------------------------
// readRustBindings

/// `opensClosure(code, i)`: a `|` where an expression starts.
fn opens_closure(code: &[u16], i: usize) -> bool {
    let mut k = i as isize - 1;
    while k >= 0 && is_space(code[k as usize]) {
        k -= 1;
    }
    if k < 0 {
        return true;
    }
    let k = k as usize;
    let c = code[k];
    if c == COLON {
        return before(code, k) != Some(COLON);
    }
    if matches!(c, LPAREN | LBRACK | LBRACE | COMMA | EQ | SEMI) {
        return true;
    }
    if c == GT {
        return before(code, k) == Some(EQ);
    }
    // `/([A-Za-z_]\w*)$/.exec(code.slice(Math.max(0, k - 8), k + 1))?.[1]`: the leftmost start
    // in the window's last run of word units that is a letter or `_` (any earlier start would
    // hold a unit that is no word unit; a later one is not leftmost).
    let ws = k.saturating_sub(8);
    let mut t = k as isize;
    while t >= ws as isize && is_word(code[t as usize]) {
        t -= 1;
    }
    let run = (t + 1) as usize;
    let Some(s) = (run..=k).find(|&s| ident_start(code[s])) else { return false };
    let word = &code[s..=k];
    [b"move".as_slice(), b"return", b"async", b"static"].iter().any(|w| w.len() == word.len() && w.iter().zip(word).all(|(&a, &b)| a as u16 == b))
}

/// `stop` of `let`'s pattern: `;`, `}`, a `:` no part of `::`, an `=` no part of `==`, `=>`,
/// `!=`, `<=`, `>=`.
fn stop_let_pattern(code: &[u16], i: usize) -> bool {
    match code.get(i) {
        Some(&SEMI) | Some(&RBRACE) => true,
        Some(&COLON) => at(code, i + 1) != Some(COLON) && before(code, i) != Some(COLON),
        _ => is_assign(code, i),
    }
}

/// `code[i] === '=' && code[i + 1] !== '=' && code[i + 1] !== '>' && !'=!<>'.includes(code[i - 1]!)`
/// (`'=!<>'.includes(undefined)` is false).
fn is_assign(code: &[u16], i: usize) -> bool {
    is(code, i, EQ)
        && at(code, i + 1) != Some(EQ)
        && at(code, i + 1) != Some(GT)
        && !matches!(before(code, i), Some(u) if u == EQ || u == b'!' as u16 || u == LT || u == GT)
}

fn stop_let_type(code: &[u16], i: usize) -> bool {
    is(code, i, SEMI) || is(code, i, RBRACE) || is_assign(code, i)
}

fn stop_cond_value(code: &[u16], i: usize) -> bool {
    is(code, i, LBRACE) || is(code, i, SEMI) || (is(code, i, AMP) && is(code, i + 1, AMP))
}

fn stop_brace_semi(code: &[u16], i: usize) -> bool {
    is(code, i, LBRACE) || is(code, i, SEMI)
}

fn stop_semi_rbrace(code: &[u16], i: usize) -> bool {
    is(code, i, SEMI) || is(code, i, RBRACE)
}

/// A `let` statement's end: `;`, `}`, or `else` unless `/\}\s*$/` holds on the 64 units before it.
fn stop_let_statement(code: &[u16], i: usize) -> bool {
    if is(code, i, SEMI) || is(code, i, RBRACE) {
        return true;
    }
    if !(is(code, i, b'e' as u16) && word_at(code, i, b"else")) {
        return false;
    }
    let ws = i.saturating_sub(64);
    let mut e = i;
    while e > ws && is_space(code[e - 1]) {
        e -= 1;
    }
    !(e > ws && code[e - 1] == RBRACE)
}

fn stop_for_in(code: &[u16], i: usize) -> bool {
    is(code, i, LBRACE) || is(code, i, SEMI) || is(code, i, EQ) || (is(code, i, b'i' as u16) && word_at(code, i, b"in"))
}

fn stop_match_open(code: &[u16], i: usize) -> bool {
    is(code, i, LBRACE) || is(code, i, SEMI) || is(code, i, RBRACE)
}

/// `expressionEnd`'s stops: `,`, `;`, `)`, `]`, `}` (its openers jump, an unclosed one ends it
/// at the text's end: `walkTop` to the end).
fn stop_expression(code: &[u16], i: usize) -> bool {
    matches!(code.get(i), Some(&COMMA) | Some(&SEMI) | Some(&RPAREN) | Some(&RBRACK) | Some(&RBRACE))
}

/// `/(?:\bif|\bwhile|&&)\s*$/.test(code.slice(Math.max(0, at - 16), at))`.
fn ends_with_condition(code: &[u16], at: usize) -> bool {
    let ws = at.saturating_sub(16);
    let mut e = at;
    while e > ws && is_space(code[e - 1]) {
        e -= 1;
    }
    // A word starting at `s` in the window, with `\b` before it.
    let word = |w: &[u8]| e >= ws + w.len() && starts_with(code, e - w.len(), w) && (e - w.len() == ws || !is_word(code[e - w.len() - 1]));
    word(b"if") || word(b"while") || (e >= ws + 2 && code[e - 2] == AMP && code[e - 1] == AMP)
}

/// What `readRustBindings` keeps while it reads.
struct Reader<'a> {
    cx: Cx<'a>,
    names: Vec<(String, Vec<RustBinding>)>,
    by_name: HashMap<String, usize>,
    too_deep: bool,
    angles: AngleClose,
    trims: Trims,
    let_pattern: Walker,
    let_type: Walker,
    cond_value: Walker,
    brace_semi: Walker,
    let_statement: Walker,
    semi_rbrace: Walker,
    for_in: Walker,
    match_open: Walker,
    expression: Walker,
    next_brace: NextOf,
    parens: Matcher,
    brackets: Matcher,
    turbofish: Matcher,
    /// chainStart per position it steps through: the answer, or None ("the start it was handed").
    chains: HashMap<usize, Option<usize>>,
    /// closureCallee per argument list (`open`): its receiver and method, or none.
    callees: HashMap<usize, Option<(RustStr, String)>>,
    /// The count of top-level commas of each argument list, carried on: (where the walk stands, commas so far).
    args: HashMap<usize, (usize, u32)>,
    /// The first unit no white space at or after an offset (a receiver's emptiness).
    first_text: HashMap<usize, usize>,
    /// The bracket each closure stands in, as the closures come.
    enclosing: Enclosing,
    /// The top walks of patterns, by the offset they end at.
    walks: HashMap<usize, PatternWalks>,
    /// Each `match` body's arms as the first `match` with that body read them: what each arm
    /// binds, with the arm's scope.
    arms: HashMap<usize, Rc<Vec<(Raw, u32, u32)>>>,
}

impl<'a> Reader<'a> {
    fn walk(&self, from: usize, to: usize, angles: bool, stop: &dyn Fn(usize) -> bool) -> usize {
        let mut steps = 0;
        walk_top(&self.cx, from, to, angles, stop, &mut steps)
    }

    /// `splitTop(code, from, to, close, angles)`.
    fn split_top(&self, from: usize, to: usize, angles: bool) -> Vec<(usize, usize)> {
        let code = self.cx.code;
        let mut parts = Vec::new();
        let mut start = from;
        loop {
            let comma = self.walk(start, to, angles, &|i| is(code, i, COMMA));
            if comma >= to {
                break;
            }
            parts.push((start, comma));
            start = comma + 1;
        }
        if has_text(code, start, to) {
            parts.push((start, to));
        }
        parts
    }

    /// `topColon(code, from, to, close)`: a top-level `:` that is no part of a `::`.
    fn top_colon(&self, from: usize, to: usize) -> Option<usize> {
        let code = self.cx.code;
        let at = self.walk(from, to, true, &|i| is(code, i, COLON) && at(code, i + 1) != Some(COLON) && before(code, i) != Some(COLON));
        (at < to).then_some(at)
    }

    fn add(&mut self, name: &[u16], binding: RustBinding) {
        let name = ascii(name);
        match self.by_name.get(&name) {
            Some(&k) => self.names[k].1.push(binding),
            None => {
                self.by_name.insert(name.clone(), self.names.len());
                self.names.push((name, vec![binding]));
            }
        }
    }

    /// `readPath(code, at)`: the segments' spans and the offset after the path.
    fn read_path(&mut self, at: usize) -> (Vec<(usize, usize)>, usize) {
        let code = self.cx.code;
        let mut segments = Vec::new();
        let mut p = at;
        loop {
            let Some(e) = ident_at(code, p) else { break };
            segments.push((p, e));
            p = e;
            let mut q = skip_space(code, p);
            if !starts_with(code, q, b"::") {
                break;
            }
            q = skip_space(code, q + 2);
            // A turbofish: `Foo::<T>::Bar`, `Vec::<u8>`.
            if is(code, q, LT) {
                let Some(end) = self.angles.find(code, q) else { break };
                p = end + 1;
                q = skip_space(code, p);
                if !starts_with(code, q, b"::") {
                    break;
                }
                q = skip_space(code, q + 2);
            }
            p = q;
        }
        (segments, p)
    }

    /// `walkPattern(code, from, to, close, site, emit)`: the names it binds, in order, before
    /// `bindPattern`'s emit gives them a kind, a scope and a scrutinee.
    fn walk_pattern(&mut self, from: usize, to: usize, site: Option<Rc<RustPatternSite>>, depth: usize, out: &mut Vec<Raw>) {
        if depth > MAX_PATTERN_DEPTH {
            self.too_deep = true;
            return;
        }
        let mut p = from;
        while p < to {
            p = self.pattern_step(p, to, &site, depth, out);
        }
    }

    /// One turn of `walkPattern`'s loop at `p` (below `to`): what it binds, and where it goes on.
    fn pattern_step(&mut self, p: usize, to: usize, site: &Option<Rc<RustPatternSite>>, depth: usize, out: &mut Vec<Raw>) -> usize {
        let code = self.cx.code;
        let c = code[p];
        if c == LPAREN || c == LBRACK {
            // A tuple or a slice: its fields' types are not read here.
            let end = self.cx.close.get(p).unwrap_or(to).min(to);
            for (a, b) in self.split_top(p + 1, end, false) {
                self.walk_pattern(a, b, None, depth + 1, out);
            }
            return end + 1;
        }
        if !ident_start(c) || is_ident_char(before(code, p)) {
            return p + 1;
        }
        let (segments, path_end) = self.read_path(p);
        if segments.is_empty() {
            return p + 1;
        }
        let after = skip_space(code, path_end);
        let written = || {
            let mut s = String::new();
            for (k, &(a, b)) in segments.iter().enumerate() {
                if k > 0 {
                    s.push_str("::");
                }
                s.push_str(&ascii(&code[a..b]));
            }
            s
        };
        if is(code, after, LPAREN) {
            let end = self.cx.close.get(after).unwrap_or(to).min(to);
            let path = written();
            for (index, (a, b)) in self.split_top(after + 1, end, false).into_iter().enumerate() {
                let site = Rc::new(RustPatternSite { path: path.clone(), index: Some(index as u32), field: None });
                self.walk_pattern(a, b, Some(site), depth + 1, out);
            }
            return end + 1;
        }
        if is(code, after, LBRACE) {
            let end = self.cx.close.get(after).unwrap_or(to).min(to);
            let path = written();
            for (a, b) in self.split_top(after + 1, end, false) {
                if let Some(colon) = self.top_colon(a, b) {
                    // `/^\w+$/.test(code.slice(a, colon).trim())`.
                    let (fa, fb) = trim_span(code, a, colon);
                    if fa < fb && code[fa..fb].iter().all(|&u| is_word(u)) {
                        let site = Rc::new(RustPatternSite { path: path.clone(), index: None, field: Some(ascii(&code[fa..fb])) });
                        self.walk_pattern(colon + 1, b, Some(site), depth + 1, out);
                    }
                    continue;
                }
                // `name`, `ref name`, `mut name`, `ref mut name` bind the field of that name.
                if let Some((x, y)) = simple_name(code, a, b, true) {
                    if is_binding_name(&code[x..y]) {
                        let site = Rc::new(RustPatternSite { path: path.clone(), index: None, field: Some(ascii(&code[x..y])) });
                        out.push(Raw { name: (x as u32, y as u32), at: x as u32, site: Some(site) });
                    }
                }
            }
            return end + 1;
        }
        if segments.len() == 1 && is_binding_name(&code[segments[0].0..segments[0].1]) {
            let (a, b) = segments[0];
            out.push(Raw { name: (a as u32, b as u32), at: p as u32, site: site.clone() });
        }
        // `name @ pattern`: the subpattern binds in its own right.
        if is(code, after, b'@' as u16) {
            after + 1
        } else {
            path_end
        }
    }

    /// `walkPattern(code, from, to, close, undefined, emit)`, the walk at the top of a pattern.
    /// Where it goes from a place depends on the place and `to` alone, so the walks that end at one
    /// `to` are kept together ([`PatternWalks`]): a walk that reaches a place an earlier one stood
    /// at binds what that one bound from there, read from the record (a run of `let`s, `for`s or
    /// conditions whose patterns all end at one `=`, `in` or `:` is walked once, not once each).
    fn top_walk(&mut self, from: usize, to: usize, out: &mut Vec<Raw>) {
        if tables_mode() == Tables::Never {
            self.walk_pattern(from, to, None, 1, out);
            return;
        }
        let mut memo = self.walks.remove(&to).unwrap_or_default();
        let mut pending: Vec<usize> = Vec::new();
        let mut last: Option<usize> = None;
        let mut p = from;
        let tail = loop {
            if p >= to {
                break NONE;
            }
            if let Some(&node) = memo.at.get(&p) {
                memo.replay(node, out);
                break node;
            }
            pending.push(p);
            let start = out.len();
            p = self.pattern_step(p, to, &None, 1, out);
            if out.len() > start {
                let id = memo.nodes.len();
                let s = memo.raws.len() as u32;
                memo.raws.extend_from_slice(&out[start..]);
                memo.nodes.push((s, memo.raws.len() as u32, NONE));
                if let Some(l) = last {
                    memo.nodes[l].2 = id as u32;
                }
                for q in pending.drain(..) {
                    memo.at.insert(q, id as u32);
                }
                last = Some(id);
            }
        };
        if let Some(l) = last {
            memo.nodes[l].2 = tail;
        }
        for q in pending {
            memo.at.insert(q, tail);
        }
        self.walks.insert(to, memo);
    }

    /// The bindings of what a pattern binds, with `bindPattern`'s emit.
    fn emit_all(&mut self, raws: &[Raw], e: &Emit) {
        let code = self.cx.code;
        for r in raws {
            let b = RustBinding { at: r.at, kind: e.kind, from: e.from as u32, to: e.to as u32, ty: None, init: None, site: r.site.clone(), scrutinee: e.scrutinee.clone(), callee: e.callee.clone() };
            self.add(&code[r.name.0 as usize..r.name.1 as usize], b);
        }
    }

    /// `bindPattern(from, to, kind, scopeFrom, scopeTo, scrutinee, callee)`: what it binds.
    fn pattern_names(&mut self, from: usize, to: usize) -> Vec<Raw> {
        let code = self.cx.code;
        let mut out = Vec::new();
        // A tuple pattern, `(k, v)` or `(i, mut x)`: a name alone at its top is the tuple's field
        // at its place (a site with no path).
        let open = skip_space(code, from);
        let end = if is(code, open, LPAREN) { self.cx.close.get(open) } else { None };
        if let Some(end) = end {
            if end < to && skip_space(code, end + 1) >= to {
                for (index, (a, b)) in self.split_top(open + 1, end, false).into_iter().enumerate() {
                    match simple_name(code, a, b, true) {
                        Some((x, y)) if is_binding_name(&code[x..y]) => {
                            let site = Rc::new(RustPatternSite { path: String::new(), index: Some(index as u32), field: None });
                            out.push(Raw { name: (x as u32, y as u32), at: x as u32, site: Some(site) });
                        }
                        _ => self.walk_pattern(a, b, None, 1, &mut out),
                    }
                }
                return out;
            }
        }
        self.top_walk(from, to, &mut out);
        out
    }

    /// `bindPattern(from, to, …)` with its emit.
    fn bind_pattern(&mut self, from: usize, to: usize, e: Emit) {
        let raws = self.pattern_names(from, to);
        self.emit_all(&raws, &e);
    }

    /// `param(from, to, kind, scopeFrom, scopeTo, callee)`: a parameter `pattern: Type`, or a
    /// closure's `pattern`.
    fn param(&mut self, from: usize, to: usize, kind: BindingKind, scope: (usize, usize), callee: Option<Rc<RustClosureCallee>>) {
        let code = self.cx.code;
        let colon = self.top_colon(from, to);
        let pat_end = colon.unwrap_or(to);
        if let Some((x, y)) = simple_name(code, from, pat_end, false) {
            if is_binding_name(&code[x..y]) {
                let ty = colon.map(|c| self.trims.trim(code, c + 1, to));
                let b = RustBinding {
                    at: x as u32,
                    kind,
                    from: scope.0 as u32,
                    to: scope.1 as u32,
                    ty,
                    init: None,
                    site: None,
                    scrutinee: None,
                    callee: if colon.is_none() { callee } else { None },
                };
                self.add(&code[x..y], b);
            }
            return;
        }
        let e = Emit { kind, from: scope.0, to: scope.1, scrutinee: None, callee: if colon.is_none() { callee } else { None } };
        self.bind_pattern(from, pat_end, e);
    }

    /// `chainStart(code, end)`.
    fn chain_start(&mut self, end: usize) -> usize {
        if tables_mode() == Tables::Never {
            return self.chain_start_scan(end);
        }
        self.chain_step(end).unwrap_or(end)
    }

    /// `chainStart(code, end)` as written, each step read again on every call.
    fn chain_start_scan(&mut self, end: usize) -> usize {
        let code = self.cx.code;
        let mut start = end;
        let mut pos = end;
        loop {
            let mut p = pos;
            while p > 0 && is_space(code[p - 1]) {
                p -= 1;
            }
            let c = before(code, p);
            if c == Some(RPAREN) || c == Some(RBRACK) {
                let m = if c == Some(RPAREN) { self.parens.find(code, p - 1) } else { self.brackets.find(code, p - 1) };
                let Some(k) = m else { return start };
                start = k;
                pos = k;
                continue;
            }
            if c == Some(b'?' as u16) {
                start = p - 1;
                pos = p - 1;
                continue;
            }
            if !is_ident_char(c) {
                return start;
            }
            let mut k = p - 1;
            while k > 0 && is_ident_char(before(code, k)) {
                k -= 1;
            }
            start = k;
            let mut q = k;
            while q > 0 && is_space(code[q - 1]) {
                q -= 1;
            }
            if before(code, q) == Some(DOT) && (q < 2 || code[q - 2] != DOT) {
                pos = q - 1;
            } else if before(code, q) == Some(COLON) && q >= 2 && code[q - 2] == COLON {
                pos = q - 2;
            } else {
                return start;
            }
        }
    }

    /// What `chainStart`'s loop answers from an iteration at `pos`: `Some(start)`, or `None` when
    /// that iteration returns the start it was handed. It depends on `pos` alone (a step sets the
    /// start before the next iteration reads it), so it is kept per position.
    fn chain_step(&mut self, pos0: usize) -> Option<usize> {
        let code = self.cx.code;
        // The iterations from `pos0`, each with the start the next one is handed.
        let mut frames: Vec<(usize, usize)> = Vec::new();
        let mut pos = pos0;
        let mut result: Option<usize>;
        loop {
            if let Some(&r) = self.chains.get(&pos) {
                result = r;
                break;
            }
            let mut p = pos;
            while p > 0 && is_space(code[p - 1]) {
                p -= 1;
            }
            let c = before(code, p);
            if c == Some(RPAREN) || c == Some(RBRACK) {
                let m = if c == Some(RPAREN) { self.parens.find(code, p - 1) } else { self.brackets.find(code, p - 1) };
                match m {
                    None => {
                        result = None;
                        self.chains.insert(pos, None);
                        break;
                    }
                    Some(k) => {
                        frames.push((pos, k));
                        pos = k;
                        continue;
                    }
                }
            }
            if c == Some(b'?' as u16) {
                frames.push((pos, p - 1));
                pos = p - 1;
                continue;
            }
            if !is_ident_char(c) {
                result = None;
                self.chains.insert(pos, None);
                break;
            }
            let mut k = p - 1;
            while k > 0 && is_ident_char(before(code, k)) {
                k -= 1;
            }
            let mut q = k;
            while q > 0 && is_space(code[q - 1]) {
                q -= 1;
            }
            if before(code, q) == Some(DOT) && (q < 2 || code[q - 2] != DOT) {
                frames.push((pos, k));
                pos = q - 1;
            } else if before(code, q) == Some(COLON) && q >= 2 && code[q - 2] == COLON {
                frames.push((pos, k));
                pos = q - 2;
            } else {
                result = Some(k);
                self.chains.insert(pos, Some(k));
                break;
            }
        }
        while let Some((p, start)) = frames.pop() {
            result = Some(result.unwrap_or(start));
            self.chains.insert(p, result);
        }
        result
    }

    /// `closureCallee(code, close, bar)`.
    fn closure_callee(&mut self, bar: usize) -> Option<Rc<RustClosureCallee>> {
        let code = self.cx.code;
        let open = if tables_mode() == Tables::Never || bar < self.enclosing.pos {
            open_before_scan(code, bar)
        } else {
            self.enclosing.open_before(code, bar)
        };
        let open = open?;
        if code[open] != LPAREN {
            return None;
        }
        let never = tables_mode() == Tables::Never;
        let head = match self.callees.get(&open) {
            Some(h) if !never => h.clone(),
            _ => {
                let h = self.callee_head(open);
                self.callees.insert(open, h.clone());
                h
            }
        };
        let (receiver, method) = head?;
        // Which argument the closure is: the top-level commas before it.
        let arg = self.commas_before(open, bar);
        Some(Rc::new(RustClosureCallee { receiver, method, arg }))
    }

    /// The receiver and method of the call whose arguments open at `open`, if it is a method call.
    fn callee_head(&mut self, open: usize) -> Option<(RustStr, String)> {
        let code = self.cx.code;
        let mut e = open;
        while e > 0 && is_space(code[e - 1]) {
            e -= 1;
        }
        // A turbofish: `.map::<T, _>(|x| …)`.
        if before(code, e) == Some(GT) {
            let k = self.turbofish.find(code, e - 1);
            match k {
                Some(k) if k >= 2 && code[k - 1] == COLON && code[k - 2] == COLON => e = k - 2,
                _ => return None,
            }
        }
        let mut m = e;
        while m > 0 && is_ident_char(before(code, m)) {
            m -= 1;
        }
        // `/^[a-z_]\w*$/.test(method)`.
        let method = &code[m..e];
        match method.first() {
            Some(&c) if (b'a' as u16..=b'z' as u16).contains(&c) || c == b'_' as u16 => {}
            _ => return None,
        }
        if !method.iter().all(|&u| is_word(u)) {
            return None;
        }
        let method = ascii(method);
        let mut dot = m;
        while dot > 0 && is_space(code[dot - 1]) {
            dot -= 1;
        }
        if before(code, dot) != Some(DOT) || (dot >= 2 && code[dot - 2] == DOT) {
            return None;
        }
        let start = self.chain_start(dot - 1);
        let end = dot - 1;
        // `code.slice(start, end).replace(/\s+/g, ' ').trim() === ''`: nothing but white space.
        if start >= end {
            return None;
        }
        let scan = || {
            let mut s = start;
            while s < code.len() && is_space(code[s]) {
                s += 1;
            }
            s
        };
        let first = if tables_mode() == Tables::Never { scan() } else { *self.first_text.entry(start).or_insert_with(scan) };
        if first >= end {
            return None;
        }
        Some((RustStr::Collapsed(start as u32, end as u32), method))
    }

    /// `for (at = open + 1; ; arg++) { comma = walkTop(code, at, bar, close, false, ','); if
    /// (comma >= bar) break; at = comma + 1; }`: the walk from `open + 1` is the same for every
    /// closure of the list, which come in order, so it goes on from where the last one left it
    /// (a group reaching past the last closure is read again, as the walk to a later one jumps it).
    fn commas_before(&mut self, open: usize, bar: usize) -> u32 {
        let code = self.cx.code;
        let (mut i, mut count) = match self.args.get(&open) {
            Some(&(i, c)) if i <= bar && tables_mode() != Tables::Never => (i, c),
            _ => (open + 1, 0),
        };
        while i < bar {
            let c = code[i];
            if c == COMMA {
                count += 1;
            } else if is_opener(c) {
                match self.cx.close.get(i) {
                    Some(end) if end < bar => {
                        i = end + 1;
                        continue;
                    }
                    _ => break,
                }
            }
            i += 1;
        }
        self.args.insert(open, (i, count));
        count
    }
}

/// `closureCallee`'s search for the bracket its closure stands in, as written: back from `bar`,
/// within 4,000 units, the first opener at depth 0 (closers of any kind deepen, openers of any
/// kind come back up), none past a `;` at depth 0.
fn open_before_scan(code: &[u16], bar: usize) -> Option<usize> {
    let mut depth = 0i64;
    let mut j = bar as isize - 1;
    while j >= 0 && j > bar as isize - 4000 {
        let c = code[j as usize];
        if c == RPAREN || c == RBRACK || c == RBRACE {
            depth += 1;
        } else if is_opener(c) {
            if depth == 0 {
                return Some(j as usize);
            }
            depth -= 1;
        } else if c == SEMI && depth == 0 {
            return None;
        }
        j -= 1;
    }
    None
}

/// The same search, answered by one forward pass over the text as the closures come (in order):
/// a stack of openers that any closer pops (a closer with none open pops nothing), each with the
/// last `;` met while it was the innermost. The scan's answer from `bar` is the innermost opener
/// still open there: everything after it is a closed group whose closers the scan counts before
/// their openers (so no opener after it is at depth 0), and with none open, every opener before
/// `bar` is closed before it. It is none when a `;` stands at that opener's own level after it,
/// or when the opener lies 4,000 units or more back.
#[derive(Default)]
struct Enclosing {
    pos: usize,
    /// (opener, the last `;` at its level, or -1).
    stack: Vec<(u32, i64)>,
}

impl Enclosing {
    fn open_before(&mut self, code: &[u16], bar: usize) -> Option<usize> {
        while self.pos < bar {
            let c = code[self.pos];
            if is_opener(c) {
                self.stack.push((self.pos as u32, -1));
            } else if c == RPAREN || c == RBRACK || c == RBRACE {
                self.stack.pop();
            } else if c == SEMI {
                if let Some(top) = self.stack.last_mut() {
                    top.1 = self.pos as i64;
                }
            }
            self.pos += 1;
        }
        let &(open, semi) = self.stack.last()?;
        let open = open as usize;
        (semi < 0 && open + 4000 > bar).then_some(open)
    }
}

/// `code.slice(a, b).trim()` as a span.
fn trim_span(code: &[u16], a: usize, b: usize) -> (usize, usize) {
    if a >= b {
        return (a, a);
    }
    let (x, y) = crate::jsstring::trim(&code[a..b]);
    (a + x, a + y)
}

/// What `bindPattern`'s emit gives every binding it makes.
struct Emit {
    kind: BindingKind,
    from: usize,
    to: usize,
    scrutinee: Option<RustStr>,
    callee: Option<Rc<RustClosureCallee>>,
}

/// A name a pattern binds, before the emit: its span, the offset it is bound at, its site.
#[derive(Clone)]
struct Raw {
    name: (u32, u32),
    at: u32,
    site: Option<Rc<RustPatternSite>>,
}

/// The top walks of patterns that end at one offset, recorded: the names each step that bound any
/// bound (`nodes`: a range of `raws` and the next such step, `NONE` for the end), and for every
/// place a walk stood at, the first such step from there on (`at`).
#[derive(Default)]
struct PatternWalks {
    raws: Vec<Raw>,
    nodes: Vec<(u32, u32, u32)>,
    at: HashMap<usize, u32>,
}

impl PatternWalks {
    fn replay(&self, mut node: u32, out: &mut Vec<Raw>) {
        while node != NONE {
            let (s, e, next) = self.nodes[node as usize];
            out.extend_from_slice(&self.raws[s as usize..e as usize]);
            node = next;
        }
    }
}

/// The arms of the `match` body opening at `open`, as `readRustBindings` reads them: each arm's
/// names (the pattern without its guard) with the arm's scope, from its guard to its end.
fn match_arms(r: &mut Reader, open: usize) -> Vec<(Raw, u32, u32)> {
    let code = r.cx.code;
    let end = r.cx.close.get(open).unwrap_or(r.cx.n);
    let mut out = Vec::new();
    let mut arm_start = open + 1;
    let mut p = open + 1;
    while p < end {
        let c = code[p];
        if is_opener(c) {
            p = r.cx.close.get(p).unwrap_or(end) + 1;
            continue;
        }
        if c != EQ || !is(code, p + 1, GT) {
            p += 1;
            continue;
        }
        // The pattern, without its guard; the guard sees what it binds.
        let guard = r.walk(arm_start, p, false, &|i| is(code, i, b'i' as u16) && word_at(code, i, b"if"));
        let mut q = skip_space(code, p + 2);
        let arm_end;
        if is(code, q, LBRACE) {
            arm_end = r.cx.close.get(q).unwrap_or(end);
            q = skip_space(code, arm_end + 1);
            if is(code, q, COMMA) {
                q += 1;
            } else {
                q = arm_end + 1;
            }
        } else {
            arm_end = r.walk(q, end, false, &|i| is(code, i, COMMA));
            q = arm_end + 1;
        }
        for raw in r.pattern_names(arm_start, guard) {
            out.push((raw, guard as u32, arm_end as u32));
        }
        arm_start = q;
        p = q;
    }
    out
}

/// `readRustBindings(scopes)`: `None` when a pattern is nested past `MAX_PATTERN_DEPTH`.
fn read_rust_bindings(scopes: &RustScopes) -> Option<Bindings> {
    let code = scopes.code.as_slice();
    let n = code.len();
    let mut r = Reader {
        cx: Cx { code, close: &scopes.close, n },
        names: Vec::new(),
        by_name: HashMap::new(),
        too_deep: false,
        angles: AngleClose { steps: 0, table: None },
        trims: Trims::default(),
        let_pattern: Walker::new(stop_let_pattern, false),
        let_type: Walker::new(stop_let_type, true),
        cond_value: Walker::new(stop_cond_value, false),
        brace_semi: Walker::new(stop_brace_semi, false),
        let_statement: Walker::new(stop_let_statement, false),
        semi_rbrace: Walker::new(stop_semi_rbrace, false),
        for_in: Walker::new(stop_for_in, false),
        match_open: Walker::new(stop_match_open, false),
        expression: Walker::new(stop_expression, false),
        next_brace: NextOf { unit: LBRACE, from: 0, found: None },
        parens: Matcher::new(LPAREN, RPAREN),
        brackets: Matcher::new(LBRACK, RBRACK),
        turbofish: Matcher::new(LT, GT),
        chains: HashMap::new(),
        callees: HashMap::new(),
        args: HashMap::new(),
        first_text: HashMap::new(),
        enclosing: Enclosing::default(),
        walks: HashMap::new(),
        arms: HashMap::new(),
    };

    for f in &scopes.fns {
        for (a, b) in r.split_top(f.from as usize + 1, f.params_end as usize, true) {
            r.param(a, b, BindingKind::Param, (f.body as usize, f.to as usize), None);
        }
    }

    let mut i = code.iter().position(|&c| c == BAR);
    while let Some(bar) = i {
        let mut next_from = bar + 1;
        // `||` (no parameters, or an `or`) and `|=`.
        if is(code, bar + 1, BAR) {
            next_from = bar + 2;
        } else if !is(code, bar + 1, EQ) && opens_closure(code, bar) {
            let mut end: Option<usize> = None;
            let mut depth: i64 = 0;
            let mut j = bar + 1;
            while j < n && j < bar + 2000 {
                let c = code[j];
                if is_opener(c) {
                    match scopes.close.get(j) {
                        Some(e) => {
                            j = e + 1;
                            continue;
                        }
                        None => break,
                    }
                }
                if c == LT {
                    depth += 1;
                } else if c == GT && before(code, j) != Some(MINUS) && before(code, j) != Some(EQ) {
                    depth -= 1;
                } else if c == BAR && depth <= 0 {
                    end = Some(j);
                    break;
                } else if matches!(c, SEMI | RPAREN | RBRACK | RBRACE) {
                    break;
                }
                j += 1;
            }
            if let Some(end) = end {
                let b = skip_space(code, end + 1);
                let body_end = if starts_with(code, b, b"->") {
                    match r.next_brace.find(code, b) {
                        Some(brace) => scopes.close.get(brace).unwrap_or(n),
                        None => n,
                    }
                } else if is(code, b, LBRACE) {
                    scopes.close.get(b).unwrap_or(n)
                } else {
                    r.expression.find(&r.cx, b)
                };
                let params = r.split_top(bar + 1, end, true);
                // One parameter is what the call it is handed to passes it.
                let callee = if params.len() == 1 { r.closure_callee(bar) } else { None };
                for (s, e) in params {
                    r.param(s, e, BindingKind::Closure, (end + 1, body_end), callee.clone());
                }
                // The body is read on: closures nest.
                next_from = end + 1;
            }
        }
        i = code.get(next_from..).and_then(|t| t.iter().position(|&c| c == BAR)).map(|k| next_from + k);
    }

    for at in keyword_offsets(code, b"let") {
        let cond = ends_with_condition(code, at);
        // The pattern: up to a top-level `=` (no `==` or `=>`), a `:` (no `::`), or a `;`.
        let pat_from = at + 3;
        let pat_end = r.let_pattern.find(&r.cx, pat_from);
        if pat_end >= n {
            continue;
        }
        let mut ty: Option<RustStr> = None;
        let mut eq: Option<usize> = if is(code, pat_end, EQ) { Some(pat_end) } else { None };
        if is(code, pat_end, COLON) {
            let type_end = r.let_type.find(&r.cx, pat_end + 1);
            if type_end >= n {
                continue;
            }
            ty = Some(r.trims.trim(code, pat_end + 1, type_end));
            if is(code, type_end, EQ) {
                eq = Some(type_end);
            }
        }
        let simple = simple_name(code, pat_from, pat_end, true);
        if cond {
            let Some(eq) = eq else { continue };
            // The value is matched up to the body's `{` or the next condition of a chain.
            let value_end = r.cond_value.find(&r.cx, eq + 1);
            let scrutinee = r.trims.trim(code, eq + 1, value_end);
            let open = if is(code, value_end, LBRACE) { value_end } else { r.brace_semi.find(&r.cx, value_end) };
            if !is(code, open, LBRACE) {
                continue;
            }
            let to = scopes.close.get(open).unwrap_or(n);
            r.bind_pattern(pat_from, pat_end, Emit { kind: BindingKind::Cond, from: value_end, to, scrutinee: Some(scrutinee), callee: None });
            continue;
        }
        // A statement: up to its `;`, past a `let … else { … }`'s block.
        let mut init_end = n;
        let stmt_end;
        if let Some(eq) = eq {
            let stop = r.let_statement.find(&r.cx, eq + 1);
            init_end = stop;
            if is(code, stop, b'e' as u16) {
                let open = skip_space(code, stop + 4);
                let else_end = if is(code, open, LBRACE) { scopes.close.get(open).unwrap_or(n) } else { n };
                let semi = skip_space(code, else_end + 1);
                stmt_end = if is(code, semi, SEMI) { semi } else { else_end };
            } else {
                stmt_end = stop;
            }
        } else {
            stmt_end = r.semi_rbrace.find(&r.cx, pat_end);
        }
        let Some(block) = block_at(scopes, at as f64) else { continue };
        let scope = (stmt_end + 1, block.1);
        let init = eq.map(|eq| r.trims.trim(code, eq + 1, init_end));
        if let Some((x, y)) = simple {
            if is_binding_name(&code[x..y]) {
                let b = RustBinding {
                    at: x as u32,
                    kind: BindingKind::Let,
                    from: scope.0 as u32,
                    to: scope.1 as u32,
                    init: if ty.is_none() { init } else { None },
                    ty,
                    site: None,
                    scrutinee: None,
                    callee: None,
                };
                r.add(&code[x..y], b);
            }
            continue;
        }
        r.bind_pattern(pat_from, pat_end, Emit { kind: BindingKind::Let, from: scope.0, to: scope.1, scrutinee: init, callee: None });
    }

    for m in keyword_offsets(code, b"for") {
        let p = skip_space(code, m + 3);
        // `for<'a>` binds lifetimes; `impl Trait for Type {` no names.
        if is(code, p, LT) {
            continue;
        }
        let in_at = r.for_in.find(&r.cx, p);
        if !is(code, in_at, b'i' as u16) {
            continue;
        }
        let open = r.brace_semi.find(&r.cx, in_at + 2);
        if !is(code, open, LBRACE) {
            continue;
        }
        // What the loop iterates is its bindings' scrutinee.
        let scrutinee = r.trims.trim(code, in_at + 2, open);
        let to = scopes.close.get(open).unwrap_or(n);
        r.bind_pattern(p, in_at, Emit { kind: BindingKind::For, from: open, to, scrutinee: Some(scrutinee), callee: None });
    }

    for m in keyword_offsets(code, b"match") {
        let from = m + 5;
        let open = r.match_open.find(&r.cx, from);
        if !is(code, open, LBRACE) {
            continue;
        }
        let scrutinee = r.trims.trim(code, from, open);
        if matches!(scrutinee, RustStr::Code(a, b) if a == b) {
            continue;
        }
        // The arms depend on the body alone: a run of `match`es before one `{` reads them once.
        let arms = match r.arms.get(&open) {
            Some(a) if tables_mode() != Tables::Never => a.clone(),
            _ => {
                let a = Rc::new(match_arms(&mut r, open));
                r.arms.insert(open, a.clone());
                a
            }
        };
        for (raw, from, to) in arms.iter() {
            let e = Emit { kind: BindingKind::Arm, from: *from as usize, to: *to as usize, scrutinee: Some(scrutinee.clone()), callee: None };
            r.emit_all(std::slice::from_ref(raw), &e);
        }
    }

    if r.too_deep {
        return None;
    }
    let Reader { names, by_name, .. } = r;
    let mut steps = Vec::with_capacity(names.len());
    let mut ats = Vec::with_capacity(names.len());
    let mut shared = Vec::with_capacity(names.len());
    for (_, list) in &names {
        let spans: Vec<(i64, i64, i64)> = list.iter().map(|b| (b.from as i64, b.to as i64 - 1, b.at as i64)).collect();
        steps.push(Steps::build(&spans));
        ats.push(list.iter().map(|b| b.at).collect());
        let mut m: HashMap<(u32, u32, BindingKind), u32> = HashMap::new();
        for b in list {
            *m.entry((b.from, b.to, b.kind)).or_default() += 1;
        }
        shared.push(m);
    }
    Some(Bindings { names, by_name, steps, ats, shared })
}

// ---------------------------------------------------------------------------
// The queries

/// The answer of a stabbing query as a step function of an integer offset: over intervals
/// `[lo, hi]` (inclusive), the one holding the offset with the greatest key, the first in the
/// list on a tie (the reference's loops keep the first best under a strict `>`).
struct Steps {
    starts: Vec<i64>,
    answers: Vec<u32>,
}

impl Steps {
    fn build(spans: &[(i64, i64, i64)]) -> Steps {
        let mut order: Vec<usize> = (0..spans.len()).filter(|&k| spans[k].0 <= spans[k].1).collect();
        order.sort_by_key(|&k| spans[k].0);
        let mut points: Vec<i64> = Vec::with_capacity(order.len() * 2);
        for &k in &order {
            points.push(spans[k].0);
            points.push(spans[k].1 + 1);
        }
        points.sort_unstable();
        points.dedup();
        // A max-heap of (key, earliest index first, end).
        let mut heap: BinaryHeap<(i64, std::cmp::Reverse<usize>, i64)> = BinaryHeap::new();
        let mut next = 0;
        let mut starts = Vec::with_capacity(points.len());
        let mut answers = Vec::with_capacity(points.len());
        for &x in &points {
            while next < order.len() && spans[order[next]].0 <= x {
                let k = order[next];
                heap.push((spans[k].2, std::cmp::Reverse(k), spans[k].1));
                next += 1;
            }
            while heap.peek().is_some_and(|&(_, _, hi)| hi < x) {
                heap.pop();
            }
            starts.push(x);
            answers.push(heap.peek().map_or(NONE, |&(_, std::cmp::Reverse(k), _)| k as u32));
        }
        Steps { starts, answers }
    }

    fn at(&self, x: i64) -> Option<usize> {
        let k = self.starts.partition_point(|&s| s <= x);
        if k == 0 {
            return None;
        }
        let a = self.answers[k - 1];
        (a != NONE).then_some(a as usize)
    }
}

/// An offset the step functions answer: an integer within ±2^53 (-0 is 0).
fn integral(x: f64) -> Option<i64> {
    (x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_992.0).then_some(x as i64)
}

/// `rustImplAt(scopes, offset)`: the innermost `impl` or `trait` body around `offset`, as its
/// place in `scopes.impls` (`undefined`: None).
pub fn rust_impl_at(scopes: &RustScopes, offset: f64) -> Option<usize> {
    if let Some(x) = integral(offset) {
        let steps = scopes.impl_steps.get_or_init(|| {
            Steps::build(&scopes.impls.iter().map(|b| (b.from as i64 + 1, b.to as i64 - 1, b.from as i64)).collect::<Vec<_>>())
        });
        return steps.at(x);
    }
    let mut best: Option<usize> = None;
    for (k, b) in scopes.impls.iter().enumerate() {
        if offset > b.from as f64 && offset < b.to as f64 && best.is_none_or(|j| b.from > scopes.impls[j].from) {
            best = Some(k);
        }
    }
    best
}

/// `rustFnAt(scopes, offset)`: the innermost function with a body around `offset`, as its place
/// in `scopes.fns`.
pub fn rust_fn_at(scopes: &RustScopes, offset: f64) -> Option<usize> {
    if let Some(x) = integral(offset) {
        let steps = scopes.fn_steps.get_or_init(|| Steps::build(&scopes.fns.iter().map(|f| (f.from as i64, f.to as i64, f.from as i64)).collect::<Vec<_>>()));
        return steps.at(x);
    }
    let mut best: Option<usize> = None;
    for (k, f) in scopes.fns.iter().enumerate() {
        if offset >= f.from as f64 && offset <= f.to as f64 && best.is_none_or(|j| f.from > scopes.fns[j].from) {
            best = Some(k);
        }
    }
    best
}

/// `rustBindingAt(scopes, name, offset)`: the binding of `name` in scope at `offset` (its place in
/// the name's list) and whether an alternative binds it there too; `Some(None)` is `undefined`,
/// `None` not exact.
pub fn rust_binding_at(scopes: &RustScopes, name: &str, offset: f64) -> Option<Option<(usize, bool)>> {
    let b = scopes.bindings()?;
    let Some(&k) = b.by_name.get(name) else { return Some(None) };
    // `offset >= from && offset < to` over integer ends holds of a number exactly when it holds
    // of the number's floor.
    if offset.is_nan() || offset.is_infinite() {
        return Some(None);
    }
    let x = offset.floor();
    if x.abs() > 9_007_199_254_740_992.0 {
        return Some(None);
    }
    let Some(best) = b.steps[k].at(x as i64) else { return Some(None) };
    let list = &b.names[k].1;
    let w = &list[best];
    let ambiguous = matches!(w.kind, BindingKind::Arm | BindingKind::Cond | BindingKind::Let) && b.shared[k].get(&(w.from, w.to, w.kind)).copied().unwrap_or(0) >= 2;
    Some(Some((best, ambiguous)))
}

/// `rustBindsNameAt(scopes, name, offset)`: whether a pattern writes `name` at `offset` to bind
/// it; None: not exact.
pub fn rust_binds_name_at(scopes: &RustScopes, name: &str, offset: f64) -> Option<bool> {
    let b = scopes.bindings()?;
    let Some(&k) = b.by_name.get(name) else { return Some(false) };
    Some(integral(offset).is_some_and(|x| x >= 0 && x <= u32::MAX as i64 && b.ats[k].contains(&(x as u32))))
}

/// `splitRustTopLevel(text, sep)`: the trimmed parts, as spans of `text`, empty ones left out.
pub fn split_rust_top_level(text: &[u16], sep: &[u16]) -> Vec<(usize, usize)> {
    let sep = if sep.len() == 1 { Some(sep[0]) } else { None };
    let mut parts = Vec::new();
    let mut depth: i64 = 0;
    let mut start = 0;
    for i in 0..text.len() {
        let c = text[i];
        if matches!(c, LPAREN | LBRACK | LBRACE | LT) {
            depth += 1;
        } else if matches!(c, RPAREN | RBRACK | RBRACE) || (c == GT && before(text, i) != Some(MINUS) && before(text, i) != Some(EQ)) {
            depth -= 1;
        } else if Some(c) == sep && depth == 0 {
            parts.push((start, i));
            start = i + 1;
        }
    }
    parts.push((start, text.len()));
    parts.into_iter().map(|(a, b)| trim_span(text, a, b)).filter(|&(a, b)| a < b).collect()
}

/// `rustBoundsOf(name, items)`: the bounds a generic parameter `name` is declared with in the
/// items' generics and `where` clauses (each a piece of an item's text), or None (`undefined`)
/// when no generics list declares it.
pub fn rust_bounds_of(name: &[u16], items: &[(&[u16], &[u16])]) -> Option<Vec<Vec<u16>>> {
    let mut declared = false;
    let mut bounds: Vec<Vec<u16>> = Vec::new();
    let take = |text: &[u16], bounds: &mut Vec<Vec<u16>>| {
        for (a, b) in split_rust_top_level(text, &[b'+' as u16]) {
            let part = &text[a..b];
            let rest = &part[strip_for_prefix(part)..];
            let (x, y) = crate::jsstring::trim(rest);
            let bound = &rest[x..y];
            if bound.is_empty() || bound[0] == b'?' as u16 || bound[0] == APOS {
                continue;
            }
            bounds.push(bound.to_vec());
        }
    };
    for &(generics, _) in items {
        for (a, b) in split_rust_top_level(generics, &[COMMA]) {
            let part = &generics[a..b];
            // `/^([A-Za-z_]\w*)\s*(?::([\s\S]*?))?(?:=[\s\S]*)?$/`.
            let Some(e) = ident_at(part, 0) else { continue };
            let mut q = e;
            while q < part.len() && is_space(part[q]) {
                q += 1;
            }
            // The group is tried first: a `:` there, then the lazy text up to the first `=` (where
            // the last group takes the rest) or the end. Without it, an `=` or the end must
            // follow; a shorter name or white-space run leaves a word unit or white space there,
            // which neither is.
            let bound: Option<Option<&[u16]>> = if part.get(q) == Some(&COLON) {
                let to = part[q + 1..].iter().position(|&c| c == EQ).map_or(part.len(), |k| q + 1 + k);
                Some(Some(&part[q + 1..to]))
            } else if q == part.len() || part[q] == EQ {
                Some(None)
            } else {
                None
            };
            let Some(bound) = bound else { continue };
            if &part[..e] != name {
                continue;
            }
            declared = true;
            if let Some(t) = bound {
                if !t.is_empty() {
                    take(t, &mut bounds);
                }
            }
        }
    }
    if !declared {
        return None;
    }
    for &(_, where_) in items {
        for (a, b) in split_rust_top_level(where_, &[COMMA]) {
            let part = &where_[a..b];
            // `/^([A-Za-z_]\w*)\s*:([\s\S]*)$/`.
            let Some(e) = ident_at(part, 0) else { continue };
            let mut q = e;
            while q < part.len() && is_space(part[q]) {
                q += 1;
            }
            if part.get(q) != Some(&COLON) || &part[..e] != name {
                continue;
            }
            take(&part[q + 1..], &mut bounds);
        }
    }
    Some(bounds)
}

/// `/^for\s*<[^>]*>\s*/`: the length of the prefix the replace removes (0: no match). `[^>]*`
/// can only end at the first `>` after the `<`, and both white-space runs take their whole run.
fn strip_for_prefix(t: &[u16]) -> usize {
    if !starts_with(t, 0, b"for") {
        return 0;
    }
    let mut i = 3;
    while i < t.len() && is_space(t[i]) {
        i += 1;
    }
    if t.get(i) != Some(&LT) {
        return 0;
    }
    let Some(k) = t[i + 1..].iter().position(|&c| c == GT) else { return 0 };
    let mut j = i + 1 + k + 1;
    while j < t.len() && is_space(t[j]) {
        j += 1;
    }
    j
}

// ---------------------------------------------------------------------------
// The debug entry (`debugResolveLookup`)

fn push_units_json(out: &mut String, u: &[u16]) {
    out.push_str(&String::from_utf16(&crate::jsstring::json_stringify(u)).expect("JSON.stringify writes no lone surrogate"));
}

fn push_str_json(out: &mut String, scopes: &RustScopes, s: &RustStr) {
    push_units_json(out, &scopes.text(s));
}

fn push_list<T>(out: &mut String, items: &[T], mut f: impl FnMut(&mut String, &T)) {
    out.push('[');
    for (k, x) in items.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        f(out, x);
    }
    out.push(']');
}

/// The scopes as the reference's `JSON.stringify` writes its object, `close` as its entries.
pub fn scopes_json(scopes: &RustScopes) -> String {
    let mut out = String::from("{\"code\":");
    push_units_json(&mut out, &scopes.code);
    out.push_str(",\"lineStarts\":");
    push_list(&mut out, &scopes.line_starts, |o, x| o.push_str(&x.to_string()));
    out.push_str(",\"fns\":");
    push_list(&mut out, &scopes.fns, |o, f| {
        o.push_str(&format!("{{\"at\":{},\"generics\":", f.at));
        push_str_json(o, scopes, &f.generics);
        o.push_str(",\"where\":");
        push_str_json(o, scopes, &f.where_);
        o.push_str(&format!(",\"from\":{},\"to\":{},\"paramsEnd\":{},\"body\":{}}}", f.from, f.to, f.params_end, f.body));
    });
    out.push_str(",\"impls\":");
    push_list(&mut out, &scopes.impls, |o, b| {
        o.push_str(&format!("{{\"at\":{},\"kind\":\"{}\",\"generics\":", b.at, if b.kind == ImplKind::Impl { "impl" } else { "trait" }));
        push_str_json(o, scopes, &b.generics);
        o.push_str(",\"where\":");
        push_str_json(o, scopes, &b.where_);
        o.push_str(&format!(",\"from\":{},\"to\":{}}}", b.from, b.to));
    });
    out.push_str(",\"close\":");
    push_list(&mut out, &scopes.close.pairs, |o, &(a, b)| o.push_str(&format!("[{a},{b}]")));
    out.push_str(",\"events\":");
    push_list(&mut out, &scopes.events, |o, x| o.push_str(&x.to_string()));
    out.push_str(",\"openAfter\":");
    push_list(&mut out, &scopes.open_after, |o, x| o.push_str(&x.to_string()));
    out.push_str(",\"bindings\":null}");
    out
}

/// A binding as the reference's `JSON.stringify` writes it.
pub fn binding_json(out: &mut String, scopes: &RustScopes, b: &RustBinding) {
    out.push_str(&format!("{{\"at\":{},\"kind\":\"{}\",\"from\":{},\"to\":{}", b.at, b.kind.name(), b.from, b.to));
    if let Some(t) = &b.ty {
        out.push_str(",\"type\":");
        push_str_json(out, scopes, t);
    }
    if let Some(t) = &b.init {
        out.push_str(",\"init\":");
        push_str_json(out, scopes, t);
    }
    if let Some(s) = &b.site {
        out.push_str(",\"site\":{\"path\":");
        push_units_json(out, &s.path.encode_utf16().collect::<Vec<u16>>());
        if let Some(i) = s.index {
            out.push_str(&format!(",\"index\":{i}"));
        }
        if let Some(f) = &s.field {
            out.push_str(",\"field\":");
            push_units_json(out, &f.encode_utf16().collect::<Vec<u16>>());
        }
        out.push('}');
    }
    if let Some(t) = &b.scrutinee {
        out.push_str(",\"scrutinee\":");
        push_str_json(out, scopes, t);
    }
    if let Some(c) = &b.callee {
        out.push_str(",\"callee\":{\"receiver\":");
        push_str_json(out, scopes, &c.receiver);
        out.push_str(",\"method\":");
        push_units_json(out, &c.method.encode_utf16().collect::<Vec<u16>>());
        out.push_str(&format!(",\"arg\":{}}}", c.arg));
    }
    out.push('}');
}

/// The bindings as `[...scopes.bindings]` writes them, or `null` (not exact).
pub fn bindings_json(scopes: &RustScopes) -> String {
    let Some(b) = scopes.bindings() else { return "null".into() };
    let mut out = String::new();
    push_list(&mut out, &b.names, |o, (name, list)| {
        o.push('[');
        push_units_json(o, &name.encode_utf16().collect::<Vec<u16>>());
        o.push(',');
        push_list(o, list, |o, x| binding_json(o, scopes, x));
        o.push(']');
    });
    out
}

/// A number of the queries: a JSON number, or a string `NaN`, `Infinity`, `-Infinity`, `-0`.
fn query_number(j: &super::json::Json) -> Result<f64, String> {
    use super::json::Json;
    match j {
        Json::Num(x) => Ok(*x),
        Json::Str(s) => match s.as_str() {
            "NaN" => Ok(f64::NAN),
            "Infinity" => Ok(f64::INFINITY),
            "-Infinity" => Ok(f64::NEG_INFINITY),
            "-0" => Ok(-0.0),
            other => other.parse::<f64>().map_err(|_| format!("no number {other}")),
        },
        _ => Err("no number".into()),
    }
}

/// One file's answer: the scopes, the bindings and every query asked of them.
fn scopes_answer(source: &[u16], queries: &super::json::Json, out: &mut String) -> Result<(), String> {
    use super::json::Json;
    let scopes = read_rust_scopes(source);
    let lite = queries.get("lite").and_then(Json::as_bool).unwrap_or(false);
    out.push_str("{\"scopes\":");
    if lite {
        out.push_str("null");
    } else {
        out.push_str(&scopes_json(&scopes));
    }
    let offsets = |key: &str| -> Result<Vec<f64>, String> { queries.get(key).and_then(Json::as_arr).unwrap_or(&[]).iter().map(query_number).collect() };
    let named = |key: &str| -> Result<Vec<(String, f64)>, String> {
        queries
            .get(key)
            .and_then(Json::as_arr)
            .unwrap_or(&[])
            .iter()
            .map(|q| {
                let q = q.as_arr().ok_or("a query is [name, offset]")?;
                Ok((q[0].as_str().ok_or("a name")?.to_string(), query_number(&q[1])?))
            })
            .collect()
    };
    out.push_str(",\"block\":");
    push_list(out, &offsets("block")?, |o, &x| match rust_inner_block_at(&scopes, x) {
        Some((a, b)) => o.push_str(&format!("[{a},{b}]")),
        None => o.push_str("null"),
    });
    out.push_str(",\"impl\":");
    push_list(out, &offsets("impl")?, |o, &x| o.push_str(&rust_impl_at(&scopes, x).map_or(-1, |k| k as i64).to_string()));
    out.push_str(",\"fn\":");
    push_list(out, &offsets("fn")?, |o, &x| o.push_str(&rust_fn_at(&scopes, x).map_or(-1, |k| k as i64).to_string()));
    let at_queries = named("at")?;
    let binds_queries = named("binds")?;
    let read = !at_queries.is_empty() || !binds_queries.is_empty() || queries.get("bindings").and_then(Json::as_bool).unwrap_or(false);
    out.push_str(",\"bindings\":");
    if read && !lite {
        out.push_str(&bindings_json(&scopes));
    } else if read && scopes.bindings().is_none() {
        out.push_str("null");
    } else {
        out.push_str("0");
    }
    out.push_str(",\"at\":");
    if read && scopes.bindings().is_none() {
        out.push_str("null");
    } else {
        push_list(out, &at_queries, |o, (name, x)| match rust_binding_at(&scopes, name, *x).unwrap() {
            Some((k, amb)) => o.push_str(&format!("[{k},{}]", u8::from(amb))),
            None => o.push_str("null"),
        });
    }
    out.push_str(",\"binds\":");
    if read && scopes.bindings().is_none() {
        out.push_str("null");
    } else {
        push_list(out, &binds_queries, |o, (name, x)| o.push_str(if rust_binds_name_at(&scopes, name, *x).unwrap() { "1" } else { "0" }));
    }
    out.push('}');
    Ok(())
}

/// `qtime:rustScopes` (the growth run): per text, `[ms reading the scopes, the bindings and the
/// lookups' indexes, ms answering the queries]`, the queries as `rustScopes` takes them, their
/// answers not written.
fn query_times(data: &[u8], arg: &str) -> Result<String, String> {
    use super::json::Json;
    let texts = unframe(data)?;
    let queries = super::json::parse(arg)?;
    let mut out = String::from("[");
    for (k, t) in texts.iter().enumerate() {
        let q = queries.as_arr().and_then(|a| a.get(k)).ok_or("a query object per text")?;
        let nums = |key: &str| -> Result<Vec<f64>, String> { q.get(key).and_then(Json::as_arr).unwrap_or(&[]).iter().map(query_number).collect() };
        let named = |key: &str| -> Result<Vec<(String, f64)>, String> {
            q.get(key)
                .and_then(Json::as_arr)
                .unwrap_or(&[])
                .iter()
                .map(|p| {
                    let p = p.as_arr().ok_or("[name, offset]")?;
                    Ok((p[0].as_str().ok_or("a name")?.to_string(), query_number(&p[1])?))
                })
                .collect()
        };
        let (block, imp, fns, at, binds) = (nums("block")?, nums("impl")?, nums("fn")?, named("at")?, named("binds")?);
        let t0 = std::time::Instant::now();
        let scopes = read_rust_scopes(t);
        std::hint::black_box(scopes.bindings().is_some());
        // The lookups' indexes are built here, so the second figure is the lookups alone.
        std::hint::black_box((rust_fn_at(&scopes, 0.0), rust_impl_at(&scopes, 0.0)));
        let t1 = std::time::Instant::now();
        let mut sink = 0usize;
        for &x in &block {
            sink += rust_inner_block_at(&scopes, x).map_or(0, |b| b.0);
        }
        for &x in &imp {
            sink += rust_impl_at(&scopes, x).unwrap_or(0);
        }
        for &x in &fns {
            sink += rust_fn_at(&scopes, x).unwrap_or(0);
        }
        for (n, x) in &at {
            sink += rust_binding_at(&scopes, n, *x).flatten().map_or(0, |b| b.0);
        }
        for (n, x) in &binds {
            sink += usize::from(rust_binds_name_at(&scopes, n, *x).unwrap_or(false));
        }
        std::hint::black_box(sink);
        let t2 = std::time::Instant::now();
        if k > 0 {
            out.push(',');
        }
        out.push_str(&format!("[{},{}]", (t1 - t0).as_secs_f64() * 1000.0, (t2 - t1).as_secs_f64() * 1000.0));
    }
    out.push(']');
    Ok(out)
}

/// Texts framed as `debugResolveLookup` hands them: per text its length in units (a u32,
/// little-endian), then its units (UTF-16LE).
fn unframe(data: &[u8]) -> Result<Vec<Vec<u16>>, String> {
    let mut texts = Vec::new();
    let mut k = 0;
    while k < data.len() {
        let len = u32::from_le_bytes(data.get(k..k + 4).ok_or("a short frame")?.try_into().unwrap()) as usize;
        k += 4;
        let bytes = data.get(k..k + 2 * len).ok_or("a short text")?;
        texts.push(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect());
        k += 2 * len;
    }
    Ok(texts)
}

/// The steps (`debugResolveLookup`), each over texts framed as [`unframe`] reads them; the answer
/// is a JSON list, one entry per call:
/// - `rustScopes`: per text, `arg` a JSON list of query objects, one per text (`block`, `impl`,
///   `fn`: offsets; `at`, `binds`: `[name, offset]` pairs; `bindings: true` to read them with no
///   query; `lite: true` to leave the scopes and bindings out); the answer
///   `{scopes, block, impl, fn, bindings, at, binds}`: the scopes and bindings as the reference
///   writes them (`close` and the bindings `Map` as entries, the bindings `null` when not exact,
///   `0` when not read), a block `[open, close]` or `null`, an `impl` or `fn` as its place in the
///   scopes' list (-1: undefined), a binding `[place in the name's list, ambiguous]` or `null`,
///   `binds` 1 or 0, and `at` and `binds` `null` when not exact;
/// - `blankRustCode`: per text, the blanked text as a JSON string;
/// - `splitRustTopLevel`: texts in pairs (text, separator), per pair the parts;
/// - `rustBoundsOf`: `arg` a JSON list of item counts; per call the name, then the generics and
///   `where` of each item; per call the bounds or `null` (undefined).
///
/// `tables:always:` or `tables:never:` before a name answers it with the walks' tables always or
/// never; `time:` before it, the milliseconds the port took (answers written as JSON included);
/// `qtime:rustScopes`, per text, the milliseconds reading and answering the queries apart.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let mut rest = name;
    let mut timed = false;
    let mut mode = Tables::Auto;
    if name == "qtime:rustScopes" {
        return Some(query_times(data, arg));
    }
    loop {
        if let Some(r) = rest.strip_prefix("time:") {
            timed = true;
            rest = r;
        } else if let Some(r) = rest.strip_prefix("tables:always:") {
            mode = Tables::Always;
            rest = r;
        } else if let Some(r) = rest.strip_prefix("tables:never:") {
            mode = Tables::Never;
            rest = r;
        } else {
            break;
        }
    }
    if !matches!(rest, "rustScopes" | "blankRustCode" | "splitRustTopLevel" | "rustBoundsOf") {
        return None;
    }
    let run = || -> Result<String, String> {
        let texts = unframe(data)?;
        let previous = set_tables(mode);
        let t0 = std::time::Instant::now();
        let mut out = String::from("[");
        let result = (|| -> Result<(), String> {
            match rest {
                "rustScopes" => {
                    let queries = if arg.is_empty() { super::json::Json::Arr(vec![]) } else { super::json::parse(arg)? };
                    let empty = super::json::Json::Obj(vec![]);
                    for (k, t) in texts.iter().enumerate() {
                        if k > 0 {
                            out.push(',');
                        }
                        let q = queries.as_arr().and_then(|a| a.get(k)).unwrap_or(&empty);
                        scopes_answer(t, q, &mut out)?;
                    }
                }
                "blankRustCode" => {
                    for (k, t) in texts.iter().enumerate() {
                        if k > 0 {
                            out.push(',');
                        }
                        push_units_json(&mut out, &blank_rust_code(t));
                    }
                }
                "splitRustTopLevel" => {
                    for (k, pair) in texts.chunks(2).enumerate() {
                        if k > 0 {
                            out.push(',');
                        }
                        let (text, sep) = (&pair[0], pair.get(1).ok_or("a text without its separator")?);
                        push_list(&mut out, &split_rust_top_level(text, sep), |o, &(a, b)| push_units_json(o, &text[a..b]));
                    }
                }
                "rustBoundsOf" => {
                    let counts = super::json::parse(arg)?;
                    let counts = counts.as_arr().ok_or("item counts")?;
                    let mut k = 0;
                    for (c, count) in counts.iter().enumerate() {
                        let count = count.as_f64().ok_or("a count")? as usize;
                        if c > 0 {
                            out.push(',');
                        }
                        let name = texts.get(k).ok_or("a name")?;
                        let mut items: Vec<(&[u16], &[u16])> = Vec::new();
                        for i in 0..count {
                            let g = texts.get(k + 1 + 2 * i).ok_or("generics")?;
                            let w = texts.get(k + 2 + 2 * i).ok_or("where")?;
                            items.push((g, w));
                        }
                        k += 1 + 2 * count;
                        match rust_bounds_of(name, &items) {
                            Some(b) => push_list(&mut out, &b, |o, x| push_units_json(o, x)),
                            None => out.push_str("null"),
                        }
                    }
                }
                _ => unreachable!(),
            }
            Ok(())
        })();
        set_tables(previous);
        result?;
        out.push(']');
        if timed {
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            std::hint::black_box(out);
            return Ok(format!("{ms}"));
        }
        Ok(out)
    };
    Some(run())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn blanked(s: &str) -> String {
        String::from_utf16(&blank_rust_code(&u(s))).unwrap()
    }

    /// A binding as `name@at kind [from,to)`, and its extras.
    fn bindings_of(src: &str) -> Vec<String> {
        let s = read_rust_scopes(&u(src));
        let b = s.bindings().expect("exact");
        let mut out = Vec::new();
        for (name, list) in &b.names {
            for x in list {
                let mut line = format!("{name}@{} {} [{},{})", x.at, x.kind.name(), x.from, x.to);
                if let Some(t) = &x.ty {
                    line.push_str(&format!(" type={}", String::from_utf16(&s.text(t)).unwrap()));
                }
                if let Some(t) = &x.init {
                    line.push_str(&format!(" init={}", String::from_utf16(&s.text(t)).unwrap()));
                }
                if let Some(site) = &x.site {
                    line.push_str(&format!(" site={}{}{}", site.path, site.index.map_or(String::new(), |i| format!("#{i}")), site.field.as_ref().map_or(String::new(), |f| format!(".{f}"))));
                }
                if let Some(t) = &x.scrutinee {
                    line.push_str(&format!(" of={}", String::from_utf16(&s.text(t)).unwrap()));
                }
                if let Some(c) = &x.callee {
                    line.push_str(&format!(" callee={}.{}#{}", String::from_utf16(&s.text(&c.receiver)).unwrap(), c.method, c.arg));
                }
                out.push(line);
            }
        }
        out
    }

    #[test]
    fn blanks_comments_strings_and_characters() {
        assert_eq!(blanked("a // b\nc"), "a     \nc");
        assert_eq!(blanked("a /* b /* c */ d */ e"), "a                   e");
        assert_eq!(blanked("x = \"a\\\"b\"; y"), "x = \"    \"; y");
        assert_eq!(blanked("r#\"a\"b\"#; z"), "r#\"   \"#; z");
        assert_eq!(blanked("br##\"q\"#\"##x"), "br##\"   \"##x");
        // `bar"` is no raw string; a lifetime is no character.
        assert_eq!(blanked("bar\"x\""), "bar\" \"");
        assert_eq!(blanked("fn f<'a>(x: &'a T) -> char { 'x' }"), "fn f<'a>(x: &'a T) -> char { ' ' }");
        assert_eq!(blanked("'\\n' '\\u{1F600}'"), "'  ' '         '");
        // An escape whose `'` is past 12 units is left as it is.
        assert_eq!(blanked("'\\u{1F600000000}'"), "'\\u{1F600000000}'");
        // A character outside the BMP.
        assert_eq!(blanked("'\u{1F600}' x"), "'  ' x");
        // An unclosed raw string and block comment blank to the end, newlines kept.
        assert_eq!(blanked("r\"a\nb"), "r\" \n ");
        assert_eq!(blanked("/* a\nb"), "    \n ");
    }

    /// Line starts and every offset count UTF-16 units: `é` is one, an astral character two.
    #[test]
    fn offsets_are_utf16_units() {
        let s = read_rust_scopes(&u("// é\u{1F600}\nfn f(é: u8) {\n let x = 1; }\n"));
        assert_eq!(s.line_starts, [0, 7, 21, 35]);
        assert_eq!((s.fns[0].at, s.fns[0].from, s.fns[0].body), (7, 11, 19));
        assert_eq!(bindings_of("// é\u{1F600}\nfn f() { let x = 1; }"), ["x@20 let [26,27) init=1"]);
    }

    #[test]
    fn reads_functions_and_impls() {
        let s = read_rust_scopes(&u("impl<T: A> S<T> where T: B { fn f<U>(&self, u: U) -> T where U: C { x } }\ntrait Q<X>: R { fn g(); }"));
        assert_eq!(s.impls.len(), 2);
        assert_eq!(String::from_utf16(&s.text(&s.impls[0].generics)).unwrap(), "T: A");
        assert_eq!(String::from_utf16(&s.text(&s.impls[0].where_)).unwrap(), " T: B ");
        assert_eq!(s.impls[1].kind, ImplKind::Trait);
        assert_eq!(s.fns.len(), 1);
        assert_eq!(String::from_utf16(&s.text(&s.fns[0].generics)).unwrap(), "U");
        assert_eq!(String::from_utf16(&s.text(&s.fns[0].where_)).unwrap(), " U: C ");
        // `impl Trait` in a type is no item.
        let s = read_rust_scopes(&u("fn f(x: impl Tr) {} unsafe impl S {} pub default impl T {}"));
        assert_eq!(s.impls.len(), 2);
    }

    /// The reference's own answers on these texts (run through rust-scopes.ts).
    #[test]
    fn reads_bindings() {
        let b = bindings_of("fn f(srv: Server) { if let Some(srv) = spare() { srv.run() } }");
        assert_eq!(b, ["srv@5 param [18,61) type=Server", "srv@32 cond [47,59) site=Some#0 of=spare()"]);
        let b = bindings_of("fn g() { let (k, mut v) = pair; for (i, x) in xs.iter() { } match e { A(y) | B(y) => y, C { z, .. } => 1 } }");
        assert_eq!(
            b,
            [
                "k@14 let [31,107) site=#0 of=pair",
                "v@21 let [31,107) site=#1 of=pair",
                "i@37 for [56,58) site=#0 of=xs.iter()",
                "x@40 for [56,58) site=#1 of=xs.iter()",
                "y@72 arm [82,86) site=A#0 of=e",
                "y@79 arm [82,86) site=B#0 of=e",
                "z@92 arm [100,105) site=C.z of=e",
            ]
        );
        let b = bindings_of("fn h() { rpc.as_mut().is_none_or(|r| r.x); xs.map(|a, b| a); }");
        assert_eq!(b, ["r@34 closure [36,40) callee=rpc.as_mut().is_none_or#0", "a@51 closure [56,58)", "b@54 closure [56,58)"]);
        let b = bindings_of("fn i() { let x: u8 = 1; let y = a.b(); let Some(z) = o else { return }; while let Ok(n) = it.next() && n > 0 { } }");
        assert_eq!(b, ["x@13 let [23,113) type=u8", "y@28 let [38,113) init=a.b()", "z@48 let [71,113) site=Some#0 of=o", "n@85 cond [100,111) site=Ok#0 of=it.next()"]);
        // A receiver broken over lines is read with its white space collapsed; a turbofish is passed.
        let b = bindings_of("fn j() { xs\n    .iter()\n    .map(|a| a)\n    .fold(0, |s, b| s); v.f::<T>(|c| c); }");
        assert_eq!(b, ["a@34 closure [36,38) callee=xs .iter().map#0", "s@54 closure [59,61)", "b@57 closure [59,61)", "c@74 closure [76,78) callee=v.f#0"]);
        // A receiver that starts at a bracket or ends in `?`: the chain's start is the step's own.
        let b = bindings_of("fn h() { (a).m(|x| x); [b]?.n(|y| y); }");
        assert_eq!(b, ["x@16 closure [18,20) callee=(a).m#0", "y@31 closure [33,35) callee=[b]?.n#0"]);
        // A run of `let`s binds each later `let` once per earlier one.
        let b = bindings_of("fn k() { let let let x = 1; }");
        assert_eq!(b, ["let@13 let [27,28) of=1", "let@17 let [27,28) of=1", "let@17 let [27,28) of=1", "x@21 let [27,28) of=1", "x@21 let [27,28) of=1", "x@21 let [27,28) init=1"]);
    }

    #[test]
    fn answers_the_queries() {
        let s = read_rust_scopes(&u("fn f(a: u8) { match a { A(x) | B(x) => x, _ => 0 } }"));
        let at = |name: &str, x: f64| rust_binding_at(&s, name, x).unwrap();
        // Inside the arm `x` is bound by both alternatives: the later, ambiguous.
        let arm = s.code.iter().position(|&c| c == b'=' as u16).unwrap() + 3;
        assert_eq!(at("x", arm as f64), Some((1, true)));
        assert_eq!(at("a", 13.0), Some((0, false)));
        assert_eq!(at("a", 13.5), Some((0, false)));
        // A scope is `[from, to)`: the parameter's ends at the body's `}`.
        assert_eq!((at("a", 12.0), at("a", 50.0), at("a", 51.0), at("a", 11.0)), (Some((0, false)), Some((0, false)), None, None));
        assert_eq!(at("a", f64::NAN), None);
        assert_eq!(at("nope", 13.0), None);
        assert!(rust_binds_name_at(&s, "a", 5.0).unwrap());
        assert!(!rust_binds_name_at(&s, "a", 5.5).unwrap());
        assert_eq!(rust_fn_at(&s, 4.0), Some(0));
        assert_eq!(rust_fn_at(&s, 3.0), None);
        assert_eq!(rust_fn_at(&s, 4.5), Some(0));
        assert_eq!(rust_inner_block_at(&s, 13.0), Some((12, 51)));
        assert_eq!(rust_inner_block_at(&s, 12.0), None);
    }

    #[test]
    fn bounds_and_split() {
        let parts = |t: &str, sep: &str| -> Vec<String> {
            let tu = u(t);
            split_rust_top_level(&tu, &u(sep)).iter().map(|&(a, b)| String::from_utf16(&tu[a..b]).unwrap()).collect()
        };
        assert_eq!(parts("A<B, C>, D(E, F) , ,G", ","), ["A<B, C>", "D(E, F)", "G"]);
        assert_eq!(parts("Fn() -> X, Y", ","), ["Fn() -> X", "Y"]);
        let bounds = |name: &str, items: &[(&str, &str)]| -> Option<Vec<String>> {
            let owned: Vec<(Vec<u16>, Vec<u16>)> = items.iter().map(|(g, w)| (u(g), u(w))).collect();
            let refs: Vec<(&[u16], &[u16])> = owned.iter().map(|(g, w)| (g.as_slice(), w.as_slice())).collect();
            rust_bounds_of(&u(name), &refs).map(|v| v.iter().map(|b| String::from_utf16(b).unwrap()).collect())
        };
        assert_eq!(bounds("T", &[("T: Read + Send + ?Sized + 'a, U = X", "T: for<'b> Into<U>, T::A: B")]), Some(vec!["Read".into(), "Send".into(), "Into<U>".into(), ":A: B".into()]));
        assert_eq!(bounds("U", &[("T, U = X", "U: Y")]), Some(vec!["Y".into()]));
        assert_eq!(bounds("V", &[("T", "V: Y")]), None);
        // `T::A: B` reads `T` bounded by `:A: B`.
        assert_eq!(bounds("T", &[("T", "T::A: B")]), Some(vec![":A: B".into()]));
    }

    /// Every walk with its table gives the scan's answer from every start, on texts of the
    /// walks' vocabulary.
    #[test]
    fn tables_answer_as_the_scans() {
        let alphabet = ["<", ">", "->", "=>", "(", ")", "[", "]", "{", "}", ";", ":", "::", "=", "==", ",", "&&", "else", "in", "where", "x", " ", "}  else", "|", "?", "."];
        let mut seed = 7u64;
        let mut rnd = |k: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % k
        };
        let stops: [(Stop, bool); 10] = [
            (stop_let_pattern, false),
            (stop_let_type, true),
            (stop_cond_value, false),
            (stop_brace_semi, false),
            (stop_let_statement, false),
            (stop_semi_rbrace, false),
            (stop_for_in, false),
            (stop_match_open, false),
            (stop_expression, false),
            (stop_semi_rbrace, true),
        ];
        for _ in 0..3000 {
            let len = rnd(40);
            let text: String = (0..len).map(|_| alphabet[rnd(alphabet.len())]).collect();
            let code = u(&text);
            let close = pair_brackets(&code);
            let cx = Cx { code: &code, close: &close, n: code.len() };
            for &(stop, angles) in &stops {
                let table = if angles { build_angle_walk(&cx, stop) } else { build_walk(&cx, stop) };
                for from in 0..code.len() {
                    let mut steps = 0;
                    let want = walk_top(&cx, from, code.len(), angles, &|i| stop(&code, i), &mut steps);
                    assert_eq!(table[from] as usize, want, "{text:?} from {from} angles {angles}");
                }
            }
            let mut a = AngleClose { steps: 0, table: None };
            let mut b = BodyWalk { steps: 0, table: None };
            let mut m = [Matcher::new(LPAREN, RPAREN), Matcher::new(LBRACK, RBRACK), Matcher::new(LT, GT)];
            let scans: Vec<_> = (0..code.len())
                .map(|x| (a.find(&code, x), b.find(&code, &close, x), m.iter_mut().map(|m| m.find(&code, x)).collect::<Vec<_>>()))
                .collect();
            let previous = set_tables(Tables::Always);
            let mut a = AngleClose { steps: 0, table: None };
            let mut b = BodyWalk { steps: 0, table: None };
            let mut m = [Matcher::new(LPAREN, RPAREN), Matcher::new(LBRACK, RBRACK), Matcher::new(LT, GT)];
            for (x, want) in scans.iter().enumerate() {
                if code[x] == LT {
                    assert_eq!(a.find(&code, x), want.0, "{text:?} angle at {x}");
                }
                assert_eq!(b.find(&code, &close, x), want.1, "{text:?} body from {x}");
                for (k, mm) in m.iter_mut().enumerate() {
                    if code[x] == [RPAREN, RBRACK, GT][k] {
                        assert_eq!(mm.find(&code, x), want.2[k], "{text:?} match {k} at {x}");
                    }
                }
            }
            set_tables(previous);
        }
    }

    /// The forward cursor gives the backward search's answer at every bar, in order; a text
    /// longer than the search's 4,000 units shows the bound.
    #[test]
    fn the_enclosing_cursor_answers_as_the_scan() {
        let alphabet = ["(", ")", "[", "]", "{", "}", ";", "|", "x", " ", "))", "(("];
        let mut seed = 5u64;
        let mut rnd = |k: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % k
        };
        for round in 0..2000 {
            let len = if round % 200 == 0 { 4000 } else { rnd(60) };
            let text: String = (0..len).map(|_| alphabet[rnd(alphabet.len())]).collect();
            let code = u(&text);
            let mut cur = Enclosing::default();
            for bar in 0..=code.len() {
                assert_eq!(cur.open_before(&code, bar), open_before_scan(&code, bar), "{text:?} at {bar}");
            }
        }
        // `j > bar - 4000`: an opener 3,999 units back is found, one 4,000 back is not.
        let far = u(&format!("({}|", "x".repeat(4000)));
        let mut cur = Enclosing::default();
        assert_eq!(cur.open_before(&far, 3999), Some(0));
        assert_eq!(cur.open_before(&far, 4000), None);
        assert_eq!(open_before_scan(&far, 3999), Some(0));
        assert_eq!(open_before_scan(&far, 4000), None);
    }

    #[test]
    fn the_next_of_memo_answers_any_order() {
        let t = u("a{b{{c d{");
        let mut m = NextOf { unit: LBRACE, from: 0, found: None };
        for x in [0, 3, 1, 2, 7, 4, 8, 9, 10, 0, 5, 6, 2] {
            let want = t.get(x..).and_then(|r| r.iter().position(|&c| c == LBRACE)).map(|k| x + k);
            assert_eq!(m.find(&t, x), want, "from {x}");
        }
    }

    #[test]
    fn steps_answer_as_the_loops() {
        let mut seed = 11u64;
        let mut rnd = |k: i64| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as i64) % k
        };
        for _ in 0..2000 {
            let k = rnd(12) as usize;
            let spans: Vec<(i64, i64, i64)> = (0..k).map(|_| (rnd(30), rnd(30), rnd(8))).collect();
            let s = Steps::build(&spans);
            for x in -2..33 {
                let mut best: Option<usize> = None;
                for (i, sp) in spans.iter().enumerate() {
                    if x >= sp.0 && x <= sp.1 && best.is_none_or(|j| sp.2 > spans[j].2) {
                        best = Some(i);
                    }
                }
                assert_eq!(s.at(x), best, "{spans:?} at {x}");
            }
        }
    }

    #[test]
    fn deep_patterns_are_not_exact() {
        let deep = format!("fn f() {{ let {}x{} = 1; }}", "(".repeat(MAX_PATTERN_DEPTH + 5), ")".repeat(MAX_PATTERN_DEPTH + 5));
        let s = read_rust_scopes(&u(&deep));
        assert!(rust_binding_at(&s, "x", 10.0).is_none());
        assert!(rust_binds_name_at(&s, "x", 10.0).is_none());
        let shallow = format!("fn f() {{ let {}x{} = 1; }}", "(".repeat(50), ")".repeat(50));
        let s = read_rust_scopes(&u(&shallow));
        assert!(rust_binding_at(&s, "x", 10.0).is_some());
    }

    /// What the port keeps (the walks' tables, the pattern walks and match arms, chains, callees,
    /// counts, trims) changes no answer: every text read with them and with the reference's own
    /// procedure (`Tables::Never`) gives the same scopes and bindings.
    #[test]
    fn what_is_kept_changes_no_answer() {
        let alphabet = [
            "let ", "for ", "match ", "if ", "while ", " in ", "x", "y", "A", "Some", "(", ")", "{", "}", "[", "]", "|", ",", ";", ":", "=", "=>", "->", "@", ".", "::", "<", ">", "?",
            "élet ", "éfor ", "move ", "m(", "else ", "\n", "  ", "_ => 0, ", "ref ",
        ];
        let mut seed = 23u64;
        let mut rnd = |k: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % k
        };
        let answer = |t: &[u16], mode: Tables| {
            let previous = set_tables(mode);
            let s = read_rust_scopes(t);
            let out = format!("{}{}", scopes_json(&s), bindings_json(&s));
            set_tables(previous);
            out
        };
        for round in 0..3000 {
            let len = if round % 100 == 0 { 400 } else { rnd(50) };
            let text: String = (0..len).map(|_| alphabet[rnd(alphabet.len())]).collect();
            let t = u(&text);
            let want = answer(&t, Tables::Never);
            assert_eq!(answer(&t, Tables::Auto), want, "{text:?}");
            assert_eq!(answer(&t, Tables::Always), want, "{text:?}");
        }
        // A run of `match`es before one body, and of `let`s whose patterns end at one `=`.
        for text in ["fn f() { match a + match b + match c { X(p) => p, _ => 0, Y { q, .. } if q => 1 } }", "fn g() { let élet élet élet x = 1; for éfor éfor y in z {} }"] {
            let t = u(text);
            assert_eq!(answer(&t, Tables::Auto), answer(&t, Tables::Never), "{text}");
        }
    }
}
