//! JavaScript's and JSX's `preParse`: `renameReservedJsxNames`
//! (languages/jsx-reserved-names.ts), a reserved word that stands as a JSX
//! name (`<div class="x">`, `<label for="y">`, `<this.props.as />`,
//! `<Icons.default />`) given a stand-in of its length, because
//! tree-sitter-javascript 0.25 refuses it there (#3498).
//!
//! The reference is a tokenizer on char codes, not a pattern: each function
//! here is its function statement for statement, on a text's code units.
//! Two facts of JavaScript carry the port:
//!
//! - `source.charCodeAt(k)` past either end is NaN, and every comparison with
//!   NaN is false (`!==` true). [`at`] gives [`NAN`] there, a value no ASCII
//!   test equals and every `<= 32` refuses; the one test that would take it,
//!   `c > 127` in `isNameStart` and `isNamePart`, refuses it by name. So
//!   every loop the reference stops at the end without a bounds test
//!   (`while (source.charCodeAt(i) <= 32) i++`) stops there here too.
//! - The three sticky patterns (`[^"'\`/<{}]+`, `[^\`\\$]+`, `[^<{]+`, no `u`
//!   flag) are runs of code units outside a set of ASCII units, matched at
//!   `lastIndex` only: [`run_end`], the end of the run or its start when none
//!   starts there.
//!
//! The scan reads only ASCII units by value and asks of every other unit
//! only whether it is above 127, so it is written once over [`Unit`]: the
//! UTF-16 code units of any text, and the bytes of an all-ASCII text, which
//! are its units (a byte is a unit, every offset the same), so such a text is
//! never converted. A stand-in replaces an ASCII word with an ASCII word of
//! its length, so the text it writes has every offset, byte and unit, of the
//! text as written: the walker reads the text as written at the offsets of
//! the tree the rewritten one gives (`readAsWritten`).

use super::find_first;

/// The words tree-sitter-javascript 0.25.0 refuses as a JSX name
/// (`JSX_RESERVED_WORDS`).
pub const JSX_RESERVED_WORDS: [&str; 35] = [
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "export",
    "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null", "return",
    "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with",
];

/// `LONGEST_RESERVED`, `SHORTEST_RESERVED`.
const LONGEST_RESERVED: usize = 10;
const SHORTEST_RESERVED: usize = 2;

/// `MAX_FRAMES`: past it the reading stops and nothing is renamed.
pub const MAX_FRAMES: usize = 4000;

/// A code unit of the text the scan reads: a UTF-16 unit, or a byte of an
/// all-ASCII text.
pub trait Unit: Copy + PartialEq + 'static {
    fn code(self) -> u32;
    /// The unit an ASCII character is.
    fn of_ascii(b: u8) -> Self;
}

impl Unit for u16 {
    #[inline]
    fn code(self) -> u32 {
        u32::from(self)
    }
    #[inline]
    fn of_ascii(b: u8) -> Self {
        u16::from(b)
    }
}

impl Unit for u8 {
    #[inline]
    fn code(self) -> u32 {
        u32::from(self)
    }
    #[inline]
    fn of_ascii(b: u8) -> Self {
        b
    }
}

/// `charCodeAt` past either end: NaN.
pub const NAN: u32 = u32::MAX;

/// `source.charCodeAt(k)`, [`NAN`] past either end (`k` may be -1).
#[inline]
fn at<U: Unit>(s: &[U], k: isize) -> u32 {
    if k < 0 {
        return NAN;
    }
    s.get(k as usize).map_or(NAN, |u| u.code())
}

/// `isNameStart(c)`: a letter, `_`, `$`, or beyond ASCII. NaN is none (`c >
/// 127` is false for NaN, so [`NAN`] is refused by name).
#[inline]
fn is_name_start(c: u32) -> bool {
    (97..=122).contains(&c) || (65..=90).contains(&c) || c == 95 || c == 36 || (c > 127 && c != NAN)
}

