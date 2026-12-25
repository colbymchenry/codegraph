//! COBOL's `preParse` (languages/cobol.ts): the free-format shift, then
//! `terminateSqlIncludes`, on every file.
//!
//! The grammar is fixed-format (sequence area in columns 1 to 6, indicator in
//! 7, code from 8). A file whose deciding line (a division header,
//! `PROGRAM-ID` or a level number) opens before column 8 is free-format:
//! its first line gets `CGWIDE ` in front (the scanner's wide mode) and every
//! other non-empty line seven spaces. Then a DB2 `EXEC SQL INCLUDE member
//! END-EXEC` line with no sentence period gets one. The shift makes the text
//! longer (7 units per non-empty line, the first line's always), and so does
//! a period appended at a line's end; rows never change. Nothing is read
//! from the text as written: the walker reads the text the hook wrote, as
//! the reference does.
//!
//! Every pattern has the `i` flag and no `u` flag: an ASCII letter matches
//! its two ASCII cases and nothing else, and no unit from U+0080 up matches
//! an ASCII letter or a class of them (checked in Node over all 65,536 units
//! for every letter, word and class here; with `u`, U+017F and U+212A
//! would). `\d` and `[0-9]` are ASCII; `\s` is JavaScript's. The hook calls
//! no `toLowerCase` or `toUpperCase`.

use super::{units_of, Seq};
use crate::jstext::{is_space, is_word};

const LF: u16 = b'\n' as u16;
const SPACE: u16 = b' ' as u16;
const DOT: u16 = b'.' as u16;

/// The deciding line's indent below which a file is free-format.
const FIXED_INDENT: usize = 7;
/// What the first line of a free-format file gets in front.
const WIDE: &[u8; 7] = b"CGWIDE ";

/// `ascii` stands at `i` of `s` in either ASCII case (the `i` flag without
/// `u`: see the module's comment). `ascii` is upper case and `-`.
fn has_ci<S: Seq + ?Sized>(s: &S, i: usize, ascii: &[u8]) -> bool {
    ascii.iter().enumerate().all(|(k, &b)| s.ascii_at(i + k).is_some_and(|c| c.to_ascii_uppercase() == b))
}

/// `\s+` from `i`, within the line that ends at `e` (the line's text holds no
/// line feed: the split took them): where the run ends, which is `i` when
/// there is none.
fn spaces_in_line<S: Seq + ?Sized>(s: &S, mut i: usize, e: usize) -> usize {
    while i < e {
        let n = s.space_len(i);
        if n == 0 {
            break;
        }
        i += n;
    }
    i
}

/// The marker on the line `[b, e)` of `s`,
/// `/^([ \t]*)(IDENTIFICATION\s+DIVISION|ID\s+DIVISION|PROGRAM-ID\b|\d{2}[ \t]+[A-Za-z])/i`:
/// the indent's length (`m[1].length`), or `None`. On units or on the bytes:
/// it anchors on ASCII and reads only ASCII and `\s` ([`Seq`]), and an indent
/// is ASCII, so its length is the same in both.
///
/// `[ \t]*` is greedy and gives nothing back: every alternative starts with a
/// letter or a digit. Each `\s+` is greedy and gives nothing back (a letter
/// follows). `\d{2}[ \t]+[A-Za-z]`: two digits, a run of spaces and tabs (a
/// shorter run leaves a space or tab where the letter must be), a letter.
/// `PROGRAM-ID\b`: the next unit is no `\w`, or the line ends. A test, so
/// the alternatives' order decides nothing (`ID\s+` after a failed
/// `IDENTIFICATION` is no match either). The reference splits on `/\r?\n/`,
/// this on line feeds: the lines are the same lines but for a final `\r`,
/// which no match reaches (only a `\s+` could take it, and a word must
/// follow) and which `\b` reads as no word, as it reads the line's end.
fn marker_indent<S: Seq + ?Sized>(s: &S, b: usize, e: usize) -> Option<usize> {
    let mut k = b;
    while k < e && matches!(s.ascii_at(k), Some(b' ' | b'\t')) {
        k += 1;
    }
    let indent = k - b;
    let division = |w: usize| {
        let p = spaces_in_line(s, k + w, e);
        p > k + w && p < e && has_ci(s, p, b"DIVISION")
    };
    let digit = |i: usize| i < e && s.ascii_at(i).is_some_and(|c| c.is_ascii_digit());
    let matched = (has_ci(s, k, b"IDENTIFICATION") && division(14))
        || (has_ci(s, k, b"ID") && division(2))
        || (has_ci(s, k, b"PROGRAM-ID") && !(k + 10 < e && s.ascii_at(k + 10).is_some_and(|c| is_word(u16::from(c)))))
        || (digit(k) && digit(k + 1) && {
            let mut t = k + 2;
            while t < e && matches!(s.ascii_at(t), Some(b' ' | b'\t')) {
                t += 1;
            }
            t > k + 2 && t < e && s.ascii_at(t).is_some_and(|c| c.is_ascii_alphabetic())
        });
    // A word read past the line's end would be the next line's: every
    // literal above is checked to end before `e`.
    matched.then_some(indent)
}

