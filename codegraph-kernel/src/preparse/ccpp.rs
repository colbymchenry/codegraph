//! What C's, C++'s and Objective-C's `preParse` share (languages/c-cpp.ts):
//! `maskCppRawStrings` with its restore, `maskCppCommentsAndLiterals`,
//! `maskCppCode` (its one-entry memo is the caller's [`CodeMask`]),
//! `blankCppSpans`, `rewriteFoundationEnumMacros`,
//! `blankCppAnnotationMacroCalls` with `isCReturnTypeMacro` and
//! `opensCDeclaration`, `blankLoneMacroLines` with `firstCodeCharAfter`
//! (the rules a parameter), `blankCLeadingAttrMacros`, `looksLikeCudaSource`,
//! `blankCudaConstructs` and `restoreDirectiveLines`.
//!
//! Every function works on a text of [`Unit`]s: the UTF-16 code units of the
//! text (`u16`), or, for a text that is all ASCII, its bytes (`u8`), which ARE
//! its code units, so the two read and write the same units at the same
//! offsets (every write here is ASCII: a space, NUL, `enum`, a `;`). The
//! reference's patterns have no `u` flag, so they match code units; each is
//! written out by hand as the JavaScript engine matches it, with the reason
//! at the port. `.` is any unit but `\n`, `\r`, U+2028 and U+2029; `$`
//! without the `m` flag is the end of the string it is tested on, with it
//! also a place before one of those four; `^` under `m` holds at the start
//! and after each of them; `\s` and `trim()` are JavaScript's
//! ([`is_space`]); `\w` and `\b` are ASCII.
//!
//! A pass whose reference scans its input and writes into a copy (`chars`,
//! `out`, `result`) finds every match on the unmodified buffer first and
//! writes afterwards, which is what writing into a copy is. A pass whose
//! reference edits its array of lines one after another (and may read a line
//! it edited) edits the buffer in the same order.

use std::collections::HashMap;

use crate::jstext::{is_line_terminator, is_space, is_word};

/// A code unit of a text being rewritten: `u8` for a text that is all ASCII
/// (a byte is a unit), `u16` for any other.
pub trait Unit: Copy + Eq + Default + std::fmt::Debug + 'static {
    /// The unit's value.
    fn u(self) -> u16;
    /// The unit of an ASCII character.
    fn of(b: u8) -> Self;
}

impl Unit for u8 {
    #[inline]
    fn u(self) -> u16 {
        u16::from(self)
    }
    #[inline]
    fn of(b: u8) -> Self {
        b
    }
}

impl Unit for u16 {
    #[inline]
    fn u(self) -> u16 {
        self
    }
    #[inline]
    fn of(b: u8) -> Self {
        u16::from(b)
    }
}

/// No unit: past either end of a text (`source[k]` is `undefined`, and
/// `charCodeAt` NaN, which equals nothing).
pub const END: u32 = 0x1_0000;

/// The unit at `i`, or [`END`].
#[inline]
pub fn at<T: Unit>(v: &[T], i: usize) -> u32 {
    v.get(i).map_or(END, |c| u32::from(c.u()))
}

/// The unit at `i` is the ASCII `b`.
#[inline]
pub fn is<T: Unit>(v: &[T], i: usize, b: u8) -> bool {
    at(v, i) == u32::from(b)
}

/// `\w` at `i` (false past the end).
#[inline]
pub fn word_at<T: Unit>(v: &[T], i: usize) -> bool {
    v.get(i).is_some_and(|c| is_word(c.u()))
}

/// `\w` at `i - 1`, false at the start.
#[inline]
pub fn word_before<T: Unit>(v: &[T], i: usize) -> bool {
    i > 0 && word_at(v, i - 1)
}

/// `\s` at `i` (false past the end).
#[inline]
pub fn space_at<T: Unit>(v: &[T], i: usize) -> bool {
    v.get(i).is_some_and(|c| is_space(c.u()))
}

/// A line terminator at `i`: `\n`, `\r`, U+2028, U+2029.
#[inline]
pub fn lt_at<T: Unit>(v: &[T], i: usize) -> bool {
    v.get(i).is_some_and(|c| is_line_terminator(c.u()))
}

/// `[ \t]` at `i`.
#[inline]
pub fn blank_at<T: Unit>(v: &[T], i: usize) -> bool {
    is(v, i, b' ') || is(v, i, b'\t')
}

/// `[A-Z]` at `i`.
#[inline]
pub fn upper_at<T: Unit>(v: &[T], i: usize) -> bool {
    matches!(at(v, i), 0x41..=0x5A)
}