/// `isNamePart(c)`: [`is_name_start`] and a digit.
#[inline]
fn is_name_part(c: u32) -> bool {
    is_name_start(c) || (48..=57).contains(&c)
}

/// `source.startsWith(word, start)` for an ASCII word.
#[inline]
fn starts_with<U: Unit>(s: &[U], start: usize, word: &[u8]) -> bool {
    s.get(start..start + word.len()).is_some_and(|w| w.iter().zip(word).all(|(&u, &b)| u.code() == u32::from(b)))
}

/// `source.indexOf(ascii, from)`: an ASCII pattern of one or two units.
/// `-1` (here `None`) when there is none; a `from` past the end finds none.
#[inline]
fn index_of<U: Unit>(s: &[U], ascii: &[u8], from: usize) -> Option<usize> {
    let first = U::of_ascii(ascii[0]);
    let mut k = from;
    loop {
        let hit = k + find_first(s.get(k..)?, |u| u == first)?;
        if starts_with(s, hit, ascii) {
            return Some(hit);
        }
        k = hit + 1;
    }
}

/// `mayHoldJsx(source)`: `source.includes('</') || source.includes('/>')`.
pub fn may_hold_jsx<U: Unit>(s: &[U]) -> bool {
    index_of(s, b"</", 0).is_some() || index_of(s, b"/>", 0).is_some()
}

/// The cheap test: `mayHoldJsx`, the reference's own first test, on the
/// UTF-8 bytes. Exact: `<`, `/` and `>` are ASCII, one byte in UTF-8 (no byte
/// of a longer character is below 0x80) and one unit in UTF-16, and two
/// characters stand side by side in the one where they do in the other.
pub fn may_change(text: &str) -> bool {
    may_hold_jsx(text.as_bytes())
}

