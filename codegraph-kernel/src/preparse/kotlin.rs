//! Kotlin's `preParse` (languages/kotlin.ts): `preParseKotlin(source)` =
//! `rewriteNewerKotlinSyntax(joinKotlinSplitConstructors(
//! blankKotlinQualifiedReceivers(blankKotlinFunInterface(source))))`.
//!
//! Each function tests its own first condition (`includes(...)`) on the text
//! the function before it wrote, and then runs its pattern with the `g` flag
//! over that text: every match is found on the text the function was given
//! (`replace` never rescans what it wrote), and only then written. Here each
//! function finds its matches first (`*_matches`, reading only) and writes
//! them after (`write_*`), on one buffer copied from the text the first time
//! a function has something to write, so it reads exactly what the
//! reference's pattern reads. Every rewrite keeps the text's length in UTF-16
//! units and writes only ASCII units over ASCII units or over a run that
//! starts and ends with ASCII units, so a surrogate pair is kept whole or
//! blanked whole (no hook output here is ill-formed).
//!
//! The patterns are JavaScript's without the `u` flag: `\s` is JavaScript's
//! (`crate::jstext::is_space`: U+00A0, U+FEFF, U+2028, U+2029 in, U+0085
//! out), `\w` and `\b` are ASCII, `^` under `m` holds at the start and after
//! `\n`, `\r`, U+2028 and U+2029, and `[^\n]` runs over the last three.
//!
//! **Two readings, one code.** Every function is written once over a [`Unit`]:
//! a UTF-16 code unit, or a byte of a text that is all ASCII, where each byte
//! IS the code unit (the same value at the same offset). An all-ASCII text,
//! nearly every Kotlin file, is read as its bytes, with no conversion to
//! units and back; any other text as its units. The two are the same
//! functions on the same values, and the tests compare them on every ASCII
//! text they use (`debugPreParseStep('kotlin_units', …)`, the whole hook read
//! as units whatever the text).

use super::find_first;
use crate::jstext::{is_ascii_letter, is_line_terminator, is_space, is_word};

/// A code unit as the hook reads it: a UTF-16 unit, or a byte of an all-ASCII
/// text (each byte is that text's unit). Every test below reads it as a `u16`.
pub trait Unit: Copy + PartialEq + From<u8> + Into<u16> {}
impl Unit for u8 {}
impl Unit for u16 {}

const SPACE: u8 = b' ';

/// The unit at `i` as a `u16`.
#[inline]
fn at<T: Unit>(u: &[T], i: usize) -> u16 {
    u[i].into()
}

/// The unit at `i` as a `u16`, or `None` past the end.
#[inline]
fn get<T: Unit>(u: &[T], i: usize) -> Option<u16> {
    u.get(i).map(|&c| c.into())
}

/// `ascii` stands at `i`.
#[inline]
fn has<T: Unit>(u: &[T], i: usize, ascii: &[u8]) -> bool {
    u.get(i..i + ascii.len()).is_some_and(|w| w.iter().zip(ascii).all(|(&c, &b)| c == T::from(b)))
}

/// JavaScript's `\b` at `i` (no `u` flag): a word unit on exactly one side.
#[inline]
fn boundary<T: Unit>(u: &[T], i: usize) -> bool {
    let before = i > 0 && is_word(at(u, i - 1));
    let after = get(u, i).is_some_and(is_word);
    before != after
}

/// `[ \t]`.
#[inline]
fn is_blank(c: u16) -> bool {
    c == b' ' as u16 || c == b'\t' as u16
}

/// `[ \t]*` from `i`: where the run ends.
#[inline]
fn skip_blanks<T: Unit>(u: &[T], mut i: usize) -> usize {
    while i < u.len() && is_blank(at(u, i)) {
        i += 1;
    }
    i
}

/// `\s*` from `i` (JavaScript's `\s`): where the run ends.
#[inline]
fn skip_spaces<T: Unit>(u: &[T], mut i: usize) -> usize {
    while i < u.len() && is_space(at(u, i)) {
        i += 1;
    }
    i
}

/// The first `k >= from` whose unit `hit` accepts.
#[inline]
fn find_unit<T: Unit>(u: &[T], from: usize, hit: impl Fn(u16) -> bool) -> Option<usize> {
    find_first(u.get(from..)?, |c: T| hit(c.into())).map(|k| from + k)
}

/// `hay.indexOf(needle, from)` for an ASCII needle of two units or more.
/// Read sixteen places at a time, each tested for the needle's first unit
/// and its last at once (which the compiler turns into vector compares), so a
/// needle whose first unit is common (` if`, `.(`) costs little more than a
/// scan; the whole needle is compared only where both ends stand.
fn find_needle<T: Unit>(hay: &[T], needle: &[u8], from: usize) -> Option<usize> {
    let m = needle.len();
    let last_start = hay.len().checked_sub(m)?;
    if from > last_start {
        return None;
    }
    let (a, z) = (T::from(needle[0]), T::from(needle[m - 1]));
    let firsts = &hay[from..=last_start];
    let lasts = &hay[from + m - 1..];
    let n = firsts.len();
    let (fc, _) = firsts.as_chunks::<16>();
    let (lc, _) = lasts[..n].as_chunks::<16>();
    let mut base = 0;
    for (f, l) in fc.iter().zip(lc) {
        if f.iter().zip(l).fold(false, |any, (&x, &y)| any | ((x == a) & (y == z))) {
            for k in 0..16 {
                if f[k] == a && l[k] == z && has(hay, from + base + k, needle) {
                    return Some(from + base + k);
                }
            }
        }
        base += 16;
    }
    (base..n).find(|&k| firsts[k] == a && lasts[k] == z && has(hay, from + k, needle)).map(|k| from + k)
}

/// `hay.includes(needle)`.
#[inline]
fn contains<T: Unit>(hay: &[T], needle: &[u8]) -> bool {
    find_needle(hay, needle, 0).is_some()
}

/// The places `^` holds under the `m` flag, in order: the start, and the
/// unit after each line terminator (`\n`, `\r`, U+2028, U+2029), the end of
/// the text included when a terminator is last.
fn line_starts<T: Unit>(u: &[T]) -> impl Iterator<Item = usize> + '_ {
    let mut next = Some(0usize);
    std::iter::from_fn(move || {
        let l = next?;
        next = find_unit(u, l, is_line_terminator).map(|k| k + 1);
        Some(l)
    })
}

// --- The hook -----------------------------------------------------------------

