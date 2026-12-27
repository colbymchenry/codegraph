//! `src/resolution/cpp-raw-strings.ts`: C and C++ string literals as text,
//! not code. `cppNonCodeLines(file, context)` (the lines raw string literals
//! and block comments cover, each with its column ranges), `cppLiteralsBlanked`
//! (a line with the contents of its string and character literals blanked),
//! statement for statement. Columns are UTF-16 code units, a `\r` not counted.
//!
//! The memo (`RAW_STRING_LINES`, a `WeakMap` by context object, dropped by
//! `clearCppRawStringMemos` in the resolver's `clearCaches`): kept with the
//! context's own answers (`Context::file_memo`): in `JsContext`, under the
//! session's text view and epoch, within the thread's byte budget, freed when
//! the epoch moves (which `clearCaches` does); a context that keeps nothing
//! (a test's data, a context no resolver made) reads the file again each call.
//! There is no process-wide cache.
//!
//! Patterns, written out by hand beside their JavaScript source:
//! - `/(?:u8|[uUL])?R$/.exec(text.slice(Math.max(0, i - 3), i))`, only reached
//!   when the unit before the quote is `R`: [`raw_prefix_len`];
//! - `/^[^\s()\\]*$/.test(delimiter)`: no unit of the delimiter is JavaScript
//!   white space, `(`, `)` or `\`.
//!
//! What the reference does that a reader might not expect, kept as it is:
//! - A line comment ends at `\n` only; a column does not count a `\r` but a
//!   line is cut at `\n` only (a lone `\r` is inside a line).
//! - An ordinary string or character literal ends at its quote or at `\n`; an
//!   escape skips the next unit, a `\n` too. A `'` after a letter, digit, `_`
//!   or `$` is a digit separator.
//! - A raw string's prefix is `R`, `u8R`, `uR`, `UR` or `LR` not preceded by a
//!   letter, digit, `_` or `$`; its delimiter is at most 16 units with no white
//!   space, `)` or `\`. An unterminated raw string or block comment runs to the
//!   end of the file. A line keeps an entry only for a range of width above 0.
//! - `cppLiteralsBlanked`: a raw line's ranges are blanked whole (past the
//!   line's end too, clipped); a quote inside one starts nothing; a line comment
//!   or an unclosed block comment ends the scan; a block comment closed on the
//!   line is skipped; a string runs to its quote or the line's end (escapes skip
//!   two units). An entry with no ranges still counts as an entry.
//!
//! What costs more than the size of the text in the reference, kept equal in
//! output and made linear here:
//! - `seek` and `mark` look for the next `\n` past the range they need, and
//!   `carriageReturnsIn` counts from the line's start for each mark: a file of
//!   one line with many comments reads to its end (and from its start) for each.
//! - The `(` after `R"` is looked for to the end of the file; only the 17
//!   units after the quote can give a delimiter, so only those are read.
//! - `cppLiteralsBlanked` tests each quote against every range of the line
//!   (`raw.some`); here against the ranges' union, with a cursor.

use super::context::Context;
use super::strip::{index_of_star_slash, json_units, steps, In};
use crate::jstext::is_space;
use std::rc::Rc;

const SLASH: u16 = 47;
const STAR: u16 = 42;
const QUOTE: u16 = 34;
const APOSTROPHE: u16 = 39;
const BACKSLASH: u16 = 92;
const NEWLINE: u16 = 10;
const CARRIAGE_RETURN: u16 = 13;
const CAPITAL_R: u16 = 82;

/// Column ranges, `[start, end)`, a raw string literal or a block comment takes on a line.
pub type Ranges = Vec<(i64, i64)>;

/// `Map<number, Ranges>`: the 1-based lines, in the order the reference's map
/// holds them (the scan marks forward, so lines ascend).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NonCodeLines {
    entries: Vec<(i64, Ranges)>,
}

