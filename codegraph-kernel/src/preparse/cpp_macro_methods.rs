//! The C++ methods a file's own function-like macros define, minted where the
//! file invokes the macro at namespace scope: a port of
//! `src/extraction/languages/cpp-macro-methods.ts` (read its header for why;
//! protobuf's descriptor accessors exist only this way).
//!
//! It is no hook: `TreeSitterExtractor` never calls it. `extractFromSource`
//! runs it after a C++ file's extraction, whichever extractor made the result,
//! on the source as written, with the brace scopes of the text C++'s hook
//! writes (`scanCppBraceScopes(preParse(source))`). The kernel runs it after
//! its walker, on request (`extractFileAsWritten`'s seventh argument), where it
//! holds both texts: the macros, the invocations and their expansions are read
//! from the text as written, the scopes and the positions from the text the
//! hook wrote, at the offsets of the text as written (a quirk of the
//! reference where the hook changes the length: kept). The rows follow the
//! walker's, as the reference pushes its nodes and edges after the result's.
//!
//! Each function is a port of one TypeScript function with its name in snake
//! case, on UTF-16 code units (the reference's patterns have no `u` flag), and
//! every pattern is written out by hand as the JavaScript engine matches it,
//! with the reason at the port. The text is converted to units only after the
//! cheap test ([`may_define_cpp_macro_methods`] on the bytes, exact) passes.

use crate::buffers::{edge_kind_index, node_kind_index, EdgeRow, EmitOut, NodeRow, StrRef, BoolFlags, Tables, NONE, NONE_STR};
use crate::ccpp::brace_scopes::{self, NestedIntervals};
use crate::jstext::{is_space, is_word, starts_with_ascii, trim};
use std::collections::{HashMap, HashSet};

/// The names [`debug_step`] answers.
pub const STEPS: &[&str] = &[
    "may_define_cpp_macro_methods",
    "may_define_cpp_macro_methods_bytes",
    "cpp_code_scan",
    "cpp_macro_directives",
    "cpp_macro_invocations",
    "expand_cpp_macro",
    "cpp_definition_heads",
    "qualified_callable_at",
    "body_open_after",
    "cpp_type_text",
    "compose_qualified_name",
    "matching",
    "quoted_end",
    "without_comments",
    "without_line_comment",
    "skip_blank_and_comments",
    "cpp_macro_methods",
];

// --- the module's own character classes ---------------------------------------

/// `isWordStart`: `[A-Za-z_]` (no `$`, nothing past ASCII: this module's own,
/// not cpp-brace-scopes.ts's). `None` is `charCodeAt` past the end (NaN).
#[inline]
fn is_word_start(c: Option<u16>) -> bool {
    matches!(c, Some(0x41..=0x5A | 0x61..=0x7A | 0x5F))
}

/// `isWordChar`: `[A-Za-z0-9_]`.
#[inline]
fn is_word_char(c: Option<u16>) -> bool {
    c.is_some_and(is_word)
}

#[inline]
fn at(text: &[u16], i: usize) -> Option<u16> {
    text.get(i).copied()
}

#[inline]
fn is(text: &[u16], i: usize, ascii: u8) -> bool {
    at(text, i) == Some(u16::from(ascii))
}

/// `indexOf` of an ASCII needle from `from` (`from` past the end finds nothing).
fn index_of(text: &[u16], ascii: &[u8], from: usize) -> Option<usize> {
    if from > text.len() {
        return None;
    }
    crate::jstext::index_of(text, ascii, from)
}