/// `[A-Za-z_]` at `i`.
#[inline]
pub fn ident_start_at<T: Unit>(v: &[T], i: usize) -> bool {
    matches!(at(v, i), 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// `ascii` stands at `i`.
#[inline]
pub fn has<T: Unit>(v: &[T], i: usize, ascii: &[u8]) -> bool {
    v.get(i..i + ascii.len()).is_some_and(|w| w.iter().zip(ascii).all(|(c, &b)| c.u() == u16::from(b)))
}

/// Where a run of units of `class` starting at `i` ends.
#[inline]
pub fn run<T: Unit>(v: &[T], mut i: usize, class: impl Fn(u16) -> bool) -> usize {
    while i < v.len() && class(v[i].u()) {
        i += 1;
    }
    i
}

/// `\s*` from `i`.
#[inline]
pub fn skip_space<T: Unit>(v: &[T], i: usize) -> usize {
    run(v, i, is_space)
}

/// `[ \t]*` from `i`.
#[inline]
pub fn skip_blank<T: Unit>(v: &[T], i: usize) -> usize {
    run(v, i, |c| c == 0x20 || c == 0x09)
}

/// `\w*` from `i`.
#[inline]
pub fn skip_word<T: Unit>(v: &[T], i: usize) -> usize {
    run(v, i, is_word)
}

/// `[A-Z0-9_]*` from `i`.
#[inline]
pub fn skip_caps<T: Unit>(v: &[T], i: usize) -> usize {
    run(v, i, |c| matches!(c, 0x41..=0x5A | 0x30..=0x39 | 0x5F))
}

/// The first `k >= from` whose unit `hit` accepts (sixteen at a time).
#[inline]
pub fn find<T: Unit>(v: &[T], from: usize, hit: impl Fn(u16) -> bool) -> Option<usize> {
    super::find_first(v.get(from..)?, |c: T| hit(c.u())).map(|k| from + k)
}

/// `indexOf(ascii, from)`. A pattern of two units or more is looked for by
/// its first two units together ([`find_pair`]), which most texts hold far
/// less often than either alone (`__` against `_`).
pub fn find_ascii<T: Unit>(v: &[T], from: usize, ascii: &[u8]) -> Option<usize> {
    let first = u16::from(ascii[0]);
    let mut i = from;
    loop {
        let k = match ascii.get(1) {
            Some(&second) => find_pair(v, i, ascii[0], second)?,
            None => find(v, i, |c| c == first)?,
        };
        if has(v, k, ascii) {
            return Some(k);
        }
        i = k + 1;
    }
}

/// The first `k >= from` where the ASCII `a` stands at `k` and `b` at
/// `k + 1`. Read sixteen places at a time over a fixed window of seventeen
/// units with a test of the whole block first, so the compiler turns the
/// test into vector compares (no bounds check inside a block).
pub fn find_pair<T: Unit>(v: &[T], from: usize, a: u8, b: u8) -> Option<usize> {
    let s = v.get(from..)?;
    if s.len() < 2 {
        return None;
    }
    let (ta, tb) = (T::of(a), T::of(b));
    let n = s.len() - 1;
    let mut at = 0;
    while at + 16 <= n {
        let w: &[T; 17] = s[at..at + 17].try_into().unwrap();
        let mut any = false;
        for j in 0..16 {
            any |= (w[j] == ta) & (w[j + 1] == tb);
        }
        if any {
            return (0..16).find(|&j| w[j] == ta && w[j + 1] == tb).map(|j| from + at + j);
        }
        at += 16;
    }
    (at..n).find(|&j| s[j] == ta && s[j + 1] == tb).map(|j| from + j)
}

/// `indexOf(units, from)` for a sequence of units.
pub fn find_units<T: Unit>(v: &[T], from: usize, pat: &[T]) -> Option<usize> {
    let first = pat[0].u();
    let mut i = from;
    loop {
        let k = find(v, i, |c| c == first)?;
        if v.get(k..k + pat.len()) == Some(pat) {
            return Some(k);
        }
        i = k + 1;
    }
}

/// `lastIndexOf('\n', from)` for `from >= 0` (clamped to the text).
pub fn last_newline_at_or_before<T: Unit>(v: &[T], from: usize) -> Option<usize> {
    if v.is_empty() {
        return None;
    }
    let from = from.min(v.len() - 1);
    v[..=from].iter().rposition(|c| c.u() == 0x0A)
}

/// The `[start, end)` of each piece of `split('\n')`, in order.
pub fn line_ranges<T: Unit>(v: &[T]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(k) = find(v, start, |c| c == 0x0A) {
        out.push((start, k));
        start = k + 1;
    }
    out.push((start, v.len()));
    out
}

/// A line without the one `\r` it may end with (`stripCr`,
/// `replace(/\r$/, '')`): its end.
#[inline]
pub fn strip_cr<T: Unit>(v: &[T], a: usize, b: usize) -> usize {
    if b > a && is(v, b - 1, b'\r') {
        b - 1
    } else {
        b
    }
}

/// `trim()` of `[a, b)`: the range left.
#[inline]
pub fn trim_range<T: Unit>(v: &[T], mut a: usize, mut b: usize) -> (usize, usize) {
    while a < b && space_at(v, a) {
        a += 1;
    }
    while b > a && space_at(v, b - 1) {
        b -= 1;
    }
    (a, b)
}

/// Every unit of `[a, b)` but `\n` and `\r` becomes a space
/// (`replace(/[^\n\r]/g, ' ')`).
#[inline]
pub fn blank_keep_crlf<T: Unit>(v: &mut [T], a: usize, b: usize) {
    for c in &mut v[a..b] {
        if c.u() != 0x0A && c.u() != 0x0D {
            *c = T::of(b' ');
        }
    }
}

/// Every unit of `[a, b)` but `\r` becomes a space (`replace(/[^\r]/g, ' ')`
/// on a line).
#[inline]
pub fn blank_keep_cr<T: Unit>(v: &mut [T], a: usize, b: usize) {
    for c in &mut v[a..b] {
        if c.u() != 0x0D {
            *c = T::of(b' ');
        }
    }
}

/// Every unit of `[a, b)` becomes a space.
#[inline]
pub fn blank_all<T: Unit>(v: &mut [T], a: usize, b: usize) {
    v[a..b].fill(T::of(b' '));
}

// --- tokens: CPP_COMMENT_OR_LITERAL_RE and maskCppRawStrings' pattern -----------

/// What one of the two token patterns matched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tok {
    /// A comment, `//` or `/*` (the masks write spaces over it).
    Comment,
    /// A string or a character literal (`maskCppCode` writes `\x01`s).
    Literal,
    /// A raw literal's opener `(?:u8|[LuU])?R"delim(`: its delimiter.
    Raw { delim: (usize, usize) },
}

// A failed quote reached an unpaired final backslash. Every later quote
// of its kind was escaped, so starting at any of them must fail too. Keep
// that fact across intervening tokens, separately for each kind of quote.
#[derive(Default)]
struct FailedQuotes {
    string: bool,
    character: bool,
}

/// `"(?:\\[\s\S]|[^"\\])*(?:"|$)` from the unit after the opening quote
/// (`quote` the closing one), without the `m` flag: where the match ends, or
/// `None`. The star is greedy and each unit has one reading (a `\` and the
/// unit after it, or a unit that is neither the quote nor `\`), so it stops
/// at the closing quote, at the end, or at a `\` that ends the text; there
/// the quote and `$` both fail, and no shorter run is followed by either (a
/// run gives back an element, which starts with no quote): no match, and
/// the scan moves one unit on, into the literal.
#[inline]
fn quoted_end<T: Unit>(v: &[T], mut k: usize, quote: u16, failed: &mut bool) -> Option<usize> {
    if *failed {
        return None;
    }
    let n = v.len();
    loop {
        let Some(c) = v.get(k).map(|c| c.u()) else { return Some(n) };
        if c == 0x5C {
            if k + 1 < n {
                k += 2;
                continue;
            }
            *failed = true;
            return None;
        }
        if c == quote {
            return Some(k + 1);
        }
        k += 1;
    }
}

/// `(?<!\w)(?:u8|[LuU])?'…` at `p`: the alternation tries `u8`, then one of
/// `L`, `u`, `U`, then nothing, each needing a `'` right after it; at most
/// one of the three is followed by one. The lookbehind reads the unit before
/// `p`.
fn char_literal_at<T: Unit>(v: &[T], p: usize, failed: &mut bool) -> Option<usize> {
    if word_before(v, p) {
        return None;
    }
    let q = if has(v, p, b"u8'") {
        p + 2
    } else if matches!(at(v, p), 0x4C | 0x75 | 0x55) && is(v, p + 1, b'\'') {
        p + 1
    } else if is(v, p, b'\'') {
        p
    } else {
        return None;
    };
    quoted_end(v, q + 1, 0x27, failed)
}

/// `[^ \t\v\f\r\n()\\]`: a unit of a raw literal's delimiter.
#[inline]
fn delimiter_unit(c: u16) -> bool {
    !matches!(c, 0x20 | 0x09 | 0x0B | 0x0C | 0x0D | 0x0A | 0x28 | 0x29 | 0x5C)
}

/// `([^ \t\v\f\r\n()\\]{0,16})\(` from `k` (after `R"`): the delimiter's end
/// (where the `(` is). The run is greedy and `(` is outside its class, so a
/// shorter run is followed by a delimiter unit, never by `(`.
#[inline]
fn raw_delimiter<T: Unit>(v: &[T], k: usize) -> Option<usize> {
    let mut d = k;
    while d < k + 16 && v.get(d).is_some_and(|c| delimiter_unit(c.u())) {
        d += 1;
    }
    is(v, d, b'(').then_some(d)
}

/// `\b(?:u8|[LuU])?R"([^ \t\v\f\r\n()\\]{0,16})\(` at `p`, where the `"` is
/// at `q`: the opener's end and its delimiter. `\b` holds at `p` when the
/// unit before is no word unit (the first one is). The prefix is `u8`, one
/// of `LuU`, or none, each needing the `R` at `q - 1`; whichever reaches it
/// is the only reading.
fn raw_opener_at<T: Unit>(v: &[T], p: usize, q: usize) -> Option<(usize, (usize, usize))> {
    if q < 1 || !is(v, q - 1, b'R') || word_before(v, p) {
        return None;
    }
    let ok = match q - p {
        1 => true,
        2 => matches!(at(v, p), 0x4C | 0x75 | 0x55),
        3 => has(v, p, b"u8"),
        _ => false,
    };
    if !ok {
        return None;
    }
    let d = raw_delimiter(v, q + 1)?;
    Some((d + 1, (q + 1, d)))
}

/// The next match of one of the token patterns at or after `from`: `raw`
/// picks maskCppRawStrings' pattern
/// (`\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:u8|[LuU])?R"(…{0,16})\(|"…"|(?<!\w)(?:u8|[LuU])?'…'`),
/// else CPP_COMMENT_OR_LITERAL_RE (`\/\/(?:\\\r?\n|[^\r\n])*|\/\*…|"…"|(?<!\w)(?:u8|[LuU])?'…'`).
/// `(start, end, what)`.
///
/// Every alternative starts with `/`, `"` or `'`, or with a prefix of at
/// most three units that ends right before a `"` or a `'` (`u8R"`, `LR"`,
/// `R"`, `u8'`, `L'`): so the next match starts at the next `/`, `"` or `'`
/// or up to three units before it, and the scan, which tries each position
/// from `from` in order, is the scan from that quote's earliest possible
/// start. At one position the alternatives are tried in order; a failed
/// position moves one unit on.
fn next_token<T: Unit>(v: &[T], from: usize, raw: bool, failed: &mut FailedQuotes) -> Option<(usize, usize, Tok)> {
    let n = v.len();
    let mut i = from;
    loop {
        let q = find(v, i, |c| c == 0x2F || c == 0x22 || c == 0x27)?;
        match v[q].u() {
            0x2F => {
                if is(v, q + 1, b'/') {
                    let mut k = q + 2;
                    if raw {
                        // `[^\r\n]*`: to the first `\r` or `\n`.
                        k = find(v, k, |c| c == 0x0D || c == 0x0A).unwrap_or(n);
                    } else {
                        // `(?:\\\r?\n|[^\r\n])*`: a `\` and a line end (CRLF
                        // or LF: the first alternative is tried first), or a
                        // unit that is no `\r` or `\n` (a `\` before anything
                        // else is one); nothing follows the star.
                        loop {
                            if is(v, k, b'\\') {
                                if is(v, k + 1, b'\r') && is(v, k + 2, b'\n') {
                                    k += 3;
                                    continue;
                                }
                                if is(v, k + 1, b'\n') {
                                    k += 2;
                                    continue;
                                }
                            }
                            if k < n && !is(v, k, b'\r') && !is(v, k, b'\n') {
                                k += 1;
                                continue;
                            }
                            break;
                        }
                    }
                    return Some((q, k, Tok::Comment));
                }
                if is(v, q + 1, b'*') {
                    // `[\s\S]*?(?:\*\/|$)`: to the first `*/`, or the end.
                    let end = find_ascii(v, q + 2, b"*/").map_or(n, |c| c + 2);
                    return Some((q, end, Tok::Comment));
                }
                i = q + 1;
            }
            0x22 => {
                if raw {
                    for p in [q.wrapping_sub(3), q.wrapping_sub(2), q.wrapping_sub(1)] {
                        if p < from || p >= q {
                            continue;
                        }
                        if let Some((end, delim)) = raw_opener_at(v, p, q) {
                            return Some((p, end, Tok::Raw { delim }));
                        }
                        // A char literal cannot start here: its prefix is
                        // followed by `'`, and here by `R` or `"`.
                    }
                }
                if let Some(end) = quoted_end(v, q + 1, 0x22, &mut failed.string) {
                    return Some((q, end, Tok::Literal));
                }
                i = q + 1;
            }
            _ => {
                for p in [q.wrapping_sub(2), q.wrapping_sub(1), q] {
                    if p < from || p > q {
                        continue;
                    }
                    if let Some(end) = char_literal_at(v, p, &mut failed.character) {
                        return Some((p, end, Tok::Literal));
                    }
                }
                i = q + 1;
            }
        }
    }
}

// --- maskCppRawStrings --------------------------------------------------------

/// Whether a raw literal's opener could start anywhere in `v`: some `R"` is
/// followed by a delimiter and `(` and has a word boundary before it or
/// before a prefix (`u8`, `L`, `u`, `U`). Every opener maskCppRawStrings'
/// pattern matches has that shape, so where none has it the pattern finds no
/// opener and the text is as it is ("exact": the same answer as the scan,
/// which runs only when this holds).
pub fn may_hold_raw_string<T: Unit>(v: &[T]) -> bool {
    let mut i = 0;
    while let Some(r) = find_pair(v, i, b'R', b'"') {
        let q = r + 1;
        i = q;
        if raw_delimiter(v, q + 1).is_none() {
            continue;
        }
        if (q >= 3 && raw_opener_at(v, q - 3, q).is_some())
            || (q >= 2 && raw_opener_at(v, q - 2, q).is_some())
            || raw_opener_at(v, q - 1, q).is_some()
        {
            return true;
        }
    }
    false
}

/// The `[start, end)` of every raw literal `maskCppRawStrings(source)` masks,
/// in order (empty: it returns the text as it is). The scan steps over
/// comments, strings and character literals ([`next_token`]); an opener's
/// literal runs to the first `)delim"` after it, or to the end of the text,
/// and the scan resumes there.
pub fn raw_string_spans<T: Unit>(v: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    if !may_hold_raw_string(v) {
        return spans;
    }
    let n = v.len();
    let mut p = 0;
    let mut failed = FailedQuotes::default();
    while let Some((start, end, tok)) = next_token(v, p, true, &mut failed) {
        p = end;
        if let Tok::Raw { delim } = tok {
            let mut closer: Vec<T> = Vec::with_capacity(delim.1 - delim.0 + 2);
            closer.push(T::of(b')'));
            closer.extend_from_slice(&v[delim.0..delim.1]);
            closer.push(T::of(b'"'));
            let stop = find_units(v, end, &closer).map_or(n, |c| c + closer.len());
            spans.push((start, stop));
            p = stop;
        }
    }
    spans
}

/// `maskCppRawStrings(source).source`, in place: each raw literal's units
/// but `\r` and `\n` become NUL. The spans, for [`restore_raw_strings`].
pub fn mask_raw_strings_in_place<T: Unit>(v: &mut [T]) -> Vec<(usize, usize)> {
    let spans = raw_string_spans(v);
    for &(a, b) in &spans {
        for c in &mut v[a..b] {
            if c.u() != 0x0A && c.u() != 0x0D {
                *c = T::of(0);
            }
        }
    }
    spans
}

/// `restore(blanked)` of `maskCppRawStrings(source)`, where `masked` is the
/// masked text: the source itself when `blanked` is the masked text or its
/// length is not the source's ("a length-changing rewrite cannot be restored
/// at the original offsets"), and otherwise `blanked` with each unit of a
/// span that is still NUL given back from the source. With no span the
/// restore is `blanked` itself.
pub fn restore_raw_strings<T: Unit>(source: &[T], masked: &[T], spans: &[(usize, usize)], blanked: Vec<T>) -> Vec<T> {
    if spans.is_empty() {
        return blanked;
    }
    if blanked == masked || blanked.len() != source.len() {
        return source.to_vec();
    }
    let mut out = blanked;
    for &(a, b) in spans {
        for i in a..b {
            if out[i].u() == 0 {
                out[i] = source[i];
            }
        }
    }
    out
}

/// A pass that masks raw strings itself (`const rawStrings =
/// maskCppRawStrings(source); source = rawStrings.source; …; return
/// rawStrings.restore(…)`), on the buffer: `pass` runs on the masked text
/// and edits it in place (it may change its length) and says whether it
/// wrote; its second argument says whether a raw literal was masked (the
/// text it is given is then not the buffer's). With no raw literal, the pass
/// runs on the buffer as it is. The answer: whether the buffer may differ
/// from what it was (it does, in content, when masked).
pub fn with_raw_strings_masked<T: Unit>(v: &mut Vec<T>, pass: impl FnOnce(&mut Vec<T>, bool) -> bool) -> bool {
    if !may_hold_raw_string(v) {
        return pass(v, false);
    }
    let spans = raw_string_spans(v);
    if spans.is_empty() {
        return pass(v, false);
    }
    let source = v.clone();
    mask_raw_strings_in_place(v);
    let masked = v.clone();
    if !pass(v, true) {
        // `blanked === masked`: the source.
        *v = source;
        return false;
    }
    let out = restore_raw_strings(&source, &masked, &spans, std::mem::take(v));
    *v = out;
    *v != source
}

// --- maskCppCommentsAndLiterals, maskCppCode, blankCppSpans ---------------------

/// `maskCppCommentsAndLiterals(source)`: every comment and string or
/// character literal (CPP_COMMENT_OR_LITERAL_RE) becomes spaces, `\r` and
/// `\n` kept (the reference's two replacements write the same text: a match
/// with no line end is all spaces either way).
pub fn mask_cpp_comments_and_literals<T: Unit>(v: &[T]) -> Vec<T> {
    let mut out = v.to_vec();
    let mut p = 0;
    let mut failed = FailedQuotes::default();
    while let Some((a, b, _)) = next_token(v, p, false, &mut failed) {
        blank_keep_crlf(&mut out, a, b);
        p = b;
    }
    out
}

/// `maskCppCode(source)`: comments become spaces, string and character
/// literals `\x01`s (`\r` and `\n` kept in both), and then every directive,
/// `/^[ \t]*#(?:\\\r?\n|[^\r\n])*/gm` on that text, spaces (`\r`, `\n`
/// kept). Under `m`, `^` holds at the start and after `\n`, `\r`, U+2028 and
/// U+2029; `[ \t]*` is greedy and `#` outside it; the body is the line
/// comment's (a `\` before a line end continues it, and U+2028 is a unit of
/// `[^\r\n]`); a match ends before a `\r` or `\n`, and the next is looked for
/// from there.
pub fn mask_cpp_code<T: Unit>(v: &[T]) -> Vec<T> {
    let n = v.len();
    let mut out = v.to_vec();
    let mut p = 0;
    let mut failed = FailedQuotes::default();
    while let Some((a, b, tok)) = next_token(v, p, false, &mut failed) {
        let fill = if tok == Tok::Comment { b' ' } else { 1 };
        for c in &mut out[a..b] {
            if c.u() != 0x0A && c.u() != 0x0D {
                *c = T::of(fill);
            }
        }
        p = b;
    }
    let mut p = 0;
    loop {
        // `p` is a line start.
        let h = skip_blank(&out, p);
        let mut next_from = p;
        if is(&out, h, b'#') {
            let mut k = h + 1;
            loop {
                if is(&out, k, b'\\') {
                    if is(&out, k + 1, b'\r') && is(&out, k + 2, b'\n') {
                        k += 3;
                        continue;
                    }
                    if is(&out, k + 1, b'\n') {
                        k += 2;
                        continue;
                    }
                }
                if k < n && !is(&out, k, b'\r') && !is(&out, k, b'\n') {
                    k += 1;
                    continue;
                }
                break;
            }
            blank_keep_crlf(&mut out, p, k);
            next_from = k;
        }
        // The next line start at or after `next_from`.
        match find(&out, next_from, is_line_terminator) {
            Some(t) => p = t + 1,
            None => break,
        }
    }
    out
}

/// `maskCppCode`'s one-entry memo, held by the caller: the mask of the text
/// the buffer holds, while the buffer is unchanged. The reference keeps the
/// last masked text and its mask, and returns the mask when it is given an
/// equal text: in C's composition no pass hands `blankCppSpans` a mask, so a
/// hit is a mask of an unchanged text, which a fresh masking gives too. A
/// caller that blanks spans with a mask in hand ([`blank_cpp_spans`]) keeps
/// the mask it blanked the same way (C++'s consecutive span passes). A hit
/// across two files (one file's text equal to another file's blanked text)
/// is the reference's order dependence and is not reproduced: a hook starts
/// with an empty memo.
pub struct CodeMask<T> {
    code: Option<Vec<T>>,
    /// Reuse the mask while the text is unchanged (false: mask afresh at
    /// every call, for the test that the two agree).
    pub reuse: bool,
}

impl<T: Unit> Default for CodeMask<T> {
    fn default() -> Self {
        CodeMask { code: None, reuse: true }
    }
}

impl<T: Unit> CodeMask<T> {
    /// An empty memo; `reuse` false masks afresh at every call.
    pub fn new(reuse: bool) -> Self {
        CodeMask { code: None, reuse }
    }

    /// The mask of `v`, which must be the text the memo was last given unless
    /// [`CodeMask::forget`] was called since.
    pub fn of(&mut self, v: &[T]) -> &[T] {
        if !self.reuse || self.code.is_none() {
            self.code = Some(mask_cpp_code(v));
        }
        self.code.as_deref().unwrap()
    }

    /// The text changed: the mask no longer holds.
    pub fn forget(&mut self) {
        self.code = None;
    }

    /// Keep `code` as the mask of the text the buffer holds now
    /// (`cppMaskMemo = { source: out, code: blank(code) }`).
    pub fn keep(&mut self, code: Vec<T>) {
        self.code = Some(code);
    }

    /// The mask of `v` moved out of the memo (or masked afresh, when the
    /// memo is empty or not reused), for a pass that blanks it in step with
    /// the text and hands it back with [`CodeMask::keep`] (C++'s span
    /// passes; added for C++).
    pub fn take(&mut self, v: &[T]) -> Vec<T> {
        match self.code.take() {
            Some(code) if self.reuse => code,
            _ => mask_cpp_code(v),
        }
    }

    /// The mask the memo holds, moved out (test support; added for C++).
    pub fn take_if_held(&mut self) -> Option<Vec<T>> {
        self.code.take()
    }

}

/// `blankCppSpans(source, spans, code)`: every unit inside one of the spans
/// becomes a space, `\r` and `\n` kept (the reference walks the spans sorted
/// by start, from the later of a span's start and the last span's end, and
/// writes the same text over the union), and, given the mask the spans were
/// found on, the mask blanked the same way, which the caller keeps as the
/// memo ([`CodeMask::keep`]). No span: nothing changes, and the memo is not
/// replaced.
pub fn blank_cpp_spans<T: Unit>(v: &mut [T], spans: &[(usize, usize)], code: Option<&mut [T]>) {
    if spans.is_empty() {
        return;
    }
    let mut ordered = spans.to_vec();
    ordered.sort_by_key(|s| s.0);
    let mut code = code;
    let mut at = 0usize;
    for &(start, end) in &ordered {
        let from = start.max(at);
        if from >= end {
            continue;
        }
        blank_keep_crlf(v, from, end);
        if let Some(c) = code.as_deref_mut() {
            blank_keep_crlf(c, from, end);
        }
        at = end;
    }
}

// --- rewriteFoundationEnumMacros ----------------------------------------------

/// `/\b(?:NS|CF)_[A-Z_]*(?:ENUM|OPTIONS)\s*\(/.test(source)`. `[A-Z_]*` is
/// greedy and gives back to let `ENUM` or `OPTIONS` end the run: those are
/// in its class, so whichever is matched lies inside the run, and the unit
/// after it must be a space or `(`, which no unit of the run is: it ends the
/// run. So the run is read whole and must end with one of them (starting no
/// earlier than right after `NS_`).
pub fn foundation_enum_hint<T: Unit>(v: &[T]) -> bool {
    [&b"NS_"[..], b"CF_"].iter().any(|w| foundation_enum_hint_at(v, w))
}

/// [`foundation_enum_hint`] at each `NS_` (or each `CF_`).
fn foundation_enum_hint_at<T: Unit>(v: &[T], prefix: &[u8]) -> bool {
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, prefix) {
        i = k + 1;
        if word_before(v, k) {
            continue;
        }
        let q = k + 3;
        let e = run(v, q, |c| matches!(c, 0x41..=0x5A | 0x5F));
        let ends = |w: &[u8]| e >= q + w.len() && has(v, e - w.len(), w);
        if (ends(b"ENUM") || ends(b"OPTIONS")) && is(v, skip_space(v, e), b'(') {
            return true;
        }
    }
    false
}

