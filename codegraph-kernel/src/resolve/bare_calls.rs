//! `isReceiverLessCall`, `isBarePhpCall` and `isGoBareName` (src/resolution/name-matcher.ts):
//! whether a reference is written bare, read from the one line of the file the reference sits
//! on. Three leaves: [`receiver_less_call`] (every language, the JavaScript family's wrappers
//! included), [`bare_php_call`] (PHP) and [`go_bare_name`] (Go, which calls the first). Each takes
//! the line it reads (`None` for a line the file does not have) and answers; nothing is routed
//! and nothing is cached.
//!
//! Ported line for line. The JavaScript behaviours the reference depends on are helpers at the
//! top of the file: `line[x]` for a number that is not a whole index ([`unit_at`]), a pattern's
//! test of `undefined` (the word "undefined": [`is_ws`], [`is_word_char`], [`is_receiver_tail`]),
//! `startsWith` and `slice` with fractions, negatives and NaN ([`starts_with_at`], [`slice`],
//! [`slice_from`]), a sticky pattern's `lastIndex` ([`sticky_start`]) and `Math.min` with NaN
//! ([`js_min`]). Each pattern is written by hand beside its JavaScript source; `\s` is
//! `jstext::is_space` and `\w` is `jstext::is_word`. `isGoBareName`'s string blanking
//! ([`blank_strings`]) and its search for the name ([`holds_bare_name`]) are here too.
//!
//! **Units.** A line is UTF-16 code units, as the reference indexes it; a column is an `f64`
//! because the reference adds to it, compares it and indexes with it as a number.

use crate::jstext::{is_line_terminator, is_space, is_word};

const BANG: u16 = b'!' as u16;
const RPAREN: u16 = b')' as u16;
const LPAREN: u16 = b'(' as u16;
const LT: u16 = b'<' as u16;
const QMARK: u16 = b'?' as u16;
const DOT: u16 = b'.' as u16;
const DOLLAR: u16 = b'$' as u16;
const BACKSLASH: u16 = 92;
const GT: u16 = b'>' as u16;
const MINUS: u16 = b'-' as u16;
const COLON: u16 = b':' as u16;
const RBRACKET: u16 = b']' as u16;
const SPACE: u16 = b' ' as u16;
const STAR: u16 = b'*' as u16;
const DQUOTE: u16 = b'"' as u16;
const BACKTICK: u16 = b'`' as u16;

/// `BARE_CALL_KEYWORDS`: the 19 keywords after which a name starts an expression, so the call
/// has no receiver (Go's `if Type(b) != Series` included).
const BARE_CALL_KEYWORDS: [&str; 19] = [
    "return", "await", "yield", "typeof", "void", "new", "else", "case", "throw", "in", "of", "instanceof", "go", "defer", "if", "switch", "for",
    "range", "do",
];

/// `line[x]` (JavaScript): a unit only when `x` is a whole number, `>= 0` (minus zero counts as
/// zero) and below the length; every other `x` (NaN, a fraction, negative, past the end,
/// infinite) is `undefined`, here `None`.
fn unit_at(line: &[u16], x: f64) -> Option<u16> {
    if x.fract() == 0.0 && x >= 0.0 && x < line.len() as f64 {
        Some(line[x as usize])
    } else {
        None
    }
}

/// `\s.test(line[x])`: a unit is tested; `undefined` is tested as the word "undefined", which
/// holds no space.
fn is_ws(u: Option<u16>) -> bool {
    u.is_some_and(is_space)
}

/// `\w.test(line[x])`: `undefined` tests as the word "undefined", which is word characters.
fn is_word_char(u: Option<u16>) -> bool {
    u.is_none_or(is_word)
}

/// `/[.\w$\])]/.test(line[x])`: `undefined` tests as the word "undefined", which has word characters.
fn is_receiver_tail(u: Option<u16>) -> bool {
    u.is_none_or(|u| u == DOT || is_word(u) || u == DOLLAR || u == RBRACKET || u == RPAREN)
}

/// `ToIntegerOrInfinity`: NaN is 0, otherwise the fraction is cut toward zero.
fn to_integer(x: f64) -> f64 {
    if x.is_nan() {
        0.0
    } else {
        x.trunc()
    }
}