/// The free-format test: the first line (by `/\r?\n/`) the marker matches,
/// as `(its index, its indent)`, or `None` when no line does. The file is
/// free-format when that indent is under 7. `len` is the text's length in
/// `s`'s positions.
pub fn deciding_line<S: Seq + ?Sized>(s: &S, len: usize) -> Option<(usize, usize)> {
    let mut b = 0;
    let mut index = 0;
    loop {
        let e = s.find_ascii(b'\n', b).unwrap_or(len);
        if let Some(indent) = marker_indent(s, b, e.min(len)) {
            return Some((index, indent));
        }
        if e >= len {
            return None;
        }
        b = e + 1;
        index += 1;
    }
}

/// `END-EXEC` in either case anywhere in `s` (`/END-EXEC/i.test`), on units
/// or bytes alike.
fn has_end_exec<S: Seq + ?Sized>(s: &S, from: usize, e: usize) -> bool {
    let mut p = from;
    while let Some(k) = s.find_either(b'E', b'e', p) {
        if k + 8 > e {
            return false;
        }
        if has_ci(s, k, b"END-EXEC") {
            return true;
        }
        p = k + 1;
    }
    false
}

/// The cheap test: the file is free-format (the reference's own test, on the
/// bytes, exact: [`deciding_line`]), or it holds `END-EXEC` in either case,
/// which every line `terminateSqlIncludes` changes holds. Exact for the
/// shift, wider for the period (a line can hold `END-EXEC` and no include).
pub fn may_change(text: &str) -> bool {
    let b = text.as_bytes();
    deciding_line(b, b.len()).is_some_and(|(_, indent)| indent < FIXED_INDENT) || has_end_exec(b, 0, b.len())
}

/// The hook on a whole file's text: the units it writes, or `None` for the
/// text as it is (a fixed-format file with no include to terminate).
pub fn pre_parse(text: &str) -> Option<Vec<u16>> {
    let b = text.as_bytes();
    let free = deciding_line(b, b.len()).is_some_and(|(_, indent)| indent < FIXED_INDENT);
    if !free && !has_end_exec(b, 0, b.len()) {
        return None;
    }
    let u = units_of(text);
    if !free {
        return terminate_sql_includes(&u);
    }
    let shifted = free_format_shift(&u);
    Some(terminate_sql_includes(&shifted).unwrap_or(shifted))
}

/// The free-format shift: `source.split('\n').map((l, i) => i === 0 ?
/// 'CGWIDE ' + l : l.length > 0 ? '       ' + l : l).join('\n')`. A line is
/// split on the line feed alone, so a line that is only a `\r` is no empty
/// line and is shifted.
pub fn free_format_shift(u: &[u16]) -> Vec<u16> {
    let lines = 1 + u.iter().filter(|&&c| c == LF).count();
    let mut out = Vec::with_capacity(u.len() + 7 * lines);
    out.extend(WIDE.iter().map(|&b| u16::from(b)));
    let mut b = 0;
    loop {
        let e = u[b..].iter().position(|&c| c == LF).map_or(u.len(), |k| b + k);
        if b > 0 && e > b {
            out.extend(std::iter::repeat_n(SPACE, 7));
        }
        out.extend_from_slice(&u[b..e]);
        if e == u.len() {
            return out;
        }
        out.push(LF);
        b = e + 1;
    }
}