const FOUNDATION_MACROS: [&[u8]; 7] =
    [b"NS_ENUM", b"NS_OPTIONS", b"NS_CLOSED_ENUM", b"NS_ERROR_ENUM", b"CF_ENUM", b"CF_OPTIONS", b"CF_CLOSED_ENUM"];

/// FOUNDATION_ENUM_MACRO_RE at `p` of the mask:
/// `\b(?:(typedef)(\s+))?(NS_ENUM|…|CF_CLOSED_ENUM)(\s*)\(([^(),]*),(\s*)([A-Za-z_]\w*)(\s*)\)`.
/// The group lengths, or `None`. The optional `typedef\s+` is tried first;
/// when the rest fails after it, a shorter `\s+` leaves a space where a
/// macro name must start, and no `typedef` at all leaves `t` there: so it is
/// taken whenever it is written. No macro name is a prefix of another, so at
/// most one is spelled at a place. Each run (`\s*`, `[^(),]*`, the name) is
/// greedy and followed by a unit outside its class, so a shorter one never
/// helps.
fn foundation_enum_at<T: Unit>(m: &[T], p: usize) -> Option<[usize; 8]> {
    if word_before(m, p) {
        return None;
    }
    let mut g = [0usize; 8];
    let mut k = p;
    if has(m, k, b"typedef") {
        let s = skip_space(m, k + 7);
        if s > k + 7 {
            g[0] = 7;
            g[1] = s - k - 7;
            k = s;
        }
    }
    let name = FOUNDATION_MACROS.iter().find(|w| has(m, k, w))?;
    g[2] = name.len();
    k += name.len();
    let s = skip_space(m, k);
    g[3] = s - k;
    k = s;
    if !is(m, k, b'(') {
        return None;
    }
    k += 1;
    let a = run(m, k, |c| !matches!(c, 0x28 | 0x29 | 0x2C));
    if !is(m, a, b',') {
        return None;
    }
    g[4] = a - k;
    k = a + 1;
    let s = skip_space(m, k);
    g[5] = s - k;
    k = s;
    if !ident_start_at(m, k) {
        return None;
    }
    let e = skip_word(m, k + 1);
    g[6] = e - k;
    k = e;
    let s = skip_space(m, k);
    g[7] = s - k;
    k = s;
    is(m, k, b')').then_some(g)
}