impl NonCodeLines {
    pub fn from_entries(entries: Vec<(i64, Ranges)>) -> NonCodeLines {
        NonCodeLines { entries }
    }
    /// `map.get(line)`.
    pub fn get(&self, line: i64) -> Option<&Ranges> {
        // Ascending when the scan made it; any other order is searched through.
        match self.entries.binary_search_by_key(&line, |e| e.0) {
            Ok(k) => Some(&self.entries[k].1),
            Err(_) => self.entries.iter().find(|e| e.0 == line).map(|e| &e.1),
        }
    }
    pub fn entries(&self) -> &[(i64, Ranges)] {
        &self.entries
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    /// About the bytes held (for the context's byte budget).
    fn bytes(&self) -> usize {
        64 + self.entries.iter().map(|e| 48 + 16 * e.1.len()).sum::<usize>()
    }
    /// `JSON.stringify([...map])`.
    pub fn to_json(&self) -> String {
        let mut s = String::from("[");
        for (k, (line, ranges)) in self.entries.iter().enumerate() {
            if k > 0 {
                s.push(',');
            }
            s.push_str(&format!("[{line},["));
            for (r, (a, b)) in ranges.iter().enumerate() {
                if r > 0 {
                    s.push(',');
                }
                s.push_str(&format!("[{a},{b}]"));
            }
            s.push_str("]]");
        }
        s.push(']');
        s
    }
}

/// Is this unit a letter, digit, `_` or `$`? (`None`, past either end, is not.)
#[inline]
fn is_word_code(c: Option<u16>) -> bool {
    matches!(c, Some(97..=122 | 65..=90 | 48..=57 | 95 | 36))
}

#[inline]
fn unit_before(text: &[u16], i: usize, back: usize) -> Option<u16> {
    i.checked_sub(back).and_then(|k| text.get(k).copied())
}

/// Where a string or character literal opened at `open` ends: past its closing quote, or at the end of the line.
fn literal_end(text: &[u16], open: usize, quote: u16) -> usize {
    let n = text.len();
    let mut k = open + 1;
    while k < n {
        let c = text[k];
        if c == quote || c == NEWLINE {
            break;
        }
        if c == BACKSLASH {
            k += 1;
        }
        k += 1;
    }
    n.min(if text.get(k) == Some(&quote) { k + 1 } else { k })
}

/// The length of `/(?:u8|[uUL])?R$/`'s match in the (up to) three units before
/// offset `i`, whose last is `R`: the leftmost start that matches to the end.
fn raw_prefix_len(text: &[u16], i: usize) -> usize {
    let w = &text[i.saturating_sub(3)..i];
    if w.len() == 3 && w[0] == b'u' as u16 && w[1] == b'8' as u16 {
        return 3;
    }
    if w.len() >= 2 && matches!(w[w.len() - 2], 117 | 85 | 76) {
        return 2;
    }
    1
}

/// The scan's place: the line holding the last offset it was asked about,
/// and the `\r`s from that line's start, read forward once.
struct Lines<'a> {
    text: &'a [u16],
    has_carriage_returns: bool,
    line: i64,
    line_start: usize,
    /// Every offset in [line_start, seen) holds no `\n`.
    seen: usize,
    /// `\r`s in [cr_from, cr_to), with cr_from == line_start.
    cr_from: usize,
    cr_to: usize,
    crs: usize,
    out: Vec<(i64, Ranges)>,
}

impl Lines<'_> {
    /// `seek(to)`: the line holding offset `to` (the offsets asked only grow).
    fn seek(&mut self, to: usize) {
        let mut k = self.seen.max(self.line_start);
        while k < to {
            if self.text[k] == NEWLINE {
                self.line += 1;
                self.line_start = k + 1;
            }
            k += 1;
        }
        self.seen = self.seen.max(to);
    }

    /// `carriageReturnsIn(text, lineStart, from)`, from where the last count stopped.
    fn crs_from_line_start(&mut self, from: usize) -> usize {
        if self.cr_from != self.line_start {
            self.cr_from = self.line_start;
            self.cr_to = self.line_start;
            self.crs = 0;
        }
        while self.cr_to < from {
            if self.text[self.cr_to] == CARRIAGE_RETURN {
                self.crs += 1;
            }
            self.cr_to += 1;
        }
        self.crs
    }

    /// `mark(from, to)`: [from, to), which may span lines, as raw string contents.
    fn mark(&mut self, from: usize, to: usize) {
        self.seek(from);
        let mut l = self.line;
        let crs = if self.has_carriage_returns { self.crs_from_line_start(from) } else { 0 };
        let mut start = (from - self.line_start - crs) as i64;
        let mut k = from;
        loop {
            let mut end = k;
            let mut crs = 0usize;
            while end < to && self.text[end] != NEWLINE {
                if self.text[end] == CARRIAGE_RETURN {
                    crs += 1;
                }
                end += 1;
            }
            let width = (end - k - if self.has_carriage_returns { crs } else { 0 }) as i64;
            if width > 0 {
                match self.out.last_mut() {
                    Some((line, ranges)) if *line == l => ranges.push((start, start + width)),
                    _ => self.out.push((l, vec![(start, start + width)])),
                }
            }
            if end == to {
                break;
            }
            k = end + 1;
            l += 1;
            start = 0;
        }
    }
}