/// `indexOf` of a needle of any units from `from`.
fn index_of_units(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(text.len()));
    }
    let last = text.len().checked_sub(needle.len())?;
    let mut i = from;
    while i <= last {
        i += text[i..=last].iter().position(|&u| u == needle[0])?;
        if text[i..i + needle.len()] == *needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn string_of(units: &[u16]) -> Result<String, String> {
    super::units_to_string(units)
}

// --- the cheap test -----------------------------------------------------------

/// A text the cheap test reads: UTF-16 units, or the UTF-8 bytes of a Rust
/// string. `METHOD_MACRO_CANDIDATE` reads ASCII alone, but for its `^`, which
/// under `m` holds after a line terminator (`\n`, `\r`, U+2028, U+2029), and
/// its classes `[^)\n]` and `[^\n]`, which take any unit but those, so a
/// character outside ASCII is as many bytes as units to them.
trait Candidate {
    fn len(&self) -> usize;
    fn byte(&self, i: usize) -> Option<u8>;
    /// `^` under `m` holds at `i`: the start, or after a line terminator.
    fn line_start(&self, i: usize) -> bool;
    fn find(&self, b: u8, from: usize) -> Option<usize>;
}

impl Candidate for [u16] {
    fn len(&self) -> usize {
        <[u16]>::len(self)
    }
    fn byte(&self, i: usize) -> Option<u8> {
        self.get(i).filter(|&&u| u < 0x80).map(|&u| u as u8)
    }
    fn line_start(&self, i: usize) -> bool {
        i == 0 || crate::jstext::is_line_terminator(self[i - 1])
    }
    fn find(&self, b: u8, from: usize) -> Option<usize> {
        super::find_first(self.get(from..)?, |u| u == u16::from(b)).map(|k| from + k)
    }
}

impl Candidate for [u8] {
    fn len(&self) -> usize {
        <[u8]>::len(self)
    }
    fn byte(&self, i: usize) -> Option<u8> {
        self.get(i).copied().filter(|&b| b < 0x80)
    }
    fn line_start(&self, i: usize) -> bool {
        // U+2028 and U+2029 are E2 80 A8 and E2 80 A9.
        i == 0
            || matches!(self[i - 1], b'\n' | b'\r')
            || (i >= 3 && self[i - 3] == 0xE2 && self[i - 2] == 0x80 && matches!(self[i - 1], 0xA8 | 0xA9))
    }
    fn find(&self, b: u8, from: usize) -> Option<usize> {
        super::find_first(self.get(from..)?, |x| x == b).map(|k| from + k)
    }
}

/// `METHOD_MACRO_CANDIDATE`,
/// `/^[ \t]*#[ \t]*define[ \t]+[A-Za-z_]\w*\([^)\n]*\)((?:[^\n]*\\\r?\n)*[^\n]*)/gm`,
/// matched at `p`: the group's start and the match's end (the group's end).
///
/// Why the engine's match: `[ \t]*`, `[A-Za-z_]\w*` and `[^)\n]*` are greedy
/// runs each followed by a unit outside their class (`#`, `(`, `)`), so none
/// gives anything back; `[ \t]+` the same before a letter. In the group, each
/// iteration's `[^\n]*` can reach no `\n` but its line's, so it gives back to
/// the `\` that stands right before that `\n` (or before a `\r` before it): an
/// iteration takes one line that ends in `\`, `\` CR. The star is greedy and
/// nothing follows the group, so it takes every such line, and the last
/// `[^\n]*` the rest of the next line.
fn candidate_at<S: Candidate + ?Sized>(s: &S, p: usize) -> Option<(usize, usize)> {
    let blank = |i: usize| matches!(s.byte(i), Some(b' ' | b'\t'));
    let mut i = p;
    while blank(i) {
        i += 1;
    }
    if s.byte(i) != Some(b'#') {
        return None;
    }
    i += 1;
    while blank(i) {
        i += 1;
    }
    for &b in b"define" {
        if s.byte(i) != Some(b) {
            return None;
        }
        i += 1;
    }
    if !blank(i) {
        return None;
    }
    while blank(i) {
        i += 1;
    }
    if !matches!(s.byte(i), Some(b'A'..=b'Z' | b'a'..=b'z' | b'_')) {
        return None;
    }
    i += 1;
    while matches!(s.byte(i), Some(b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_')) {
        i += 1;
    }
    if s.byte(i) != Some(b'(') {
        return None;
    }
    i += 1;
    // `[^)\n]*` then `\)`: the first `)` on the line.
    loop {
        match s.byte(i) {
            Some(b')') => break,
            Some(b'\n') => return None,
            _ if i >= s.len() => return None,
            _ => i += 1,
        }
    }
    i += 1;
    let group = i;
    let n = s.len();
    loop {
        let Some(e) = s.find(b'\n', i) else { return Some((group, n)) };
        // The `\` before the `\n` (or before a CR before it), within this line.
        let continued = (e > i && s.byte(e - 1) == Some(b'\\'))
            || (e > i + 1 && s.byte(e - 1) == Some(b'\r') && s.byte(e - 2) == Some(b'\\'));
        if !continued {
            return Some((group, e));
        }
        i = e + 1;
    }
}

/// Whether the group `[from, to)` writes `::` and a `{`.
fn group_defines<S: Candidate + ?Sized>(s: &S, from: usize, to: usize) -> bool {
    let mut colons = false;
    let mut brace = false;
    for i in from..to {
        match s.byte(i) {
            Some(b'{') => brace = true,
            Some(b':') if s.byte(i + 1) == Some(b':') && i + 1 < to => colons = true,
            _ => {}
        }
        if colons && brace {
            return true;
        }
    }
    false
}

/// `mayDefineCppMacroMethods`: `includes('define')`, then every match of
/// `METHOD_MACRO_CANDIDATE` in order (`g`: each search from the last match's
/// end) until one's group holds `::` and `{`. A match starts where `^` holds
/// and `[ \t]*` reaches a `#`, so the candidates are found from each `#`: the
/// run of blanks before it, whose start must be where `^` holds and not before
/// the search's start (`^` cannot hold inside the run, after a blank). Exact on
/// the bytes and on the units alike (see [`Candidate`]).
fn may_define<S: Candidate + ?Sized>(s: &S, has_define: bool) -> bool {
    if !has_define {
        return false;
    }
    // `lastIndex`: where the next search starts.
    let mut last = 0;
    let mut from = 0;
    while let Some(h) = s.find(b'#', from) {
        from = h + 1;
        let mut r = h;
        while r > 0 && matches!(s.byte(r - 1), Some(b' ' | b'\t')) {
            r -= 1;
        }
        if r < last || !s.line_start(r) {
            continue;
        }
        if let Some((group, end)) = candidate_at(s, r) {
            if group_defines(s, group, end) {
                return true;
            }
            last = end;
            from = from.max(end);
        }
    }
    false
}

/// The first test of the pass on the UTF-8 bytes: exact (see [`Candidate`]).
pub fn may_define_cpp_macro_methods(text: &str) -> bool {
    let bytes = text.as_bytes();
    may_define(bytes, contains(bytes, b"define"))
}

/// The same on units (the reference's own reading), for the tests.
fn may_define_units(text: &[u16]) -> bool {
    may_define(text, index_of(text, b"define", 0).is_some())
}

/// `includes(needle)` on the bytes: the needle's first byte found 64 bytes
/// at a time (a test of the whole block first, which the compiler turns
/// into vector compares), then the rest compared.
fn contains(hay: &[u8], needle: &[u8]) -> bool {
    let first = needle[0];
    let mut at = 0;
    let (blocks, _) = hay.as_chunks::<64>();
    for block in blocks {
        if block.iter().fold(false, |any, &c| any | (c == first)) {
            for (k, &c) in block.iter().enumerate() {
                if c == first && hay[at + k..].starts_with(needle) {
                    return true;
                }
            }
        }
        at += 64;
    }
    (at..hay.len()).any(|i| hay[i] == first && hay[i..].starts_with(needle))
}

// --- the scanners ---------------------------------------------------------------

/// `quotedEnd`: past the literal whose quote is at `i`: to its quote or a
/// `\n`, two over a `\` (possibly past the end, then held to the end).
pub fn quoted_end(text: &[u16], i: usize) -> usize {
    let quote = text[i];
    let mut j = i + 1;
    while j < text.len() && text[j] != quote && text[j] != u16::from(b'\n') {
        j += if text[j] == u16::from(b'\\') { 2 } else { 1 };
    }
    text.len().min(j + 1)
}

/// `matching`: the `close` matching the `open` at `text[from]` (literals
/// stepped over), or `None` for -1.
pub fn matching(text: &[u16], from: usize, open: u8, close: u8) -> Option<usize> {
    let (open, close) = (u16::from(open), u16::from(close));
    let mut depth: i64 = 0;
    let mut i = from;
    while i < text.len() {
        let c = text[i];
        if c == u16::from(b'"') || c == u16::from(b'\'') {
            i = quoted_end(text, i) - 1;
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// `skipBlank`: past `/\s/` units (JavaScript's `\s`, one unit at a time).
fn skip_blank(text: &[u16], mut i: usize) -> usize {
    while i < text.len() && is_space(text[i]) {
        i += 1;
    }
    i
}

/// `wordEnd`: the end of the identifier at `i`, or `None` for -1.
fn word_end(text: &[u16], i: usize) -> Option<usize> {
    if !is_word_start(at(text, i)) {
        return None;
    }
    let mut j = i + 1;
    while j < text.len() && is_word(text[j]) {
        j += 1;
    }
    Some(j)
}

/// The `operator` pattern of `qualifiedCallableAt`,
/// `/^operator\s*(\(\s*\)|\[\s*\]|[^\s\w(]+|\w+)\s*\(/` on `text.slice(j)`:
/// the group's range and the offset of the final `(`.
///
/// Why the engine's match: no `\s*` here can profit from giving a space back,
/// since what follows each (`(`, `[`, a unit of the third class, a word unit,
/// `)`, `]`, `(`) is never a space. The alternatives are tried in order at the
/// first unit after the spaces. The third, `[^\s\w(]+`, greedy, is followed by
/// `\s*\(`: a shorter run leaves a unit of its own class next, which is
/// neither a space nor `(`, so giving back never matches; the fourth, `\w+`,
/// the same with a word unit next. A `[` the second cannot take (`[]=`) is the
/// third's.
fn operator_at(text: &[u16], j: usize) -> Option<((usize, usize), usize)> {
    let s = skip_blank(text, j + 8);
    let tail = |g_end: usize| -> Option<usize> {
        let q = skip_blank(text, g_end);
        is(text, q, b'(').then_some(q)
    };
    // `\(\s*\)` and `\[\s*\]`.
    for (o, c) in [(b'(', b')'), (b'[', b']')] {
        if is(text, s, o) {
            let p = skip_blank(text, s + 1);
            if is(text, p, c) {
                if let Some(q) = tail(p + 1) {
                    return Some(((s, p + 1), q));
                }
            }
        }
    }
    // `[^\s\w(]+`.
    let mut r = s;
    while r < text.len() && !is_space(text[r]) && !is_word(text[r]) && text[r] != u16::from(b'(') {
        r += 1;
    }
    if r > s {
        return tail(r).map(|q| ((s, r), q));
    }
    // `\w+`.
    while r < text.len() && is_word(text[r]) {
        r += 1;
    }
    if r > s {
        return tail(r).map(|q| ((s, r), q));
    }
    None
}

/// `qualifiedCallableAt`: the qualified name at `i` an argument list follows,
/// its segments and the offset of the `(`; `None` without one or without `::`.
pub fn qualified_callable_at(text: &[u16], i: usize) -> Option<(Vec<Vec<u16>>, usize)> {
    let mut segments: Vec<Vec<u16>> = Vec::new();
    let mut j = i;
    if starts_with_ascii(text, j, b"::") {
        j = skip_blank(text, j + 2);
    }
    loop {
        if starts_with_ascii(text, j, b"operator") && !is_word_char(at(text, j + 8)) {
            let ((g0, g1), open) = operator_at(text, j)?;
            if segments.is_empty() {
                return None;
            }
            // `op[1].replace(/\s+/g, '')`.
            let mut seg = units("operator");
            seg.extend(text[g0..g1].iter().copied().filter(|&u| !is_space(u)));
            segments.push(seg);
            return Some((segments, open));
        }
        let tilde = is(text, j, b'~');
        let start = if tilde { skip_blank(text, j + 1) } else { j };
        let end = word_end(text, start)?;
        let mut seg = Vec::with_capacity(end - start + 1);
        if tilde {
            seg.push(u16::from(b'~'));
        }
        seg.extend_from_slice(&text[start..end]);
        segments.push(seg);
        let mut k = skip_blank(text, end);
        if is(text, k, b'<') && !tilde {
            let close = matching(text, k, b'<', b'>')?;
            segments.last_mut().expect("a segment").extend_from_slice(&text[k..=close]);
            k = skip_blank(text, close + 1);
        }
        if starts_with_ascii(text, k, b"::") {
            if tilde {
                return None;
            }
            j = skip_blank(text, k + 2);
            continue;
        }
        return (is(text, k, b'(') && segments.len() > 1).then_some((segments, k));
    }
}

/// `bodyOpenAfter`'s word test,
/// `/^(?:const|volatile|override|final|noexcept|throw|[A-Z][A-Z0-9]*_[A-Z0-9_]*)$/`,
/// on a word (`[A-Za-z_]\w*`). Anchored at both ends, so the five keywords
/// are equality; the last alternative holds for a capital first and then only
/// `[A-Z0-9_]` with a `_` among them (`[A-Z0-9]*` stops at the first `_`,
/// which `_` takes, and `[A-Z0-9_]*` the rest).
fn qualifier_word(word: &[u16]) -> bool {
    for kw in [&b"const"[..], b"volatile", b"override", b"final", b"noexcept", b"throw"] {
        if word.len() == kw.len() && starts_with_ascii(word, 0, kw) {
            return true;
        }
    }
    let upper_or_digit = |u: u16| matches!(u, 0x41..=0x5A | 0x30..=0x39);
    matches!(word.first(), Some(0x41..=0x5A))
        && word[1..].iter().all(|&u| upper_or_digit(u) || u == u16::from(b'_'))
        && word[1..].contains(&u16::from(b'_'))
}

/// `bodyOpenAfter`: after a parameter list (from `i`), the offset of the
/// body's `{`, past what a definition writes there; `None` for -1.
pub fn body_open_after(text: &[u16], i: usize) -> Option<usize> {
    let mut j = skip_blank(text, i);
    loop {
        let c = at(text, j);
        if c == Some(u16::from(b'{')) {
            return Some(j);
        }
        if c == Some(u16::from(b'&')) {
            j = skip_blank(text, j + if is(text, j + 1, b'&') { 2 } else { 1 });
            continue;
        }
        if starts_with_ascii(text, j, b"[[") {
            let close = index_of(text, b"]]", j + 2)?;
            j = skip_blank(text, close + 2);
            continue;
        }
        if starts_with_ascii(text, j, b"->") {
            // A trailing return type runs to the body.
            let mut depth: i64 = 0;
            for (k, &d) in text.iter().enumerate().skip(j + 2) {
                if b"(<[".iter().any(|&o| d == u16::from(o)) {
                    depth += 1;
                } else if b")>]".iter().any(|&o| d == u16::from(o)) {
                    depth -= 1;
                } else if d == u16::from(b'{') && depth <= 0 {
                    return Some(k);
                } else if d == u16::from(b';') && depth <= 0 {
                    return None;
                }
            }
            return None;
        }
        let end = word_end(text, j)?;
        let word = &text[j..end];
        if !qualifier_word(word) {
            return None;
        }
        j = skip_blank(text, end);
        let keyword = |kw: &[u8]| word.len() == kw.len() && starts_with_ascii(word, 0, kw);
        if is(text, j, b'(') && !keyword(b"const") && !keyword(b"volatile") && !keyword(b"override") && !keyword(b"final") {
            let close = matching(text, j, b'(', b')')?;
            j = skip_blank(text, close + 1);
        }
    }
}

/// A method definition at the top level of an expansion (`CppDefinitionHead`).
#[derive(Debug, Clone, PartialEq)]
pub struct Head {
    pub receiver: String,
    pub name: String,
    pub return_text: String,
    pub head: String,
}

/// `text.replace(/\s+/g, ' ').trim()`.
fn collapse_spaces(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if is_space(text[i]) {
            while i < text.len() && is_space(text[i]) {
                i += 1;
            }
            out.push(u16::from(b' '));
        } else {
            out.push(text[i]);
            i += 1;
        }
    }
    trim(&out).to_vec()
}

/// `stripCppTemplateArgs`, the walker's port, on the text of `units`.
fn strip_template_args(units: &[u16]) -> Result<String, String> {
    Ok(crate::ccpp::strip_cpp_template_args(&string_of(units)?))
}

/// `cppDefinitionHeads`: the method definitions at the top level of `text`, in order.
pub fn cpp_definition_heads(text: &[u16]) -> Result<Vec<Head>, String> {
    let mut heads = Vec::new();
    let mut segment = 0;
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        if c == u16::from(b'"') || c == u16::from(b'\'') {
            i = quoted_end(text, i);
            continue;
        }
        if c == u16::from(b';') || c == u16::from(b'}') {
            i += 1;
            segment = i;
            continue;
        }
        if c == u16::from(b'{') || c == u16::from(b'(') {
            // A body or group that is no definition read here.
            let brace = c == u16::from(b'{');
            let Some(close) = matching(text, i, c as u8, if brace { b'}' } else { b')' }) else { return Ok(heads) };
            if brace {
                segment = close + 1;
            }
            i = close + 1;
            continue;
        }
        let callable = if is_word_start(Some(c)) || (c == u16::from(b':') && is(text, i + 1, b':')) {
            qualified_callable_at(text, i)
        } else {
            None
        };
        let Some((segments, paren)) = callable else {
            i = word_end(text, i).unwrap_or(i + 1);
            continue;
        };
        let Some(close) = matching(text, paren, b'(', b')') else { return Ok(heads) };
        let Some(open) = body_open_after(text, close + 1) else {
            i = close + 1;
            continue;
        };
        // An explicit specialization's arguments are no part of its name.
        let last = segments.last().expect("a callable has segments");
        let name = if starts_with_ascii(last, 0, b"operator") { string_of(last)? } else { strip_template_args(last)? };
        let mut joined: Vec<u16> = Vec::new();
        for (k, seg) in segments[..segments.len() - 1].iter().enumerate() {
            if k > 0 {
                joined.extend_from_slice(&[u16::from(b':'), u16::from(b':')]);
            }
            joined.extend_from_slice(seg);
        }
        let receiver = strip_template_args(&joined)?;
        if !receiver.is_empty() {
            heads.push(Head {
                receiver,
                name,
                return_text: string_of(trim(&text[segment..i]))?,
                head: string_of(&collapse_spaces(&text[segment..open]))?,
            });
        }
        let Some(body_close) = matching(text, open, b'{', b'}') else { return Ok(heads) };
        i = body_close + 1;
        segment = i;
    }
    Ok(heads)
}

/// `cppTypeText`: the type a definition's leading text writes, without its
/// specifiers, template header and attributes. Each of the three replaces is
/// anchored and without `g`, so it removes one prefix; the loop runs until
/// none changes the text.
pub fn cpp_type_text(return_text: &[u16]) -> Vec<u16> {
    let mut text: Vec<u16> = trim(return_text).to_vec();
    loop {
        let before = text.clone();
        if starts_with_ascii(&text, 0, b"template") {
            let close = index_of(&text, b"<", 0).and_then(|open| matching(&text, open, b'<', b'>'));
            let Some(close) = close else { return Vec::new() };
            text = trim(&text[close + 1..]).to_vec();
        }
        // `/^\[\[[^\]]*\]\]\s*/`: `[^\]]*` stops at the first `]`, and the
        // match needs a second there (giving back leaves a unit that is no
        // `]` next).
        if starts_with_ascii(&text, 0, b"[[") {
            if let Some(k) = text[2..].iter().position(|&u| u == u16::from(b']')).map(|k| k + 2) {
                if is(&text, k + 1, b']') {
                    let end = skip_blank(&text, k + 2);
                    text.drain(..end);
                }
            }
        }
        // `/^(?:inline|static|virtual|constexpr|consteval|explicit|extern|friend|__forceinline)\b\s*/`:
        // no keyword is a prefix of another, so at most one holds with its `\b`.
        for kw in [&b"inline"[..], b"static", b"virtual", b"constexpr", b"consteval", b"explicit", b"extern", b"friend", b"__forceinline"] {
            if starts_with_ascii(&text, 0, kw) && !is_word_char(at(&text, kw.len())) {
                let end = skip_blank(&text, kw.len());
                text.drain(..end);
                break;
            }
        }
        // `/^[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:\s*\([^()]*\))?\s+/`: the name can end
        // only where its run of `[A-Z0-9_]` ends (before that a unit of the run
        // follows, which neither `\s*\(` nor `\s+` takes), and holds a `_` after
        // its first unit. Then the group, greedy: spaces, `(`, a run of units
        // that are neither `(` nor `)`, and `)` (it gives back nothing: a
        // shorter run leaves no `)` next); then `\s+`. When the group matches and
        // no space follows it, the engine drops the group and asks `\s+` right
        // after the name.
        if let Some(end) = attribute_macro_prefix(&text) {
            text.drain(..end);
        }
        if text == before {
            return text;
        }
    }
}

/// The end of the third replace's match in `cpp_type_text`, if it matches.
fn attribute_macro_prefix(text: &[u16]) -> Option<usize> {
    if !matches!(at(text, 0), Some(0x41..=0x5A)) {
        return None;
    }
    let mut w = 1;
    let mut underscore = false;
    while let Some(u) = at(text, w) {
        if matches!(u, 0x41..=0x5A | 0x30..=0x39) {
            w += 1;
        } else if u == u16::from(b'_') {
            underscore = true;
            w += 1;
        } else {
            break;
        }
    }
    if !underscore {
        return None;
    }
    let s = skip_blank(text, w);
    if is(text, s, b'(') {
        let mut k = s + 1;
        while k < text.len() && text[k] != u16::from(b'(') && text[k] != u16::from(b')') {
            k += 1;
        }
        if is(text, k, b')') {
            let g = k + 1;
            if at(text, g).is_some_and(is_space) {
                return Some(skip_blank(text, g));
            }
        }
    }
    at(text, w).is_some_and(is_space).then(|| skip_blank(text, w))
}

/// `composeQualifiedName`: `receiver::name` inside the namespaces `prefix`,
/// the receiver anchored at the first namespace it re-spells.
pub fn compose_qualified_name(prefix: &[String], receiver: &str, name: &str) -> String {
    let base = format!("{receiver}::{name}");
    if prefix.is_empty() {
        return base;
    }
    let first = receiver.split("::").next().unwrap_or("");
    let kept = match prefix.iter().position(|p| p == first) {
        Some(anchor) => &prefix[..anchor],
        None => prefix,
    };
    if kept.is_empty() {
        base
    } else {
        format!("{}::{base}", kept.join("::"))
    }
}

/// A function-like macro the file defines (`CppMacro`).
#[derive(Debug, Clone)]
pub struct Macro {
    pub name: Vec<u16>,
    pub params: Vec<Vec<u16>>,
    pub body: Vec<u16>,
    pub at: usize,
}

/// `text.replace(/\s*##\s*/g, '')`. A match starts at the first unit of the
/// run of spaces that ends at a `##` (the leftmost start the engine tries
/// whose greedy `\s*` reaches it; a shorter `\s*` leaves a space next, which
/// is no `#`), never before where the last match ended, and takes the spaces
/// after the `##`. The first `##` from there is the next match's.
pub fn remove_paste(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut pos = 0;
    while let Some(q) = index_of(text, b"##", pos) {
        let mut p = q;
        while p > pos && is_space(text[p - 1]) {
            p -= 1;
        }
        out.extend_from_slice(&text[pos..p]);
        pos = skip_blank(text, q + 2);
    }
    out.extend_from_slice(&text[pos..]);
    out
}

/// `/\/\*[\s\S]*?\*\//g` replaced by `with`: each `/*` to the first `*/` after
/// it (lazy). A `/*` with no `*/` after it does not match, and then none after
/// it can.
fn replace_block_comments(text: &[u16], with: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut pos = 0;
    while let Some(p) = index_of(text, b"/*", pos) {
        let Some(q) = index_of(text, b"*/", p + 2) else { break };
        out.extend_from_slice(&text[pos..p]);
        out.extend_from_slice(with);
        pos = q + 2;
    }
    out.extend_from_slice(&text[pos..]);
    out
}

/// `withoutComments`: block comments, then `/\/\/[^\n]*/g` (to the `\n`, a
/// CR and U+2028 taken), each to a space.
pub fn without_comments(text: &[u16]) -> Vec<u16> {
    let text = replace_block_comments(text, &[u16::from(b' ')]);
    let mut out = Vec::with_capacity(text.len());
    let mut pos = 0;
    while let Some(p) = index_of(&text, b"//", pos) {
        let end = index_of(&text, b"\n", p).unwrap_or(text.len());
        out.extend_from_slice(&text[pos..p]);
        out.push(u16::from(b' '));
        pos = end;
    }
    out.extend_from_slice(&text[pos..]);
    out
}

/// `withoutLineComment`: a spliced directive without the `//` comment that
/// ends it, one in a literal aside.
pub fn without_line_comment(text: &[u16]) -> &[u16] {
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        if c == u16::from(b'"') || c == u16::from(b'\'') {
            i = quoted_end(text, i) - 1;
        } else if c == u16::from(b'/') && is(text, i + 1, b'/') {
            return &text[..i];
        }
        i += 1;
    }
    text
}

/// `skipBlankAndComments`: past blanks and comments from `i`.
pub fn skip_blank_and_comments(source: &[u16], mut i: usize) -> usize {
    loop {
        i = skip_blank(source, i);
        if starts_with_ascii(source, i, b"//") {
            i = index_of(source, b"\n", i).unwrap_or(source.len());
        } else if starts_with_ascii(source, i, b"/*") {
            i = index_of(source, b"*/", i + 2).map_or(source.len(), |e| e + 2);
        } else {
            return i;
        }
    }
}

/// A directive of `cppCodeScan`: where its `#` is, and its text's end.
pub struct Directive {
    pub at: usize,
    pub end: usize,
}

/// A word of `cppCodeScan` among the names asked for.
pub struct Word {
    pub at: usize,
    pub end: usize,
}

/// `cppCodeScan`: one pass over the source, skipping comments and literals:
/// the directives (with their continuations), and the code's identifiers
/// among `names` when given.
pub fn cpp_code_scan(source: &[u16], names: Option<&HashSet<&[u16]>>) -> (Vec<Directive>, Vec<Word>) {
    let mut directives = Vec::new();
    let mut words = Vec::new();
    let n = source.len();
    let mut line_start = true;
    let mut last_word_start = 0usize;
    let mut last_word_end: Option<usize> = None;
    let mut i = 0;
    while i < n {
        let c = source[i];
        if c == 10 {
            line_start = true;
            i += 1;
            continue;
        }
        if matches!(c, 32 | 9 | 13 | 11 | 12) {
            i += 1;
            continue;
        }
        if c == 47 && is(source, i + 1, b'/') {
            // A `\` at the end continues a line comment.
            let mut end = i;
            loop {
                let Some(nl) = index_of(source, b"\n", end) else {
                    end = n;
                    break;
                };
                end = nl;
                let mut k = end - 1;
                if source[k] == 13 {
                    k -= 1;
                }
                if source[k] != 92 {
                    break;
                }
                end += 1;
            }
            i = end;
            continue;
        }
        if c == 47 && is(source, i + 1, b'*') {
            i = index_of(source, b"*/", i + 2).map_or(n, |e| e + 2);
            continue;
        }
        if c == 35 && line_start {
            let mut j = i + 1;
            while j < n {
                let d = source[j];
                if d == 47 && is(source, j + 1, b'*') {
                    j = index_of(source, b"*/", j + 2).map_or(n - 1, |e| e + 1);
                } else if d == 10 {
                    let mut k = j - 1;
                    if source[k] == 13 {
                        k -= 1;
                    }
                    if source[k] != 92 {
                        break;
                    }
                }
                j += 1;
            }
            directives.push(Directive { at: i, end: j });
            i = j;
            continue;
        }
        line_start = false;
        if c == 34 {
            if last_word_end == Some(i) && raw_string_prefix(&source[last_word_start..i]) {
                let paren = index_of(source, b"(", i + 1);
                if let Some(paren) = paren {
                    let delimiter = &source[i + 1..paren];
                    if raw_delimiter(delimiter) {
                        let mut close = vec![u16::from(b')')];
                        close.extend_from_slice(delimiter);
                        close.push(u16::from(b'"'));
                        i = index_of_units(source, &close, paren + 1).map_or(n, |e| e + delimiter.len() + 2);
                        continue;
                    }
                }
            }
            i = quoted_end(source, i);
            continue;
        }
        if c == 39 {
            // A digit separator (`1'000`) is no character literal.
            if i > 0 && is_word(source[i - 1]) && last_word_end != Some(i) {
                i += 1;
                continue;
            }
            i = quoted_end(source, i);
            continue;
        }
        if is_word(c) {
            let mut j = i + 1;
            while j < n && is_word(source[j]) {
                j += 1;
            }
            if is_word_start(Some(c)) {
                last_word_start = i;
                last_word_end = Some(j);
                if names.is_some_and(|names| names.contains(&source[i..j])) {
                    words.push(Word { at: i, end: j });
                }
            }
            i = j;
            continue;
        }
        i += 1;
    }
    (directives, words)
}

/// `RAW_STRING_PREFIX`, `/^(?:u8|[uUL])?R$/`.
fn raw_string_prefix(word: &[u16]) -> bool {
    matches!(word, [0x52] | [0x75 | 0x55 | 0x4C, 0x52] | [0x75, 0x38, 0x52])
}

/// `/^[^\s()\\"]{0,16}$/`: at most 16 units, none a space, `(`, `)`, `\` or `"`.
fn raw_delimiter(d: &[u16]) -> bool {
    d.len() <= 16 && d.iter().all(|&u| !is_space(u) && !b"()\\\"".iter().any(|&b| u == u16::from(b)))
}

/// `d.text.replace(/\\\r?\n/g, ' ')`: a `\`, a CR or none, a `\n` (a `\`
/// followed by a CR that no `\n` follows does not match: `\r?` gives the CR
/// back and `\n` meets it).
fn splice(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if text[i] == 92 {
            if is(text, i + 1, b'\n') {
                out.push(u16::from(b' '));
                i += 2;
                continue;
            }
            if is(text, i + 1, b'\r') && is(text, i + 2, b'\n') {
                out.push(u16::from(b' '));
                i += 3;
                continue;
            }
        }
        out.push(text[i]);
        i += 1;
    }
    out
}

/// `[A-Za-z_]\w*` at `i`: its end.
fn identifier_at(text: &[u16], i: usize) -> Option<usize> {
    if !matches!(at(text, i), Some(0x41..=0x5A | 0x61..=0x7A | 0x5F)) {
        return None;
    }
    let mut j = i + 1;
    while j < text.len() && is_word(text[j]) {
        j += 1;
    }
    Some(j)
}

/// `cppMacroDirectives`: the function-like `#define`s (a variadic one left
/// out) and the `#undef`s, in order, read past comments and literals.
pub fn cpp_macro_directives(source: &[u16]) -> (Vec<Macro>, Vec<(Vec<u16>, usize)>) {
    let mut macros = Vec::new();
    let mut undefs = Vec::new();
    for d in cpp_code_scan(source, None).0 {
        let spliced = splice(&source[d.at..d.end]);
        let blanked = replace_block_comments(&spliced, &[u16::from(b' ')]);
        let text = without_line_comment(&blanked);
        // `/^#[ \t]*define[ \t]+([A-Za-z_]\w*)\(([^)]*)\)/` and
        // `/^#[ \t]*undef[ \t]+([A-Za-z_]\w*)/`, without `m`: at the start
        // only. The runs of blanks are followed by a letter, the name's `\w*`
        // by `(` (giving back leaves a word unit there), and `[^)]*` (any unit,
        // a `\n` too) stops at the first `)`, which `\)` needs.
        let blanks = |mut i: usize| {
            while matches!(at(text, i), Some(32 | 9)) {
                i += 1;
            }
            i
        };
        if !is(text, 0, b'#') {
            continue;
        }
        let i = blanks(1);
        let after_keyword = |kw: &[u8]| -> Option<usize> {
            if !starts_with_ascii(text, i, kw) {
                return None;
            }
            let k = i + kw.len();
            let j = blanks(k);
            (j > k).then_some(j)
        };
        if let Some(j) = after_keyword(b"define") {
            if let Some(name_end) = identifier_at(text, j) {
                if is(text, name_end, b'(') {
                    if let Some(close) = text[name_end + 1..].iter().position(|&u| u == u16::from(b')')).map(|k| name_end + 1 + k) {
                        let params: Vec<Vec<u16>> = text[name_end + 1..close]
                            .split(|&u| u == u16::from(b','))
                            .map(|p| trim(p).to_vec())
                            .filter(|p| !p.is_empty())
                            .collect();
                        if !params.iter().any(|p| p.ends_with(&units("..."))) {
                            macros.push(Macro { name: text[j..name_end].to_vec(), params, body: text[close + 1..].to_vec(), at: d.at });
                        }
                        continue;
                    }
                }
            }
        }
        if let Some(j) = after_keyword(b"undef") {
            if let Some(name_end) = identifier_at(text, j) {
                undefs.push((text[j..name_end].to_vec(), d.at));
            }
        }
    }
    (macros, undefs)
}

/// An invocation of a macro the pass reads (`cppMacroInvocations`).
#[derive(Debug, Clone)]
pub struct Call {
    pub name: Vec<u16>,
    pub at: usize,
    pub end: usize,
    pub args: Vec<Vec<u16>>,
}

/// `cppMacroInvocations`: the invocations of the macros `names` in code, with
/// their arguments (each without its comments).
pub fn cpp_macro_invocations(source: &[u16], names: &HashSet<&[u16]>) -> Vec<Call> {
    let mut calls = Vec::new();
    for word in cpp_code_scan(source, Some(names)).1 {
        let open = skip_blank_and_comments(source, word.end);
        if !is(source, open, b'(') {
            continue;
        }
        let mut args: Vec<&[u16]> = Vec::new();
        let mut depth: i64 = 0;
        let mut from = open + 1;
        let mut close = None;
        let mut i = open;
        while i < source.len() {
            let c = source[i];
            if c == 34 || c == 39 {
                i = quoted_end(source, i) - 1;
            } else if c == 47 && is(source, i + 1, b'*') {
                i = index_of(source, b"*/", i + 2).map_or(source.len(), |e| e + 1);
            } else if c == 47 && is(source, i + 1, b'/') {
                i = index_of(source, b"\n", i).map_or(source.len(), |e| e - 1);
            } else if c == u16::from(b'(') {
                depth += 1;
            } else if c == u16::from(b')') {
                depth -= 1;
                if depth == 0 {
                    close = Some(i);
                    break;
                }
            } else if c == u16::from(b',') && depth == 1 {
                args.push(&source[from..i]);
                from = i + 1;
            }
            i += 1;
        }
        let Some(close) = close else { continue };
        args.push(&source[from..close]);
        calls.push(Call {
            name: source[word.at..word.end].to_vec(),
            at: word.at,
            end: close + 1,
            args: args.into_iter().map(without_comments).collect(),
        });
    }
    calls
}

/// `expandCppMacro`: the macro's expansion for the arguments, or `None` when
/// they don't fit its parameters. `/[A-Za-z_]\w*/g` takes each identifier
/// from its first letter or `_` (a digit before it is copied alone) to the
/// end of its word run, and a parameter's name gives its argument (`new Map`
/// of the pairs: the last of two parameters of one name wins); then the
/// pasting (`remove_paste`).
pub fn expand_cpp_macro(m: &Macro, args: &[Vec<u16>]) -> Option<Vec<u16>> {
    let values: Vec<&[u16]> = if m.params.is_empty() && args.len() == 1 && trim(&args[0]).is_empty() {
        Vec::new()
    } else {
        args.iter().map(|a| trim(a)).collect()
    };
    if values.len() != m.params.len() {
        return None;
    }
    let body = &m.body;
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        if let Some(j) = identifier_at(body, i) {
            let word = &body[i..j];
            match m.params.iter().rposition(|p| p.as_slice() == word) {
                Some(k) => out.extend_from_slice(values[k]),
                None => out.extend_from_slice(word),
            }
            i = j;
        } else {
            out.push(body[i]);
            i += 1;
        }
    }
    Some(remove_paste(&out))
}