/// `rewriteFoundationEnumMacros(source)` on the buffer: `None` when the hint
/// fails, else whether it wrote. Matched on `maskCppCode(source)` (from
/// `mask`), written into the text: the `typedef`, the macro's name but its
/// first four units (which become `enum`), the `(`, the first argument and
/// the `,`, and the `)` become spaces (`\r`, `\n` kept). A match is looked
/// for from each `t`, `N` or `C` (a match's first unit) and the next after
/// its end, as `matchAll` does; the mask is not written, so the writes do
/// not change what is found.
pub fn rewrite_foundation_enum_macros<T: Unit>(v: &mut [T], mask: &mut CodeMask<T>) -> bool {
    if !foundation_enum_hint(v) {
        return false;
    }
    let m = mask.of(v);
    let mut found: Vec<(usize, [usize; 8])> = Vec::new();
    let mut i = 0;
    while let Some(p) = find(m, i, |c| c == 0x74 || c == 0x4E || c == 0x43) {
        match foundation_enum_at(m, p) {
            Some(g) => {
                found.push((p, g));
                i = p + g.iter().sum::<usize>() + 3;
            }
            None => i = p + 1,
        }
    }
    if found.is_empty() {
        return false;
    }
    for (p, g) in found {
        let mut at = p;
        if g[0] > 0 {
            blank_keep_crlf(v, at, at + 7);
            at += 7 + g[1];
        }
        for (k, &b) in b"enum".iter().enumerate() {
            v[at + k] = T::of(b);
        }
        blank_keep_crlf(v, at + 4, at + g[2]);
        at += g[2] + g[3];
        blank_keep_crlf(v, at, at + 1 + g[4] + 1);
        at += 1 + g[4] + 1 + g[5] + g[6] + g[7];
        blank_keep_crlf(v, at, at + 1);
    }
    mask.forget();
    true
}