/// The cheap test, on the text as written: one of the five needles the hook's
/// first tests look for is in the bytes. ` if` and `..<` (two of
/// `rewriteNewerKotlinSyntax`'s three), `interface` (`blankKotlinFunInterface`),
/// `constructor` (`joinKotlinSplitConstructors`), `.(`
/// (`blankKotlinQualifiedReceivers`; it is also inside `?.()`). Each needle is
/// ASCII, one byte per unit, so the bytes hold it where the units do.
///
/// Wider than "the hook changes the text", never narrower: when none of the
/// five is in the text, `blankKotlinFunInterface` returns its input (no
/// `interface`), so `blankKotlinQualifiedReceivers` is given the text as
/// written and returns it (no `.(`), and so does `joinKotlinSplitConstructors`
/// (no `constructor`); `rewriteNewerKotlinSyntax` then finds no ` if`, no
/// `..<` and no `?.()` (which holds `.(`). The rewrites write spaces (and one
/// `,`), and no needle holds a space but ` if`, which only the second rewrite
/// can make (a blanked qualifier before an `if…` name), and only in a text
/// that holds `.(`.
pub fn may_change(text: &str) -> bool {
    let b = text.as_bytes();
    [&b" if"[..], &b"interface"[..], &b"constructor"[..], &b".("[..], &b"..<"[..]].iter().any(|needle| contains(b, needle))
}

/// The hook on a whole file's text: the text it writes, or `None` for the
/// text as it is. An all-ASCII text is read as its bytes, any other as its
/// units; a text the hook writes that is not well-formed UTF-16 is the
/// `defer:` of `preparse::ILL_FORMED` (none can be: see the module's note).
pub fn prepare(text: &str) -> Result<Option<String>, String> {
    if !may_change(text) {
        return Ok(None);
    }
    if text.is_ascii() {
        // Every unit written is ASCII, so the bytes stay one text.
        return Ok(compose(text.as_bytes()).map(|v| String::from_utf8(v).expect("an ASCII text stays ASCII")));
    }
    compose(&super::units_of(text)).map(|v| super::units_to_string(&v)).transpose()
}

/// The hook read as UTF-16 units whatever the text: the units it writes, or
/// `None` for the text as it is (the other reading of [`prepare`], for the
/// tests).
pub fn pre_parse_units(text: &str) -> Option<Vec<u16>> {
    if !may_change(text) {
        return None;
    }
    compose(&super::units_of(text))
}

/// One function's step on the buffer: its matches found on the text so far
/// (the buffer, or `u` while nothing was written), then written, the buffer
/// copied from `u` the first time there is something to write.
macro_rules! step {
    ($out:ident, $u:ident, $find:ident, $write:ident) => {{
        let found = $find($out.as_deref().unwrap_or($u));
        if !found.is_empty() {
            $write($out.get_or_insert_with(|| $u.to_vec()), &found);
        }
    }};
}

/// The four functions in the reference's order, each on the last one's
/// output: the units written, or `None` when none changed the text. A
/// function that matched always changed it: every match starts with a unit
/// that is no space and is written over with a space, or (a `when` guard) has
/// a space or tab written over with a `,`.
fn compose<T: Unit>(u: &[T]) -> Option<Vec<T>> {
    let mut out: Option<Vec<T>> = None;
    step!(out, u, fun_interface_matches, write_fun_interfaces);
    step!(out, u, qualified_receiver_matches, write_blanks);
    step!(out, u, split_constructor_matches, write_blanks);
    step!(out, u, when_guard_matches, write_when_guards);
    step!(out, u, open_range_matches, write_open_ranges);
    step!(out, u, nullable_receiver_matches, write_nullable_receivers);
    out
}

/// Each span `[a, b)` written as spaces.
fn write_blanks<T: Unit>(v: &mut [T], spans: &[(usize, usize)]) {
    for &(a, b) in spans {
        v[a..b].fill(T::from(SPACE));
    }
}

// --- blankKotlinFunInterface ----------------------------------------------------

/// `blankKotlinFunInterface(source)` alone: the units it writes, or `None`.
pub fn blank_kotlin_fun_interface(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, fun_interface_matches, write_fun_interfaces);
    out
}

/// The modifiers `blankKotlinFunInterface` allows before `fun`, in the order
/// written. None is a prefix of another (`private` and `protected` part at
/// their third letter), so at most one can match at a place.
const FUN_INTERFACE_MODIFIERS: [&[u8]; 6] = [b"public", b"private", b"internal", b"protected", b"expect", b"actual"];

/// `blankKotlinFunInterface`: when the text holds `interface`,
/// `/^([ \t]*(?:(?:public|private|internal|protected|expect|actual)[ \t]+)*)fun([ \t]+interface\b)/gm`,
/// each match written back as its first group, three spaces and its second
/// group: `fun` blanked. Where each blanked `fun` stands.
///
/// A match starts where `^` holds. Every run in it is greedy and gives back
/// nothing that could help: `[ \t]*` and each modifier's `[ \t]+` are
/// followed by a letter (a modifier or `fun`), the run before `interface` by
/// `i`; the modifiers' star, given back one iteration, would need `fun` where
/// a modifier is spelled, and no modifier starts with `fun`. A modifier with
/// no `[ \t]` after it ends the star there (`publicfun` is no match). So from
/// each line start the match is one forward reading, or none. It holds no
/// line terminator, so the next match is looked for from the next line start.
fn fun_interface_matches<T: Unit>(u: &[T]) -> Vec<usize> {
    if !contains(u, b"interface") {
        return Vec::new();
    }
    line_starts(u).filter_map(|l| fun_interface_at(u, l)).collect()
}

fn write_fun_interfaces<T: Unit>(v: &mut [T], funs: &[usize]) {
    for &f in funs {
        v[f..f + 3].fill(T::from(SPACE));
    }
}

/// Where the `fun` of a `fun interface` declaration starting at line start
/// `l` stands, or `None`.
fn fun_interface_at<T: Unit>(u: &[T], l: usize) -> Option<usize> {
    let mut i = skip_blanks(u, l);
    while let Some(w) = FUN_INTERFACE_MODIFIERS.iter().find(|w| has(u, i, w)) {
        let j = i + w.len();
        let k = skip_blanks(u, j);
        if k == j {
            break;
        }
        i = k;
    }
    if !has(u, i, b"fun") {
        return None;
    }
    let k = skip_blanks(u, i + 3);
    if k == i + 3 || !has(u, k, b"interface") || !boundary(u, k + 9) {
        return None;
    }
    Some(i)
}

// --- blankKotlinQualifiedReceivers ------------------------------------------------

/// `blankKotlinQualifiedReceivers(source)` alone: the units it writes, or `None`.
pub fn blank_kotlin_qualified_receivers(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, qualified_receiver_matches, write_blanks);
    out
}

/// `[A-Za-z_]`.
#[inline]
fn starts_name(c: u16) -> bool {
    is_ascii_letter(c) || c == b'_' as u16
}