fn contains_pair(text: &[u16], a: u16, b: u16) -> bool {
    text.windows(2).any(|w| w[0] == a && w[1] == b)
}

/// What `cppNonCodeLines` computes for a file's text (`readFile`'s answer).
pub fn non_code_lines_of(text: &[u16]) -> NonCodeLines {
    if text.is_empty() || !(contains_pair(text, CAPITAL_R, QUOTE) || contains_pair(text, SLASH, STAR)) {
        return NonCodeLines::default();
    }
    let n = text.len();
    let mut lines = Lines {
        text,
        has_carriage_returns: text.contains(&CARRIAGE_RETURN),
        line: 1,
        line_start: 0,
        seen: 0,
        cr_from: 0,
        cr_to: 0,
        crs: 0,
        out: Vec::new(),
    };
    let mut i = 0;
    while i < n {
        let c = text[i];
        if c == SLASH {
            let next = text.get(i + 1).copied();
            if next == Some(SLASH) {
                i = (i..n).find(|&k| text[k] == NEWLINE).unwrap_or(n);
            } else if next == Some(STAR) {
                let to = index_of_star_slash(text, i + 2).map_or(n, |end| end + 2);
                lines.mark(i, to);
                i = to;
            } else {
                i += 1;
            }
        } else if c == QUOTE {
            // `R"`, `u8R"`, `uR"`, `UR"`, `LR"`, not part of a longer name.
            let prefix = (unit_before(text, i, 1) == Some(CAPITAL_R)).then(|| raw_prefix_len(text, i));
            // The `(` after the quote, if it can end a delimiter of at most 16 units.
            let open = match prefix {
                Some(len) if !is_word_code(unit_before(text, i, len + 1)) => (i + 1..n.min(i + 18)).find(|&k| text[k] == b'(' as u16),
                _ => None,
            };
            let delimiter = open.map(|open| &text[i + 1..open]);
            match (open, delimiter) {
                (Some(open), Some(delimiter)) if delimiter.iter().all(|&u| !is_space(u) && u != b'(' as u16 && u != b')' as u16 && u != BACKSLASH) => {
                    // From the opening quote through the closing one: `"cc( … )cc"`.
                    let m = delimiter.len() + 2;
                    let close = (open + 1..(n + 1).saturating_sub(m).max(open + 1)).find(|&k| {
                        k + m <= n && text[k] == b')' as u16 && &text[k + 1..k + 1 + delimiter.len()] == delimiter && text[k + m - 1] == QUOTE
                    });
                    let end = close.map_or(n, |close| close + m);
                    lines.mark(i, end);
                    i = end;
                }
                // An ordinary string, to its closing quote or the end of the line.
                _ => i = literal_end(text, i, QUOTE),
            }
        } else if c == APOSTROPHE && !is_word_code(unit_before(text, i, 1)) {
            // A character literal (`'"'`); after a digit it is a digit separator (`1'000`).
            i = literal_end(text, i, APOSTROPHE);
        } else {
            i += 1;
        }
    }
    NonCodeLines { entries: lines.out }
}

/// `cppNonCodeLines(file, context)`: the 1-based lines of a C or C++ file
/// that raw string literals or block comments cover, each with the columns
/// they take; empty for a file with none (or none to read). Kept per context.
pub fn cpp_non_code_lines(file: &str, context: &dyn Context) -> Rc<NonCodeLines> {
    const KIND: &str = "cppNonCodeLines";
    if let Some(hit) = context.file_memo(KIND, file).and_then(|v| v.downcast::<NonCodeLines>().ok()) {
        return hit;
    }
    let lines = Rc::new(match context.read_file(file) {
        Some(text) => non_code_lines_of(&text),
        None => NonCodeLines::default(),
    });
    let bytes = lines.bytes();
    context.keep_file_memo(KIND, file, lines.clone(), bytes);
    lines
}

/// The ranges' union, asked about offsets that only grow.
struct Union {
    spans: Vec<(i64, i64)>,
    at: usize,
}