// --- blankCppAnnotationMacroCalls -----------------------------------------------

/// `/^[ \t]*[A-Z][A-Z0-9_]{2,}\s*\(/m.test(source)`: at a line start (under
/// `m`), the greedy runs are followed by a unit outside their class, so each
/// is read whole: indent, an ALL-CAPS name of three or more, spaces, `(`.
pub fn annotation_call_hint<T: Unit>(v: &[T]) -> bool {
    let mut p = 0;
    loop {
        if caps_call_at(v, p).is_some() {
            return true;
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return false,
        }
    }
}

/// `[ \t]*([A-Z][A-Z0-9_]{2,})(\s*)\(` from `p`: (where the name starts,
/// where the `(` is).
#[inline]
fn caps_call_at<T: Unit>(v: &[T], p: usize) -> Option<(usize, usize)> {
    let s = skip_blank(v, p);
    if !upper_at(v, s) {
        return None;
    }
    let e = skip_caps(v, s + 1);
    if e - s < 3 {
        return None;
    }
    let o = skip_space(v, e);
    is(v, o, b'(').then_some((s, o))
}

/// Argument-list ends at ascending openers. Once direct scans have read a
/// file's worth of units, compute each suffix's first close at depth one.
/// Nested groups and quoted runs advance to their own end, and zero denotes
/// an unclosed suffix. Starting at each opener preserves quote handling even
/// when an earlier candidate would have skipped over that opener in a quote.
pub struct MacroCallEnds<const SKIP_QUOTES: bool> {
    remaining: usize,
    ends: Vec<usize>,
}

impl<const SKIP_QUOTES: bool> MacroCallEnds<SKIP_QUOTES> {
    pub fn new(len: usize) -> Self {
        Self { remaining: len, ends: Vec::new() }
    }

    pub fn after<T: Unit>(&mut self, v: &[T], open: usize) -> Option<usize> {
        if self.ends.is_empty() && self.remaining == 0 {
            self.ends = vec![0; v.len() + 1];
            // For each kind of quote, keep the end when its body starts at
            // the next unit, or two units ahead when a backslash skips one.
            let mut quote_end = [0; 2];
            let mut quote_end_after_escape = [0; 2];
            for i in (open + 1..v.len()).rev() {
                let previous_quote_end = quote_end;
                let next_end = self.ends[i + 1];
                self.ends[i] = match v[i].u() {
                    0x28 => self.ends[next_end],
                    0x29 => i + 1,
                    0x22 if SKIP_QUOTES => {
                        let end = self.ends[quote_end[0]];
                        quote_end[0] = i + 1;
                        end
                    }
                    0x27 if SKIP_QUOTES => {
                        let end = self.ends[quote_end[1]];
                        quote_end[1] = i + 1;
                        end
                    }
                    0x5C if SKIP_QUOTES => {
                        quote_end = quote_end_after_escape;
                        next_end
                    }
                    _ => next_end,
                };
                quote_end_after_escape = previous_quote_end;
            }
        }
        if !self.ends.is_empty() {
            let end = self.ends[open + 1];
            return (end != 0).then_some(end);
        }

        let mut i = open + 1;
        let mut depth = 1;
        while i < v.len() {
            match v[i].u() {
                quote @ (0x22 | 0x27) if SKIP_QUOTES => {
                    i += 1;
                    while i < v.len() && v[i].u() != quote {
                        i += if v[i].u() == 0x5C { 2 } else { 1 };
                    }
                }
                0x28 => depth += 1,
                0x29 => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        self.remaining = self.remaining.saturating_sub(i - open);
        (i < v.len()).then_some(i + 1)
    }
}

/// `blankCppAnnotationMacroCalls(source, { keepCReturnTypes })` on the
/// buffer: whether it changed it. Masks raw strings itself. Each match of
/// `/^([ \t]*)([A-Z][A-Z0-9_]{2,})(\s*)\(/gm` (from each line start, as the
/// pattern's runs are read whole: [`caps_call_at`]) whose argument list
/// closes and is followed (past spaces) by `[A-Za-z_~#]`, and that is not a
/// C return type, is blanked from its name to its `)` (`\r`, `\n` kept),
/// and the next match is looked for from that `)`; a match that is not
/// blanked leaves the next one to be looked for from its `(` on, where a
/// line start inside its arguments may hold one.
pub fn blank_cpp_annotation_macro_calls<T: Unit>(v: &mut Vec<T>, keep_c_return_types: bool) -> bool {
    if !annotation_call_hint(v) {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let spans = annotation_call_spans(v, keep_c_return_types);
        for &(a, b) in &spans {
            blank_keep_crlf(v, a, b);
        }
        !spans.is_empty()
    })
}

fn annotation_call_spans<T: Unit>(v: &[T], keep_c_return_types: bool) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut ends = MacroCallEnds::<true>::new(v.len());
    let mut p = 0;
    loop {
        let mut next_from = p;
        if let Some((name, open)) = caps_call_at(v, p) {
            next_from = open + 1;
            if let Some(end) = ends.after(v, open) {
                let j = skip_space(v, end);
                let after = at(v, j);
                let decl = matches!(after, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x7E | 0x23);
                if decl && !(keep_c_return_types && name == p && is_c_return_type_macro(v, p, open, end, j)) {
                    spans.push((name, end));
                    next_from = end;
                }
            }
        }
        // The next line start at or after `next_from`.
        match find(v, next_from, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return spans,
        }
    }
}

/// `C_RETURN_TYPE_ARG_RE.test(args)`: `/^\s*[A-Za-z_][\w\s*]*$/`. The
/// leading spaces are greedy and a letter is no space; the rest must hold
/// only word units, spaces and `*` to the end.
fn reads_as_c_type<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let s = a + run(&v[a..b], 0, is_space);
    s < b && ident_start_at(v, s) && v[s + 1..b].iter().all(|c| is_word(c.u()) || is_space(c.u()) || c.u() == 0x2A)
}