/// `liveMacro` over an index built once: per name, the positions of its
/// defining macros (in order, as the directives are) and of its `#undef`s.
/// The macro in effect at `offset` is the last one defined before it, unless
/// an `#undef` of its name stands between that definition and `offset`.
struct LiveMacros<'m> {
    defined: HashMap<&'m [u16], Vec<usize>>,
    undefined: HashMap<&'m [u16], Vec<usize>>,
}

impl<'m> LiveMacros<'m> {
    fn new(defining: &'m [Macro], undefs: &'m [(Vec<u16>, usize)]) -> Self {
        let mut defined: HashMap<&[u16], Vec<usize>> = HashMap::new();
        for (k, m) in defining.iter().enumerate() {
            defined.entry(m.name.as_slice()).or_default().push(k);
        }
        let mut undefined: HashMap<&[u16], Vec<usize>> = HashMap::new();
        for (name, at) in undefs {
            undefined.entry(name.as_slice()).or_default().push(*at);
        }
        LiveMacros { defined, undefined }
    }

    /// The index into the defining macros, or `None` for null.
    fn at(&self, defining: &[Macro], name: &[u16], offset: usize) -> Option<usize> {
        let list = self.defined.get(name)?;
        // The directives come in order, so the macros' positions rise.
        let before = list.partition_point(|&k| defining[k].at < offset);
        let found = list[before.checked_sub(1)?];
        let found_at = defining[found].at;
        let undone = self.undefined.get(name).is_some_and(|us| {
            let k = us.partition_point(|&u| u <= found_at);
            us.get(k).is_some_and(|&u| u < offset)
        });
        (!undone).then_some(found)
    }
}

// --- the scopes ---------------------------------------------------------------

/// `scanCppBraceScopes(preParse(source))` read at offsets in UTF-16 units of
/// the text as written: the kernel's scan (`ccpp::brace_scopes`, on the bytes
/// of the text the hook wrote) with its offsets moved to units, which keeps
/// every comparison its intervals make (braces are ASCII, and the move is
/// increasing), and the line starts of that text in units.
pub struct Scopes {
    namespaces: NestedIntervals<String>,
    scopes: NestedIntervals<bool>,
    line_starts: Vec<usize>,
}

impl Scopes {
    pub fn of(parsed: &str) -> Option<Scopes> {
        let scan = brace_scopes::scan(parsed)?;
        let bytes = parsed.as_bytes();
        // Byte offset to unit offset: the identity for an ASCII text.
        let unit_of: Vec<u32> = if parsed.is_ascii() {
            Vec::new()
        } else {
            let mut map = vec![0u32; bytes.len() + 1];
            let mut u = 0u32;
            for (b, c) in parsed.char_indices() {
                map[b] = u;
                u += c.len_utf16() as u32;
            }
            map[bytes.len()] = u;
            map
        };
        let to_unit = |b: usize| if unit_of.is_empty() { b } else { unit_of[b] as usize };
        let mut namespaces = NestedIntervals::new();
        for (brace, close, name) in scan.named_namespaces() {
            namespaces.add(to_unit(brace), to_unit(close), name);
        }
        let namespace_braces: HashSet<usize> = scan.namespace_braces().iter().copied().collect();
        let mut closes: Vec<(usize, usize)> = scan.closes().iter().map(|(&o, &c)| (o, c)).collect();
        closes.sort_unstable();
        let mut scopes = NestedIntervals::new();
        for (brace, close) in closes {
            scopes.add(to_unit(brace), to_unit(close), namespace_braces.contains(&brace));
        }
        let mut line_starts = vec![0usize];
        for (b, &c) in bytes.iter().enumerate() {
            if c == b'\n' {
                line_starts.push(to_unit(b) + 1);
            }
        }
        Some(Scopes { namespaces, scopes, line_starts })
    }

    /// `atNamespaceScope`: every brace around `offset` opens a namespace.
    pub fn at_namespace_scope(&self, offset: usize) -> bool {
        self.scopes.at(offset).iter().all(|&ns| ns)
    }

    /// `namespacesAt`: the named namespaces around `offset`, outermost first.
    pub fn namespaces_at(&self, offset: usize) -> Vec<String> {
        self.namespaces.at(offset)
    }

    /// `positionOf`: the 1-based line and the column of `offset`, both read on
    /// the text the hook wrote.
    pub fn position_of(&self, offset: usize) -> (u32, u32) {
        let lo = self.line_starts.partition_point(|&s| s <= offset) - 1;
        ((lo + 1) as u32, (offset - self.line_starts[lo]) as u32)
    }
}

// --- the pass -----------------------------------------------------------------

/// A method the pass mints, and its owner (a row of the walker's nodes).
#[derive(Debug, Clone)]
pub struct Minted {
    pub id: String,
    pub name: String,
    pub qualified_name: String,
    pub start: (u32, u32),
    pub end: (u32, u32),
    pub signature: String,
    pub return_type: Option<String>,
    pub owner: Option<usize>,
}