/// One segment of `QUALIFIED_RECEIVER`, `[A-Za-z_]\w*(?:<[^<>()\n]*>)?\.`,
/// at `q`: where it ends, or `None`.
///
/// It matches in one way or not at all. `\w*` is greedy and gives back
/// nothing (a word unit is neither `<` nor `.`); `[^<>()\n]*` neither (its
/// class holds no `>`, so its run's end is the only place a `>` can stand);
/// the type arguments are tried first, and left out only to need the `.`
/// where their `<` stands, which fails. The lookahead is a segment followed
/// by `(` (with the arguments taken, `.(` failing, and left out, `.` at `<`
/// failing again), so it holds at `q` exactly when a segment ends at `e` and
/// `(` stands at `e`.
fn segment_end<T: Unit>(u: &[T], q: usize) -> Option<usize> {
    let n = u.len();
    if !get(u, q).is_some_and(starts_name) {
        return None;
    }
    let mut i = q + 1;
    while i < n && is_word(at(u, i)) {
        i += 1;
    }
    if get(u, i) == Some(b'<' as u16) {
        let mut j = i + 1;
        while j < n && !matches!(at(u, j), 0x3C | 0x3E | 0x28 | 0x29 | 0x0A) {
            j += 1;
        }
        if get(u, j) == Some(b'>' as u16) && get(u, j + 1) == Some(b'.' as u16) {
            return Some(j + 2);
        }
        return None;
    }
    (get(u, i) == Some(b'.' as u16)).then_some(i + 1)
}

/// `QUALIFIED_RECEIVER` =
/// `/\b(?:[A-Za-z_]\w*(?:<[^<>()\n]*>)?\.)+(?=[A-Za-z_]\w*(?:<[^<>()\n]*>)?\.\()/g`
/// when the text holds `.(`, each match replaced by spaces of its length: the
/// spans blanked.
///
/// From a start `p` the segments follow one another in one way only
/// ([`segment_end`]): `q0 = p`, `q1`, …, `qK`, where no segment starts at
/// `qK`. The greedy `+` takes all K and gives them back one at a time until
/// the lookahead holds at `qk`: a segment from `qk` followed by `(`. For
/// `k < K - 1` the unit after segment `k + 1` is segment `k + 2`'s letter, and
/// at `k = K` no segment starts; so the match, when there is one, is the
/// first `K - 1` segments, `[q0, q(K-1))`, with `K >= 2` and `(` at `qK`
/// (`A.B.C.()` blanks `A.B.`; `A.()` blanks nothing).
///
/// `\b` before a letter is "no word unit before it". When the start fails,
/// every later start before `qK` fails too, and the scan goes on from `qK`:
/// a later segment's start runs to the same `qK` with fewer segments; a unit
/// inside a name has a word unit before it; a start inside a segment's type
/// arguments runs only over `name.` segments of units the arguments' class
/// allows, so it stops at or before their `>`, never at a `(`. (This keeps the
/// scan linear where the engine retries every segment of a long chain that
/// ends in no `(`.) After a match the engine goes on from its end,
/// `q(K-1)`, whose one segment is followed by the `(`: it fails, and the scan
/// goes on from `qK`.
fn qualified_receiver_matches<T: Unit>(u: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    if !contains(u, b".(") {
        return spans;
    }
    let n = u.len();
    let mut p = 0;
    while p < n {
        if !starts_name(at(u, p)) || (p > 0 && is_word(at(u, p - 1))) {
            p += 1;
            continue;
        }
        let (mut last, mut end, mut k) = (p, p, 0usize);
        while let Some(e) = segment_end(u, end) {
            last = end;
            end = e;
            k += 1;
        }
        if k >= 2 && get(u, end) == Some(b'(' as u16) {
            spans.push((p, last));
        }
        p = if k == 0 { p + 1 } else { end };
    }
    spans
}

// --- joinKotlinSplitConstructors --------------------------------------------------

/// `joinKotlinSplitConstructors(source)` alone: the units it writes, or `None`.
pub fn join_kotlin_split_constructors(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, split_constructor_matches, write_blanks);
    out
}

/// The modifiers `SPLIT_PRIMARY_CONSTRUCTOR` allows before `constructor`, in
/// the order written; none is a prefix of another, none starts with `c`.
const CONSTRUCTOR_MODIFIERS: [&[u8]; 6] = [b"public", b"private", b"protected", b"internal", b"actual", b"expect"];

/// `SPLIT_PRIMARY_CONSTRUCTOR` =
/// `/(\bclass\s+[A-Za-z_]\w*(?:\s*<[^<>{}]*(?:<[^<>{}]*>[^<>{}]*)*>)?[ \t]*\r?\n(?:[ \t]*\/\/[^\n]*\n)*[ \t]*)((?:(?:public|private|protected|internal|actual|expect)\s+|@[\w.]+(?:\([^)]*\))?\s+)*constructor)(?=\s*\()/g`
/// when the text holds `constructor`, each match written back as its first
/// group and spaces for its second: the second groups.
///
/// A match starts at a `class` with no word unit before it, and from there
/// is read forward in one way, but for the type parameters, which are tried
/// and then left out ([`split_constructor_at`]). On a failed start the next
/// is the next `class`; after a match the engine goes on from its end (the
/// lookahead is not consumed).
fn split_constructor_matches<T: Unit>(u: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    if !contains(u, b"constructor") {
        return spans;
    }
    let mut scan = SplitScan { parens: None, comments: None };
    let mut from = 0;
    while let Some(p) = find_needle(u, b"class", from) {
        from = p + 1;
        if p > 0 && is_word(at(u, p - 1)) {
            continue;
        }
        if let Some((start, end)) = split_constructor_at(u, p, &mut scan) {
            spans.push((start, end));
            from = end;
        }
    }
    spans
}

/// What [`split_constructor_at`] remembers across the starts of one text,
/// so that no stretch of it is read again and again.
struct SplitScan {
    /// Where each `)` stands, in order, for `[^)]*` (built the first time an
    /// annotation's `(` is met).
    parens: Option<Vec<u32>>,
    /// The last run of whole `//` lines read, `[from, to)`: every line start
    /// in it (`from`, or a unit after a `\n` in it) runs to `to`.
    comments: Option<(usize, usize)>,
}

/// The match of `SPLIT_PRIMARY_CONSTRUCTOR` at `p` (where `\bclass` holds):
/// the second group, `[start, end)`, or `None`.
///
/// `\s+` before the name and the name's `\w*` are greedy and give back
/// nothing (a space is no letter; a word unit is none of `\s`, `<`, `[ \t]`,
/// `\r`, `\n`). The type parameters are optional and tried first
/// ([`type_parameters_end`]); when the rest fails after them it is tried at
/// the name's end ([`split_constructor_rest`]). (That second try can only
/// fail: the parameters' `\s*<` follows the name, so after the line end and
/// the indent the rest would need a letter, `@` or `constructor` where a
/// space or the `<` stands. It is made all the same, as the engine makes it.)
fn split_constructor_at<T: Unit>(u: &[T], p: usize, scan: &mut SplitScan) -> Option<(usize, usize)> {
    let n = u.len();
    let i = skip_spaces(u, p + 5);
    if i == p + 5 || !get(u, i).is_some_and(starts_name) {
        return None;
    }
    let mut name_end = i + 1;
    while name_end < n && is_word(at(u, name_end)) {
        name_end += 1;
    }
    if let Some(t) = type_parameters_end(u, name_end) {
        if let Some(found) = split_constructor_rest(u, t, scan) {
            return Some(found);
        }
    }
    split_constructor_rest(u, name_end, scan)
}