/// `(?:[^()]|\([^()]*\))*` from `k`: where the greedy run stops (at a `)`, a
/// `(` that opens no flat group, or the end). Each unit has one reading.
pub fn flat_parens_body<T: Unit>(v: &[T], mut k: usize) -> usize {
    let n = v.len();
    loop {
        if k >= n {
            return k;
        }
        match v[k].u() {
            0x29 => return k,
            0x28 => {
                let e = run(v, k + 1, |c| c != 0x28 && c != 0x29);
                if is(v, e, b')') {
                    k = e + 1;
                } else {
                    return k;
                }
            }
            _ => k += 1,
        }
    }
}

/// `C_DECLARATOR_TAIL_RE`, sticky at `k`:
/// `\s*(?:(?:__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\)|[A-Z][A-Z0-9_]*(?![\w$])(?:\s*\((?:[^()]|\([^()]*\))*\))?)\s*)*[{;]`.
/// Read greedily, item after item: every run is greedy and followed by a
/// unit outside its class; an `__attribute__((…))` needs `))` where its body
/// stops; a capitalised name must not be followed by a word unit or `$`
/// (fewer capitals are followed by a capital: the lookahead fails), and its
/// argument list is taken when it closes. Backtracking into an earlier
/// choice leaves a `(`, a space or an item's first unit where the next item
/// or `[{;]` must start, so the greedy reading is the only one that can
/// reach `{` or `;`.
fn declarator_tail_at<T: Unit>(v: &[T], mut k: usize) -> bool {
    k = skip_space(v, k);
    loop {
        if has(v, k, b"__attribute__") {
            let o = skip_space(v, k + 13);
            if is(v, o, b'(') && is(v, o + 1, b'(') {
                let e = flat_parens_body(v, o + 2);
                if is(v, e, b')') && is(v, e + 1, b')') {
                    k = skip_space(v, e + 2);
                    continue;
                }
            }
            // The other alternative needs `[A-Z]` where `_` stands.
            break;
        }
        if upper_at(v, k) {
            let e = skip_caps(v, k + 1);
            if word_at(v, e) || is(v, e, b'$') {
                break;
            }
            let mut end = e;
            let o = skip_space(v, e);
            if is(v, o, b'(') {
                let b = flat_parens_body(v, o + 1);
                if is(v, b, b')') {
                    end = b + 1;
                }
            }
            k = skip_space(v, end);
            continue;
        }
        break;
    }
    is(v, k, b'{') || is(v, k, b';')
}

/// `isCReturnTypeMacro(source, lineStart, open, end, next)`: the macro's one
/// argument reads as a type, a declarator follows (a name, `\s*(`, a
/// parameter list that closes before any `;`, `{` or `}`, then the tail),
/// and the line above leaves no declaration open.
fn is_c_return_type_macro<T: Unit>(v: &[T], line_start: usize, open: usize, end: usize, next: usize) -> bool {
    if !reads_as_c_type(v, open + 1, end - 1) {
        return false;
    }
    // C_DECLARATOR_HEAD_RE, sticky: `[A-Za-z_]\w*\s*\(` (greedy runs).
    if !ident_start_at(v, next) {
        return false;
    }
    let paren = skip_space(v, skip_word(v, next + 1));
    if !is(v, paren, b'(') {
        return false;
    }
    let mut close = None;
    let mut depth = 0i64;
    let mut i = paren;
    while i < v.len() && close.is_none() {
        match v[i].u() {
            0x28 => depth += 1,
            0x29 => {
                depth -= 1;
                if depth == 0 {
                    close = Some(i);
                }
            }
            0x3B | 0x7B | 0x7D => return false,
            _ => {}
        }
        i += 1;
    }
    let Some(close) = close else { return false };
    declarator_tail_at(v, close + 1) && !opens_c_declaration(v, line_start)
}

/// Where `replace(LINE_COMMENT_RE, '')`, `/\/\/.*\r?$/`, cuts the line
/// `[a, b)`; `b` when it holds no such comment. The pattern has no `m` flag:
/// `.` stops at a line terminator and `$` is the end of the line's text, so,
/// the `\r` a CRLF file leaves at the line's end aside, the cut is at the
/// first `//` after the line's last terminator (a lone `\r`, U+2028 or U+2029
/// inside it).
pub fn line_comment_cut<T: Unit>(v: &[T], a: usize, b: usize) -> usize {
    let e = if b > a && is(v, b - 1, b'\r') { b - 1 } else { b };
    let after_lt = (a..e).rev().find(|&k| lt_at(v, k)).map_or(a, |k| k + 1);
    find_ascii(&v[..e], after_lt, b"//").unwrap_or(b)
}

/// `opensCDeclaration(source, lineStart)`: the line above, from the unit
/// after the last `\n` at or before `lineStart - 2` (`lastIndexOf` clamps a
/// negative start to 0) to the unit before `lineStart` (whatever line
/// terminator stands there), with its `//` comment cut (`line_comment_cut`)
/// and trimmed, is not empty, no directive, and ends in a word unit or `*`.
fn opens_c_declaration<T: Unit>(v: &[T], line_start: usize) -> bool {
    if line_start == 0 {
        return false;
    }
    let from = last_newline_at_or_before(v, line_start.saturating_sub(2)).map_or(0, |k| k + 1);
    let to = line_start - 1;
    if from >= to {
        return false;
    }
    let end = line_comment_cut(v, from, to);
    let (a, b) = trim_range(v, from, end);
    a < b && !is(v, a, b'#') && (word_at(v, b - 1) || is(v, b - 1, b'*'))
}

// --- blankLoneMacroLines --------------------------------------------------------

/// How a language's code reads around a macro alone on its line
/// (`LoneMacroRules`).
#[derive(Clone, Copy)]
pub struct LoneMacroRules {
    /// `nextCode`: what the code after the macro may start with (one unit).
    pub next_code: fn(u16) -> bool,
    /// `keepsSoleStatement`.
    pub keeps_sole_statement: bool,
}

/// `C_LONE_MACROS`: `/[A-Za-z_#{}~]/`, the sole statement not kept.
pub const C_LONE_MACROS: LoneMacroRules = LoneMacroRules {
    next_code: |c| matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x23 | 0x7B | 0x7D | 0x7E),
    keeps_sole_statement: false,
};

/// `OBJC_LONE_MACROS`: `/[A-Za-z_#{}~@]/`, the sole statement kept.
pub const OBJC_LONE_MACROS: LoneMacroRules = LoneMacroRules {
    next_code: |c| matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x23 | 0x7B | 0x7D | 0x7E | 0x40),
    keeps_sole_statement: true,
};

/// `/^[ \t]*[A-Z][A-Z0-9_]{3,}[ \t]*\r?$/m.test(source)`: at a line start,
/// the indent, a capital and three or more of `[A-Z0-9_]` (greedy, followed
/// by a unit outside it), `[ \t]*`, and then a line terminator or the end
/// (`\r?$` under `m`: an optional `\r` before a place `$` holds, which is
/// before any line terminator, a `\r` included).
pub fn lone_macro_hint<T: Unit>(v: &[T]) -> bool {
    let mut p = 0;
    loop {
        let s = skip_blank(v, p);
        if upper_at(v, s) {
            let e = skip_caps(v, s + 1);
            if e - s >= 4 {
                let w = skip_blank(v, e);
                if w == v.len() || lt_at(v, w) {
                    return true;
                }
            }
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return false,
        }
    }
}

/// LONE_MACRO_LINE_RE on the line `[a, b)`:
/// `^[ \t]*([A-Z][A-Z0-9_]{3,})[ \t]*(?:\/\/[^\n\r]*|\/\*[^\n\r]*\*\/[ \t]*)?\r?$`
/// (no flags: `^` and `$` are the line's ends). The macro's `[start, end)`.
/// The runs are greedy and followed by units outside them. After the macro
/// and its spaces, one of: the end, or a `\r` that is the last unit (the
/// group skipped); `//` and then no `\r` but the last unit (`[^\n\r]*` stops
/// at the first `\r`); `/*` and a `*/` that is followed by `[ \t]*` and that
/// end (`[^\n\r]*` cannot run past a `\r`, so the `*/` is found before the
/// first `\r`, which must be the last unit or absent). The group is tried
/// before it is skipped; any of the three is a match.
fn lone_macro_line<T: Unit>(v: &[T], a: usize, b: usize) -> Option<(usize, usize)> {
    let line = &v[a..b];
    let n = line.len();
    let s = skip_blank(line, 0);
    if !upper_at(line, s) {
        return None;
    }
    let e = skip_caps(line, s + 1);
    if e - s < 4 {
        return None;
    }
    let q = skip_blank(line, e);
    let ends_here = |k: usize| k == n || (k + 1 == n && is(line, k, b'\r'));
    let first_cr = |from: usize| find(line, from, |c| c == 0x0D).unwrap_or(n);
    let ok = ends_here(q)
        || (has(line, q, b"//") && ends_here(first_cr(q + 2)))
        || (has(line, q, b"/*") && {
            let r = first_cr(q + 2);
            ends_here(r) && {
                // `[ \t]*` before `r`, read backward: the `*/` ends where
                // that run starts, and starts no earlier than `q + 2`.
                let mut w = r;
                while w > q + 2 && blank_at(line, w - 1) {
                    w -= 1;
                }
                w >= q + 4 && has(line, w - 2, b"*/")
            }
        });
    ok.then_some((a + s, a + e))
}