/// What the pass reads of the result's nodes: the ids taken, and the first
/// node of each name that can own a method (struct, union, class, enum,
/// trait), by its row.
pub struct ResultNodes {
    pub taken: HashSet<String>,
    pub owners: HashMap<String, usize>,
}

impl ResultNodes {
    /// From `(id, kind, name)` in the result's order.
    pub fn of<'a>(nodes: impl Iterator<Item = (&'a str, &'a str, &'a str)>) -> ResultNodes {
        let mut taken = HashSet::new();
        let mut owners = HashMap::new();
        for (row, (id, kind, name)) in nodes.enumerate() {
            taken.insert(id.to_string());
            if matches!(kind, "struct" | "union" | "class" | "enum" | "trait") {
                owners.entry(name.to_string()).or_insert(row);
            }
        }
        ResultNodes { taken, owners }
    }
}

/// `cppMacroMethods`: the methods (and their owners) the file's own macros
/// define where it invokes them at namespace scope. `source` is the text as
/// written (in units), `parsed` the text C++'s hook wrote. The first test is
/// the caller's.
pub fn cpp_macro_methods(file_path: &str, source: &[u16], parsed: &str, nodes: &mut ResultNodes) -> Result<Vec<Minted>, String> {
    let mut out = Vec::new();
    let (macros, undefs) = cpp_macro_directives(source);
    let mut defining = Vec::new();
    for m in macros {
        if !cpp_definition_heads(&remove_paste(&m.body))?.is_empty() {
            defining.push(m);
        }
    }
    if defining.is_empty() {
        return Ok(out);
    }
    // Scopes as the parser saw them (after the hook, offsets unchanged).
    let Some(scopes) = Scopes::of(parsed) else { return Ok(out) };
    let names: HashSet<&[u16]> = defining.iter().map(|m| m.name.as_slice()).collect();
    let live = LiveMacros::new(&defining, &undefs);
    for call in cpp_macro_invocations(source, &names) {
        if !scopes.at_namespace_scope(call.at) {
            continue;
        }
        let Some(k) = live.at(&defining, &call.name, call.at) else { continue };
        let Some(expansion) = expand_cpp_macro(&defining[k], &call.args) else { continue };
        let start = scopes.position_of(call.at);
        let end = scopes.position_of(call.end);
        let prefix = scopes.namespaces_at(call.at);
        for def in cpp_definition_heads(&expansion)? {
            let receiver_last = def.receiver.split("::").last().unwrap_or("");
            // A constructor's or destructor's.
            if def.name == receiver_last || def.name.starts_with('~') {
                continue;
            }
            let base = crate::ids::node_id(file_path, "method", &def.name, start.0);
            let mut id = base.clone();
            if nodes.taken.contains(&id) {
                id = format!("{id}:{}", start.1);
            }
            let mut k = 1;
            while nodes.taken.contains(&id) {
                id = format!("{base}:{}:{k}", start.1);
                k += 1;
            }
            nodes.taken.insert(id.clone());
            let return_type = crate::ccpp::normalize_cpp_return_type(&string_of(&cpp_type_text(&units(&def.return_text)))?);
            out.push(Minted {
                qualified_name: compose_qualified_name(&prefix, &def.receiver, &def.name),
                owner: nodes.owners.get(&def.receiver).copied(),
                id,
                name: def.name,
                start,
                end,
                signature: def.head,
                return_type,
            });
        }
    }
    Ok(out)
}

/// A string of the arena (`str` in decode.ts), `None` when absent.
fn arena_str<'a>(arena: &'a [u8], row: &[u8], at: usize) -> Option<&'a str> {
    let off = u32::from_le_bytes(row[at..at + 4].try_into().ok()?);
    if off == NONE {
        return None;
    }
    let len = u32::from_le_bytes(row[at + 4..at + 8].try_into().ok()?) as usize;
    std::str::from_utf8(arena.get(off as usize..off as usize + len)?).ok()
}

/// The pass after a C++ file's walk (`appendCppMacroMethods`): the minted
/// methods' node rows after the walker's, and their `contains` edges after
/// its edges (from the file, then from the owner), in the reference's order,
/// with the fields the reference writes (the decoder sets `filePath`,
/// `language` and `updatedAt` as for any node). The arena's budget holds: a
/// pass that would take it past it trips it, and the file defers.
pub fn append(out: &mut EmitOut, file_path: &str, written: &str, parsed: &str) -> Result<(), String> {
    if !may_define_cpp_macro_methods(written) {
        return Ok(());
    }
    let node_count = u32::from_le_bytes(out.meta[4..8].try_into().expect("a meta")) as usize;
    let row_of = |r: usize| &out.nodes[r * crate::buffers::NODE_ROW_SIZE..(r + 1) * crate::buffers::NODE_ROW_SIZE];
    let kind_name = |k: u8| crate::buffers::NODE_KINDS.get(usize::from(k)).copied().unwrap_or("");
    let file_id = crate::ids::file_node_id(file_path);
    let (mut nodes, file_row) = {
        let rows = (0..node_count).map(|r| {
            let row = row_of(r);
            (arena_str(&out.arena, row, 36).unwrap_or(""), kind_name(row[0]), arena_str(&out.arena, row, 20).unwrap_or(""))
        });
        let nodes = ResultNodes::of(rows);
        let file_row = (node_count > 0 && arena_str(&out.arena, row_of(0), 36) == Some(file_id.as_str())).then_some(0u32);
        (nodes, file_row)
    };
    let minted = cpp_macro_methods(file_path, &units(written), parsed, &mut nodes)?;
    if minted.is_empty() {
        return Ok(());
    }
    let bytes: usize = minted
        .iter()
        .map(|m| m.id.len() + m.name.len() + m.qualified_name.len() + m.signature.len() + m.return_type.as_ref().map_or(0, String::len))
        .sum::<usize>()
        + if file_row.is_none() { file_id.len() } else { 0 };
    if bytes > crate::stack::arena_limit().saturating_sub(out.arena.len()) {
        crate::stack::pass_arena_budget();
        return Ok(());
    }
    fn put(arena: &mut Vec<u8>, s: &str) -> StrRef {
        let off = arena.len() as u32;
        arena.extend_from_slice(s.as_bytes());
        (off, s.len() as u32)
    }
    let method = node_kind_index("method").expect("method is a node kind");
    let contains = edge_kind_index("contains").expect("contains is an edge kind");
    let mut tables = Tables::default();
    let mut edges: Vec<EdgeRow> = Vec::new();
    let file_str = if file_row.is_none() { put(&mut out.arena, &file_id) } else { NONE_STR };
    for (k, m) in minted.iter().enumerate() {
        let row = (node_count + k) as u32;
        let id = put(&mut out.arena, &m.id);
        let name = put(&mut out.arena, &m.name);
        let qualified_name = put(&mut out.arena, &m.qualified_name);
        let signature = put(&mut out.arena, &m.signature);
        let return_type = match &m.return_type {
            Some(t) => put(&mut out.arena, t),
            None => NONE_STR,
        };
        tables.push_node(&NodeRow {
            kind: method,
            visibility: 0,
            flags: BoolFlags::default(),
            start_line: m.start.0,
            end_line: m.end.0,
            start_column: m.start.1,
            end_column: m.end.1,
            name,
            qualified_name,
            id,
            docstring: NONE_STR,
            signature,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type,
            extra_json: NONE_STR,
        });
        let edge = |source_idx: u32, source_id_str: StrRef| EdgeRow {
            source_idx,
            target_idx: row,
            kind: contains,
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: NONE_STR,
            source_id_str,
            target_id_str: NONE_STR,
        };
        edges.push(match file_row {
            Some(r) => edge(r, NONE_STR),
            None => edge(NONE, file_str),
        });
        if let Some(owner) = m.owner {
            edges.push(edge(owner as u32, NONE_STR));
        }
    }
    for e in &edges {
        tables.push_edge(e);
    }
    out.nodes.extend_from_slice(&tables.nodes);
    out.edges.extend_from_slice(&tables.edges);
    // The meta (buffers.rs): the node count at 4, the edge count at 8, the arena's length at 16.
    let nodes_now = node_count as u32 + tables.node_count;
    let edges_now = u32::from_le_bytes(out.meta[8..12].try_into().expect("a meta")) + tables.edge_count;
    out.meta[4..8].copy_from_slice(&nodes_now.to_le_bytes());
    out.meta[8..12].copy_from_slice(&edges_now.to_le_bytes());
    out.meta[16..20].copy_from_slice(&(out.arena.len() as u32).to_le_bytes());
    Ok(())
}

// --- test support ---------------------------------------------------------------

fn json_str(json: &mut String, units: &[u16]) -> Result<(), String> {
    crate::doc::values::push_json_str(json, &string_of(units)?);
    Ok(())
}

fn json_list(items: &[Vec<u16>]) -> Result<String, String> {
    let mut json = String::from("[");
    for (k, item) in items.iter().enumerate() {
        if k > 0 {
            json.push(',');
        }
        json_str(&mut json, item)?;
    }
    json.push(']');
    Ok(json)
}

fn heads_json(heads: &[Head]) -> String {
    let mut json = String::from("[");
    for (k, h) in heads.iter().enumerate() {
        if k > 0 {
            json.push(',');
        }
        json.push_str("{\"receiver\":");
        crate::doc::values::push_json_str(&mut json, &h.receiver);
        json.push_str(",\"name\":");
        crate::doc::values::push_json_str(&mut json, &h.name);
        json.push_str(",\"returnText\":");
        crate::doc::values::push_json_str(&mut json, &h.return_text);
        json.push_str(",\"head\":");
        crate::doc::values::push_json_str(&mut json, &h.head);
        json.push('}');
    }
    json.push(']');
    json
}

/// The names of `arg`, one per line (an empty `arg`: none).
fn names_of(arg: &[u16]) -> Vec<&[u16]> {
    if arg.is_empty() {
        Vec::new()
    } else {
        arg.split(|&u| u == u16::from(b'\n')).collect()
    }
}

fn offset_of(arg: &str) -> Result<usize, String> {
    arg.parse::<usize>().map_err(|_| format!("bad offset {arg:?}"))
}

/// One function of the pass alone, for the parity tests
/// (`debugPreParseStep`): JSON of what the reference function returns.
/// `cpp_code_scan` and `cpp_macro_invocations` take the names one per line
/// (`cpp_code_scan` with an empty `arg` scans for none: `names` null);
/// `expand_cpp_macro` the body as the text and `arg` the parameters, a NUL,
/// the arguments, each list split by U+0001 (no parameter: empty);
/// `compose_qualified_name` the receiver as the text and `arg` the name, then
/// each namespace of the prefix, NUL-separated; `matching` `arg` `from open
/// close`; `cpp_macro_methods` the file's text, and `arg` its path, then for
/// each node of the result before the pass its id, kind and name, all
/// NUL-separated: the minted nodes and their edges, as `cppMacroMethods`
/// returns them (no `updatedAt`; without its caller's first test).
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let u = units(text);
    let arg_units = units(arg);
    let int = |v: Option<usize>| v.map_or("-1".to_string(), |v| v.to_string());
    match name {
        "may_define_cpp_macro_methods" => Ok(may_define_units(&u).to_string()),
        "may_define_cpp_macro_methods_bytes" => Ok(may_define_cpp_macro_methods(text).to_string()),
        "cpp_code_scan" => {
            let names: HashSet<&[u16]> = names_of(&arg_units).into_iter().collect();
            let (directives, words) = cpp_code_scan(&u, (!arg.is_empty()).then_some(&names));
            let mut json = String::from("{\"directives\":[");
            for (k, d) in directives.iter().enumerate() {
                if k > 0 {
                    json.push(',');
                }
                json.push_str(&format!("{{\"at\":{},\"text\":", d.at));
                json_str(&mut json, &u[d.at..d.end])?;
                json.push('}');
            }
            json.push_str("],\"words\":[");
            for (k, w) in words.iter().enumerate() {
                if k > 0 {
                    json.push(',');
                }
                json.push_str("{\"name\":");
                json_str(&mut json, &u[w.at..w.end])?;
                json.push_str(&format!(",\"at\":{},\"end\":{}}}", w.at, w.end));
            }
            json.push_str("]}");
            Ok(json)
        }
        "cpp_macro_directives" => {
            let (macros, undefs) = cpp_macro_directives(&u);
            let mut json = String::from("{\"macros\":[");
            for (k, m) in macros.iter().enumerate() {
                if k > 0 {
                    json.push(',');
                }
                json.push_str("{\"name\":");
                json_str(&mut json, &m.name)?;
                json.push_str(&format!(",\"params\":{},\"body\":", json_list(&m.params)?));
                json_str(&mut json, &m.body)?;
                json.push_str(&format!(",\"at\":{}}}", m.at));
            }
            json.push_str("],\"undefs\":[");
            for (k, (n, at)) in undefs.iter().enumerate() {
                if k > 0 {
                    json.push(',');
                }
                json.push_str("{\"name\":");
                json_str(&mut json, n)?;
                json.push_str(&format!(",\"at\":{at}}}"));
            }
            json.push_str("]}");
            Ok(json)
        }
        "cpp_macro_invocations" => {
            let names: HashSet<&[u16]> = names_of(&arg_units).into_iter().collect();
            let mut json = String::from("[");
            for (k, c) in cpp_macro_invocations(&u, &names).iter().enumerate() {
                if k > 0 {
                    json.push(',');
                }
                json.push_str("{\"name\":");
                json_str(&mut json, &c.name)?;
                json.push_str(&format!(",\"at\":{},\"end\":{},\"args\":{}}}", c.at, c.end, json_list(&c.args)?));
            }
            json.push(']');
            Ok(json)
        }
        "expand_cpp_macro" => {
            let (params, args) = arg_units.split_at(arg_units.iter().position(|&x| x == 0).ok_or("expand_cpp_macro: no NUL in arg")?);
            let split = |s: &[u16]| -> Vec<Vec<u16>> { s.split(|&x| x == 1).map(<[u16]>::to_vec).collect() };
            let params = if params.is_empty() { Vec::new() } else { split(params) };
            let m = Macro { name: Vec::new(), params, body: u.clone(), at: 0 };
            match expand_cpp_macro(&m, &split(&args[1..])) {
                Some(e) => {
                    let mut json = String::new();
                    json_str(&mut json, &e)?;
                    Ok(json)
                }
                None => Ok("null".to_string()),
            }
        }
        "cpp_definition_heads" => Ok(heads_json(&cpp_definition_heads(&u)?)),
        "qualified_callable_at" => match qualified_callable_at(&u, offset_of(arg)?) {
            Some((segments, open)) => Ok(format!("{{\"segments\":{},\"open\":{open}}}", json_list(&segments)?)),
            None => Ok("null".to_string()),
        },
        "body_open_after" => Ok(int(body_open_after(&u, offset_of(arg)?))),
        "cpp_type_text" => {
            let mut json = String::new();
            json_str(&mut json, &cpp_type_text(&u))?;
            Ok(json)
        }
        "compose_qualified_name" => {
            let mut parts = arg.split('\0');
            let name = parts.next().unwrap_or("");
            let prefix: Vec<String> = parts.map(str::to_string).collect();
            let mut json = String::new();
            crate::doc::values::push_json_str(&mut json, &compose_qualified_name(&prefix, text, name));
            Ok(json)
        }
        "matching" => {
            let parts: Vec<&str> = arg.split(' ').collect();
            let [from, open, close] = parts.as_slice() else { return Err(format!("matching: bad arg {arg:?}")) };
            let (open, close) = (open.bytes().next().ok_or("matching: no open")?, close.bytes().next().ok_or("matching: no close")?);
            Ok(int(matching(&u, offset_of(from)?, open, close)))
        }
        "quoted_end" => Ok(quoted_end(&u, offset_of(arg)?).to_string()),
        "without_comments" => {
            let mut json = String::new();
            json_str(&mut json, &without_comments(&u))?;
            Ok(json)
        }
        "without_line_comment" => {
            let mut json = String::new();
            json_str(&mut json, without_line_comment(&u))?;
            Ok(json)
        }
        "skip_blank_and_comments" => Ok(skip_blank_and_comments(&u, offset_of(arg)?).to_string()),
        "cpp_macro_methods" => {
            let mut fields = arg.split('\0');
            let file_path = fields.next().unwrap_or("");
            let rest: Vec<&str> = fields.collect();
            let triples = rest.chunks(3).filter(|c| c.len() == 3).map(|c| (c[0], c[1], c[2]));
            let mut nodes = ResultNodes::of(triples.clone());
            let owner_ids: Vec<&str> = triples.map(|(id, _, _)| id).collect();
            // `cppMacroMethods` itself: its caller's first test is not part of it.
            let parsed = super::cpp::pre_parse(file_path, text)?;
            let minted = cpp_macro_methods(file_path, &u, parsed.as_deref().unwrap_or(text), &mut nodes)?;
            Ok(minted_json(file_path, &minted, &owner_ids))
        }
        other => Err(format!("no step {other} of the C++ macro-method pass")),
    }
}

