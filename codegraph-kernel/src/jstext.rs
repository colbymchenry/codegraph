//! A text as JavaScript sees it: UTF-16 code units, the unit of every offset,
//! column and length the reference computes, with JavaScript's character
//! classes (`\s`, `\w`, `\b`, `.`, the line terminators of `^` under `m`),
//! `split('\n')`, `trim()` and `indexOf`, and the line of an offset read from
//! a table built once per text. Shared by the document layer (`doc/`, where it
//! is `doc::text`) and the pre-parse hooks (`preparse/`).
//!
//! The reference's patterns are written without the `u` flag, so they match
//! code units, not characters: `.` and `[^…]` take half of a surrogate pair,
//! `\s` is JavaScript's whitespace (U+FEFF in, U+0085 out), `\w` and `\b` are
//! ASCII. Every scan here takes its units from [`Text`] and never a Rust
//! `char`, so the two read the same positions.

/// A text as UTF-16 code units, with the offsets of its line feeds.
pub struct Text {
    units: Vec<u16>,
    /// The offset of every `\n`, in order.
    newlines: Vec<u32>,
}

impl Text {
    pub fn new(s: &str) -> Text {
        let units: Vec<u16> = if s.is_ascii() { s.bytes().map(u16::from).collect() } else { s.encode_utf16().collect() };
        Text::from_units(units)
    }

    pub fn from_units(units: Vec<u16>) -> Text {
        let mut newlines = Vec::new();
        for (i, &u) in units.iter().enumerate() {
            if u == 10 {
                newlines.push(i as u32);
            }
        }
        Text { units, newlines }
    }

    #[inline]
    pub fn units(&self) -> &[u16] {
        &self.units
    }

    /// How many `\n` stand before `offset`: `(source.substring(0, offset).match(/\n/g) || []).length`.
    #[inline]
    pub fn newlines_before(&self, offset: usize) -> usize {
        self.newlines.partition_point(|&at| (at as usize) < offset)
    }

    /// How many `\n` stand in `[from, to)`.
    #[inline]
    pub fn newlines_between(&self, from: usize, to: usize) -> usize {
        if to <= from {
            return 0;
        }
        self.newlines_before(to) - self.newlines_before(from)
    }

    /// `split('\n').length`.
    #[inline]
    pub fn line_count(&self) -> usize {
        self.newlines.len() + 1
    }

    /// The `[start, end)` of each piece of `split('\n')`, in order.
    pub fn lines(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        let n = self.units.len();
        let mut start = 0usize;
        let mut next = 0usize;
        std::iter::from_fn(move || {
            if next > self.newlines.len() {
                return None;
            }
            let end = self.newlines.get(next).map_or(n, |&at| at as usize);
            let piece = (start, end);
            start = end + 1;
            next += 1;
            Some(piece)
        })
    }

    /// The text of `[from, to)` as a Rust string. Every range a scan cuts
    /// starts and ends beside an ASCII unit or at an end of the text, so it
    /// never splits a surrogate pair of the (valid) text it was made from.
    pub fn string(&self, from: usize, to: usize) -> String {
        String::from_utf16_lossy(&self.units[from..to])
    }
}

/// `units` holds `ascii` at `i`.
#[inline]
pub fn starts_with_ascii(units: &[u16], i: usize, ascii: &[u8]) -> bool {
    match units.get(i..i + ascii.len()) {
        Some(window) => window.iter().zip(ascii).all(|(&u, &b)| u == u16::from(b)),
        None => false,
    }
}