/// `l.replace(/\r$/, '').trim()` of the line `[a, b)` (`content`): the range
/// left.
#[inline]
fn content<T: Unit>(v: &[T], a: usize, b: usize) -> (usize, usize) {
    trim_range(v, a, strip_cr(v, a, b))
}

/// `prevCode` of `blankLoneMacroLines`, from the line's content `[a, b)`:
/// empty when it starts with `//`, `/*` or `*`, else the content with every
/// match of `/\/\*.*?\*\/|\/\/.*$/g` removed (`withoutLineComments`),
/// trimmed. Returned as its units. `.` is any unit but a line terminator (the
/// content can hold a lone `\r` or U+2028 inside): `/*…*/` needs its `*/`
/// before one, and `//.*$` holds only where no line terminator follows to the
/// end; a position neither starts moves one unit on. Where the next `*/` and
/// the next line terminator stand is kept and looked for again only once
/// passed (reading on from each `/*` or `//` was the square of a line of them).
fn prev_code<T: Unit>(v: &[T], a: usize, b: usize) -> Vec<T> {
    if has(v, a, b"//") || has(v, a, b"/*") || is(v, a, b'*') {
        return Vec::new();
    }
    let line = &v[..b];
    // The next `*/` and line terminator at or after where each was looked for
    // (`None`: none to `b`), and where that was.
    let mut close: Option<(usize, Option<usize>)> = None;
    let mut terminator: Option<(usize, Option<usize>)> = None;
    let mut out: Vec<T> = Vec::with_capacity(b - a);
    let mut p = a;
    while p < b {
        if is(v, p, b'/') && p + 1 < b {
            let x = p + 2;
            let mut terminator_from = |x: usize| match terminator {
                Some((_, None)) => None,
                Some((_, Some(t))) if t >= x => Some(t),
                _ => {
                    let t = find(line, x, is_line_terminator);
                    terminator = Some((x, t));
                    t
                }
            };
            if is(v, p + 1, b'*') {
                let c = match close {
                    Some((_, None)) => None,
                    Some((_, Some(c))) if c >= x => Some(c),
                    _ => {
                        let c = find_ascii(line, x, b"*/");
                        close = Some((x, c));
                        c
                    }
                };
                if let Some(c) = c {
                    if terminator_from(x).is_none_or(|t| t > c) {
                        p = c + 2;
                        continue;
                    }
                }
            } else if is(v, p + 1, b'/') && terminator_from(x).is_none() {
                break;
            }
        }
        out.push(v[p]);
        p += 1;
    }
    let (x, y) = trim_range(&out, 0, out.len());
    out[x..y].to_vec()
}

/// `blankLoneMacroLines(source, rules)` on the buffer, line by line in
/// place, as the reference edits its array of lines (a later line's
/// "previous line" is read after an earlier one was blanked): whether it
/// wrote.
pub fn blank_lone_macro_lines<T: Unit>(v: &mut [T], rules: LoneMacroRules) -> bool {
    if !lone_macro_hint(v) {
        return false;
    }
    let lines = line_ranges(v);
    let mut changed = false;
    // The nearest line above whose content is not blank, as the lines are now
    // (a macro blanked above is blank), kept as the loop goes rather than
    // looked for (that walked back over every macro blanked before it); and
    // `prevCode` of it, read once for it.
    let mut prev_text: Option<(usize, usize)> = None;
    let mut code_of: Option<(usize, usize)> = None;
    let mut pc: Vec<T> = Vec::new();
    let mut first_code = HashMap::new();
    for i in 0..lines.len() {
        if i > 0 {
            let (x, y) = content(v, lines[i - 1].0, lines[i - 1].1);
            if x < y {
                prev_text = Some((x, y));
            }
        }
        let (a, b) = lines[i];
        let Some((ms, me)) = lone_macro_line(v, a, b) else { continue };
        if !v[ms..me].iter().any(|c| c.u() == 0x5F) {
            continue;
        }
        if code_of != prev_text {
            pc = match prev_text {
                Some((x, y)) => prev_code(v, x, y),
                None => Vec::new(),
            };
            code_of = prev_text;
        }
        let directive_ends = is(&pc, 0, b'#') && !pc.last().is_some_and(|c| c.u() == 0x5C);
        if !pc.is_empty() && !directive_ends && !starts_template(&pc) {
            let last = pc[pc.len() - 1].u();
            // LONE_MACRO_CONTINUATION_END_RE: `/[=+\-*/%&|^<>?:,(\\]$/`.
            if matches!(last, 0x3D | 0x2B | 0x2D | 0x2A | 0x2F | 0x25 | 0x26 | 0x7C | 0x5E | 0x3C | 0x3E | 0x3F | 0x3A | 0x2C | 0x28 | 0x5C) {
                continue;
            }
        }
        let first = first_code_char_after(v, &lines, i + 1, &mut first_code);
        if let Some(f) = first {
            if !(rules.next_code)(f) {
                continue;
            }
        }
        if rules.keeps_sole_statement && pc.last().is_some_and(|c| c.u() == 0x7B) && first == Some(0x7D) {
            continue;
        }
        // `line.indexOf(m[1])`: the line is indent and then the macro, so its
        // first occurrence is the macro's own place.
        blank_all(v, ms, me);
        changed = true;
    }
    changed
}

/// `/^template\s*</.test(prevCode)`.
fn starts_template<T: Unit>(pc: &[T]) -> bool {
    has(pc, 0, b"template") && is(pc, skip_space(pc, 8), b'<')
}

/// `firstCodeCharAfter(lines, from, known)`: the first unit of code at or
/// after line `from`, past blank lines and comments (a block comment may span
/// lines); `None` at the end of the file. Each line is trimmed; after a block
/// comment closes, the rest is trimmed again; a `/*` is stepped over
/// untrimmed. A line read with or without a block comment open at its start
/// always gives the same answer: `known` keeps it by the line and that state,
/// and a search that reaches a line read before stops there.
fn first_code_char_after<T: Unit>(
    v: &[T],
    lines: &[(usize, usize)],
    from: usize,
    known: &mut HashMap<(usize, bool), Option<u16>>,
) -> Option<u16> {
    let mut in_block = false;
    let mut read = Vec::new();
    let mut found = None;
    for (k, &(a0, b0)) in lines.iter().enumerate().skip(from) {
        if let Some(&answer) = known.get(&(k, in_block)) {
            found = answer;
            break;
        }
        read.push((k, in_block));
        let (mut a, b) = trim_range(v, a0, b0);
        loop {
            if in_block {
                match find_ascii(&v[..b], a, b"*/") {
                    None => {
                        a = b;
                        break;
                    }
                    Some(end) => {
                        a = trim_range(v, end + 2, b).0;
                        in_block = false;
                    }
                }
            }
            if has(&v[..b], a, b"//") {
                a = b;
            } else if has(&v[..b], a, b"/*") {
                in_block = true;
                a += 2;
                continue;
            }
            break;
        }
        if a < b {
            found = Some(v[a].u());
            break;
        }
    }
    for key in read {
        known.insert(key, found);
    }
    found
}

// --- blankCLeadingAttrMacros ---------------------------------------------------