/// `\s*<[^<>{}]*(?:<[^<>{}]*>[^<>{}]*)*>` at `i`: where it ends, or `None`.
///
/// One way or none: `\s*` is followed by `<`, no space; each `[^<>{}]*` run
/// is greedy and its class holds no `<` or `>`, so it stops at the first of
/// `<>{}` and only there can the next `<` or `>` stand. After the opening
/// `<` the reading alternates: a run, then a `>` that closes, or a `<` that
/// opens one nested pair (a run that must end at `>`, then a run). A `{`, a
/// `}` or the end where a `<` or `>` is needed fails; giving back an
/// iteration of the star would need the closing `>` where its `<` stands,
/// which fails too. (A long scan from one `class` crosses a later class's
/// `<` only as a nested pair's opening, which that later class's own scan
/// then closes at the next stopper: no stretch is read more than twice.)
fn type_parameters_end<T: Unit>(u: &[T], i: usize) -> Option<usize> {
    let j = skip_spaces(u, i);
    if get(u, j) != Some(b'<' as u16) {
        return None;
    }
    let stop = |from: usize| find_unit(u, from, |c| matches!(c, 0x3C | 0x3E | 0x7B | 0x7D));
    let mut k = j + 1;
    loop {
        let s = stop(k)?;
        match at(u, s) {
            0x3E => return Some(s + 1),
            0x3C => {
                let t = stop(s + 1)?;
                if at(u, t) != b'>' as u16 {
                    return None;
                }
                k = t + 1;
            }
            _ => return None,
        }
    }
}

/// The rest of `SPLIT_PRIMARY_CONSTRUCTOR` from `h` (after the name or the
/// type parameters): `[ \t]*\r?\n(?:[ \t]*\/\/[^\n]*\n)*[ \t]*`, then the
/// second group and the lookahead. The second group, or `None`.
///
/// Every piece is read in one way: each `[ \t]*` is followed by something
/// that is no space or tab (`\r`, `\n`, `/`, a letter, `@`); `\r?` taken and
/// then no `\n` would need the `\n` where the `\r` stands. Each `//` line is
/// whole (`[^\n]*` to its `\n`; one with no `\n` after it ends the star), and
/// the star keeps every line it can: given back a line, the indent and the
/// second group would have to start at its `//`. In the second group each
/// modifier's and annotation's `\s+` is followed by a letter, `@` or
/// `constructor`; `[\w.]+` by `(` or a space; `[^)]*` runs to the first `)`
/// (the parentheses tried first; left out, the `\s+` would need a space
/// where the `(` stands); an annotation with no `)` after its `(` fails. A
/// modifier with no `\s` after it fails, and no modifier or annotation starts
/// like `constructor`, so giving back iterations never helps. No `\b` after
/// `constructor`: the lookahead `\s*\(` decides (`constructorX(` fails).
fn split_constructor_rest<T: Unit>(u: &[T], h: usize, scan: &mut SplitScan) -> Option<(usize, usize)> {
    let n = u.len();
    let mut k = skip_blanks(u, h);
    if get(u, k) == Some(b'\r' as u16) {
        k += 1;
    }
    if get(u, k) != Some(b'\n' as u16) {
        return None;
    }
    let k = comment_lines_end(u, k + 1, &mut scan.comments);
    let start = skip_blanks(u, k);
    let mut x = start;
    loop {
        if let Some(w) = CONSTRUCTOR_MODIFIERS.iter().find(|w| has(u, x, w)) {
            let j = x + w.len();
            let s = skip_spaces(u, j);
            if s > j {
                x = s;
                continue;
            }
            break;
        }
        if get(u, x) == Some(b'@' as u16) {
            let mut j = x + 1;
            while j < n && (is_word(at(u, j)) || at(u, j) == b'.' as u16) {
                j += 1;
            }
            if j == x + 1 {
                break;
            }
            let mut after = None;
            if get(u, j) == Some(b'(' as u16) {
                let parens = scan.parens.get_or_insert_with(|| {
                    let mut at_ = Vec::new();
                    let mut from = 0;
                    while let Some(c) = find_unit(u, from, |c| c == b')' as u16) {
                        at_.push(c as u32);
                        from = c + 1;
                    }
                    at_
                });
                let next = parens.partition_point(|&c| (c as usize) < j + 1);
                if let Some(&close) = parens.get(next) {
                    let close = close as usize;
                    let s = skip_spaces(u, close + 1);
                    if s > close + 1 {
                        after = Some(s);
                    }
                }
            }
            if after.is_none() {
                let s = skip_spaces(u, j);
                if s > j {
                    after = Some(s);
                }
            }
            match after {
                Some(s) => {
                    x = s;
                    continue;
                }
                None => break,
            }
        }
        break;
    }
    if !has(u, x, b"constructor") {
        return None;
    }
    let end = x + 11;
    let s = skip_spaces(u, end);
    (get(u, s) == Some(b'(' as u16)).then_some((start, end))
}

/// `(?:[ \t]*\/\/[^\n]*\n)*` from `k`: where the run of whole `//` lines
/// ends. Every `\n` inside a run read before ends one of its lines, so a
/// start inside it (its first line, or a unit after one of its `\n`) runs to
/// the same end: remembered, so that a `class` written inside a run of
/// comments does not read the rest of the run again.
fn comment_lines_end<T: Unit>(u: &[T], k: usize, memo: &mut Option<(usize, usize)>) -> usize {
    if let Some((from, to)) = *memo {
        if from <= k && k <= to && (k == from || at(u, k - 1) == b'\n' as u16) {
            return to;
        }
    }
    let mut end = k;
    loop {
        let m = skip_blanks(u, end);
        if !has(u, m, b"//") {
            break;
        }
        match find_unit(u, m + 2, |c| c == b'\n' as u16) {
            Some(nl) => end = nl + 1,
            None => break,
        }
    }
    *memo = Some((k, end));
    end
}

// --- rewriteNewerKotlinSyntax -----------------------------------------------------

/// `rewriteNewerKotlinSyntax(source)` alone: its three rewrites in order, each
/// with its own first test on the last one's output. The units it writes, or
/// `None`.
pub fn rewrite_newer_kotlin_syntax(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, when_guard_matches, write_when_guards);
    step!(out, u, open_range_matches, write_open_ranges);
    step!(out, u, nullable_receiver_matches, write_nullable_receivers);
    out
}