/// `Math.min(a, b)`: NaN if either is NaN (Rust's `f64::min` would answer the other number).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `line.startsWith(pat, pos)`: the position is made an integer and held in `0..=len`; false
/// when the pattern would run past the end; an empty pattern is true.
fn starts_with_at(line: &[u16], pat: &[u16], pos: f64) -> bool {
    let start = to_integer(pos).clamp(0.0, line.len() as f64) as usize;
    if start + pat.len() > line.len() {
        return false;
    }
    line[start..start + pat.len()] == *pat
}

/// `line.slice(a, b)`: each end is made an integer; a negative end counts from the length (and
/// stops at 0), a positive one stops at the length; the result is empty when `from >= to`.
fn slice(line: &[u16], a: f64, b: f64) -> &[u16] {
    let len = line.len() as f64;
    let index = |v: f64| -> usize {
        let r = to_integer(v);
        (if r < 0.0 { (len + r).max(0.0) } else { r.min(len) }) as usize
    };
    let (from, to) = (index(a), index(b));
    if from >= to {
        &line[0..0]
    } else {
        &line[from..to]
    }
}

/// `line.slice(a)`: `slice(line, a, +Infinity)`.
fn slice_from(line: &[u16], a: f64) -> &[u16] {
    slice(line, a, f64::INFINITY)
}

/// Where a sticky pattern tests after `pattern.lastIndex = last_index` on a text of `len`
/// units: `lastIndex` is made an integer, a value at or below 0 is 0, a value past the end fails
/// the test (`None`).
fn sticky_start(last_index: f64, len: usize) -> Option<usize> {
    let i = to_integer(last_index);
    if i <= 0.0 {
        Some(0)
    } else if i > len as f64 {
        None
    } else {
        Some(i as usize)
    }
}

/// Whether the units of `line` at `k` are the ASCII word `w` (the whole word must fit).
fn ascii_at(line: &[u16], k: usize, w: &str) -> bool {
    k + w.len() <= line.len() && w.bytes().enumerate().all(|(j, b)| line[k + j] == u16::from(b))
}

/// Whether a slice of units is one of `BARE_CALL_KEYWORDS`.
fn is_bare_call_keyword(s: &[u16]) -> bool {
    BARE_CALL_KEYWORDS.iter().any(|k| s.len() == k.len() && ascii_at(s, 0, k))
}

/// The index after the whitespace from `k` (`\s*` as a sticky pattern takes it).
fn skip_ws(line: &[u16], mut k: usize) -> usize {
    while k < line.len() && is_space(line[k]) {
        k += 1;
    }
    k
}

/// `/\s*(?:\?\.\s*)?[(<]/y` from `at`: skip whitespace; a `?.` (and the whitespace after it)
/// may come first; the unit then must be `(` or `<`. A `?.` with no opener after it fails, as
/// the optional group's absence would leave a `?` where the opener is.
fn call_opener(line: &[u16], at: usize) -> bool {
    let n = line.len();
    if at > n {
        return false;
    }
    let mut k = skip_ws(line, at);
    if k + 1 < n && line[k] == QMARK && line[k + 1] == DOT {
        k = skip_ws(line, k + 2);
    }
    k < n && (line[k] == LPAREN || line[k] == LT)
}

/// `/\s*[!)]|\s+(?:as|satisfies)(?![\w$])/y` from `at`: whitespace then `!` or `)`; or at least
/// one whitespace unit, then `as` or `satisfies` not followed by a word unit or `$` (the end of
/// the line counts as not followed).
fn peeled_callee_tail(line: &[u16], at: usize) -> bool {
    let n = line.len();
    if at > n {
        return false;
    }
    let k = skip_ws(line, at);
    if k < n && (line[k] == BANG || line[k] == RPAREN) {
        return true;
    }
    if k == at {
        return false;
    }
    ["as", "satisfies"].iter().any(|w| {
        if !ascii_at(line, k, w) {
            return false;
        }
        let e = k + w.len();
        !(e < n && (is_word(line[e]) || line[e] == DOLLAR))
    })
}