/// C_LEADING_ATTR_MACRO_RE's lookahead from `k`:
/// `\s+[A-Za-z_]\w*[\s*]+[A-Za-z_]\w*\s*\(`. Every run is greedy and followed
/// by a unit outside its class (a word unit after `[\s*]+`, a space or `*`
/// or `(` after a name), so a shorter one never helps.
fn leading_attr_follows<T: Unit>(v: &[T], k: usize) -> bool {
    let s = skip_space(v, k);
    if s == k || !ident_start_at(v, s) {
        return false;
    }
    let e = skip_word(v, s + 1);
    let t = run(v, e, |c| is_space(c) || c == 0x2A);
    if t == e || !ident_start_at(v, t) {
        return false;
    }
    let f = skip_word(v, t + 1);
    is(v, skip_space(v, f), b'(')
}

/// `blankCLeadingAttrMacros(source)` on the buffer:
/// `/^([ \t]*)([A-Z][A-Z0-9_]{2,})(?=\s+[A-Za-z_]\w*[\s*]+[A-Za-z_]\w*\s*\()/gm`,
/// the macro written as spaces. At each line start (under `m`); the macro's
/// run is greedy and the lookahead needs a space after it. The writes are
/// inside matches and the next match starts at a later line start, after a
/// line terminator, which no write touches.
pub fn blank_c_leading_attr_macros<T: Unit>(v: &mut [T]) -> bool {
    let mut changed = false;
    let mut p = 0;
    loop {
        let s = skip_blank(v, p);
        if upper_at(v, s) {
            let e = skip_caps(v, s + 1);
            if e - s >= 3 && leading_attr_follows(v, e) {
                blank_all(v, s, e);
                changed = true;
            }
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return changed,
        }
    }
}

// --- CUDA -----------------------------------------------------------------------

/// `looksLikeCudaSource(source)`.
pub fn looks_like_cuda_source<T: Unit>(v: &[T]) -> bool {
    [&b"__global__"[..], b"__device__", b"__constant__", b"cudaStream_t"].iter().any(|w| find_ascii(v, 0, w).is_some())
}

const CUDA_SPECIFIERS: [&[u8]; 10] = [
    b"__global__",
    b"__device__",
    b"__host__",
    b"__constant__",
    b"__shared__",
    b"__managed__",
    b"__grid_constant__",
    b"__forceinline__",
    b"__noinline__",
    b"__launch_bounds__",
];

/// `blankCudaConstructs(source)` on the buffer: whether it wrote. Three
/// `replace` calls in a row, each over the last one's output.
///
/// 1. `\b__launch_bounds__\s*\([^()\n]*\)`, preserving CR and LF so
///    directive lines still match by index.
/// 2. `\b__(?:global|…|launch_bounds)__\b`: every unit of the pattern is a
///    word unit and `\b` ends it, so a match is a whole run of word units
///    (with a boundary before it) that is one of the ten names.
/// 3. `<<<[^;]{0,400}?>>>`, the lazy run the shortest that reaches a `>>>`
///    with no `;` in it and at most 400 units; a match whose braces balance
///    is written as spaces except for CR and LF. A failed start moves one unit
///    on.
///
/// Each pass finds a match after the last one's end; the unit before a
/// match start (read by `\b`) was no word unit in the pass's input, and a
/// write leaves no word unit.
pub fn blank_cuda_constructs<T: Unit>(v: &mut [T]) -> bool {
    let n = v.len();
    let mut changed = false;
    if find_ascii(v, 0, b"__").is_some() {
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, b"__launch_bounds__") {
            i = k + 1;
            if word_before(v, k) {
                continue;
            }
            let o = skip_space(v, k + 17);
            if !is(v, o, b'(') {
                continue;
            }
            let c = run(v, o + 1, |c| !matches!(c, 0x28 | 0x29 | 0x0A));
            if !is(v, c, b')') {
                continue;
            }
            blank_keep_crlf(v, k, c + 1);
            changed = true;
            i = c + 1;
        }
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, b"__") {
            let e = skip_word(v, k);
            i = e.max(k + 1);
            if word_before(v, k) {
                continue;
            }
            if CUDA_SPECIFIERS.iter().any(|w| w.len() == e - k && has(v, k, w)) {
                blank_all(v, k, e);
                changed = true;
            }
        }
    }
    if find_ascii(v, 0, b"<<<").is_some() {
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, b"<<<") {
            let mut close = None;
            let mut q = k + 3;
            while q <= k + 3 + 400 && q < n {
                if has(v, q, b">>>") {
                    close = Some(q + 3);
                    break;
                }
                if is(v, q, b';') {
                    break;
                }
                q += 1;
            }
            let Some(end) = close else {
                i = k + 1;
                continue;
            };
            let mut depth = 0i64;
            let mut balanced = true;
            for c in &v[k..end] {
                if c.u() == 0x7B {
                    depth += 1;
                } else if c.u() == 0x7D {
                    depth -= 1;
                    if depth < 0 {
                        balanced = false;
                        break;
                    }
                }
            }
            if balanced && depth == 0 {
                blank_keep_crlf(v, k, end);
                changed = true;
            }
            i = end;
        }
    }
    changed
}

// --- restoreDirectiveLines -----------------------------------------------------

/// `/\\\s*$/.test(line.replace(/\r$/, ''))` on `[a, b)`: the last unit that
/// is no space is a `\`.
fn ends_with_backslash<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let b = strip_cr(v, a, b);
    let (_, e) = trim_range(v, a, b);
    // `trim_range` also strips leading spaces; the last unit is the same.
    e > a && is(v, e - 1, b'\\')
}

/// `/^[ \t]*#/` on the line starting at `a`.
#[inline]
pub fn directive_line<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let s = a + run(&v[a..b], 0, |c| c == 0x20 || c == 0x09);
    s < b && is(v, s, b'#')
}

/// `restoreDirectiveLines(original, blanked)`: every preprocessor line of
/// `original` (a line that starts with `[ \t]*#`, and each line a `\` at
/// the end of a directive line continues) is written back over the same
/// line of `blanked`, line by line for as many lines as both have. `None`
/// when nothing differs (`blanked` as it is). The two may differ in length
/// (C's `va_arg` pass shortens a line): lines are matched by their index.
pub fn restore_directive_lines<T: Unit>(original: &[T], blanked: &[T]) -> Option<Vec<T>> {
    if blanked == original || !original.iter().any(|c| c.u() == 0x23) {
        return None;
    }
    let o = line_ranges(original);
    let b = line_ranges(blanked);
    let mut replace: Vec<usize> = Vec::new();
    let mut continuation = false;
    for i in 0..o.len().min(b.len()) {
        let (oa, ob) = o[i];
        let is_directive = continuation || directive_line(original, oa, ob);
        if is_directive && original[oa..ob] != blanked[b[i].0..b[i].1] {
            replace.push(i);
        }
        continuation = is_directive && ends_with_backslash(original, oa, ob);
    }
    if replace.is_empty() {
        return None;
    }
    let mut out: Vec<T> = Vec::with_capacity(blanked.len());
    let mut r = replace.iter().peekable();
    for (i, &(ba, bb)) in b.iter().enumerate() {
        if i > 0 {
            out.push(T::of(b'\n'));
        }
        if r.peek() == Some(&&i) {
            r.next();
            out.extend_from_slice(&original[o[i].0..o[i].1]);
        } else {
            out.extend_from_slice(&blanked[ba..bb]);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `find_ascii` is `indexOf` at every length and place around its
    /// blocks, on bytes and on units, for patterns of one unit and more.
    #[test]
    fn find_ascii_is_index_of() {
        for n in 0..70usize {
            for at in 0..n {
                for pat in [&b"_"[..], b"__", b"va_arg", b"R\""] {
                    let mut t: Vec<u8> = vec![b'x'; n];
                    // A near miss before the hit.
                    if at >= 2 {
                        t[at - 2] = pat[0];
                    }
                    for (k, &c) in pat.iter().enumerate() {
                        if at + k < n {
                            t[at + k] = c;
                        }
                    }
                    let naive = |v: &[u8], from: usize| (from..v.len()).find(|&k| v[k..].starts_with(pat));
                    let u: Vec<u16> = t.iter().map(|&c| u16::from(c)).collect();
                    for from in [0, at.saturating_sub(1), at, at + 1] {
                        assert_eq!(find_ascii(t.as_slice(), from, pat), naive(&t, from), "{n} {at} {pat:?} {from}");
                        assert_eq!(find_ascii(u.as_slice(), from, pat), naive(&t, from), "{n} {at} {pat:?} {from} units");
                    }
                }
            }
        }
    }
}