/// The `when` guard rewrite alone: `if (out.includes(' if')) out =
/// out.replace(WHEN_GUARD, …)`.
pub fn rewrite_kotlin_when_guards(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, when_guard_matches, write_when_guards);
    out
}

/// The open-ended range rewrite alone: `if (out.includes('..<')) out =
/// out.replace(/\.\.</g, '.. ')`.
pub fn rewrite_kotlin_open_ranges(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, open_range_matches, write_open_ranges);
    out
}

/// The nullable receiver rewrite alone: `if (out.includes('?.()')) out =
/// out.replace(NULLABLE_RECEIVER_FN, '$1.( )')`.
pub fn rewrite_kotlin_nullable_receivers(u: &[u16]) -> Option<Vec<u16>> {
    let mut out = None;
    step!(out, u, nullable_receiver_matches, write_nullable_receivers);
    out
}

/// `[\w>?)\]'"]`, the unit that ends a guard's condition.
#[inline]
fn ends_condition(c: u16) -> bool {
    is_word(c) || matches!(c, 0x3E | 0x3F | 0x29 | 0x5D | 0x27 | 0x22)
}

/// `WHEN_GUARD` =
/// `/^([ \t]*!?(?:is|in)[ \t]+(?:(?!->)[^\n])*?[\w>?)\]'"])([ \t]+)if(?=[ \t(])/gm`
/// when the text holds ` if`: each match's condition end `c` and its `if`'s
/// place `g`. Written back as its condition, a `,` and one more space than
/// its gap: the gap's first unit becomes `,`, the rest of the gap and the
/// `if` spaces ([`write_when_guards`]).
///
/// From a line start `l`: `[ \t]*`, `!?`, `is` or `in` and `[ \t]+` are read
/// in one way (each run is followed by `!`, `i` or the body; `!?` left out
/// would need `is` or `in` at the `!`; giving back a unit of `[ \t]+` would
/// only let the body start one unit earlier on a space, which ends no
/// condition, and then try the same units again). Then the body is lazy: it
/// tries the unit ending the condition at each place `c` from the body's
/// start `b` on, nearest first, as long as every unit of the body before `c`
/// is no `\n` and starts no `->`, so `c` runs over `[b, limit)`, `limit` the
/// first `\n` or `->` at or after `b` (`[^\n]` takes `\r`, U+2028 and
/// U+2029: a body can run past a lone CR). At each `c` the gap `[ \t]+` is
/// the whole run after it (followed by `i`, no space) and must be followed by
/// `if` and one of `[ \t(]`. So the match is the first such `c`: the FIRST
/// `if` that can end the condition, never one after a `->`. The next match is
/// looked for from the match's end, at the next line start.
///
/// Whether a place `c` ends a guard depends on `c` alone, and the body starts
/// of later line starts only grow, so each stretch `[b, limit)` is read once
/// ([`GuardScan`]): a text whose lines end in lone CRs, where every line start
/// of a long line would read the rest of it, stays linear.
fn when_guard_matches<T: Unit>(u: &[T]) -> Vec<(usize, usize)> {
    let mut found = Vec::new();
    if !contains(u, b" if") {
        return found;
    }
    let mut resume = 0;
    let mut scan: Option<GuardScan> = None;
    for l in line_starts(u) {
        if l < resume {
            continue;
        }
        let Some(b) = guard_body_start(u, l) else { continue };
        if let Some((c, g)) = first_guard_end(u, b, &mut scan) {
            found.push((c, g));
            resume = g + 2;
        }
    }
    found
}

fn write_when_guards<T: Unit>(v: &mut [T], guards: &[(usize, usize)]) {
    for &(c, g) in guards {
        v[c + 1] = T::from(b',');
        v[c + 2..g + 2].fill(T::from(SPACE));
    }
}

/// `[ \t]*!?(?:is|in)[ \t]+` from line start `l`: where the body starts.
fn guard_body_start<T: Unit>(u: &[T], l: usize) -> Option<usize> {
    let mut i = skip_blanks(u, l);
    if get(u, i) == Some(b'!' as u16) {
        i += 1;
    }
    if !(has(u, i, b"is") || has(u, i, b"in")) {
        return None;
    }
    let b = skip_blanks(u, i + 2);
    (b > i + 2).then_some(b)
}

/// What [`first_guard_end`] read last: the stretch `[from, limit)` and, from
/// `next` on, the first place that ends a guard (`found`), or none before
/// `limit`.
struct GuardScan {
    from: usize,
    limit: usize,
    next: usize,
    found: Option<(usize, usize)>,
}

/// The guard's end `c` and the `if`'s place `g` for a body starting at `b`:
/// the first `c` in `[b, limit)` that [`guard_at`] accepts.
fn first_guard_end<T: Unit>(u: &[T], b: usize, scan: &mut Option<GuardScan>) -> Option<(usize, usize)> {
    let reuse = matches!(scan, Some(s) if s.from <= b && b < s.limit);
    if !reuse {
        let n = u.len();
        let mut limit = b;
        while limit < n && at(u, limit) != b'\n' as u16 && !(at(u, limit) == b'-' as u16 && get(u, limit + 1) == Some(b'>' as u16)) {
            limit += 1;
        }
        *scan = Some(GuardScan { from: b, limit, next: b, found: None });
    }
    let s = scan.as_mut().expect("set above");
    if reuse {
        match s.found {
            Some((c, g)) if c >= b => return Some((c, g)),
            // Everything from `next` to the limit was read and nothing ended a guard.
            None if s.next >= s.limit => return None,
            _ => {}
        }
        s.next = s.next.max(b);
        if let Some((c, _)) = s.found {
            s.next = s.next.max(c + 1);
        }
    }
    s.found = None;
    let mut c = s.next;
    while c < s.limit {
        if let Some(g) = guard_at(u, c) {
            s.found = Some((c, g));
            s.next = c;
            return Some((c, g));
        }
        c += 1;
    }
    s.next = s.limit;
    None
}

/// `[\w>?)\]'"]([ \t]+)if(?=[ \t(])` at `c`: where the `if` stands.
#[inline]
fn guard_at<T: Unit>(u: &[T], c: usize) -> Option<usize> {
    if !ends_condition(at(u, c)) {
        return None;
    }
    let g = skip_blanks(u, c + 1);
    if g == c + 1 || !has(u, g, b"if") {
        return None;
    }
    get(u, g + 2).is_some_and(|a| a == b' ' as u16 || a == b'\t' as u16 || a == b'(' as u16).then_some(g)
}

/// `/\.\.</g` -> `.. ` when the text holds `..<`: where the `<` of each `..<`
/// stands, strings and comments included. Two `..<` cannot overlap (a `<` is
/// no `.`), so each is found where it stands.
fn open_range_matches<T: Unit>(u: &[T]) -> Vec<usize> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(k) = find_needle(u, b"..<", from) {
        found.push(k + 2);
        from = k + 3;
    }
    found
}