/// `isReceiverLessCall(ref, context)` (name-matcher.ts), in its ten steps. `is_calls` is the
/// reference's kind being `calls`, `name` its name, `js_family` whether its language is in
/// `JS_FAMILY`, `line` the line it reads (`None` for `undefined`), `column` its column.
pub fn receiver_less_call(is_calls: bool, name: &[u16], js_family: bool, line: Option<&[u16]>, column: f64) -> bool {
    // 1. Only a call.
    if !is_calls {
        return false;
    }
    // 2. A dotted name is never bare.
    if name.contains(&DOT) {
        return false;
    }
    // 3. No line, no answer.
    let Some(line) = line else {
        return false;
    };
    // 4. The name is at the column.
    if !starts_with_at(line, name, column) {
        return false;
    }
    // 5. `CALL_OPENER.lastIndex = column + name.length`: an opener follows the name, or (in the
    //    JavaScript family) a wrapper's tail: `fn!()`, `(fn)()`, `(fn as F)()`.
    let p = sticky_start(column + name.len() as f64, line.len());
    let opener = p.is_some_and(|p| call_opener(line, p));
    if !opener && !(js_family && p.is_some_and(|p| peeled_callee_tail(line, p))) {
        return false;
    }
    // 6. `end = Math.min(column, line.length)`, then past the whitespace before it:
    //    `while (end > 0 && WHITESPACE.test(line[end - 1])) end--`.
    let mut end = js_min(column, line.len() as f64);
    while end > 0.0 && is_ws(unit_at(line, end - 1.0)) {
        end -= 1.0;
    }
    // 7. Nothing before the name, or a unit that cannot end a receiver: no receiver.
    if end == 0.0 || !is_receiver_tail(unit_at(line, end - 1.0)) {
        return true;
    }
    // 8. In the JavaScript family a `)` before the name closes a statement's header.
    if unit_at(line, end - 1.0) == Some(RPAREN) && js_family {
        return true;
    }
    // 9. In the JavaScript family a spread's or a rest's `...` before the name.
    if end >= 3.0 && starts_with_at(line, &[DOT, DOT, DOT], end - 3.0) && js_family {
        return true;
    }
    // 10. The word before the name is a keyword.
    let mut start = end;
    while start > 0.0 && is_word_char(unit_at(line, start - 1.0)) {
        start -= 1.0;
    }
    is_bare_call_keyword(slice(line, start, end))
}

/// `isBarePhpCall(ref, context)` (name-matcher.ts), in its eight steps. `is_php` is the language
/// being `php`, `is_calls` the kind being `calls`; the rest as in [`receiver_less_call`].
pub fn bare_php_call(is_php: bool, is_calls: bool, name: &[u16], line: Option<&[u16]>, column: f64) -> bool {
    // 1. PHP calls only.
    if !is_php || !is_calls {
        return false;
    }
    // 2. `/^\w+$/`: a non-empty name of word units.
    if name.is_empty() || !name.iter().all(|&u| is_word(u)) {
        return false;
    }
    // 3. No line, no answer.
    let Some(line) = line else {
        return false;
    };
    // 4. A leading backslash (a fully qualified function) is stepped over.
    let at = if unit_at(line, column) == Some(BACKSLASH) { column + 1.0 } else { column };
    // 5. The name is at `at`.
    if !starts_with_at(line, name, at) {
        return false;
    }
    // 6. `CALL_OPENER.lastIndex = at + name.length`: an opener follows the name.
    match sticky_start(at + name.len() as f64, line.len()) {
        Some(p) if call_opener(line, p) => {}
        _ => return false,
    }
    // 7. Past the whitespace before `at`.
    let mut end = at;
    while end > 0.0 && is_ws(unit_at(line, end - 1.0)) {
        end -= 1.0;
    }
    // 8. Not `$obj->name(` and not `Foo::name(`: the answer is the negation of that.
    let u1 = unit_at(line, end - 1.0);
    let u2 = unit_at(line, end - 2.0);
    !(end > 1.0 && ((u1 == Some(GT) && u2 == Some(MINUS)) || (u1 == Some(COLON) && u2 == Some(COLON))))
}

// ---------------------------------------------------------------- isGoBareName