/// `terminateSqlIncludes(source)`: `None` for the text as it is.
///
/// Per line of `split('\n')` (a `\r` stays at the line's end): a line that
/// holds `END-EXEC` and no `END-EXEC\s*\.` (in either case, anywhere on the
/// line; `\s*` is greedy, and a space given back is no `.`) and matches
/// [`include_head`] gets a period: written over the space or tab after
/// `END-EXEC`, or added when the line ends there (`\r?$`, and `$` without `m`
/// is the end of the LINE's text), before the `\r` a CRLF file has at the
/// line's end. Lines never merge or split: the period added is the only unit
/// added.
pub fn terminate_sql_includes(u: &[u16]) -> Option<Vec<u16>> {
    let mut out: Option<Vec<u16>> = None;
    let mut b = 0;
    // What of `u` before `b` is already in `out` (when there is one).
    let mut copied = 0;
    loop {
        let e = u[b..].iter().position(|&c| c == LF).map_or(u.len(), |k| b + k);
        let line = &u[b..e];
        if has_end_exec(line, 0, line.len()) && !has_end_exec_period(line) {
            if let Some(head) = include_head(line) {
                let o = out.get_or_insert_with(|| Vec::with_capacity(u.len() + 16));
                o.extend_from_slice(&u[copied..b + head]);
                o.push(DOT);
                // Over the space or tab, or before the line's end.
                let over = head < line.len() && (line[head] == 0x20 || line[head] == 0x09);
                copied = b + head + usize::from(over);
            }
        }
        if e == u.len() {
            break;
        }
        b = e + 1;
    }
    let mut o = out?;
    o.extend_from_slice(&u[copied..]);
    Some(o)
}

/// `/END-EXEC\s*\./i.test(line)`.
fn has_end_exec_period(l: &[u16]) -> bool {
    let mut p = 0;
    while let Some(k) = l.find_either(b'E', b'e', p) {
        if has_ci(l, k, b"END-EXEC") {
            let mut q = k + 8;
            while q < l.len() && is_space(l[q]) {
                q += 1;
            }
            if l.get(q) == Some(&DOT) {
                return true;
            }
        }
        p = k + 1;
    }
    false
}

/// `[A-Za-z0-9$#@-]` (the `i` flag adds nothing: the class holds both cases).
#[inline]
fn is_member(u: u16) -> bool {
    u < 0x80 && (u8::try_from(u).is_ok_and(|c| c.is_ascii_alphanumeric()) || matches!(u, 0x24 | 0x23 | 0x40 | 0x2D))
}

/// `/^([ \t]*(?:[0-9]{6})?[ \t]+EXEC\s+SQL\s+INCLUDE\s+[A-Za-z0-9$#@-]+\s+END-EXEC)([ \t]|\r?$)/i.exec(line)`:
/// the length of `m[1]`, or `None`. `m[2]` is the unit after it when that is
/// a space or tab, and the line's end otherwise, with the `\r` before it.
///
/// The head's first part backtracks. `[ \t]*` takes the indent's whole run,
/// to `a`; the optional `[0-9]{6}` is tried first: six digits at `a`, then
/// `[ \t]+` (greedy, giving nothing back: `EXEC` follows) and the rest. That
/// failing, or with no six digits, `[ \t]+` must start at `a`, which is no
/// space or tab; so the indent gives one unit back, the digits cannot start
/// at a space, and `[ \t]+` takes that unit: the rest is tried at `a`, which
/// needs `a >= 1`. Giving back more ends at `a` again. The two ways need a
/// digit and an `E` at `a`, so at most one matches. In the rest every `\s+`
/// is greedy and gives nothing back (a word follows), and the member
/// `[A-Za-z0-9$#@-]+` too (a shorter one leaves a member unit where `\s+`
/// must start): one way, no choice.
pub fn include_head(l: &[u16]) -> Option<usize> {
    let n = l.len();
    let mut a = 0;
    while a < n && (l[a] == 0x20 || l[a] == 0x09) {
        a += 1;
    }
    if a + 6 <= n && l[a..a + 6].iter().all(|&c| (0x30..=0x39).contains(&c)) {
        let mut b = a + 6;
        while b < n && (l[b] == 0x20 || l[b] == 0x09) {
            b += 1;
        }
        if b > a + 6 {
            if let Some(h) = include_rest(l, b) {
                return Some(h);
            }
        }
    }
    if a >= 1 {
        return include_rest(l, a);
    }
    None
}