impl Union {
    fn new(ranges: Option<&Ranges>) -> Union {
        let mut spans: Vec<(i64, i64)> = ranges.map_or(Vec::new(), |r| r.iter().copied().filter(|&(a, b)| a < b).collect());
        spans.sort_by_key(|s| s.0);
        let mut merged: Vec<(i64, i64)> = Vec::with_capacity(spans.len());
        for (a, b) in spans {
            match merged.last_mut() {
                Some(last) if a <= last.1 => last.1 = last.1.max(b),
                _ => merged.push((a, b)),
            }
        }
        Union { spans: merged, at: 0 }
    }
    /// `raw?.some(([start, end]) => k >= start && k < end)`, for `k` no smaller than the last asked.
    fn holds(&mut self, k: i64) -> bool {
        while self.at < self.spans.len() && self.spans[self.at].1 <= k {
            self.at += 1;
        }
        self.at < self.spans.len() && self.spans[self.at].0 <= k
    }
}

/// `cppLiteralsBlanked(text, line, rawLines)`: line `line` (1-based) of a C
/// or C++ file with the contents of its string and character literals
/// blanked, raw strings included, columns kept.
pub fn cpp_literals_blanked(text: &[u16], line: i64, raw_lines: &NonCodeLines) -> Vec<u16> {
    let raw = raw_lines.get(line);
    let has_quotes = text.contains(&QUOTE) || text.contains(&APOSTROPHE);
    if raw.is_none() && !has_quotes {
        return text.to_vec();
    }
    let mut blanks: Ranges = raw.cloned().unwrap_or_default();
    if has_quotes {
        let mut in_raw = Union::new(raw);
        let len = text.len();
        let mut k = 0usize;
        while k < len {
            let c = text[k];
            if c != SLASH && c != QUOTE && c != APOSTROPHE {
                k += 1;
                continue;
            }
            if in_raw.holds(k as i64) {
                k += 1;
                continue;
            }
            if c == SLASH {
                let next = text.get(k + 1).copied();
                if next == Some(SLASH) {
                    break;
                }
                if next != Some(STAR) {
                    k += 1;
                    continue;
                }
                // A comment's quotes are no string's (cppCodeOf blanks the comment).
                let Some(close) = index_of_star_slash(text, k + 2) else { break };
                k = close + 2;
                continue;
            }
            if c == APOSTROPHE && is_word_code(unit_before(text, k, 1)) {
                k += 1;
                continue;
            }
            let mut end = k + 1;
            while end < len && text[end] != c {
                end += if text[end] == BACKSLASH { 2 } else { 1 };
            }
            blanks.push(((k + 1) as i64, end.min(len) as i64));
            k = end + 1;
        }
    }
    blank_ranges(text, blanks)
}

/// `text` with spaces over each of `ranges`, which may overlap and may run past its end.
fn blank_ranges(text: &[u16], mut ranges: Ranges) -> Vec<u16> {
    // `ranges.sort((a, b) => a[0] - b[0])`: stable, by start.
    ranges.sort_by_key(|r| r.0);
    let len = text.len() as i64;
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0i64;
    for (start, end) in ranges {
        let from = start.max(at);
        let to = end.min(len);
        if from >= to {
            continue;
        }
        out.extend_from_slice(&text[at as usize..from as usize]);
        out.extend(std::iter::repeat_n(b' ' as u16, (to - from) as usize));
        at = to;
    }
    out.extend_from_slice(&text[at as usize..]);
    out
}

/// Read `[[line, [[start, end], …]], …]` (`[...map]`) into a map.
pub fn non_code_lines_from_json(v: &In) -> Result<NonCodeLines, String> {
    let int = |x: &In| -> Result<i64, String> {
        let f = x.num()?;
        if f.fract() != 0.0 {
            return Err("a number that is no integer".into());
        }
        Ok(f as i64)
    };
    let mut entries = Vec::new();
    for e in v.arr()? {
        let e = e.arr()?;
        let ranges = e.get(1).ok_or("an entry without ranges")?.arr()?.iter().map(|r| {
            let r = r.arr()?;
            Ok((int(r.first().ok_or("a short range")?)?, int(r.get(1).ok_or("a short range")?)?))
        });
        entries.push((int(e.first().ok_or("an empty entry")?)?, ranges.collect::<Result<Ranges, String>>()?));
    }
    Ok(NonCodeLines { entries })
}