/// `/^[A-Za-z_]\w*$/`: a non-empty name whose first unit is an ASCII letter or `_` and whose
/// other units are word units.
fn is_go_name(name: &[u16]) -> bool {
    match name.split_first() {
        Some((&first, rest)) => {
            let head = first == u16::from(b'_') || (first < 128 && (first as u8).is_ascii_alphabetic());
            head && rest.iter().all(|&u| is_word(u))
        }
        None => false,
    }
}

/// `^\(\s*\*?\s*NAME\s*\)\s*\(` on `s` (a slice from the column): `(`, blanks, an optional `*`,
/// blanks, the name, blanks, `)`, blanks, `(`. The name is made of word units, so no blank or
/// `*` can be part of it and the greedy steps are the only parse.
fn conversion_head(s: &[u16], name: &[u16]) -> bool {
    if s.first() != Some(&LPAREN) {
        return false;
    }
    let mut k = skip_ws(s, 1);
    if s.get(k) == Some(&STAR) {
        k += 1;
    }
    k = skip_ws(s, k);
    if !(k + name.len() <= s.len() && s[k..k + name.len()] == *name) {
        return false;
    }
    k = skip_ws(s, k + name.len());
    if s.get(k) != Some(&RPAREN) {
        return false;
    }
    k = skip_ws(s, k + 1);
    s.get(k) == Some(&LPAREN)
}

/// The index of the closing `"` of the double-quoted run that opens at `open`, for
/// `/"(?:[^"\\]|\\.)*"/` at `open`: a unit that is neither `"` nor a backslash is taken; a
/// backslash followed by a unit that is not a line terminator takes both; anything else stops
/// the run, and only a stop at `"` closes it.
fn double_quoted_end(line: &[u16], open: usize) -> Option<usize> {
    let mut j = open + 1;
    while j < line.len() {
        match line[j] {
            DQUOTE => return Some(j),
            BACKSLASH if j + 1 < line.len() && !is_line_terminator(line[j + 1]) => j += 2,
            BACKSLASH => return None,
            _ => j += 1,
        }
    }
    None
}

/// The line with every match of ``/"(?:[^"\\]|\\.)*"|`[^`]*`/g`` replaced by as many spaces as
/// it is long, read left to right (section 5 step 6). A run that does not close is left as it
/// is, and reading goes on at the unit after its opening quote.
fn blank_strings(line: &[u16]) -> Vec<u16> {
    let mut out = line.to_vec();
    let mut i = 0;
    while i < line.len() {
        if line[i] == DQUOTE {
            match double_quoted_end(line, i) {
                Some(e) => {
                    out[i..=e].fill(SPACE);
                    i = e + 1;
                }
                None => i += 1,
            }
        } else if line[i] == BACKTICK {
            match line[i + 1..].iter().position(|&u| u == BACKTICK) {
                Some(p) => {
                    let e = i + 1 + p;
                    out[i..=e].fill(SPACE);
                    i = e + 1;
                }
                None => i += 1,
            }
        } else {
            i += 1;
        }
    }
    out
}

/// `(?<![\w.])NAME\b` somewhere in `code`: the unit before the name (if there is one) is neither
/// a word unit nor `.`, and the unit after it (if there is one) is not a word unit.
fn holds_bare_name(code: &[u16], name: &[u16]) -> bool {
    (0..=code.len()).any(|i| {
        let end = i + name.len();
        end <= code.len()
            && code[i..end] == *name
            && (i == 0 || (!is_word(code[i - 1]) && code[i - 1] != DOT))
            && (end == code.len() || !is_word(code[end]))
    })
}