/// `EXEC\s+SQL\s+INCLUDE\s+[A-Za-z0-9$#@-]+\s+END-EXEC([ \t]|\r?$)` at `q`:
/// the end of the part before `([ \t]|\r?$)`.
fn include_rest(l: &[u16], q: usize) -> Option<usize> {
    let n = l.len();
    let word = |at: usize, w: &[u8]| -> Option<usize> { has_ci(l, at, w).then_some(at + w.len()) };
    let spaces = |at: usize| -> Option<usize> {
        let mut k = at;
        while k < n && is_space(l[k]) {
            k += 1;
        }
        (k > at).then_some(k)
    };
    let mut k = spaces(word(q, b"EXEC")?)?;
    k = spaces(word(k, b"SQL")?)?;
    k = spaces(word(k, b"INCLUDE")?)?;
    let m = k;
    while k < n && is_member(l[k]) {
        k += 1;
    }
    if k == m {
        return None;
    }
    let head = word(spaces(k)?, b"END-EXEC")?;
    let ends = head == n || (head + 1 == n && l[head] == 0x0D);
    (ends || l[head] == 0x20 || l[head] == 0x09).then_some(head)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn st(v: &[u16]) -> String {
        String::from_utf16(v).unwrap()
    }
    fn term(s: &str) -> String {
        terminate_sql_includes(&u(s)).map_or_else(|| s.to_string(), |v| st(&v))
    }
    fn hook(s: &str) -> String {
        pre_parse(s).map_or_else(|| s.to_string(), |v| st(&v))
    }
    fn decide(s: &str) -> Option<(usize, usize)> {
        let a = deciding_line(u(s).as_slice(), u(s).len());
        let b = deciding_line(s.as_bytes(), s.len());
        assert_eq!(a, b, "{s:?}: units and bytes");
        a
    }

    #[test]
    fn the_deciding_line() {
        for (text, want) in [
            ("IDENTIFICATION DIVISION.", Some((0, 0))),
            ("x\n   identification\tdivision", Some((1, 3))),
            ("       Id Division.", Some((0, 7))),
            ("ID\u{A0}DIVISION", Some((0, 0))),
            ("ID\u{2028}DIVISION", Some((0, 0))),
            ("ID\u{85}DIVISION", None),
            ("IDDIVISION", None),
            ("IDENTIFICATION\nDIVISION", None),
            ("IDENTIFICATION\r\nDIVISION", None),
            ("PROGRAM-ID.", Some((0, 0))),
            ("PROGRAM-ID", Some((0, 0))),
            ("program-id\r", Some((0, 0))),
            ("PROGRAM-IDX", None),
            ("PROGRAM-ID_", None),
            ("PROGRAM-IDé", Some((0, 0))),
            (" \t01 A", Some((0, 2))),
            ("01\tb", Some((0, 0))),
            ("01 1", None),
            ("011 A", None),
            ("1 A", None),
            ("01 ", None),
            ("01A", None),
            ("000100 IDENTIFICATION DIVISION.", None),
            ("\u{A0}ID DIVISION", None),
            ("ΙD DIVISION", None),
            ("\u{212A}", None),
            ("", None),
            ("\n\n        PROGRAM-ID. A.", Some((2, 8))),
        ] {
            assert_eq!(decide(text), want, "{text:?}");
        }
    }

    #[test]
    fn the_include_head() {
        for (line, want) in [
            (" EXEC SQL INCLUDE SQLCA END-EXEC", Some(32)),
            ("    exec sql include sqlca end-exec ", Some(35)),
            ("000100 EXEC SQL INCLUDE X END-EXEC\t", Some(34)),
            ("  000100\tEXEC SQL INCLUDE X END-EXEC", Some(36)),
            ("000100EXEC SQL INCLUDE X END-EXEC", None),
            ("00010 EXEC SQL INCLUDE X END-EXEC", None),
            ("EXEC SQL INCLUDE X END-EXEC", None),
            (" EXEC SQL INCLUDE X END-EXEC\r", Some(28)),
            (" EXEC SQL INCLUDE X END-EXEC\r\r", None),
            (" EXEC SQL INCLUDE X END-EXEC\rX", None),
            (" EXEC SQL INCLUDE X END-EXECX", None),
            (" EXEC SQL INCLUDE X END-EXEC.", None),
            (" EXEC\u{A0}SQL\u{2028}INCLUDE\u{FEFF}A-$#@9\rEND-EXEC", Some(33)),
            (" EXEC SQL INCLUDE END-EXEC", None),
            (" EXEC SQL INCLUDE END-EXEC END-EXEC", Some(35)),
            (" EXEC SQL INCLUDE X.Y END-EXEC", None),
            (" EXEC SQL  INCLUDE  X  END-EXEC", Some(31)),
            (" EXEC SQL INCLUDE é END-EXEC", None),
            ("", None),
        ] {
            assert_eq!(include_head(&u(line)), want, "{line:?}");
        }
    }

    #[test]
    fn includes_are_terminated() {
        assert_eq!(term(" EXEC SQL INCLUDE SQLCA END-EXEC\n EXEC SQL INCLUDE B END-EXEC  X\r\n"), " EXEC SQL INCLUDE SQLCA END-EXEC.\n EXEC SQL INCLUDE B END-EXEC. X\r\n");
        // A period anywhere after an END-EXEC on the line: left.
        assert_eq!(term(" EXEC SQL INCLUDE A END-EXEC  END-EXEC \u{A0}."), " EXEC SQL INCLUDE A END-EXEC  END-EXEC \u{A0}.");
        assert_eq!(term(" EXEC SQL INCLUDE A END-EXEC\r\n EXEC SQL INCLUDE B END-EXEC \r\nc"), " EXEC SQL INCLUDE A END-EXEC.\r\n EXEC SQL INCLUDE B END-EXEC.\r\nc");
        assert_eq!(term(" EXEC SQL INCLUDE A END-EXEC\r"), " EXEC SQL INCLUDE A END-EXEC.\r");
        assert_eq!(terminate_sql_includes(&u(" EXEC SQL INCLUDE A END-EXEC\r\r\n")), None);
        assert_eq!(terminate_sql_includes(&u("")), None);
        assert_eq!(term("a\n EXEC SQL INCLUDE A END-EXEC"), "a\n EXEC SQL INCLUDE A END-EXEC.");
    }

    #[test]
    fn free_format_files_are_shifted() {
        assert_eq!(hook("IDENTIFICATION DIVISION.\n\nPROGRAM-ID. A.\r\n\r\n"), "CGWIDE IDENTIFICATION DIVISION.\n\n       PROGRAM-ID. A.\r\n       \r\n");
        assert_eq!(hook("\nID DIVISION.\n EXEC SQL INCLUDE A END-EXEC"), "CGWIDE \n       ID DIVISION.\n        EXEC SQL INCLUDE A END-EXEC.");
        // Fixed-format: only the includes.
        assert_eq!(hook("       ID DIVISION.\n EXEC SQL INCLUDE A END-EXEC"), "       ID DIVISION.\n EXEC SQL INCLUDE A END-EXEC.");
        assert!(pre_parse("       ID DIVISION.\n").is_none());
        assert!(pre_parse("").is_none());
        assert!(!may_change("       ID DIVISION.\n"));
        assert!(may_change("x end-exec"));
        assert!(may_change("01 A"));
        assert_eq!(free_format_shift(&u("")), u("CGWIDE "));
    }

    /// `/END-EXEC/i` on units and bytes alike: either case, no letter outside ASCII, at the end.
    #[test]
    fn end_exec_in_either_case() {
        for (text, want) in [
            ("END-EXEC", true),
            ("x end-Exec", true),
            ("END-EXE", false),
            ("END EXEC", false),
            ("\u{FF25}ND-EXEC", false),
            ("END-\u{212A}XEC", false),
            ("eeEND-EXEC", true),
            ("", false),
        ] {
            assert_eq!(has_end_exec(text.as_bytes(), 0, text.len()), want, "{text:?} bytes");
            let v = u(text);
            assert_eq!(has_end_exec(v.as_slice(), 0, v.len()), want, "{text:?} units");
        }
    }
}