/// The steps of this module (the two forms of `strip::steps`):
/// `cppNonCodeLines` (the file's text; `[...map]` as JSON) and
/// `cppLiteralsBlanked` (the line's text, `arg` the JSON `[line, [...rawLines]]`;
/// in the `json:` form each input is `[text, line, [...rawLines]]`).
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    steps(name, text, arg, |name, input, arg| match name {
        "cppNonCodeLines" => Some(input.units().map(|u| non_code_lines_of(u).to_json())),
        "cppLiteralsBlanked" => Some((|| {
            let (line_text, line, raw) = match input {
                In::Str(u) => {
                    let a = super::strip::parse_in(arg)?;
                    let a = a.arr()?;
                    (u.as_slice(), a.first().ok_or("no line")?.num()?, non_code_lines_from_json(a.get(1).ok_or("no rawLines")?)?)
                }
                In::Arr(a) => (
                    a.first().ok_or("no text")?.units()?,
                    a.get(1).ok_or("no line")?.num()?,
                    non_code_lines_from_json(a.get(2).ok_or("no rawLines")?)?,
                ),
                _ => return Err("cppLiteralsBlanked takes a text or a list".to_string()),
            };
            Ok(json_units(&cpp_literals_blanked(line_text, line as i64, &raw)))
        })()),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::js::units;

    fn nc(s: &str) -> String {
        non_code_lines_of(&units(s)).to_json()
    }

    /// The reference's own cases (`__tests__/cpp-raw-strings.test.ts`).
    #[test]
    fn the_references_cases() {
        assert_eq!(nc("int a = 1;\nint b = 2;\n"), "[]");
        assert_eq!(nc("int a; /* one\n two\n three */ int b;\n"), "[[1,[[7,13]]],[2,[[0,4]]],[3,[[0,9]]]]");
        assert_eq!(nc("int a; /* one\r\n two */ int b;\r\n"), "[[1,[[7,13]]],[2,[[0,7]]]]");
        assert_eq!(nc("int a;\n/* one\n two"), "[[2,[[0,6]]],[3,[[0,4]]]]");
        assert_eq!(nc("auto s = R\"cc(\n  int x = $v$;\n)cc\";\nint y;\n"), "[[1,[[10,14]]],[2,[[0,14]]],[3,[[0,4]]]]");
        assert_eq!(nc("a(u8R\"(x)\"); b(uR\"(y)\"); c(UR\"(z)\"); d(LR\"(w)\");\n"), "[[1,[[5,10],[17,22],[29,34],[41,46]]]]");
        assert_eq!(nc("FOOR\"(x)\"; int y; /* c */\n"), "[[1,[[18,25]]]]");
        assert_eq!(nc("R\"12345678901234567(x)12345678901234567\" /* c */\n"), "[[1,[[41,48]]]]");
        assert_eq!(nc("R\"a b(x)a b\" /* c */\n"), "[[1,[[13,20]]]]");
        assert_eq!(nc("int a;\nR\"(one\ntwo"), "[[2,[[1,6]]],[3,[[0,3]]]]");
        assert_eq!(nc("char q = '\"'; /* c */ char r = '\\''; /* d */\n"), "[[1,[[14,21],[37,44]]]]");
        assert_eq!(nc("int n = 1'000'000; /* c */ char q = '/';\n"), "[[1,[[19,26]]]]");
        assert_eq!(nc("f(R\"(a)\", /* b */ R\"x(c)x\"); // d\n"), "[[1,[[3,8],[10,17],[19,26]]]]");
        let b = |t: &str, raw: Vec<(i64, Ranges)>| String::from_utf16(&cpp_literals_blanked(&units(t), 1, &NonCodeLines { entries: raw })).unwrap();
        assert_eq!(b("f(\"a\\\"b\", 1);", vec![]), "f(\"    \", 1);");
        assert_eq!(b("f(\"a\"); /* \"b\" */ g(\"c\");", vec![]), "f(\" \"); /* \"b\" */ g(\" \");");
        assert_eq!(b("f(\"a\", R\"(b\"c)\", \"d\");", vec![(1, vec![(8, 16)])]), "f(\" \", R         \" \");");
        assert_eq!(b("abc", vec![(1, vec![(1, 99)])]), "a  ");
        assert_eq!(b("x\"y\" z\"w\"", vec![(1, vec![(6, 9), (1, 4)])]), "x    z   ");
    }

    /// Kept per context: the second call answers from the memo (the same
    /// value), another context reads its own file.
    #[test]
    fn kept_per_context() {
        use super::super::data_context::DataContext;
        let mut a = DataContext::default();
        a.files.insert("f.cc".into(), "/* x */\nint y;".into());
        let first = cpp_non_code_lines("f.cc", &a);
        assert_eq!(first.to_json(), "[[1,[[0,7]]]]");
        assert!(Rc::ptr_eq(&first, &cpp_non_code_lines("f.cc", &a)));
        let b = DataContext::default();
        assert!(cpp_non_code_lines("f.cc", &b).is_empty(), "no file to read: empty");
        assert!(!Rc::ptr_eq(&first, &cpp_non_code_lines("f.cc", &b)));
    }
}