/// `isGoBareName(ref, context)` (name-matcher.ts), in its six steps. `is_go` is the language
/// being `go`, `is_calls` the kind being `calls`. `call_line` is the line `isReceiverLessCall`
/// reads, `line` the line `isGoBareName` reads after it (the two are the same line unless the
/// file has a `\r` before its `\n`); `None` is a line the file does not have.
pub fn go_bare_name(is_go: bool, is_calls: bool, name: &[u16], call_line: Option<&[u16]>, line: Option<&[u16]>, column: f64) -> bool {
    // 1. Go only, and a plain name.
    if !is_go || !is_go_name(name) {
        return false;
    }
    // 2. A bare call is a receiver-less call on its line.
    if is_calls && receiver_less_call(true, name, false, call_line, column) {
        return true;
    }
    // 3. No line, no answer.
    let Some(line) = line else {
        return false;
    };
    // 4. A call's column is its expression's: only a conversion `(*Block)(pb)` is bare there.
    if is_calls {
        return unit_at(line, column) == Some(LPAREN) && conversion_head(slice_from(line, column), name);
    }
    // 5. The name is at the column: the unit before it, past the blanks, is not a `.`, or the
    //    three units before it are `...` (a spread or a rest).
    if starts_with_at(line, name, column) {
        let mut end = column;
        while end > 0.0 && is_ws(unit_at(line, end - 1.0)) {
            end -= 1.0;
        }
        return unit_at(line, end - 1.0) != Some(DOT) || (end >= 3.0 && slice(line, end - 3.0, end) == &[DOT, DOT, DOT][..]);
    }
    // 6. Otherwise the name is written somewhere in the code, outside strings. A line with no
    //    quote in it is its own code: nothing would be blanked, so nothing is copied.
    if !line.iter().any(|&u| u == DQUOTE || u == BACKTICK) {
        return holds_bare_name(line, name);
    }
    holds_bare_name(&blank_strings(line), name)
}

// ---------------------------------------------------------------- debug steps

/// A frame's reader: little-endian numbers, texts as a `u32` count of units then the units.
struct Frame<'a> {
    data: &'a [u8],
    k: usize,
}

impl<'a> Frame<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let b = self.data.get(self.k..self.k + n).ok_or("a short frame")?;
        self.k += n;
        Ok(b)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let n = self.u32()? as usize;
        let b = self.take(2 * n)?;
        Ok(b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
    /// An optional line: a `u8` (1 = a line follows), then the text when it is 1.
    fn line(&mut self) -> Result<Option<Vec<u16>>, String> {
        Ok(if self.u8()? == 1 { Some(self.text()?) } else { None })
    }
}