/// The minted nodes and edges as the reference returns them (no `updatedAt`).
fn minted_json(file_path: &str, minted: &[Minted], owner_ids: &[&str]) -> String {
    let mut nodes = String::from("[");
    let mut edges = String::from("[");
    let file_id = crate::ids::file_node_id(file_path);
    let edge = |edges: &mut String, source: &str, target: &str| {
        if edges.len() > 1 {
            edges.push(',');
        }
        edges.push_str("{\"source\":");
        crate::doc::values::push_json_str(edges, source);
        edges.push_str(",\"target\":");
        crate::doc::values::push_json_str(edges, target);
        edges.push_str(",\"kind\":\"contains\"}");
    };
    for (k, m) in minted.iter().enumerate() {
        if k > 0 {
            nodes.push(',');
        }
        nodes.push_str("{\"id\":");
        crate::doc::values::push_json_str(&mut nodes, &m.id);
        nodes.push_str(",\"kind\":\"method\",\"name\":");
        crate::doc::values::push_json_str(&mut nodes, &m.name);
        nodes.push_str(",\"qualifiedName\":");
        crate::doc::values::push_json_str(&mut nodes, &m.qualified_name);
        nodes.push_str(",\"filePath\":");
        crate::doc::values::push_json_str(&mut nodes, file_path);
        nodes.push_str(&format!(
            ",\"language\":\"cpp\",\"startLine\":{},\"endLine\":{},\"startColumn\":{},\"endColumn\":{},\"signature\":",
            m.start.0, m.end.0, m.start.1, m.end.1
        ));
        crate::doc::values::push_json_str(&mut nodes, &m.signature);
        if let Some(t) = &m.return_type {
            nodes.push_str(",\"returnType\":");
            crate::doc::values::push_json_str(&mut nodes, t);
        }
        nodes.push('}');
        edge(&mut edges, &file_id, &m.id);
        if let Some(owner) = m.owner {
            edge(&mut edges, owner_ids[owner], &m.id);
        }
    }
    nodes.push(']');
    edges.push(']');
    format!("{{\"nodes\":{nodes},\"edges\":{edges}}}")
}