fn write_open_ranges<T: Unit>(v: &mut [T], lts: &[usize]) {
    for &lt in lts {
        v[lt] = T::from(SPACE);
    }
}

/// `NULLABLE_RECEIVER_FN` = `/([\w>])\?\.\(\)(?=\s*->)/g` -> `$1.( )` when the
/// text holds `?.()`: a unit of `[\w>]`, `?.()`, then (not consumed) `\s*` and
/// `->`; the five units become the first, `.( )`. Where each `?` stands.
/// Found from each `?.()`: the lookahead's `\s*` is greedy and a `-` is no
/// space. Two matches cannot overlap (a match's last unit is `)`, outside
/// `[\w>]`), so each `?.()` is tried where it stands.
fn nullable_receiver_matches<T: Unit>(u: &[T]) -> Vec<usize> {
    let mut found = Vec::new();
    let mut from = 1;
    while let Some(q) = find_needle(u, b"?.()", from) {
        from = q + 1;
        let before = at(u, q - 1);
        if !(is_word(before) || before == b'>' as u16) {
            continue;
        }
        let s = skip_spaces(u, q + 4);
        if get(u, s) == Some(b'-' as u16) && get(u, s + 1) == Some(b'>' as u16) {
            found.push(q);
            from = q + 4;
        }
    }
    found
}