/// Test support (`debugResolveLookup('bareCall' | 'barePhpCall' | 'goBareName', …)`): a frame of
/// `u32` count, then per query a `u8` flags byte, a name, optional lines and a column. For
/// `bareCall` the frame is flags, name, optional line, column: bit 0 is `is_calls` and bit 1 is
/// `js_family`. For `barePhpCall` the frame is the same with bit 0 `is_php` and bit 1
/// `is_calls`. For `goBareName` the frame is flags, name, optional call line, optional line,
/// column: bit 0 is `is_go` and bit 1 is `is_calls`. The answer is a JSON list of booleans.
/// `time:<step>` answers the milliseconds the port took to compute the answers (the answers built
/// and dropped), read after the frame.
pub fn debug_step(name: &str, data: &[u8], _arg: &str) -> Option<Result<String, String>> {
    let (timed, step) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    if step != "bareCall" && step != "barePhpCall" && step != "goBareName" {
        return None;
    }
    let run = || -> Result<String, String> {
        let mut r = Frame { data, k: 0 };
        let count = r.u32()?;
        // (flags, name, call line, line, column); a step without a call line has none.
        type Row = (u8, Vec<u16>, Option<Vec<u16>>, Option<Vec<u16>>, f64);
        let mut rows: Vec<Row> = Vec::new();
        for _ in 0..count {
            let flags = r.u8()?;
            let name = r.text()?;
            let row = if step == "goBareName" {
                let call_line = r.line()?;
                let line = r.line()?;
                (flags, name, call_line, line, r.f64()?)
            } else {
                let line = r.line()?;
                (flags, name, None, line, r.f64()?)
            };
            rows.push(row);
        }
        let t0 = std::time::Instant::now();
        let answers: Vec<bool> = match step {
            "bareCall" => rows.iter().map(|(f, n, _, l, c)| receiver_less_call((f & 1) != 0, n, (f & 2) != 0, l.as_deref(), *c)).collect(),
            "barePhpCall" => rows.iter().map(|(f, n, _, l, c)| bare_php_call((f & 1) != 0, (f & 2) != 0, n, l.as_deref(), *c)).collect(),
            _ => rows
                .iter()
                .map(|(f, n, cl, l, c)| go_bare_name((f & 1) != 0, (f & 2) != 0, n, cl.as_deref(), l.as_deref(), *c))
                .collect(),
        };
        if timed {
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            std::hint::black_box(answers);
            return Ok(format!("{ms}"));
        }
        let parts: Vec<&str> = answers.iter().map(|&b| if b { "true" } else { "false" }).collect();
        Ok(format!("[{}]", parts.join(",")))
    };
    Some(run())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn unit_at_is_javascripts_index() {
        assert_eq!(unit_at(&u("abc"), -0.0), Some(b'a' as u16));
        assert_eq!(unit_at(&u("abc"), 1.5), None);
        assert_eq!(unit_at(&u("abc"), -1.0), None);
        assert_eq!(unit_at(&u("abc"), 3.0), None);
        assert_eq!(unit_at(&u("abc"), f64::NAN), None);
        assert_eq!(unit_at(&u("abc"), f64::INFINITY), None);
    }

    #[test]
    fn undefined_tests_as_the_word() {
        assert!(!is_ws(None));
        assert!(is_word_char(None));
        assert!(is_receiver_tail(None));
        assert!(is_ws(Some(b' ' as u16)));
        assert!(is_ws(Some(b'\t' as u16)));
        assert!(!is_ws(Some(b'a' as u16)));
        assert!(is_word_char(Some(b'_' as u16)));
        assert!(!is_word_char(Some(b'$' as u16)));
        assert!(is_receiver_tail(Some(b']' as u16)));
        assert!(!is_receiver_tail(Some(b'+' as u16)));
    }

    #[test]
    fn to_integer_cuts_toward_zero() {
        assert_eq!(to_integer(f64::NAN), 0.0);
        assert_eq!(to_integer(1.9), 1.0);
        assert_eq!(to_integer(-1.9), -1.0);
        assert_eq!(to_integer(f64::INFINITY), f64::INFINITY);
    }

    #[test]
    fn starts_with_at_matches_javascript() {
        assert!(starts_with_at(&u("abc"), &u("b"), 1.5));
        assert!(starts_with_at(&u("abc"), &u("a"), f64::NAN));
        assert!(starts_with_at(&u("abc"), &u("a"), -5.0));
        assert!(starts_with_at(&u("abc"), &u(""), 99.0));
        assert!(!starts_with_at(&u("abc"), &u("c"), 99.0));
    }

    #[test]
    fn slice_matches_javascript() {
        assert_eq!(slice(&u("abc"), -0.5, 1.5), &u("a")[..]);
        assert!(slice(&u("abc"), f64::NAN, f64::NAN).is_empty());
        assert!(slice(&u("abc"), -1.0, -1.0).is_empty());
        assert_eq!(slice_from(&u("abc"), -2.0), &u("bc")[..]);
    }

    #[test]
    fn sticky_start_matches_last_index() {
        assert_eq!(sticky_start(-1.0, 1), Some(0));
        assert_eq!(sticky_start(f64::NAN, 2), Some(0));
        assert_eq!(sticky_start(1.9, 2), Some(1));
        assert_eq!(sticky_start(2.0, 2), Some(2));
        assert_eq!(sticky_start(5.0, 2), None);
        assert_eq!(sticky_start(f64::INFINITY, 2), None);
    }

    #[test]
    fn call_opener_table() {
        for s in ["(", " <", "?.(", " ?. ("] {
            assert!(call_opener(&u(s), 0), "{s}");
        }
        for s in ["?.x", "? .(", "?("] {
            assert!(!call_opener(&u(s), 0), "{s}");
        }
    }

    #[test]
    fn peeled_callee_tail_table() {
        for s in ["!", " )", " as F", " satisfies F", "  satisfies", " as"] {
            assert!(peeled_callee_tail(&u(s), 0), "{s}");
        }
        for s in [" as$", " asx", "as F"] {
            assert!(!peeled_callee_tail(&u(s), 0), "{s}");
        }
    }

    #[test]
    fn receiver_less_call_on_a_few_lines() {
        let foo = u("foo");
        assert!(receiver_less_call(true, &foo, true, Some(&u("foo(x)")), 0.0));
        assert!(!receiver_less_call(false, &foo, true, Some(&u("foo(x)")), 0.0));
        assert!(!receiver_less_call(true, &foo, true, Some(&u("a.foo(x)")), 2.0));
        assert!(receiver_less_call(true, &foo, true, Some(&u("return foo(x)")), 7.0));
        assert!(!receiver_less_call(true, &foo, true, None, 0.0));
    }

    #[test]
    fn bare_php_call_on_a_few_lines() {
        let foo = u("foo");
        assert!(bare_php_call(true, true, &foo, Some(&u("foo($x)")), 0.0));
        assert!(bare_php_call(true, true, &foo, Some(&u("\\foo($x)")), 0.0));
        assert!(!bare_php_call(true, true, &foo, Some(&u("$this->foo($x)")), 7.0));
        assert!(!bare_php_call(true, true, &foo, Some(&u("Foo::foo(1)")), 5.0));
        assert!(!bare_php_call(true, true, &u(""), Some(&u("(1)")), 0.0));
        assert!(!bare_php_call(false, true, &foo, Some(&u("foo($x)")), 0.0));
    }

    #[test]
    fn debug_step_answers_a_frame() {
        fn text(out: &mut Vec<u8>, s: &str) {
            let units: Vec<u16> = s.encode_utf16().collect();
            out.extend((units.len() as u32).to_le_bytes());
            for x in units {
                out.extend(x.to_le_bytes());
            }
        }
        let mut frame = Vec::new();
        frame.extend(2u32.to_le_bytes());
        frame.push(3);
        text(&mut frame, "foo");
        frame.push(1);
        text(&mut frame, "foo(x)");
        frame.extend(0f64.to_le_bytes());
        frame.push(0);
        text(&mut frame, "foo");
        frame.push(0);
        frame.extend(0f64.to_le_bytes());
        let out = debug_step("bareCall", &frame, "").unwrap().unwrap();
        assert_eq!(out, "[true,false]");
        assert!(debug_step("time:bareCall", &frame, "").unwrap().unwrap().parse::<f64>().is_ok());
        assert!(debug_step("noSuchStep", &frame, "").is_none());
    }

    #[test]
    fn blank_strings_matches_javascript() {
        // Written rows (a `·` is one space), each with JavaScript's answer.
        let cases: Vec<(String, String)> = vec![
            ("a \"b\" c".into(), format!("a{}c", " ".repeat(5))),
            ("a \"b\\\" c\" d".into(), format!("a{}d", " ".repeat(9))),
            ("a \"b\\".into(), "a \"b\\".into()),
            ("a \"b c".into(), "a \"b c".into()),
            ("a \"x\\\r\" \"y\"".into(), format!("a \"x\\\r{}y\"", " ".repeat(3))),
            ("`a` \"b".into(), format!("{}\"b", " ".repeat(4))),
            ("`a \"b\" c".into(), format!("`a{}c", " ".repeat(5))),
            ("\"a\\\u{2028}b\" \"c\"".into(), format!("\"a\\\u{2028}b{}c\"", " ".repeat(3))),
        ];
        for (input, want) in cases {
            assert_eq!(blank_strings(&u(&input)), u(&want), "input {input:?}");
        }
    }

    #[test]
    fn go_bare_name_on_a_few_lines() {
        let node = u("Node");
        let walk = u("Walk");
        // A type after a `.` is reached through a package: not bare.
        assert!(!go_bare_name(true, false, &node, Some(&u("parser.Node")), Some(&u("parser.Node")), 7.0));
        // A conversion's parenthesised type at the call's column is bare.
        let block = u("Block");
        assert!(go_bare_name(true, true, &block, Some(&u("(*Block)(pb)")), Some(&u("(*Block)(pb)")), 0.0));
        // A plain call is bare.
        assert!(go_bare_name(true, true, &walk, Some(&u("Walk(v, n)")), Some(&u("Walk(v, n)")), 0.0));
        // Not Go, not a plain name, no line.
        assert!(!go_bare_name(false, true, &walk, Some(&u("Walk(v, n)")), Some(&u("Walk(v, n)")), 0.0));
        assert!(!go_bare_name(true, false, &u("1x"), Some(&u("1x")), Some(&u("1x")), 0.0));
        assert!(!go_bare_name(true, false, &node, None, None, 0.0));
    }
}