/// The hook on a whole file's text: the text it writes, or `None` for the
/// text as it is (no `</` or `/>`, no reserved JSX name, or a reading that
/// stopped). An all-ASCII text is read on its bytes, any other on its units.
pub fn pre_parse(text: &str) -> Option<String> {
    if !may_change(text) {
        return None;
    }
    if text.is_ascii() {
        let out = rename_reserved_jsx_names(text.as_bytes())?;
        // A stand-in is ASCII: the bytes stay one ASCII text.
        return Some(String::from_utf8(out).expect("a stand-in keeps an ASCII text ASCII"));
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let out = rename_reserved_jsx_names(&units)?;
    // A span is a reserved word (ASCII units) and a stand-in is ASCII, so the
    // units written are well-formed wherever the text's were.
    Some(String::from_utf16(&out).expect("a stand-in replaces ASCII units only"))
}

/// `renameReservedJsxNames(source)`: each span of [`reserved_jsx_name_spans`]
/// replaced by `standIn(end - start)`, written over a copy of the units (the
/// reference concatenates the slices between the spans and the stand-ins: the
/// same units, as a stand-in has its word's length). `None` for the text as it
/// is: no `</` or `/>`, a reading that stopped, or no span.
pub fn rename_reserved_jsx_names<U: Unit>(s: &[U]) -> Option<Vec<U>> {
    if !may_hold_jsx(s) {
        return None;
    }
    let spans = reserved_jsx_name_spans(s)?;
    if spans.is_empty() {
        return None;
    }
    let mut out = s.to_vec();
    for &[start, end] in spans.as_chunks::<2>().0 {
        write_stand_in(&mut out[start..end]);
    }
    Some(out)
}

/// `standIn(length)` written over `slot`: `_$` for two letters, `$`, then
/// underscores, then `_$` for more (`$_$`, `$__$`, …).
fn write_stand_in<U: Unit>(slot: &mut [U]) {
    let n = slot.len();
    if n == 2 {
        slot[0] = U::of_ascii(b'_');
        slot[1] = U::of_ascii(b'$');
        return;
    }
    slot[0] = U::of_ascii(b'$');
    for x in &mut slot[1..n - 1] {
        *x = U::of_ascii(b'_');
    }
    slot[n - 1] = U::of_ascii(b'$');
}

/// `expressionFollows(source, start, end)`: whether the word at `[start,
/// end)` is a keyword an expression follows (`do in of new case else void
/// throw yield await return typeof delete default instanceof`), by its length
/// and then its letters, as the reference's `switch` reads it.
pub fn expression_follows<U: Unit>(s: &[U], start: usize, end: usize) -> bool {
    let w = |word: &[u8]| starts_with(s, start, word);
    match end - start {
        2 => w(b"do") || w(b"in") || w(b"of"),
        3 => w(b"new"),
        4 => w(b"case") || w(b"else") || w(b"void"),
        5 => w(b"throw") || w(b"yield") || w(b"await"),
        6 => w(b"return") || w(b"typeof") || w(b"delete"),
        7 => w(b"default"),
        10 => w(b"instanceof"),
        _ => false,
    }
}

/// `readJsxName(source, at, spans)`: a JSX name at `at`, links joined by `.`
/// or `:`, each a word that may hold dashes. Pushes the reserved links onto
/// `spans` and returns the name's end, or `None` (`-1`) when no name starts
/// there. A link's letters are read with `charCodeAt`, so the end of the text
/// (NaN) ends a link and refuses one, as it does in the reference.
pub fn read_jsx_name<U: Unit>(s: &[U], at_: usize, spans: &mut Vec<usize>) -> Option<usize> {
    let mut j = at_ as isize;
    loop {
        let start = j;
        if !is_name_start(at(s, j)) {
            return None;
        }
        j += 1;
        let mut dashed = false;
        loop {
            let c = at(s, j);
            if c == 45 {
                dashed = true;
            } else if !is_name_part(c) {
                break;
            }
            j += 1;
        }
        let length = (j - start) as usize;
        if !dashed && (SHORTEST_RESERVED..=LONGEST_RESERVED).contains(&length) && is_reserved(&s[start as usize..j as usize]) {
            spans.push(start as usize);
            spans.push(j as usize);
        }
        let joint = at(s, j);
        if (joint != 46 && joint != 58) || !is_name_start(at(s, j + 1)) {
            return Some(j as usize);
        }
        j += 1;
    }
}

/// `JSX_RESERVED_WORDS.has(source.slice(start, j))`: the units are those of
/// one of the words (a unit outside ASCII is in none).
fn is_reserved<U: Unit>(word: &[U]) -> bool {
    JSX_RESERVED_WORDS
        .iter()
        .any(|w| w.len() == word.len() && w.bytes().zip(word).all(|(b, &u)| u.code() == u32::from(b)))
}

/// `endsOnValue(source, from, to, carried)`: whether the code in `[from,
/// to)` ends on a value (a name that is no keyword an expression follows, a
/// number, `)`, `]`, a postfix `++` / `--`), so that a `<` after it is
/// less-than and a `/` division; `carried` for a stretch empty or blank
/// (every unit `<= 32`, which no unit outside ASCII is). A member's name
/// (`.default`) is a value unless two dots stand before it (`...yield`).
pub fn ends_on_value<U: Unit>(s: &[U], from: usize, to: usize, carried: bool) -> bool {
    let from = from as isize;
    let mut k = to as isize - 1;
    while k >= from && at(s, k) <= 32 {
        k -= 1;
    }
    if k < from {
        return carried;
    }
    let c = at(s, k);
    if c == 41 || c == 93 {
        return true;
    }
    if is_name_part(c) {
        let mut start = k;
        while start > from && is_name_part(at(s, start - 1)) {
            start -= 1;
        }
        if start > from && at(s, start - 1) == 46 && !(start - 2 >= from && at(s, start - 2) == 46) {
            return true;
        }
        return !expression_follows(s, start as usize, k as usize + 1);
    }
    (c == 43 || c == 45) && k > from && at(s, k - 1) == c
}

/// `runEnd(pattern, source, at)` for a sticky pattern `[^…]+` of ASCII units
/// (`set`): where the run of units outside the set that starts at `at` ends,
/// `at` itself when none starts there (a unit of the set, or the end). The
/// class has no `u` flag, so it takes any unit, half of a pair and every line
/// terminator included; a `+` run is greedy and nothing follows it in the
/// pattern, so it ends at the first unit of the set.
/// The set is a mask of the ASCII units it holds (bit `c` for unit `c`).
#[inline]
fn run_end<U: Unit>(s: &[U], from: usize, set: u128) -> usize {
    let Some(rest) = s.get(from..) else { return from };
    match find_first(rest, |u| {
        let c = u.code();
        c < 128 && (set >> (c & 127)) & 1 == 1
    }) {
        Some(k) => from + k,
        None => s.len(),
    }
}

/// The mask of the ASCII units of `set`.
const fn mask(set: &[u8]) -> u128 {
    let mut m = 0u128;
    let mut i = 0;
    while i < set.len() {
        m |= 1u128 << set[i];
        i += 1;
    }
    m
}

/// `CODE_RUN = /[^"'`/<{}]+/y`.
const CODE_SET: u128 = mask(b"\"'`/<{}");
/// `TEMPLATE_RUN = /[^`\\$]+/y`.
const TEMPLATE_SET: u128 = mask(b"`\\$");
/// `TEXT_RUN = /[^<{]+/y`.
const TEXT_SET: u128 = mask(b"<{");

// The scanner's frames.
const CODE: u8 = 0;
const TEMPLATE: u8 = 1;
const TAG: u8 = 2;
const CHILDREN: u8 = 3;
/// `NONE`: no frame to enter.
const NONE: u8 = u8::MAX;

/// `reservedJsxNameSpans(source)`: the reserved words in JSX name positions,
/// a flat list of `start, end` offsets in order, or `None` (`null`) when the
/// reading had to stop: an unclosed string, comment, template or element, a
/// string that runs over an unescaped line break, something that is not an
/// attribute in a tag, a stray `}`, more than [`MAX_FRAMES`] frames, or a
/// text that ends with a frame or a brace open.
///
/// Statement for statement the reference's loop: the frame changes in one
/// place at its top (`entering`, `opening`, `leaving`), and every offset is
/// an `isize` where the reference's arithmetic can step past the end (`i +=
/// 2` after a backslash at the end, `j++` over an escape), read through
/// [`at`] as NaN there.
pub fn reserved_jsx_name_spans<U: Unit>(s: &[U]) -> Option<Vec<usize>> {
    let n = s.len();
    let mut spans: Vec<usize> = Vec::new();
    let mut frames: Vec<u8> = vec![CODE];
    let mut depths: Vec<usize> = vec![0];
    let mut frame = CODE;
    let mut depth: usize = 0;
    let mut value = false;
    // `lineBreak`: the first line break at or after the last string that looked for one.
    let mut line_break: isize = -2;
    let mut entering = NONE;
    let mut opening = false;
    let mut leaving = false;
    let mut i: usize = 0;

    loop {
        if opening {
            opening = false;
            if at(s, i as isize + 1) == 62 {
                i += 2;
                entering = CHILDREN;
            } else {
                i = read_jsx_name(s, i + 1, &mut spans)?;
                entering = TAG;
            }
        }
        if entering != NONE {
            if frames.len() >= MAX_FRAMES {
                return None;
            }
            *depths.last_mut().expect("the file's own frame") = depth;
            frames.push(entering);
            depths.push(0);
            frame = entering;
            depth = 0;
            value = false;
            entering = NONE;
        } else if leaving {
            // Code it returns to has just read a value: a template or an element.
            leaving = false;
            frames.pop();
            depths.pop();
            frame = *frames.last().expect("never the file's own frame");
            depth = *depths.last().expect("never the file's own frame");
            value = true;
        }
        if i >= n {
            break;
        }

        if frame == CODE {
            let from = i;
            i = run_end(s, from, CODE_SET);
            if i >= n {
                break;
            }
            let c = at(s, i as isize);
            if c == 123 {
                // {
                depth += 1;
                value = false;
                i += 1;
                continue;
            }
            if c == 125 {
                // }
                i += 1;
                if depth > 0 {
                    depth -= 1;
                    value = false;
                    continue;
                }
                // The `}` that ends `${…}` or a JSX `{…}`; at the file's own level, a stray one.
                if frames.len() == 1 {
                    return None;
                }
                leaving = true;
                continue;
            }
            if c == 34 || c == 39 {
                // " ' : to the closing quote, the next one an even number of
                // backslashes stands before (counted back to the opening
                // quote, not past it).
                let quote = c as u8;
                let mut close = i;
                loop {
                    close = index_of(s, &[quote], close + 1)?;
                    let mut slashes = close as isize - 1;
                    while slashes > i as isize && at(s, slashes) == 92 {
                        slashes -= 1;
                    }
                    if ((close as isize - 1 - slashes) & 1) == 0 {
                        break;
                    }
                }
                // A string ends on its line, unless the line break is
                // escaped. `lineBreak` is a memo that only moves forward: it
                // is looked for again only when it stands before this string.
                if line_break < i as isize {
                    line_break = index_of(s, b"\n", i).map_or(n as isize, |k| k as isize);
                }
                let mut lb = line_break;
                while lb < close as isize {
                    let mut before = lb - 1;
                    if at(s, before) == 13 {
                        before -= 1;
                    }
                    if at(s, before) != 92 {
                        return None;
                    }
                    match index_of(s, b"\n", lb as usize + 1) {
                        Some(k) => lb = k as isize,
                        None => break,
                    }
                }
                value = true;
                i = close + 1;
                continue;
            }
            if c == 96 {
                // `
                i += 1;
                entering = TEMPLATE;
                continue;
            }
            // A `/` or a `<`: what it is depends on what stands before it.
            let after_value = ends_on_value(s, from, i, value);
            if c == 47 {
                // /
                let d = at(s, i as isize + 1);
                if d == 47 {
                    // A comment says nothing of what stands before the code after it.
                    value = after_value;
                    i = index_of(s, b"\n", i + 2).map_or(n, |eol| eol + 1);
                    continue;
                }
                if d == 42 {
                    value = after_value;
                    i = index_of(s, b"*/", i + 2)? + 2;
                    continue;
                }
                if !after_value {
                    // A regular expression: to its closing `/`, a class's `/` aside.
                    let mut j = i + 1;
                    let mut in_class = false;
                    let mut closed = false;
                    while j < n {
                        let k = at(s, j as isize);
                        if k == 10 || k == 13 {
                            break;
                        }
                        if k == 92 {
                            j += 1;
                        } else if k == 91 {
                            in_class = true;
                        } else if k == 93 {
                            in_class = false;
                        } else if k == 47 && !in_class {
                            closed = true;
                            break;
                        }
                        j += 1;
                    }
                    if closed {
                        j += 1;
                        while is_name_part(at(s, j as isize)) {
                            j += 1;
                        }
                        value = true;
                        i = j;
                        continue;
                    }
                }
                value = false;
                i += 1;
                continue;
            }
            // <
            if !after_value {
                let d = at(s, i as isize + 1);
                if d == 62 || is_name_start(d) {
                    opening = true;
                    continue;
                }
            }
            value = false;
            i += 1;
            // `1 << n` is one operator: its second `<` opens nothing.
            if at(s, i as isize) == 60 {
                i += 1;
            }
            continue;
        }

        if frame == TEMPLATE {
            // Text up to the closing backtick, an escape or a `${`.
            i = run_end(s, i, TEMPLATE_SET);
            if i >= n {
                return None;
            }
            let c = at(s, i as isize);
            if c == 96 {
                i += 1;
                leaving = true;
            } else if c == 92 {
                i += 2;
            } else if at(s, i as isize + 1) == 123 {
                i += 2;
                entering = CODE;
            } else {
                i += 1;
            }
            continue;
        }

        if frame == TAG {
            let c = at(s, i as isize);
            if c <= 32 {
                i += 1;
                continue;
            }
            if c == 62 {
                // >
                i += 1;
                *frames.last_mut().expect("a tag's frame") = CHILDREN;
                frame = CHILDREN;
                continue;
            }
            if c == 47 {
                // /
                let d = at(s, i as isize + 1);
                if d == 62 {
                    i += 2;
                    leaving = true;
                    continue;
                }
                if d == 47 {
                    i = index_of(s, b"\n", i + 2).map_or(n, |eol| eol + 1);
                    continue;
                }
                if d == 42 {
                    i = index_of(s, b"*/", i + 2)? + 2;
                    continue;
                }
                return None;
            }
            if c == 123 {
                // { of a spread
                i += 1;
                entering = CODE;
                continue;
            }
            // An attribute: its name, then `=` and a string, a `{…}` or an element.
            i = read_jsx_name(s, i, &mut spans)?;
            while at(s, i as isize) <= 32 {
                i += 1;
            }
            if at(s, i as isize) != 61 {
                continue;
            }
            i += 1;
            while at(s, i as isize) <= 32 {
                i += 1;
            }
            let v = at(s, i as isize);
            if v == 34 || v == 39 {
                i = index_of(s, &[v as u8], i + 1)? + 1;
            } else if v == 123 {
                i += 1;
                entering = CODE;
            } else if v == 60 {
                opening = true;
            } else {
                return None;
            }
            continue;
        }

        // CHILDREN: text up to an expression, an element or the closing tag.
        i = run_end(s, i, TEXT_SET);
        if i >= n {
            return None;
        }
        if at(s, i as isize) == 123 {
            i += 1;
            entering = CODE;
            continue;
        }
        let d = at(s, i as isize + 1);
        if d == 47 {
            // The closing tag, whose name is read like the opening one's.
            let mut k = i + 2;
            while at(s, k as isize) <= 32 {
                k += 1;
            }
            if at(s, k as isize) != 62 {
                k = read_jsx_name(s, k, &mut spans)?;
                while at(s, k as isize) <= 32 {
                    k += 1;
                }
                if at(s, k as isize) != 62 {
                    return None;
                }
            }
            i = k + 1;
            leaving = true;
        } else if d == 62 || is_name_start(d) {
            opening = true;
        } else {
            return None;
        }
    }

    // Everything opened was closed: the file was read to its end as what it is.
    (frames.len() == 1 && depth == 0).then_some(spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The hook on units, and on bytes where the text is ASCII, which must agree.
    fn rename(s: &str) -> String {
        let units = u(s);
        let out = match rename_reserved_jsx_names(&units) {
            Some(out) => String::from_utf16(&out).unwrap(),
            None => s.to_string(),
        };
        if s.is_ascii() {
            let bytes = match rename_reserved_jsx_names(s.as_bytes()) {
                Some(b) => String::from_utf8(b).unwrap(),
                None => s.to_string(),
            };
            assert_eq!(bytes, out, "bytes and units differ on {s:?}");
        }
        assert_eq!(pre_parse(s).unwrap_or_else(|| s.to_string()), out, "pre_parse on {s:?}");
        out
    }

    fn spans(s: &str) -> Option<Vec<usize>> {
        let a = reserved_jsx_name_spans(&u(s));
        if s.is_ascii() {
            assert_eq!(reserved_jsx_name_spans(s.as_bytes()), a, "{s:?}");
        }
        a
    }

    /// The three sticky runs: membership of every ASCII unit (and units
    /// above it, which every `[^…]` class takes) as the reference's classes
    /// list it, and where a run ends: at a unit of its set, at the end, and
    /// at its own start when none starts there (also past the end).
    #[test]
    fn runs_are_the_sticky_patterns() {
        for (set, listed) in [(CODE_SET, "\"'`/<{}"), (TEMPLATE_SET, "`\\$"), (TEXT_SET, "<{")] {
            for c in 0u16..0x100 {
                let units = [c, b'x' as u16];
                let stops = listed.contains(char::from_u32(u32::from(c)).unwrap());
                assert_eq!(run_end(&units, 0, set) == 0, stops, "{c:#x} in {listed:?}");
            }
            for c in [0xD800u16, 0xDC00, 0x2028, 0xFEFF, 0xFFFF] {
                assert_eq!(run_end(&[c, b'<' as u16], 0, set), if listed.contains('<') { 1 } else { 2 });
            }
        }
        let t = u("ab{c");
        assert_eq!(run_end(&t, 0, TEXT_SET), 2);
        assert_eq!(run_end(&t, 2, TEXT_SET), 2);
        assert_eq!(run_end(&t, 3, TEXT_SET), 4);
        assert_eq!(run_end(&t, 4, TEXT_SET), 4);
        assert_eq!(run_end(&t, 9, TEXT_SET), 9);
        assert_eq!(run_end(b"ab{c".as_slice(), 0, TEXT_SET), 2);
    }

    #[test]
    fn stand_ins_keep_the_length() {
        for (len, want) in [(2, "_$"), (3, "$_$"), (4, "$__$"), (5, "$___$"), (10, "$________$")] {
            let mut slot = vec![b'x'; len];
            write_stand_in(&mut slot);
            assert_eq!(String::from_utf8(slot).unwrap(), want);
        }
    }

    /// Expectations taken from the TypeScript function run in Node (the
    /// reference's own test file's cases and their neighbours).
    #[test]
    fn reserved_names_get_stand_ins() {
        for (text, want) in [
            ("const el = <div class=\"title\">{this.label}</div>;", "const el = <div $___$=\"title\">{this.label}</div>;"),
            ("const el = <label for=\"name\" />;", "const el = <label $_$=\"name\" />;"),
            ("const el = <Cell in={x} do=\"y\" />;", "const el = <Cell _$={x} _$=\"y\" />;"),
            ("const el = <this.props.as size=\"s\" />;", "const el = <$__$.props.as size=\"s\" />;"),
            ("const el = <this.Wrapper>x</this.Wrapper>;", "const el = <$__$.Wrapper>x</$__$.Wrapper>;"),
            ("const el = <Icons.default class=\"i\" />;", "const el = <Icons.$_____$ $___$=\"i\" />;"),
            ("const el = <div attr:class=\"x\" class:on={y} />;", "const el = <div attr:$___$=\"x\" $___$:on={y} />;"),
            ("const el = <A icon=<b class=\"x\" /> />;", "const el = <A icon=<b $___$=\"x\" /> />;"),
            ("const s = `a ${<b class=\"x\" />} c`;", "const s = `a ${<b $___$=\"x\" />} c`;"),
            ("const el = <Tab new {...rest}>x</Tab>;", "const el = <Tab $_$ {...rest}>x</Tab>;"),
            ("const el = <div data-for=\"a\" />;", "const el = <div data-for=\"a\" />;"),
            ("const el = <div instanceof />;", "const el = <div $________$ />;"),
            ("x = <><a class=\"b\"/></>;", "x = <><a $___$=\"b\"/></>;"),
        ] {
            assert_eq!(rename(text), want, "{text:?}");
        }
    }

    /// Each `return null` of the reference: nothing renamed.
    #[test]
    fn a_reading_that_stops_renames_nothing() {
        for text in [
            "const el = <div class=\"x\">;",
            "const el = <div class=\"x\" />;\nconst s = \"oops;\n",
            "const el = <div class=\"x\" />;\nconst s = `oops;\n",
            "const el = <div class=\"x\" 5 />;",
            "const el = <div class=\"x\" />; }",
            "const el = <div class=\"x\" />; /* open",
            "const el = <div class=\"x\" /* open",
            "const el = <div class=\"x\" /x />;",
            "const el = <div class=\"x\" />; const s = 'a\nb';",
            "const el = <div class=\"x\" a=b />;",
            "const el = <div class=\"x\" a='b />;",
            "const el = <div class=\"x\">a</ 1>;",
            "const el = <div class=\"x\">a</div;",
            "const el = <div class=\"x\">a<1</div>;",
            "const el = <div class=\"x\">{a</div>",
            "const el = <div class=\"x\">abc",
            "{ <a class=\"x\" />",
        ] {
            assert_eq!(spans(text), None, "{text:?}");
            assert_eq!(rename(text), text, "{text:?}");
        }
        assert_eq!(spans("<a/>"), Some(vec![]));
        assert_eq!(spans(""), Some(vec![]));
        assert_eq!(rename(""), "");
    }

    /// `MAX_FRAMES`: 3,999 frames above the file's are read, 4,000 stop it.
    #[test]
    fn frames_stop_at_their_limit() {
        let nest = |k: usize| format!("x = {}{};", "<a class=\"x\">".repeat(k), "</a>".repeat(k));
        assert!(spans(&nest(MAX_FRAMES - 1)).is_some());
        assert_eq!(spans(&nest(MAX_FRAMES)), None);
    }

    /// Past the end `charCodeAt` is NaN: the tag, the name and the closing
    /// tag at the end of the text.
    #[test]
    fn the_end_of_the_text_is_nan() {
        for text in ["<", "<a", "<a ", "<a class", "<a class=", "<a.", "<a:", "</", "x = <a></", "x = <a></a", "x = <a></a ", "`${", "`\\", "/", "a /", "x = /re"] {
            // No panic, and the same answer on bytes and units.
            let _ = spans(text);
        }
        let mut v = Vec::new();
        assert_eq!(read_jsx_name(&u("class"), 0, &mut v), Some(5));
        assert_eq!(v, vec![0, 5]);
        v.clear();
        assert_eq!(read_jsx_name(&u("a."), 0, &mut v), Some(1));
        assert_eq!(read_jsx_name(&u("a.b"), 0, &mut v), Some(3));
        assert_eq!(read_jsx_name(&u("a:1"), 0, &mut v), Some(1));
        assert_eq!(read_jsx_name(&u(""), 0, &mut v), None);
        assert_eq!(read_jsx_name(&u("x"), 1, &mut v), None);
        assert_eq!(read_jsx_name(&u("é-for.in"), 0, &mut v), Some(8));
        assert_eq!(v, vec![6, 8]);
        assert!(!is_name_start(NAN) && !is_name_part(NAN));
        assert!(is_name_start(0xD800) && is_name_part(0x80));
        assert!(!is_name_start(0x7F) && !is_name_part(0x7F));
    }

    #[test]
    fn ends_on_value_reads_the_stretch() {
        for (text, carried, want) in [
            ("", true, true),
            ("", false, false),
            ("  \t", true, true),
            ("a", false, true),
            ("a.default", false, true),
            ("...yield", false, false),
            ("..yield", false, false),
            ("return", true, false),
            ("x return", true, false),
            ("returns", false, true),
            ("a++", false, true),
            ("a+", false, false),
            ("+", false, false),
            ("a--  ", false, true),
            ("f()", false, true),
            ("a[0]", false, true),
            ("1", false, true),
            ("=", true, false),
            // A unit above 127 is a name's: U+00A0 is no blank to the stretch.
            ("\u{A0}", false, true),
            ("é", false, true),
        ] {
            let units = u(text);
            assert_eq!(ends_on_value(&units, 0, units.len(), carried), want, "{text:?} {carried}");
        }
        // The stretch starts at `from`: a dot before it is not read.
        let units = u(".default");
        assert!(!ends_on_value(&units, 1, units.len(), true));
    }
}