/// The milliseconds the pass takes alone (the least of `repeat` runs) and
/// how many methods it mints, on a text whose hook output is `parsed`, with
/// no node of a walker's: the first test, the conversion to units, the scan
/// and the minting, for the speed against `appendCppMacroMethods`.
pub fn time(file_path: &str, text: &str, parsed: &str, repeat: u32) -> Result<Vec<f64>, String> {
    let mut best = f64::INFINITY;
    let mut found = 0;
    for _ in 0..repeat.max(1) {
        let t0 = std::time::Instant::now();
        let minted = if may_define_cpp_macro_methods(text) {
            let mut nodes = ResultNodes { taken: HashSet::new(), owners: HashMap::new() };
            cpp_macro_methods(file_path, &units(text), parsed, &mut nodes)?
        } else {
            Vec::new()
        };
        std::hint::black_box(&minted);
        best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
        found = minted.len();
    }
    Ok(vec![best, found as f64])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The bytes and the units read the pattern alike at every place a
    /// line terminator outside ASCII can stand, and a cut lead byte reads none.
    #[test]
    fn the_line_starts_on_bytes_are_the_units() {
        for sep in ["\n", "\r", "\u{2028}", "\u{2029}", "\u{85}", "\u{2027}", "\u{20}", "\u{a0}", "😀", "é"] {
            let text = format!("x{sep}#define M(a) A::f() {{}}");
            assert_eq!(may_define_units(&units(&text)), may_define_cpp_macro_methods(&text), "{text:?}");
        }
        // E2 80 A8 cut before its end, then a `#`.
        assert!(!<[u8] as Candidate>::line_start(&[0x80u8, 0xA8, b'#'], 2));
    }

    /// `contains` is `includes` at every place around its blocks.
    #[test]
    fn contains_is_includes() {
        for n in 0..140usize {
            for at in 0..=n {
                let mut v = vec![b'x'; n];
                let needle = b"define";
                for (k, &b) in needle.iter().enumerate() {
                    if at + k < n {
                        v[at + k] = b;
                    }
                }
                let s = std::str::from_utf8(&v).unwrap();
                assert_eq!(contains(&v, needle), s.contains("define"), "{n} {at}");
            }
        }
        assert!(!contains(b"defin", b"define"));
        assert!(contains(b"ddefine", b"define"));
    }

    /// The index of `liveMacro` answers as its pass over every macro and
    /// every `#undef` does, at every offset of a text with redefinitions and
    /// `#undef`s of two names.
    #[test]
    fn the_live_macro_index_is_the_pass() {
        let mk = |name: &str, at: usize| Macro { name: units(name), params: Vec::new(), body: Vec::new(), at };
        let defining = vec![mk("M", 5), mk("N", 8), mk("M", 20), mk("M", 31), mk("N", 40)];
        let undefs = vec![(units("M"), 10), (units("M"), 25), (units("N"), 25), (units("M"), 26), (units("X"), 3)];
        let live = LiveMacros::new(&defining, &undefs);
        for name in ["M", "N", "X"] {
            let n = units(name);
            for offset in 0..50 {
                // liveMacro, as the reference writes it.
                let mut found: Option<usize> = None;
                for (k, m) in defining.iter().enumerate() {
                    if m.name == n && m.at < offset && found.is_none_or(|f| m.at > defining[f].at) {
                        found = Some(k);
                    }
                }
                let want = found.filter(|&f| !undefs.iter().any(|(u, at)| *u == n && *at > defining[f].at && *at < offset));
                assert_eq!(live.at(&defining, &n, offset), want, "{name} at {offset}");
            }
        }
    }

    /// The scopes are read on the text the hook wrote at offsets in units of
    /// the text as written: a character outside ASCII (two bytes, one unit;
    /// four bytes, two units) moves every brace's byte offset, not its unit's.
    #[test]
    fn the_scopes_are_read_in_units() {
        let text = "namespace é {\nnamespace 😀b {\n}\nclass C { };\nnamespace {\nx\n}\n}\n";
        let scopes = Scopes::of(text).expect("balanced");
        let u = units(text);
        let at = |needle: &str| -> usize {
            let n = units(needle);
            (0..u.len()).find(|&i| u[i..].starts_with(&n)).unwrap()
        };
        // Each expectation is `scanCppBraceScopes`' own on the same text and offsets.
        assert_eq!(scopes.namespaces_at(at("}\nclass")), vec!["é".to_string()]);
        assert_eq!(scopes.namespaces_at(29), vec!["é".to_string(), "😀b".to_string()]);
        assert!(scopes.at_namespace_scope(29));
        assert_eq!(scopes.position_of(29), (2, 15));
        assert!(scopes.at_namespace_scope(at("class")));
        assert!(!scopes.at_namespace_scope(at(" };")));
        assert!(scopes.at_namespace_scope(40));
        assert!(scopes.at_namespace_scope(at("x\n")));
        assert_eq!(scopes.namespaces_at(at("x\n")), vec!["é".to_string()]);
        assert_eq!(scopes.namespaces_at(at("😀")), vec!["é".to_string()]);
        assert_eq!(scopes.position_of(at("class")), (4, 0));
        assert_eq!(scopes.position_of(at("}\nclass")), (3, 0));
        assert_eq!(scopes.position_of(at(" };")), (4, 9));
        assert_eq!(scopes.position_of(at("😀")), (2, 10));
        assert_eq!(scopes.position_of(at("b {")), (2, 12));
        // An offset past the text: its last line.
        assert_eq!(scopes.position_of(u.len() + 3), (9, 3));
        assert!(Scopes::of("namespace a {").is_none());
        assert!(Scopes::of("}").is_none());
    }

    /// The pass writes no half of a surrogate pair: every text it stores is
    /// sliced where an ASCII unit stands (a `,`, a paren, a brace, the start
    /// of a word, a run of spaces), so a pair in every place of the macro and
    /// its arguments stays whole and nothing defers.
    #[test]
    fn no_text_the_pass_stores_holds_half_a_pair() {
        let shapes = [
            "#define M(C, f, T) \\\n  inline T 😀 C::f(T x😀) const { return f##_; } 😀\nM(Foo😀, bar, 😀int) 😀\nM(\"😀,\", 'c', R\"(😀)\")\nnamespace 😀n { M(A, b😀, c) }\n",
            "#define O() void A::operator😀()() { }\nO()\n#define P(x) [[😀]] 😀_A x A::g() -> 😀 { }\nP(😀)\n",
        ];
        for shape in shapes {
            let mut nodes = ResultNodes { taken: HashSet::new(), owners: HashMap::new() };
            let parsed = super::super::cpp::pre_parse("a.cc", shape).unwrap();
            let minted = cpp_macro_methods("a.cc", &units(shape), parsed.as_deref().unwrap_or(shape), &mut nodes).expect("no deferral");
            for m in &minted {
                for s in [&m.name, &m.qualified_name, &m.signature] {
                    assert!(!s.contains('\u{FFFD}'), "{s:?}");
                }
            }
        }
    }

    /// The rows after the walk: written only when asked (the old call shapes
    /// write none), after the walker's, with the reference's fields, ids
    /// unique, and edges from the file and from the owner class; a language
    /// other than C++ is never given them.
    #[test]
    fn the_rows_follow_the_walkers_and_only_when_asked() {
        let plain = crate::extract_as_written("src/descriptor.h", DESCRIPTOR_H, "cpp", None, None, false, false).unwrap();
        let asked = crate::extract_as_written("src/descriptor.h", DESCRIPTOR_H, "cpp", None, None, false, true).unwrap();
        let (p, _) = crate::doc::values::read(&plain);
        let (a, _) = crate::doc::values::read(&asked);
        assert_eq!(&a.nodes[..p.nodes.len()], &p.nodes[..], "the walker's rows first");
        assert_eq!(&a.edges[..p.edges.len()], &p.edges[..]);
        assert_eq!(a.refs, p.refs);
        let minted: Vec<_> = a.nodes[p.nodes.len()..]
            .iter()
            .map(|n| {
                (n.name.as_str(), n.qualified_name.as_str(), n.start_line, n.start_column, n.end_line, n.end_column, n.signature.as_deref().unwrap(), n.return_type.as_deref())
            })
            .collect();
        assert_eq!(minted, DESCRIPTOR_MINTED.to_vec());
        let qualified = |e: &crate::doc::values::End| -> String {
            match e {
                crate::doc::values::End::Row(r) => {
                    let n = &a.nodes[*r as usize];
                    if n.id.starts_with("file:") { "src/descriptor.h".to_string() } else { n.qualified_name.clone() }
                }
                crate::doc::values::End::Id(id) => id.clone(),
            }
        };
        let edges: Vec<(String, String)> = a.edges[p.edges.len()..].iter().map(|e| (qualified(&e.source), qualified(&e.target))).collect();
        let want: Vec<(String, String)> = DESCRIPTOR_EDGES.iter().map(|(s, t)| (s.to_string(), t.to_string())).collect();
        assert_eq!(edges, want);
        let ids: HashSet<&str> = a.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids.len(), a.nodes.len());
        // Asked for a language other than C++, or a text no macro of which defines a method: nothing.
        let c = crate::extract_as_written("src/a.c", DESCRIPTOR_H, "c", None, None, false, true).unwrap();
        let c0 = crate::extract_as_written("src/a.c", DESCRIPTOR_H, "c", None, None, false, false).unwrap();
        assert_eq!(crate::doc::values::read(&c).0.nodes.len(), crate::doc::values::read(&c0).0.nodes.len());
        let none = "class A { int f(); };\n#define M(x) x\nM(1)\n";
        let n1 = crate::extract_as_written("src/a.cc", none, "cpp", None, None, false, true).unwrap();
        let n0 = crate::extract_as_written("src/a.cc", none, "cpp", None, None, false, false).unwrap();
        assert_eq!(n1.nodes, n0.nodes);
        assert_eq!(n1.edges, n0.edges);
        assert_eq!(n1.arena, n0.arena);
    }

    /// Ids already taken, by the walker's nodes or by a method minted before:
    /// `id`, then `id:column`, then `id:column:k`; and the owner is the first
    /// node of the receiver's name that can hold a method.
    #[test]
    fn taken_ids_and_owners_are_the_references() {
        let text = "class A {};\n#define M(C) int C::f() {} int C::f(int) {}\nM(A) M(A)\nstruct A {};\n";
        let line3 = crate::ids::node_id("a.cc", "method", "f", 3);
        let mut nodes = ResultNodes::of(
            [("file:a.cc", "file", "a.cc"), (line3.as_str(), "function", "f"), ("x", "function", "A"), ("y", "class", "A"), ("z", "struct", "A")].into_iter(),
        );
        let minted = cpp_macro_methods("a.cc", &units(text), text, &mut nodes).unwrap();
        let ids: Vec<&str> = minted.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, [format!("{line3}:0"), format!("{line3}:0:1"), format!("{line3}:5"), format!("{line3}:5:1")]);
        assert!(minted.iter().all(|m| m.owner == Some(3)));
    }

    const DESCRIPTOR_H: &str = "namespace google {\nnamespace protobuf {\nclass FieldDescriptor;\nclass Descriptor {\n public:\n  absl::string_view name() const;\n  absl::string_view full_name() const;\n  int field_count() const;\n  const FieldDescriptor* field(int index) const;\n  const Descriptor* containing_type() const;\n private:\n  int field_count_;\n  const FieldDescriptor* fields_;\n  const Descriptor* containing_type_;\n};\nclass FieldDescriptor {\n public:\n  int number() const;\n  const Descriptor* containing_type() const;\n private:\n  int number_;\n  const Descriptor* containing_type_;\n};\n\n#define PROTOBUF_DEFINE_ACCESSOR(CLASS, FIELD, TYPE) \\\n  inline TYPE CLASS::FIELD() const { return FIELD##_; }\n\n// Name and full name are stored in a single array to save space.\n#define PROTOBUF_DEFINE_NAME_ACCESSOR(CLASS)                                 \\\n  inline absl::string_view CLASS::name() const { return all_names_.name(); } \\\n  inline absl::string_view CLASS::full_name() const {                        \\\n    return all_names_.full_name();                                           \\\n  }\n\n#define PROTOBUF_DEFINE_ARRAY_ACCESSOR(CLASS, FIELD, TYPE) \\\n  inline TYPE CLASS::FIELD(int index) const {              \\\n    return FIELD##s_ + index;                              \\\n  }\n\nPROTOBUF_DEFINE_NAME_ACCESSOR(Descriptor)\nPROTOBUF_DEFINE_ACCESSOR(Descriptor, field_count, int)\nPROTOBUF_DEFINE_ARRAY_ACCESSOR(Descriptor, field, const FieldDescriptor*)\nPROTOBUF_DEFINE_ACCESSOR(Descriptor, containing_type,\n                         const Descriptor*)\nPROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, number, int)\nPROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, containing_type, const Descriptor*)\n\n#undef PROTOBUF_DEFINE_ACCESSOR\n}  // namespace protobuf\n}  // namespace google\n";
    /// A minted method's (name, qualified name, start line, start column, end line, end column, signature, return type).
    type MintedRow = (&'static str, &'static str, u32, u32, u32, u32, &'static str, Option<&'static str>);
    /// The reference's methods of `DESCRIPTOR_H`, and the holders of each.
    const DESCRIPTOR_MINTED: [MintedRow; 7] = [
        ("name", "google::protobuf::Descriptor::name", 40, 0, 40, 41, "inline absl::string_view Descriptor::name() const", Some("string_view")),
        ("full_name", "google::protobuf::Descriptor::full_name", 40, 0, 40, 41, "inline absl::string_view Descriptor::full_name() const", Some("string_view")),
        ("field_count", "google::protobuf::Descriptor::field_count", 41, 0, 41, 54, "inline int Descriptor::field_count() const", None),
        ("field", "google::protobuf::Descriptor::field", 42, 0, 42, 73, "inline const FieldDescriptor* Descriptor::field(int index) const", Some("FieldDescriptor")),
        ("containing_type", "google::protobuf::Descriptor::containing_type", 43, 0, 44, 43, "inline const Descriptor* Descriptor::containing_type() const", Some("Descriptor")),
        ("number", "google::protobuf::FieldDescriptor::number", 45, 0, 45, 54, "inline int FieldDescriptor::number() const", None),
        ("containing_type", "google::protobuf::FieldDescriptor::containing_type", 46, 0, 46, 77, "inline const Descriptor* FieldDescriptor::containing_type() const", Some("Descriptor")),
    ];
    const DESCRIPTOR_EDGES: [(&str, &str); 14] = [
        ("src/descriptor.h", "google::protobuf::Descriptor::name"),
        ("google::protobuf::Descriptor", "google::protobuf::Descriptor::name"),
        ("src/descriptor.h", "google::protobuf::Descriptor::full_name"),
        ("google::protobuf::Descriptor", "google::protobuf::Descriptor::full_name"),
        ("src/descriptor.h", "google::protobuf::Descriptor::field_count"),
        ("google::protobuf::Descriptor", "google::protobuf::Descriptor::field_count"),
        ("src/descriptor.h", "google::protobuf::Descriptor::field"),
        ("google::protobuf::Descriptor", "google::protobuf::Descriptor::field"),
        ("src/descriptor.h", "google::protobuf::Descriptor::containing_type"),
        ("google::protobuf::Descriptor", "google::protobuf::Descriptor::containing_type"),
        ("src/descriptor.h", "google::protobuf::FieldDescriptor::number"),
        ("google::protobuf::FieldDescriptor", "google::protobuf::FieldDescriptor::number"),
        ("src/descriptor.h", "google::protobuf::FieldDescriptor::containing_type"),
        ("google::protobuf::FieldDescriptor", "google::protobuf::FieldDescriptor::containing_type"),
    ];

    #[test]
    fn the_first_test_is_the_pattern_on_units_and_bytes() {
        assert_eq!((may_define_units(&units("")), may_define_cpp_macro_methods("")), (false, false), "{:?}", "");
        assert_eq!((may_define_units(&units("define")), may_define_cpp_macro_methods("define")), (false, false), "{:?}", "define");
        assert_eq!((may_define_units(&units("#define M(a) A::f() {}")), may_define_cpp_macro_methods("#define M(a) A::f() {}")), (true, true), "{:?}", "#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("#define M(a) A::f() {")), may_define_cpp_macro_methods("#define M(a) A::f() {")), (true, true), "{:?}", "#define M(a) A::f() {");
        assert_eq!((may_define_units(&units("  #  define  M(a)  X")), may_define_cpp_macro_methods("  #  define  M(a)  X")), (false, false), "{:?}", "  #  define  M(a)  X");
        assert_eq!((may_define_units(&units("#define M(a) \\\nA::f() {}")), may_define_cpp_macro_methods("#define M(a) \\\nA::f() {}")), (true, true), "{:?}", "#define M(a) \\\nA::f() {}");
        assert_eq!((may_define_units(&units("#define M(a) \\\r\nA::f() {}")), may_define_cpp_macro_methods("#define M(a) \\\r\nA::f() {}")), (true, true), "{:?}", "#define M(a) \\\r\nA::f() {}");
        assert_eq!((may_define_units(&units("#define M(a) \\ \nA::f() {}")), may_define_cpp_macro_methods("#define M(a) \\ \nA::f() {}")), (false, false), "{:?}", "#define M(a) \\ \nA::f() {}");
        assert_eq!((may_define_units(&units("#define M(a)\nA::f() {}")), may_define_cpp_macro_methods("#define M(a)\nA::f() {}")), (false, false), "{:?}", "#define M(a)\nA::f() {}");
        assert_eq!((may_define_units(&units("x #define M(a) A::f() {}")), may_define_cpp_macro_methods("x #define M(a) A::f() {}")), (false, false), "{:?}", "x #define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("x\r#define M(a) A::f() {}")), may_define_cpp_macro_methods("x\r#define M(a) A::f() {}")), (true, true), "{:?}", "x\r#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("x\u{2028}#define M(a) A::f() {}")), may_define_cpp_macro_methods("x\u{2028}#define M(a) A::f() {}")), (true, true), "{:?}", "x\u{2028}#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("x\u{2029}  #define M(a) A::f() {}")), may_define_cpp_macro_methods("x\u{2029}  #define M(a) A::f() {}")), (true, true), "{:?}", "x\u{2029}  #define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("x\u{85}#define M(a) A::f() {}")), may_define_cpp_macro_methods("x\u{85}#define M(a) A::f() {}")), (false, false), "{:?}", "x\u{85}#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("#define M (a) A::f() {}")), may_define_cpp_macro_methods("#define M (a) A::f() {}")), (false, false), "{:?}", "#define M (a) A::f() {}");
        assert_eq!((may_define_units(&units("#define M(a\n) A::f() {}")), may_define_cpp_macro_methods("#define M(a\n) A::f() {}")), (false, false), "{:?}", "#define M(a\n) A::f() {}");
        assert_eq!((may_define_units(&units("#define M(a\r) A::f() {}")), may_define_cpp_macro_methods("#define M(a\r) A::f() {}")), (true, true), "{:?}", "#define M(a\r) A::f() {}");
        assert_eq!((may_define_units(&units("#define M() A::f(){}")), may_define_cpp_macro_methods("#define M() A::f(){}")), (true, true), "{:?}", "#define M() A::f(){}");
        assert_eq!((may_define_units(&units("#define 1M(a) A::f(){}")), may_define_cpp_macro_methods("#define 1M(a) A::f(){}")), (false, false), "{:?}", "#define 1M(a) A::f(){}");
        assert_eq!((may_define_units(&units("#define M(a) A:f() {}")), may_define_cpp_macro_methods("#define M(a) A:f() {}")), (false, false), "{:?}", "#define M(a) A:f() {}");
        assert_eq!((may_define_units(&units("#define M(a) A::f() \\\n#define N(b) {")), may_define_cpp_macro_methods("#define M(a) A::f() \\\n#define N(b) {")), (true, true), "{:?}", "#define M(a) A::f() \\\n#define N(b) {");
        assert_eq!((may_define_units(&units("#define M(a) x\n  #define N(b) B::g() {}")), may_define_cpp_macro_methods("#define M(a) x\n  #define N(b) B::g() {}")), (true, true), "{:?}", "#define M(a) x\n  #define N(b) B::g() {}");
        assert_eq!((may_define_units(&units("#definee M(a) A::f(){}")), may_define_cpp_macro_methods("#definee M(a) A::f(){}")), (false, false), "{:?}", "#definee M(a) A::f(){}");
        assert_eq!((may_define_units(&units("#define\tM(a) A::f(){}")), may_define_cpp_macro_methods("#define\tM(a) A::f(){}")), (true, true), "{:?}", "#define\tM(a) A::f(){}");
        assert_eq!((may_define_units(&units("\t #\t define M(a)A::f(){}")), may_define_cpp_macro_methods("\t #\t define M(a)A::f(){}")), (true, true), "{:?}", "\t #\t define M(a)A::f(){}");
        assert_eq!((may_define_units(&units("#define M(a) A::f()\\\r\r\n{")), may_define_cpp_macro_methods("#define M(a) A::f()\\\r\r\n{")), (false, false), "{:?}", "#define M(a) A::f()\\\r\r\n{");
        assert_eq!((may_define_units(&units("#define M(a) A::f()\\\\\n{")), may_define_cpp_macro_methods("#define M(a) A::f()\\\\\n{")), (true, true), "{:?}", "#define M(a) A::f()\\\\\n{");
        assert_eq!((may_define_units(&units("#define M(a) :\\\n: {")), may_define_cpp_macro_methods("#define M(a) :\\\n: {")), (false, false), "{:?}", "#define M(a) :\\\n: {");
        assert_eq!((may_define_units(&units("#define M(a) x\\\n\n#define N(b) A::f() {}")), may_define_cpp_macro_methods("#define M(a) x\\\n\n#define N(b) A::f() {}")), (true, true), "{:?}", "#define M(a) x\\\n\n#define N(b) A::f() {}");
        assert_eq!((may_define_units(&units("/* */#define M(a) A::f() {}")), may_define_cpp_macro_methods("/* */#define M(a) A::f() {}")), (false, false), "{:?}", "/* */#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("#define M(a) \u{e9} A::f() {}")), may_define_cpp_macro_methods("#define M(a) \u{e9} A::f() {}")), (true, true), "{:?}", "#define M(a) \u{e9} A::f() {}");
        assert_eq!((may_define_units(&units("\u{feff}#define M(a) A::f() {}")), may_define_cpp_macro_methods("\u{feff}#define M(a) A::f() {}")), (false, false), "{:?}", "\u{feff}#define M(a) A::f() {}");
        assert_eq!((may_define_units(&units("#define M(a) A::\u{2028}f() {}")), may_define_cpp_macro_methods("#define M(a) A::\u{2028}f() {}")), (true, true), "{:?}", "#define M(a) A::\u{2028}f() {}");
        assert_eq!((may_define_units(&units("#define M(a) ok\n#define N(a, b) \\\r\n B::g()\\\n {")), may_define_cpp_macro_methods("#define M(a) ok\n#define N(a, b) \\\r\n B::g()\\\n {")), (true, true), "{:?}", "#define M(a) ok\n#define N(a, b) \\\r\n B::g()\\\n {");
    }

    #[test]
    fn quoted_end_is_the_reference() {
        assert_eq!(quoted_end(&units("\"abc\"x"), 0), 5, "{:?}", "\"abc\"x");
        assert_eq!(quoted_end(&units("\"a\\\"b\"c"), 0), 6, "{:?}", "\"a\\\"b\"c");
        assert_eq!(quoted_end(&units("\"abc"), 0), 4, "{:?}", "\"abc");
        assert_eq!(quoted_end(&units("\"a\nb\""), 0), 3, "{:?}", "\"a\nb\"");
        assert_eq!(quoted_end(&units("\"a\\"), 0), 3, "{:?}", "\"a\\");
        assert_eq!(quoted_end(&units("'a'"), 0), 3, "{:?}", "'a'");
        assert_eq!(quoted_end(&units("'\\''x"), 0), 4, "{:?}", "'\\''x");
        assert_eq!(quoted_end(&units("\"\\\n\""), 0), 4, "{:?}", "\"\\\n\"");
        assert_eq!(quoted_end(&units("x\"\u{1f600}\""), 1), 5, "{:?}", "x\"\u{1f600}\"");
    }

    #[test]
    fn matching_is_the_reference() {
        assert_eq!(matching(&units("(a(b)c)"), 0, b'(', b')'), Some(6), "{:?}", "(a(b)c)");
        assert_eq!(matching(&units("(\")\")"), 0, b'(', b')'), Some(4), "{:?}", "(\")\")");
        assert_eq!(matching(&units("("), 0, b'(', b')'), None, "{:?}", "(");
        assert_eq!(matching(&units("<a<b>>"), 0, b'<', b'>'), Some(5), "{:?}", "<a<b>>");
        assert_eq!(matching(&units("(')' )"), 0, b'(', b')'), Some(5), "{:?}", "(')' )");
        assert_eq!(matching(&units("{a}}"), 0, b'{', b'}'), Some(2), "{:?}", "{a}}");
        assert_eq!(matching(&units("(\"\n)"), 0, b'(', b')'), Some(3), "{:?}", "(\"\n)");
        assert_eq!(matching(&units("(x\""), 0, b'(', b')'), None, "{:?}", "(x\"");
    }

    #[test]
    fn qualified_callable_at_is_the_reference() {
        let show = |r: Option<(Vec<Vec<u16>>, usize)>| r.map(|(s, o)| (s.iter().map(|x| String::from_utf16(x).unwrap()).collect::<Vec<_>>(), o));
        assert_eq!(show(qualified_callable_at(&units("A::f("), 0)), Some((vec!["A".to_string(), "f".to_string()], 4)), "{:?}", "A::f(");
        assert_eq!(show(qualified_callable_at(&units("f("), 0)), None, "{:?}", "f(");
        assert_eq!(show(qualified_callable_at(&units("::A::b("), 0)), Some((vec!["A".to_string(), "b".to_string()], 6)), "{:?}", "::A::b(");
        assert_eq!(show(qualified_callable_at(&units("A<T>::get("), 0)), Some((vec!["A<T>".to_string(), "get".to_string()], 9)), "{:?}", "A<T>::get(");
        assert_eq!(show(qualified_callable_at(&units("A::operator()("), 0)), Some((vec!["A".to_string(), "operator()".to_string()], 13)), "{:?}", "A::operator()(");
        assert_eq!(show(qualified_callable_at(&units("A::operator ( ) ("), 0)), Some((vec!["A".to_string(), "operator()".to_string()], 16)), "{:?}", "A::operator ( ) (");
        assert_eq!(show(qualified_callable_at(&units("A::operator[]=("), 0)), Some((vec!["A".to_string(), "operator[]=".to_string()], 14)), "{:?}", "A::operator[]=(");
        assert_eq!(show(qualified_callable_at(&units("A::operator new("), 0)), Some((vec!["A".to_string(), "operatornew".to_string()], 15)), "{:?}", "A::operator new(");
        assert_eq!(show(qualified_callable_at(&units("A::operator<<("), 0)), Some((vec!["A".to_string(), "operator<<".to_string()], 13)), "{:?}", "A::operator<<(");
        assert_eq!(show(qualified_callable_at(&units("A::operator->*("), 0)), Some((vec!["A".to_string(), "operator->*".to_string()], 14)), "{:?}", "A::operator->*(");
        assert_eq!(show(qualified_callable_at(&units("A::~A("), 0)), Some((vec!["A".to_string(), "~A".to_string()], 5)), "{:?}", "A::~A(");
        assert_eq!(show(qualified_callable_at(&units("A::~ A("), 0)), Some((vec!["A".to_string(), "~A".to_string()], 6)), "{:?}", "A::~ A(");
        assert_eq!(show(qualified_callable_at(&units("~A::B("), 0)), None, "{:?}", "~A::B(");
        assert_eq!(show(qualified_callable_at(&units("A::operator"), 0)), None, "{:?}", "A::operator");
        assert_eq!(show(qualified_callable_at(&units("operator==("), 0)), None, "{:?}", "operator==(");
        assert_eq!(show(qualified_callable_at(&units("A :: f ("), 0)), Some((vec!["A".to_string(), "f".to_string()], 7)), "{:?}", "A :: f (");
        assert_eq!(show(qualified_callable_at(&units("A::f<int>("), 0)), Some((vec!["A".to_string(), "f<int>".to_string()], 9)), "{:?}", "A::f<int>(");
        assert_eq!(show(qualified_callable_at(&units("A::f<"), 0)), None, "{:?}", "A::f<");
        assert_eq!(show(qualified_callable_at(&units("A::operator()x("), 0)), None, "{:?}", "A::operator()x(");
        assert_eq!(show(qualified_callable_at(&units("A::operator[x]("), 0)), None, "{:?}", "A::operator[x](");
        assert_eq!(show(qualified_callable_at(&units("A::operator\u{a0}==\u{2028}("), 0)), Some((vec!["A".to_string(), "operator==".to_string()], 15)), "{:?}", "A::operator\u{a0}==\u{2028}(");
        assert_eq!(show(qualified_callable_at(&units("A::operatorX("), 0)), Some((vec!["A".to_string(), "operatorX".to_string()], 12)), "{:?}", "A::operatorX(");
        assert_eq!(show(qualified_callable_at(&units("A::operator\"\"_x("), 0)), None, "{:?}", "A::operator\"\"_x(");
        assert_eq!(show(qualified_callable_at(&units("A::operator \u{e9}("), 0)), Some((vec!["A".to_string(), "operator\u{e9}".to_string()], 13)), "{:?}", "A::operator \u{e9}(");
        assert_eq!(show(qualified_callable_at(&units("a::b::c"), 0)), None, "{:?}", "a::b::c");
        assert_eq!(show(qualified_callable_at(&units("A::B::C("), 2)), None, "{:?}", "A::B::C(");
        assert_eq!(show(qualified_callable_at(&units("A<\">\">::f("), 0)), Some((vec!["A<\">\">".to_string(), "f".to_string()], 9)), "{:?}", "A<\">\">::f(");
        assert_eq!(show(qualified_callable_at(&units("A::operator[ ]("), 0)), Some((vec!["A".to_string(), "operator[]".to_string()], 14)), "{:?}", "A::operator[ ](");
        assert_eq!(show(qualified_callable_at(&units("A::operator("), 0)), None, "{:?}", "A::operator(");
    }

    #[test]
    fn body_open_after_is_the_reference() {
        assert_eq!(body_open_after(&units(") const {"), 1), Some(8), "{:?}", ") const {");
        assert_eq!(body_open_after(&units(") noexcept(true) override {"), 1), Some(26), "{:?}", ") noexcept(true) override {");
        assert_eq!(body_open_after(&units(") -> int {"), 1), Some(9), "{:?}", ") -> int {");
        assert_eq!(body_open_after(&units(") -> decltype(f(x)) {"), 1), Some(20), "{:?}", ") -> decltype(f(x)) {");
        assert_eq!(body_open_after(&units(") -> int;"), 1), None, "{:?}", ") -> int;");
        assert_eq!(body_open_after(&units(") = default;"), 1), None, "{:?}", ") = default;");
        assert_eq!(body_open_after(&units(") : x_(0) {"), 1), None, "{:?}", ") : x_(0) {");
        assert_eq!(body_open_after(&units(") && {"), 1), Some(5), "{:?}", ") && {");
        assert_eq!(body_open_after(&units(") & {"), 1), Some(4), "{:?}", ") & {");
        assert_eq!(body_open_after(&units(") [[nodiscard]] {"), 1), Some(16), "{:?}", ") [[nodiscard]] {");
        assert_eq!(body_open_after(&units(") [[x"), 1), None, "{:?}", ") [[x");
        assert_eq!(body_open_after(&units(") FOO_BAR(x) {"), 1), Some(13), "{:?}", ") FOO_BAR(x) {");
        assert_eq!(body_open_after(&units(") Final {"), 1), None, "{:?}", ") Final {");
        assert_eq!(body_open_after(&units(") throw() {"), 1), Some(10), "{:?}", ") throw() {");
        assert_eq!(body_open_after(&units(") const(x) {"), 1), None, "{:?}", ") const(x) {");
        assert_eq!(body_open_after(&units(") const"), 1), None, "{:?}", ") const");
        assert_eq!(body_open_after(&units(")"), 1), None, "{:?}", ")");
        assert_eq!(body_open_after(&units(") volatile final {"), 1), Some(17), "{:?}", ") volatile final {");
        assert_eq!(body_open_after(&units(") LOCKS_EXCLUDED(mu_) const {"), 1), Some(28), "{:?}", ") LOCKS_EXCLUDED(mu_) const {");
        assert_eq!(body_open_after(&units(") A_ {"), 1), Some(5), "{:?}", ") A_ {");
        assert_eq!(body_open_after(&units(") A {"), 1), None, "{:?}", ") A {");
        assert_eq!(body_open_after(&units(") _A_ {"), 1), None, "{:?}", ") _A_ {");
        assert_eq!(body_open_after(&units(") -> std::map<int, int> {"), 1), Some(24), "{:?}", ") -> std::map<int, int> {");
        assert_eq!(body_open_after(&units(") -> a]b {"), 1), Some(9), "{:?}", ") -> a]b {");
        assert_eq!(body_open_after(&units(") noexcept(f(\")\")) {"), 1), Some(19), "{:?}", ") noexcept(f(\")\")) {");
        assert_eq!(body_open_after(&units(") override(x) {"), 1), None, "{:?}", ") override(x) {");
    }

    #[test]
    fn cpp_type_text_is_the_reference() {
        assert_eq!(String::from_utf16(&cpp_type_text(&units("inline int"))).unwrap(), "int", "{:?}", "inline int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("template <class T> inline T"))).unwrap(), "T", "{:?}", "template <class T> inline T");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("templatefoo bool"))).unwrap(), "", "{:?}", "templatefoo bool");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("template <class T"))).unwrap(), "", "{:?}", "template <class T");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("[[nodiscard]] static Foo"))).unwrap(), "Foo", "{:?}", "[[nodiscard]] static Foo");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("[[deprecated(\"x]\")]] Foo"))).unwrap(), "[[deprecated(\"x]\")]] Foo", "{:?}", "[[deprecated(\"x]\")]] Foo");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("[[a]]]] x"))).unwrap(), "]] x", "{:?}", "[[a]]]] x");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("PROTOBUF_NOINLINE const T*"))).unwrap(), "const T*", "{:?}", "PROTOBUF_NOINLINE const T*");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("FOO_BAR(x) int"))).unwrap(), "int", "{:?}", "FOO_BAR(x) int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("FOO_BAR (x)y int"))).unwrap(), "(x)y int", "{:?}", "FOO_BAR (x)y int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("FOO_BAR(x)int"))).unwrap(), "FOO_BAR(x)int", "{:?}", "FOO_BAR(x)int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("NO int"))).unwrap(), "NO int", "{:?}", "NO int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("A_ B"))).unwrap(), "B", "{:?}", "A_ B");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("inline static constexpr X"))).unwrap(), "X", "{:?}", "inline static constexpr X");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("  "))).unwrap(), "", "{:?}", "  ");
        assert_eq!(String::from_utf16(&cpp_type_text(&units(""))).unwrap(), "", "{:?}", "");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("inline\u{a0}X"))).unwrap(), "X", "{:?}", "inline\u{a0}X");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("inlineX"))).unwrap(), "inlineX", "{:?}", "inlineX");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("static_assert"))).unwrap(), "static_assert", "{:?}", "static_assert");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("A1_B2(a(b)) c"))).unwrap(), "A1_B2(a(b)) c", "{:?}", "A1_B2(a(b)) c");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("A_\u{2028}B"))).unwrap(), "B", "{:?}", "A_\u{2028}B");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("extern \"C\" int"))).unwrap(), "\"C\" int", "{:?}", "extern \"C\" int");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("__forceinline const Foo&"))).unwrap(), "const Foo&", "{:?}", "__forceinline const Foo&");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("FOO_( ) Y"))).unwrap(), "Y", "{:?}", "FOO_( ) Y");
        assert_eq!(String::from_utf16(&cpp_type_text(&units("X_Y_ (a) (b) c"))).unwrap(), "(b) c", "{:?}", "X_Y_ (a) (b) c");
    }

    #[test]
    fn compose_qualified_name_is_the_reference() {
        assert_eq!(compose_qualified_name(&[], "A", "f"), "A::f");
        assert_eq!(compose_qualified_name(&["a".to_string(), "b".to_string()], "A", "f"), "a::b::A::f");
        assert_eq!(compose_qualified_name(&["a".to_string(), "b".to_string()], "b::A", "f"), "a::b::A::f");
        assert_eq!(compose_qualified_name(&["a".to_string(), "b".to_string()], "a::A", "f"), "a::A::f");
        assert_eq!(compose_qualified_name(&["a".to_string(), "a".to_string()], "a::A", "f"), "a::A::f");
        assert_eq!(compose_qualified_name(&["x".to_string()], "y::A", "f"), "x::y::A::f");
    }

    #[test]
    fn remove_paste_is_the_pattern() {
        assert_eq!(String::from_utf16(&remove_paste(&units("a ## b"))).unwrap(), "ab", "{:?}", "a ## b");
        assert_eq!(String::from_utf16(&remove_paste(&units("a##b##c"))).unwrap(), "abc", "{:?}", "a##b##c");
        assert_eq!(String::from_utf16(&remove_paste(&units(" ## "))).unwrap(), "", "{:?}", " ## ");
        assert_eq!(String::from_utf16(&remove_paste(&units("a ### b"))).unwrap(), "a# b", "{:?}", "a ### b");
        assert_eq!(String::from_utf16(&remove_paste(&units("####"))).unwrap(), "", "{:?}", "####");
        assert_eq!(String::from_utf16(&remove_paste(&units("a\u{a0}##\u{2028}b"))).unwrap(), "ab", "{:?}", "a\u{a0}##\u{2028}b");
        assert_eq!(String::from_utf16(&remove_paste(&units("a \u{85}## b"))).unwrap(), "a \u{85}b", "{:?}", "a \u{85}## b");
        assert_eq!(String::from_utf16(&remove_paste(&units("#"))).unwrap(), "#", "{:?}", "#");
        assert_eq!(String::from_utf16(&remove_paste(&units("a #"))).unwrap(), "a #", "{:?}", "a #");
        assert_eq!(String::from_utf16(&remove_paste(&units("  ##"))).unwrap(), "", "{:?}", "  ##");
        assert_eq!(String::from_utf16(&remove_paste(&units("x ## ## y"))).unwrap(), "xy", "{:?}", "x ## ## y");
        assert_eq!(String::from_utf16(&remove_paste(&units("a ##"))).unwrap(), "a", "{:?}", "a ##");
    }

    #[test]
    fn without_comments_is_the_reference() {
        assert_eq!(String::from_utf16(&without_comments(&units("a /* b */ c // d\ne"))).unwrap(), "a   c  \ne", "{:?}", "a /* b */ c // d\ne");
        assert_eq!(String::from_utf16(&without_comments(&units("/* a"))).unwrap(), "/* a", "{:?}", "/* a");
        assert_eq!(String::from_utf16(&without_comments(&units("/*/ x */ y"))).unwrap(), "  y", "{:?}", "/*/ x */ y");
        assert_eq!(String::from_utf16(&without_comments(&units("/* a */ /* b"))).unwrap(), "  /* b", "{:?}", "/* a */ /* b");
        assert_eq!(String::from_utf16(&without_comments(&units("x // y\r\nz"))).unwrap(), "x  \nz", "{:?}", "x // y\r\nz");
        assert_eq!(String::from_utf16(&without_comments(&units("x // y\u{2028}z\nw"))).unwrap(), "x  \nw", "{:?}", "x // y\u{2028}z\nw");
        assert_eq!(String::from_utf16(&without_comments(&units("//"))).unwrap(), " ", "{:?}", "//");
        assert_eq!(String::from_utf16(&without_comments(&units("a/**/b"))).unwrap(), "a b", "{:?}", "a/**/b");
        assert_eq!(String::from_utf16(&without_comments(&units("/*a*//*b*/"))).unwrap(), "  ", "{:?}", "/*a*//*b*/");
    }

    #[test]
    fn without_line_comment_is_the_reference() {
        assert_eq!(String::from_utf16(without_line_comment(&units("#define X a // b"))).unwrap(), "#define X a ", "{:?}", "#define X a // b");
        assert_eq!(String::from_utf16(without_line_comment(&units("#define X \"//\" // c"))).unwrap(), "#define X \"//\" ", "{:?}", "#define X \"//\" // c");
        assert_eq!(String::from_utf16(without_line_comment(&units("#define X '/' // c"))).unwrap(), "#define X '/' ", "{:?}", "#define X '/' // c");
        assert_eq!(String::from_utf16(without_line_comment(&units("#define X \"a"))).unwrap(), "#define X \"a", "{:?}", "#define X \"a");
        assert_eq!(String::from_utf16(without_line_comment(&units("//"))).unwrap(), "", "{:?}", "//");
        assert_eq!(String::from_utf16(without_line_comment(&units("a/b"))).unwrap(), "a/b", "{:?}", "a/b");
    }

    #[test]
    fn skip_blank_and_comments_is_the_reference() {
        assert_eq!(skip_blank_and_comments(&units("  // a\n  /* b */ ("), 0), 17, "{:?}", "  // a\n  /* b */ (");
        assert_eq!(skip_blank_and_comments(&units("/* a"), 0), 4, "{:?}", "/* a");
        assert_eq!(skip_blank_and_comments(&units("// a"), 0), 4, "{:?}", "// a");
        assert_eq!(skip_blank_and_comments(&units("\u{a0}\u{2028}("), 0), 2, "{:?}", "\u{a0}\u{2028}(");
        assert_eq!(skip_blank_and_comments(&units("\u{85}("), 0), 0, "{:?}", "\u{85}(");
        assert_eq!(skip_blank_and_comments(&units("x"), 0), 0, "{:?}", "x");
    }

    #[test]
    fn cpp_code_scan_is_the_reference() {
        let m = units("M");
        let names: HashSet<&[u16]> = [m.as_slice()].into_iter().collect();
        let t = units("#define M(a) x\\\ny\n#undef M\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(0, 17), (18, 26)], "{:?}", "#define M(a) x\\\ny\n#undef M\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![], "{:?}", "#define M(a) x\\\ny\n#undef M\n");
        let t = units("/* #define A(x) */ #define B(y) z\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(19, 33)], "{:?}", "/* #define A(x) */ #define B(y) z\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![], "{:?}", "/* #define A(x) */ #define B(y) z\n");
        let t = units("x = R\"d(\n#define C(x)\n)d\";\n#define D(x)\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(27, 39)], "{:?}", "x = R\"d(\n#define C(x)\n)d\";\n#define D(x)\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![], "{:?}", "x = R\"d(\n#define C(x)\n)d\";\n#define D(x)\n");
        let t = units("x = 1'000; M(a) '#define E(x)'\n#define F(x) /* a\n b */ c\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(31, 56)], "{:?}", "x = 1'000; M(a) '#define E(x)'\n#define F(x) /* a\n b */ c\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![(11, 12)], "{:?}", "x = 1'000; M(a) '#define E(x)'\n#define F(x) /* a\n b */ c\n");
        let t = units("M // c \\\n#define G(x)\n#define H(x)\r\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(22, 35)], "{:?}", "M // c \\\n#define G(x)\n#define H(x)\r\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![(0, 1)], "{:?}", "M // c \\\n#define G(x)\n#define H(x)\r\n");
        let t = units("u8R\"(M)\" LR\"(M)\" xR\"(M)\" R\"abcdefghijklmnopq(M)abcdefghijklmnopq\" M\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![], "{:?}", "u8R\"(M)\" LR\"(M)\" xR\"(M)\" R\"abcdefghijklmnopq(M)abcdefghijklmnopq\" M\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![(66, 67)], "{:?}", "u8R\"(M)\" LR\"(M)\" xR\"(M)\" R\"abcdefghijklmnopq(M)abcdefghijklmnopq\" M\n");
        let t = units("  #  define I(x) a \\\r\n b\n#\n");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(2, 24), (25, 26)], "{:?}", "  #  define I(x) a \\\r\n b\n#\n");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![], "{:?}", "  #  define I(x) a \\\r\n b\n#\n");
        let t = units("a'b' M \"M\" M\n#define J(x) /* unterminated");
        let (d, w) = cpp_code_scan(&t, Some(&names));
        assert_eq!(d.iter().map(|d| (d.at, d.end)).collect::<Vec<_>>(), vec![(13, 41)], "{:?}", "a'b' M \"M\" M\n#define J(x) /* unterminated");
        assert_eq!(w.iter().map(|w| (w.at, w.end)).collect::<Vec<_>>(), vec![(5, 6), (11, 12)], "{:?}", "a'b' M \"M\" M\n#define J(x) /* unterminated");
    }

    #[test]
    fn cpp_macro_directives_is_the_reference() {
        let s = |v: &Vec<u16>| String::from_utf16(v).unwrap();
        let (m, u) = cpp_macro_directives(&units("#define M(a, b) x\n#undef M\n#define V(...) y\n#define W(a, ...) z\n# define  X ( a ) y\n#define Y(a,,b) q\n#define Z() r\n#undefZ\n#undef\tQ1 x\n"));
        assert_eq!(m.iter().map(|m| (s(&m.name), m.params.iter().map(s).collect::<Vec<_>>(), s(&m.body), m.at)).collect::<Vec<_>>(), vec![("M".to_string(), vec!["a".to_string(), "b".to_string()] as Vec<String>, " x".to_string(), 0), ("Y".to_string(), vec!["a".to_string(), "b".to_string()] as Vec<String>, " q".to_string(), 84), ("Z".to_string(), vec![] as Vec<String>, " r".to_string(), 102)], "{:?}", "#define M(a, b) x\n#undef M\n#define V(...) y\n#define W(a, ...) z\n# define  X ( a ) y\n#define Y(a,,b) q\n#define Z() r\n#undefZ\n#undef\tQ1 x\n");
        assert_eq!(u.iter().map(|(n, at)| (s(n), *at)).collect::<Vec<_>>(), vec![("M".to_string(), 18usize), ("Q1".to_string(), 124usize)] as Vec<(String, usize)>);
        let (m, u) = cpp_macro_directives(&units("#define M(a) /* ) */ b // c\n#define N(a\\\n, b) c \\\r\n d\n#define O(a /* , */ ) e\n"));
        assert_eq!(m.iter().map(|m| (s(&m.name), m.params.iter().map(s).collect::<Vec<_>>(), s(&m.body), m.at)).collect::<Vec<_>>(), vec![("M".to_string(), vec!["a".to_string()] as Vec<String>, "   b ".to_string(), 0), ("N".to_string(), vec!["a".to_string(), "b".to_string()] as Vec<String>, " c   d".to_string(), 28), ("O".to_string(), vec!["a".to_string()] as Vec<String>, " e".to_string(), 54)], "{:?}", "#define M(a) /* ) */ b // c\n#define N(a\\\n, b) c \\\r\n d\n#define O(a /* , */ ) e\n");
        assert_eq!(u.iter().map(|(n, at)| (s(n), *at)).collect::<Vec<_>>(), vec![] as Vec<(String, usize)>);
        let (m, u) = cpp_macro_directives(&units("#define P(a) \"//\" x // y\n#define Q(a) '\"' // z\n#define R(a\n"));
        assert_eq!(m.iter().map(|m| (s(&m.name), m.params.iter().map(s).collect::<Vec<_>>(), s(&m.body), m.at)).collect::<Vec<_>>(), vec![("P".to_string(), vec!["a".to_string()] as Vec<String>, " \"//\" x ".to_string(), 0), ("Q".to_string(), vec!["a".to_string()] as Vec<String>, " '\"' ".to_string(), 25)], "{:?}", "#define P(a) \"//\" x // y\n#define Q(a) '\"' // z\n#define R(a\n");
        assert_eq!(u.iter().map(|(n, at)| (s(n), *at)).collect::<Vec<_>>(), vec![] as Vec<(String, usize)>);
    }

    #[test]
    fn cpp_macro_invocations_is_the_reference() {
        let s = |v: &Vec<u16>| String::from_utf16(v).unwrap();
        let m = units("M");
        let names: HashSet<&[u16]> = [m.as_slice()].into_iter().collect();
        let c = cpp_macro_invocations(&units("M(Foo, bar, int) M (a) M/* c */(b) M\n(c, d) M(e // x\n, f) M(\"s,\", 'c', R\"(,)\") M((a, b), c) M(x"), &names);
        assert_eq!(c.iter().map(|c| (c.at, c.end, c.args.iter().map(s).collect::<Vec<_>>())).collect::<Vec<_>>(), vec![(0, 16, vec!["Foo".to_string(), " bar".to_string(), " int".to_string()] as Vec<String>), (17, 22, vec!["a".to_string()] as Vec<String>), (23, 34, vec!["b".to_string()] as Vec<String>), (35, 43, vec!["c".to_string(), " d".to_string()] as Vec<String>), (44, 57, vec!["e  \n".to_string(), " f".to_string()] as Vec<String>), (58, 78, vec!["\"s,\"".to_string(), " 'c'".to_string(), " R\"(,)\"".to_string()] as Vec<String>), (79, 91, vec!["(a, b)".to_string(), " c".to_string()] as Vec<String>)], "{:?}", "M(Foo, bar, int) M (a) M/* c */(b) M\n(c, d) M(e // x\n, f) M(\"s,\", 'c', R\"(,)\") M((a, b), c) M(x");
        let c = cpp_macro_invocations(&units("M(/* , */ a, b /* c */) M() M( ) M(a,) xM(a) M"), &names);
        assert_eq!(c.iter().map(|c| (c.at, c.end, c.args.iter().map(s).collect::<Vec<_>>())).collect::<Vec<_>>(), vec![(0, 23, vec!["  a".to_string(), " b  ".to_string()] as Vec<String>), (24, 27, vec!["".to_string()] as Vec<String>), (28, 32, vec![" ".to_string()] as Vec<String>), (33, 38, vec!["a".to_string(), "".to_string()] as Vec<String>)], "{:?}", "M(/* , */ a, b /* c */) M() M( ) M(a,) xM(a) M");
    }

    #[test]
    fn expand_cpp_macro_is_the_reference() {
        let m = Macro { name: units("M"), params: vec![units("C"), units("f"), units("T")], body: units(" inline T C::f() const { return f##_; }"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("Foo"), units(" bar "), units("int")]).map(|e| String::from_utf16(&e).unwrap()), Some(" inline int Foo::bar() const { return bar_; }".to_string()));
        let m = Macro { name: units("M"), params: vec![], body: units(" A::f() {} a ## b"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units(" ")]).map(|e| String::from_utf16(&e).unwrap()), Some(" A::f() {} ab".to_string()));
        let m = Macro { name: units("M"), params: vec![], body: units(" x"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("a")]).map(|e| String::from_utf16(&e).unwrap()), None);
        let m = Macro { name: units("M"), params: vec![units("a"), units("a")], body: units(" a::g() { a; }"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("x"), units("y")]).map(|e| String::from_utf16(&e).unwrap()), Some(" y::g() { y; }".to_string()));
        let m = Macro { name: units("M"), params: vec![units("C")], body: units(" C1 1C _C C_ C::C() {} \"C\""), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("Foo")]).map(|e| String::from_utf16(&e).unwrap()), Some(" C1 1Foo _C C_ Foo::Foo() {} \"Foo\"".to_string()));
        let m = Macro { name: units("M"), params: vec![units("C")], body: units(" C::f() {}"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("")]).map(|e| String::from_utf16(&e).unwrap()), Some(" ::f() {}".to_string()));
        let m = Macro { name: units("M"), params: vec![units("T")], body: units(" T::f() {}"), at: 0 };
        assert_eq!(expand_cpp_macro(&m, &[units("\u{1f600}")]).map(|e| String::from_utf16(&e).unwrap()), Some(" \u{1f600}::f() {}".to_string()));
    }

    #[test]
    fn cpp_definition_heads_is_the_reference() {
        assert_eq!(cpp_definition_heads(&units(" inline int Foo::bar() const { return bar_; }")).unwrap(), vec![Head { receiver: "Foo".to_string(), name: "bar".to_string(), return_text: "inline int".to_string(), head: "inline int Foo::bar() const".to_string() }], "{:?}", " inline int Foo::bar() const { return bar_; }");
        assert_eq!(cpp_definition_heads(&units(" inline absl::string_view CLASS::name() const { return n; }   inline absl::string_view CLASS::full_name() const {    return f;  }")).unwrap(), vec![Head { receiver: "CLASS".to_string(), name: "name".to_string(), return_text: "inline absl::string_view".to_string(), head: "inline absl::string_view CLASS::name() const".to_string() }, Head { receiver: "CLASS".to_string(), name: "full_name".to_string(), return_text: "inline absl::string_view".to_string(), head: "inline absl::string_view CLASS::full_name() const".to_string() }], "{:?}", " inline absl::string_view CLASS::name() const { return n; }   inline absl::string_view CLASS::full_name() const {    return f;  }");
        assert_eq!(cpp_definition_heads(&units(" template <> inline bool Wire::Read<int, 1>(int* value) { return true; }")).unwrap(), vec![Head { receiver: "Wire".to_string(), name: "Read".to_string(), return_text: "template <> inline bool".to_string(), head: "template <> inline bool Wire::Read<int, 1>(int* value)".to_string() }], "{:?}", " template <> inline bool Wire::Read<int, 1>(int* value) { return true; }");
        assert_eq!(cpp_definition_heads(&units(" inline A::A() {} inline A::~A() {} void A::operator()() {} int ns::B<T>::get() noexcept override { }")).unwrap(), vec![Head { receiver: "A".to_string(), name: "A".to_string(), return_text: "inline".to_string(), head: "inline A::A()".to_string() }, Head { receiver: "A".to_string(), name: "~A".to_string(), return_text: "inline".to_string(), head: "inline A::~A()".to_string() }, Head { receiver: "A".to_string(), name: "operator()".to_string(), return_text: "void".to_string(), head: "void A::operator()()".to_string() }, Head { receiver: "ns::B".to_string(), name: "get".to_string(), return_text: "int".to_string(), head: "int ns::B<T>::get() noexcept override".to_string() }], "{:?}", " inline A::A() {} inline A::~A() {} void A::operator()() {} int ns::B<T>::get() noexcept override { }");
        assert_eq!(cpp_definition_heads(&units(" int y; class Z { void A::f() {} }; namespace q { } \"A::g() {\" A::h() = default; A::i() : x_(0) { } A::j() -> int { }")).unwrap(), vec![Head { receiver: "A".to_string(), name: "j".to_string(), return_text: "".to_string(), head: "A::j() -> int".to_string() }], "{:?}", " int y; class Z { void A::f() {} }; namespace q { } \"A::g() {\" A::h() = default; A::i() : x_(0) { } A::j() -> int { }");
        assert_eq!(cpp_definition_heads(&units(" ::A::b() { } A::c(")).unwrap(), vec![Head { receiver: "A".to_string(), name: "b".to_string(), return_text: "".to_string(), head: "::A::b()".to_string() }], "{:?}", " ::A::b() { } A::c(");
        assert_eq!(cpp_definition_heads(&units(" A::d() { ")).unwrap(), vec![Head { receiver: "A".to_string(), name: "d".to_string(), return_text: "".to_string(), head: "A::d()".to_string() }], "{:?}", " A::d() { ");
        assert_eq!(cpp_definition_heads(&units(" [[nodiscard]]\u{a0} PROTOBUF_NOINLINE   Foo\u{2028} *  A::e() { }")).unwrap(), vec![Head { receiver: "A".to_string(), name: "e".to_string(), return_text: "[[nodiscard]]\u{a0} PROTOBUF_NOINLINE   Foo\u{2028} *".to_string(), head: "[[nodiscard]] PROTOBUF_NOINLINE Foo * A::e()".to_string() }], "{:?}", " [[nodiscard]]\u{a0} PROTOBUF_NOINLINE   Foo\u{2028} *  A::e() { }");
    }

}