fn write_nullable_receivers<T: Unit>(v: &mut [T], qs: &[usize]) {
    for &q in qs {
        for (k, b) in b".( )".iter().enumerate() {
            v[q + k] = T::from(*b);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// One function on the units of `s`, and, for an all-ASCII `s`, the same
    /// function on its bytes, which must write the same text.
    fn run_both<F8, F16>(f8: F8, f16: F16, s: &str) -> String
    where
        F8: Fn(&[u8]) -> Option<Vec<u8>>,
        F16: Fn(&[u16]) -> Option<Vec<u16>>,
    {
        let units = match f16(&u(s)) {
            Some(out) => String::from_utf16(&out).unwrap(),
            None => s.to_string(),
        };
        if s.is_ascii() {
            let bytes = match f8(s.as_bytes()) {
                Some(out) => String::from_utf8(out).unwrap(),
                None => s.to_string(),
            };
            assert_eq!(bytes, units, "bytes and units differ on {s:?}");
        }
        units
    }

    fn only<T: Unit>(u: &[T], find: fn(&[T]) -> Vec<usize>, write: fn(&mut [T], &[usize])) -> Option<Vec<T>> {
        let found = find(u);
        (!found.is_empty()).then(|| {
            let mut v = u.to_vec();
            write(&mut v, &found);
            v
        })
    }

    fn spans<T: Unit>(u: &[T], find: fn(&[T]) -> Vec<(usize, usize)>) -> Option<Vec<T>> {
        let found = find(u);
        (!found.is_empty()).then(|| {
            let mut v = u.to_vec();
            write_blanks(&mut v, &found);
            v
        })
    }

    fn fun_interface(s: &str) -> String {
        run_both(|b| only(b, fun_interface_matches, write_fun_interfaces), blank_kotlin_fun_interface, s)
    }
    fn receivers(s: &str) -> String {
        run_both(|b| spans(b, qualified_receiver_matches), blank_kotlin_qualified_receivers, s)
    }
    fn constructors(s: &str) -> String {
        run_both(|b| spans(b, split_constructor_matches), join_kotlin_split_constructors, s)
    }
    fn guards(s: &str) -> String {
        run_both(
            |b| {
                let found = when_guard_matches(b);
                (!found.is_empty()).then(|| {
                    let mut v = b.to_vec();
                    write_when_guards(&mut v, &found);
                    v
                })
            },
            rewrite_kotlin_when_guards,
            s,
        )
    }
    fn ranges(s: &str) -> String {
        run_both(|b| only(b, open_range_matches, write_open_ranges), rewrite_kotlin_open_ranges, s)
    }
    fn nullable(s: &str) -> String {
        run_both(|b| only(b, nullable_receiver_matches, write_nullable_receivers), rewrite_kotlin_nullable_receivers, s)
    }

    /// The whole hook's text, read as bytes ([`prepare`], for an ASCII text)
    /// and as units ([`pre_parse_units`]), which must agree.
    fn hook(s: &str) -> String {
        let units = match pre_parse_units(s) {
            Some(out) => String::from_utf16(&out).unwrap(),
            None => s.to_string(),
        };
        let prepared = prepare(s).unwrap().unwrap_or_else(|| s.to_string());
        assert_eq!(prepared, units, "the two readings differ on {s:?}");
        units
    }

    /// The span that differs between `s` and `out`, `(start, length)`.
    fn changed_span(s: &str, out: &str) -> Option<(usize, usize)> {
        let (a, b) = (u(s), u(out));
        let first = a.iter().zip(&b).position(|(x, y)| x != y)?;
        let last = a.iter().zip(&b).rposition(|(x, y)| x != y).unwrap();
        Some((first, last + 1 - first))
    }

    // Every expectation below was produced by running the TypeScript function
    // (or its pattern, where the function's first test holds) in Node on the
    // same text.

    #[test]
    fn the_needle_search_is_index_of() {
        for (hay, needle) in [("a if b", " if"), ("x.(", ".("), ("..<", "..<"), ("constructor", "constructor"), ("ab", "abc"), ("", ".(")] {
            let want = hay.find(needle);
            assert_eq!(find_needle(hay.as_bytes(), needle.as_bytes(), 0), want, "{hay:?} {needle:?}");
            assert_eq!(find_needle(&u(hay), needle.as_bytes(), 0), want, "{hay:?} {needle:?}");
        }
        // Every length and place around the blocks of sixteen, and `from`.
        for n in 0..70usize {
            for at in 0..n.saturating_sub(2) {
                let mut s = vec![b'x'; n];
                s[at..at + 3].copy_from_slice(b" if");
                let text = String::from_utf8(s).unwrap();
                for from in [0, at, at + 1] {
                    let want = text.get(from..).and_then(|t| t.find(" if")).map(|k| k + from);
                    assert_eq!(find_needle(text.as_bytes(), b" if", from), want, "{n} {at} {from}");
                    assert_eq!(find_needle(&u(&text), b" if", from), want, "{n} {at} {from}");
                }
            }
        }
        // A first unit everywhere and the last nowhere.
        assert_eq!(find_needle(" i i i i i i i i i i i i i i i i i i".as_bytes(), b" if", 0), None);
    }

    #[test]
    fn fun_interfaces() {
        for (text, want) in [
            ("fun interface A", "    interface A"),
            ("fun  interface A", "     interface A"),
            ("public expect fun interface A", "public expect     interface A"),
            ("interface", "interface"),
            ("funinterface", "funinterface"),
            ("  fun\tinterface\tA", "     \tinterface\tA"),
            ("public fun interfaceX", "public fun interfaceX"),
            ("public  private fun interface", "public  private     interface"),
            ("publicfun interface", "publicfun interface"),
            ("x fun interface", "x fun interface"),
            ("fun interface_", "fun interface_"),
            ("actual\tfun interface", "actual\t    interface"),
            ("expect\nfun interface", "expect\n    interface"),
            ("\rfun interface", "\r    interface"),
            ("\u{2028}fun interface", "\u{2028}    interface"),
            ("\u{2029}fun interface", "\u{2029}    interface"),
            ("\u{85}fun interface", "\u{85}fun interface"),
            ("\u{A0}fun interface", "\u{A0}fun interface"),
            ("\u{FEFF}fun interface", "\u{FEFF}fun interface"),
            ("publi fun interface", "publi fun interface"),
            ("fun interface$", "    interface$"),
            ("fun interfaceé", "    interfaceé"),
            ("fun interface1", "fun interface1"),
            ("fun\ninterface", "fun\ninterface"),
            ("fun interface A\nfun interface B\r\n  private fun interface C", "    interface A\n    interface B\r\n  private     interface C"),
            ("fun", "fun"),
            ("fun interfac", "fun interfac"),
            ("", ""),
        ] {
            assert_eq!(fun_interface(text), want, "{text:?}");
        }
    }

    #[test]
    fn qualified_receivers() {
        // [start, length] of the blanked run, from Node.
        for (text, want) in [
            ("a.B<C>.D.()", Some((0, 7))),
            ("A<B.C>.D.()", Some((0, 7))),
            ("x.y.z.(1)", Some((0, 4))),
            ("A.B.C.()", Some((0, 4))),
            ("A.B.(", Some((0, 2))),
            ("A.(", None),
            ("x.1y.z.()", None),
            ("x.y1.z.()", Some((0, 5))),
            ("a.b.c.d", None),
            ("Foo.Bar<T>.Baz<U>.(", Some((0, 11))),
            ("é.A.B.(", Some((2, 2))),
            ("aé.A.B.(", Some((3, 2))),
            ("$a.b.(", Some((1, 2))),
            ("_a._b.(", Some((0, 3))),
            ("A<>.B.()", Some((0, 4))),
            ("A<\r>.B.()", Some((0, 5))),
            ("A<\n>.B.()", None),
            ("A<(>.B.()", None),
            ("A.B<C<D>>.E.()", None),
            ("A . B.()", None),
            ("A.B .()", None),
            ("9A.B.()", None),
            ("A.B<C>D.E.()", Some((6, 2))),
            ("A.B<C>.()", Some((0, 2))),
            ("x.A<B>.C<D>.()", Some((0, 7))),
            ("A.B<x.y.(", Some((4, 2))),
            ("A<x.y.(", Some((2, 2))),
            ("", None),
            (".(", None),
        ] {
            let out = receivers(text);
            let got = changed_span(text, &out);
            if let Some((a, l)) = got {
                assert!(u(&out)[a..a + l].iter().all(|&c| c == b' ' as u16), "{text:?}");
            }
            assert_eq!(got, want, "{text:?}");
        }
        // Two receivers: the second's start is tried after the first's end.
        assert_eq!(receivers("A.B.().C.()"), "  B.().C.()");
        assert_eq!(receivers("f: A.B.() -> Unit, g: x.y.z.() -> U"), "f:   B.() -> Unit, g:     z.() -> U");
        // A pair inside type arguments is blanked whole.
        assert_eq!(receivers("A<😀>.B.()"), format!("{}B.()", " ".repeat(6)));
    }

    #[test]
    fn split_constructors() {
        // [start, head length, ctor length], from Node.
        for (text, want) in [
            ("class A\nconstructor()", Some((0, 8, 11))),
            ("class A\n  internal constructor(x: Int)", Some((0, 10, 20))),
            ("class A<T>\nconstructor(", Some((0, 11, 11))),
            ("class A <T<U>, V>\nprivate constructor (", Some((0, 18, 19))),
            ("class A\n<T>\nconstructor(", Some((0, 12, 11))),
            ("class A\n// c\n  // d\n@Inject constructor(", Some((0, 20, 19))),
            ("class A\n// c", None),
            ("class A\r\nconstructor\n(", Some((0, 9, 11))),
            ("class A\r\rconstructor(", None),
            ("class A x\nconstructor(", None),
            ("subclass A\nconstructor(", None),
            ("$class A\nconstructor(", Some((1, 8, 11))),
            ("class\nA\nconstructor(", Some((0, 8, 11))),
            ("class A<T<U<V>>>\nconstructor(", None),
            ("class A<{T}>\nconstructor(", None),
            ("class A<{T>\nconstructor(", None),
            ("class B<T}>\nconstructor(", None),
            ("class C<T<{U>>\nconstructor(", None),
            ("class D<T<U}>>\nconstructor(", None),
            ("class A\n@A.b(x\n)\n@C public constructor(", Some((0, 8, 30))),
            ("class A\n@A(x constructor(", None),
            ("class A\npublicconstructor(", None),
            ("class A\npublic\nconstructor(", Some((0, 8, 18))),
            ("class A\nconstructorX(", None),
            ("class A\n\nconstructor(", None),
            ("class A  \t\nexpect actual constructor(", Some((0, 11, 25))),
            ("class A<T>  \n// x\r\n\tconstructor(", Some((0, 20, 11))),
            ("class A\n@(x) constructor(", None),
            ("class A\n@a() constructor(", Some((0, 8, 16))),
            ("class A\n@a(()) constructor(", None),
            ("class A\n@a@b constructor(", None),
            ("class A<T> x\nconstructor(", None),
            ("class A\n<T> x\nconstructor(", None),
            ("class A\n// c\nclass B\nconstructor(", Some((13, 8, 11))),
            ("", None),
            ("constructor(", None),
        ] {
            let out = constructors(text);
            let got = changed_span(text, &out);
            if let Some((a, l)) = got {
                assert!(u(&out)[a..a + l].iter().all(|&c| c == b' ' as u16), "{text:?}");
                assert_eq!(&u(text)[a + l - 11..a + l], &u("constructor")[..], "{text:?}");
            }
            assert_eq!(got, want.map(|(start, head, ctor)| (start + head, ctor)), "{text:?}");
        }
    }

    #[test]
    fn when_guards() {
        // [start, condition length, gap length], from Node.
        for (text, want) in [
            ("is X if y ->", Some((0, 4, 1))),
            ("in a..b if c ->", Some((0, 7, 1))),
            ("!is X if", None),
            ("  !is X if(", Some((0, 7, 1))),
            ("is X -> if (", None),
            ("is X if a if b ->", Some((0, 4, 1))),
            // The pattern matches (0, 4, 1), but the text holds no ` if`.
            ("is X\tif\tb", None),
            ("is X\tif\tb if", Some((0, 4, 1))),
            ("is X  if y -> if z", Some((0, 4, 2))),
            ("is A if", None),
            ("is A ifx", None),
            ("is A if-", None),
            ("is  if (", None),
            ("is X) if (", Some((0, 5, 1))),
            ("is 'a' if (", Some((0, 6, 1))),
            ("is \"s\" if (", Some((0, 6, 1))),
            ("is A? if (", Some((0, 5, 1))),
            ("is A] if (", Some((0, 5, 1))),
            ("is A, if (", None),
            ("is A- if (", None),
            ("is A->B if (", None),
            ("is A -> B if (", None),
            ("is A\rif (", None),
            ("is A\rin B if (", Some((0, 9, 1))),
            ("is A\r is B if (", Some((0, 10, 1))),
            ("isX if (", None),
            ("is\tX if (", Some((0, 4, 1))),
            ("is X if\n(", None),
            ("is X if\t(", Some((0, 4, 1))),
            ("iS X if (", None),
            ("is é if (", None),
            ("is aé if (", None),
            ("x is X if (", None),
            ("\u{2028}is X if (", Some((1, 4, 1))),
            ("is a if b if c if (", Some((0, 4, 1))),
            ("is a -if (", None),
            ("is a - if (", None),
            ("is a > if (", Some((0, 6, 1))),
            ("is a\n if (", None),
            ("is X \u{A0}if (", None),
            ("is X if \u{A0}(", Some((0, 4, 1))),
            ("", None),
        ] {
            let mut expect = u(text);
            if let Some((start, cond, gap)) = want {
                expect[start + cond] = b',' as u16;
                expect[start + cond + 1..start + cond + gap + 2].fill(b' ' as u16);
            }
            assert_eq!(guards(text), String::from_utf16(&expect).unwrap(), "{text:?}");
        }
        // A lone CR line: the first line's body runs over the second.
        assert_eq!(guards("is A\ris B if (x) ->\ris C if (y) ->"), "is A\ris B,   (x) ->\ris C,   (y) ->");
        assert_eq!(guards("when (x) {\n    is A if (a) -> 1\n    !in b..c if d -> 2\n}"), "when (x) {\n    is A,   (a) -> 1\n    !in b..c,   d -> 2\n}");
    }

    #[test]
    fn open_ranges_and_nullable_receivers() {
        for (text, want) in [
            ("1..<n", "1.. n"),
            ("..<", ".. "),
            ("...<", "... "),
            ("..<..<", ".. .. "),
            ("\"a..<b\" // ..<", "\"a.. b\" // .. "),
            (".<", ".<"),
        ] {
            assert_eq!(ranges(text), want, "{text:?}");
        }
        for (text, want) in [
            ("T?.() -> U", "T.( ) -> U"),
            ("T?.()->U", "T.( )->U"),
            (">?.() ->", ">.( ) ->"),
            (")?.() ->", ")?.() ->"),
            ("T?.() \n -> U", "T.( ) \n -> U"),
            ("T?.()", "T?.()"),
            ("T?.() - >", "T?.() - >"),
            ("a?.()?.() ->", "a?.()?.() ->"),
            ("T?.()\u{A0}->", "T.( )\u{A0}->"),
            ("T?.()\u{85}->", "T?.()\u{85}->"),
            ("?.() ->", "?.() ->"),
            ("A?.() -> B?.() -> C", "A.( ) -> B.( ) -> C"),
        ] {
            assert_eq!(nullable(text), want, "{text:?}");
        }
    }

    /// The composition, each function's first test on the last one's output:
    /// the qualifier blank can make a ` if` (`A.iff.(`) the text as written
    /// does not hold.
    #[test]
    fn the_hook_in_order() {
        // Written: a tab before `if`, no ` if`, so the guard rewrite alone leaves it.
        let tab_guard = "is X\tif (y) -> 1\nA.iff.(z)";
        assert_eq!(guards(tab_guard), tab_guard);
        assert_eq!(hook(tab_guard), "is X,   (y) -> 1\n  iff.(z)");
        assert_eq!(hook("x\nis A.iff.(y) if (z) ->"), "x\nis   iff.(y),   (z) ->");
        assert_eq!(hook("class A\nconstructor(x: Int) : B.C.() -> Unit"), "class A\n           (x: Int) :   C.() -> Unit");
        assert_eq!(hook("fun interface I { fun f(x: A.B.() -> Unit) }"), "    interface I { fun f(x:   B.() -> Unit) }");
        assert_eq!(hook("val r = 1..<n"), "val r = 1.. n");
        assert_eq!(hook("val é = 1..<n"), "val é = 1.. n");
        let applied = crate::preparse::apply("kotlin", "a.kt", "val r = 1..<n").unwrap();
        assert_eq!(applied.text.as_deref(), Some("val r = 1.. n"));
        assert!(!applied.re_exports_as_written);
        assert!(crate::preparse::apply("kotlin", "a.kt", "val r = 1..n").unwrap().text.is_none());
        assert!(crate::preparse::may_change("kotlin", "a.kt", "x.(y)"));
        assert_eq!(prepare("class A { fun f() = 1 }"), Ok(None));
        assert_eq!(prepare(""), Ok(None));
        // The cheap test passes and nothing changes.
        assert_eq!(prepare("a if b; interface; x.(y)"), Ok(None));
        assert!(may_change("x.(y)") && may_change("a if b") && may_change("..<") && may_change("interface") && may_change("constructor"));
        assert!(!may_change("ifelse") && !may_change("class A") && !may_change("x?.y"));
    }

    /// No rewrite writes half of a surrogate pair: a pair beside and inside
    /// every construct each rewrites is kept whole or blanked whole.
    #[test]
    fn no_half_pair() {
        for text in [
            "😀\nfun interface😀 A",
            "A<😀>.B.()😀",
            "class A\n@a(😀) constructor (😀",
            "is 😀X if (😀)",
            "😀..<😀",
            "😀T?.() ->😀",
            "class A\n@A(😀\n) internal constructor(x: A<😀>.B.() -> Unit) { fun f() = when (x) { is A😀) if (y) -> 1..<2 } }",
        ] {
            let out = pre_parse_units(text).expect("each changes");
            assert!(String::from_utf16(&out).is_ok(), "{text:?}");
            assert_eq!(u(text).len(), out.len());
            assert!(prepare(text).is_ok());
        }
    }

    /// A long chain of qualifiers that ends in no `(` is read once, not once
    /// per segment; and the same on bytes.
    #[test]
    fn a_long_chain_is_read_once() {
        let text: String = "A.".repeat(50_000) + "b c.(";
        assert_eq!(receivers(&text), text);
        let ok = "A.".repeat(50_000) + "B.(";
        let out = receivers(&ok);
        assert_eq!(out, " ".repeat(100_000) + "B.(");
    }
}