/// The first `i >= from` where `units` holds `ascii`: `indexOf(ascii, from)`.
pub fn index_of(units: &[u16], ascii: &[u8], from: usize) -> Option<usize> {
    if ascii.is_empty() {
        return Some(from.min(units.len()));
    }
    let first = u16::from(ascii[0]);
    let last_start = units.len().checked_sub(ascii.len())?;
    let mut i = from;
    while i <= last_start {
        i += units[i..=last_start].iter().position(|&u| u == first)?;
        if starts_with_ascii(units, i, ascii) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// The offsets where `units` holds `ascii`, in order, overlapping ones
/// included: what `indexOf(ascii, from)` answers from, by [`Occurrences::next`],
/// for a scan that asks again and again from places of its own.
pub struct Occurrences {
    at: Vec<u32>,
}

impl Occurrences {
    pub fn of(units: &[u16], ascii: &[u8]) -> Occurrences {
        let mut at = Vec::new();
        let mut from = 0;
        while let Some(i) = index_of(units, ascii, from) {
            at.push(i as u32);
            from = i + 1;
        }
        Occurrences { at }
    }

    /// `indexOf(ascii, from)`.
    #[inline]
    pub fn next(&self, from: usize) -> Option<usize> {
        let k = self.at.partition_point(|&i| (i as usize) < from);
        self.at.get(k).map(|&i| i as usize)
    }

    /// How many of the offsets stand before `at`.
    #[inline]
    pub fn count_before(&self, at: usize) -> usize {
        self.at.partition_point(|&i| (i as usize) < at)
    }

    /// `lastIndexOf(ascii, from)` for `from >= 0`: the last offset `<= from`.
    #[inline]
    pub fn last_at_or_before(&self, from: usize) -> Option<usize> {
        let k = self.at.partition_point(|&i| (i as usize) <= from);
        k.checked_sub(1).map(|k| self.at[k] as usize)
    }
}

/// JavaScript's `\s` on one code unit (every such character is in the BMP):
/// what `trim()` strips. `textutil::is_js_space`, for a unit.
#[inline]
pub fn is_space(u: u16) -> bool {
    matches!(
        u,
        0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF
    )
}

/// A line terminator of JavaScript (`\n`, `\r`, U+2028, U+2029): what `^` and
/// `$` hold beside under the `m` flag, and what `.` does not match.
#[inline]
pub fn is_line_terminator(u: u16) -> bool {
    matches!(u, 0x0A | 0x0D | 0x2028 | 0x2029)
}

/// JavaScript's `\w` without the `u` flag: `[A-Za-z0-9_]`.
#[inline]
pub fn is_word(u: u16) -> bool {
    matches!(u, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// `[A-Za-z]`.
#[inline]
pub fn is_ascii_letter(u: u16) -> bool {
    matches!(u, 0x41..=0x5A | 0x61..=0x7A)
}

/// JavaScript's `\b` at `i` of `units` (no `u` flag): a word unit on exactly
/// one side, where the ends of the text count as no word.
#[inline]
pub fn is_boundary(units: &[u16], i: usize) -> bool {
    let before = i > 0 && is_word(units[i - 1]);
    let after = units.get(i).is_some_and(|&u| is_word(u));
    before != after
}

/// JavaScript's `trim()` on units.
pub fn trim(units: &[u16]) -> &[u16] {
    let start = units.iter().position(|&u| !is_space(u)).unwrap_or(units.len());
    let end = units.iter().rposition(|&u| !is_space(u)).map_or(start, |k| k + 1);
    &units[start..end.max(start)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// `split('\n')` and the newline counts, on the texts a line split can
    /// trip on: empty, one newline, CRLF, a lone CR, U+2028 (no line break to
    /// `split('\n')`), a character outside the BMP on the last line.
    #[test]
    fn lines_are_split_on_line_feeds_only() {
        let cases: [(&str, &[&str]); 7] = [
            ("", &[""]),
            ("\n", &["", ""]),
            ("a\r\nb", &["a\r", "b"]),
            ("a\rb", &["a\rb"]),
            ("a\u{2028}b\nc", &["a\u{2028}b", "c"]),
            ("x\n\u{1F600}y", &["x", "\u{1F600}y"]),
            ("a\n\nb\n", &["a", "", "b", ""]),
        ];
        for (src, want) in cases {
            let t = Text::new(src);
            let got: Vec<String> = t.lines().map(|(a, b)| t.string(a, b)).collect();
            assert_eq!(got, want.iter().map(|s| s.to_string()).collect::<Vec<_>>(), "{src:?}");
            assert_eq!(t.line_count(), want.len(), "{src:?}");
        }
        // The last line of "x\n😀y" is three units long: its endColumn.
        let t = Text::new("x\n\u{1F600}y");
        let (a, b) = t.lines().last().unwrap();
        assert_eq!(b - a, 3);
        assert_eq!(t.newlines_before(0), 0);
        assert_eq!(t.newlines_before(1), 0);
        assert_eq!(t.newlines_before(2), 1);
        assert_eq!(t.newlines_between(0, t.units().len()), 1);
        assert_eq!(t.newlines_between(3, 1), 0);
    }

    /// `\s` is JavaScript's: U+FEFF and U+3000 are spaces, U+0085 and U+200B
    /// are not; `trim()` strips the same set.
    #[test]
    fn spaces_and_trim_are_javascripts() {
        for c in ['\t', '\n', '\u{B}', '\u{C}', '\r', ' ', '\u{A0}', '\u{1680}', '\u{2000}', '\u{200A}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{FEFF}'] {
            assert!(is_space(c as u16), "{:04X}", c as u32);
        }
        for c in ['\u{85}', '\u{180E}', '\u{200B}', 'a', '\u{0}', '\u{E}'] {
            assert!(!is_space(c as u16), "{:04X}", c as u32);
        }
        for cp in 0..=0xFFFFu32 {
            let Some(c) = char::from_u32(cp) else { continue };
            assert_eq!(is_space(cp as u16), crate::textutil::is_js_space(c), "{cp:04X}");
        }
        assert_eq!(trim(&units("\u{FEFF} a b\u{3000}")), units("a b").as_slice());
        assert_eq!(trim(&units("\u{85}a\u{85}")), units("\u{85}a\u{85}").as_slice());
        assert_eq!(trim(&units("   ")), &[] as &[u16]);
    }

    /// `\w` and `\b` are ASCII: `é` and `$` are no word characters.
    #[test]
    fn word_and_boundary_are_ascii() {
        assert!(is_word(b'a' as u16) && is_word(b'Z' as u16) && is_word(b'0' as u16) && is_word(b'_' as u16));
        assert!(!is_word(b'$' as u16) && !is_word(0xE9) && !is_word(b'-' as u16));
        let u = units("é$ab c");
        assert!(!is_boundary(&u, 0));
        assert!(!is_boundary(&u, 1));
        assert!(is_boundary(&u, 2));
        assert!(!is_boundary(&u, 3));
        assert!(is_boundary(&u, 4));
        assert!(is_boundary(&u, 5));
        assert!(is_boundary(&u, 6));
    }

    #[test]
    fn index_of_and_occurrences() {
        let u = units("a-->--->b");
        assert_eq!(index_of(&u, b"-->", 0), Some(1));
        assert_eq!(index_of(&u, b"-->", 2), Some(5));
        assert_eq!(index_of(&u, b"-->", 6), None);
        let occ = Occurrences::of(&u, b"-->");
        assert_eq!(occ.next(0), Some(1));
        assert_eq!(occ.next(2), Some(5));
        assert_eq!(occ.next(6), None);
        assert_eq!(occ.last_at_or_before(4), Some(1));
        assert_eq!(occ.last_at_or_before(0), None);
        assert_eq!(index_of(&u, b"", 3), Some(3));
        assert_eq!(index_of(&units("ab"), b"abc", 0), None);
    }
}
