//! Positions in a text the kernel holds as UTF-8 but the reference counts in
//! UTF-16 code units: a (row, column) or a unit offset found as a byte, and a
//! byte as a unit offset, by binary search over the text's characters of more
//! than one byte.
//!
//! Its use is the text as written beside the text a pre-parse hook wrote
//! (`crate::preparse`): the walker parses the second and reads a few texts
//! from the first, at the same place in UTF-16 units. Every hook the kernel
//! applies keeps a text's length in units (a blank replaces each unit with a
//! space), but not always its length in bytes (a space outside ASCII blanked
//! to `' '`) nor its rows (a line feed blanked to `' '`), so a place is carried
//! from one text to the other by its unit offset, or by a row and a column
//! where the hook keeps the rows.
//!
//! Walking a row from its start for each lookup was quadratic on a one-line
//! file (16,000 routines on one 1.2 MB line: 33 s, Pascal's signatures).

/// One character of more than one byte in the text.
#[derive(Clone, Copy)]
struct Wide {
    /// Where it starts, in bytes and in UTF-16 units.
    byte: usize,
    unit: usize,
    len8: usize,
    len16: usize,
    /// The bytes spent up to and including it beyond the units counted.
    spare: usize,
}

/// A text, indexed once so a (row, UTF-16 column) or a UTF-16 offset is found
/// in it as a byte, and a byte as a UTF-16 offset, by binary searches.
pub struct WrittenIndex {
    starts: Vec<usize>,
    /// Empty for a text that is all ASCII.
    wide: Vec<Wide>,
}

impl WrittenIndex {
    pub fn new(w: &str) -> Self {
        let mut starts = vec![0usize];
        for (i, b) in w.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i + 1);
            }
        }
        let mut wide = Vec::new();
        if !w.is_ascii() {
            let mut spare = 0usize;
            for (byte, c) in w.char_indices() {
                if c.len_utf8() > 1 {
                    let unit = byte - spare;
                    spare += c.len_utf8() - c.len_utf16();
                    wide.push(Wide { byte, unit, len8: c.len_utf8(), len16: c.len_utf16(), spare });
                }
            }
        }
        WrittenIndex { starts, wide }
    }

    /// The byte at (row, UTF-16 column): the first character boundary at or
    /// past that many units from the row's start (past the end of the text,
    /// its end), as counting the characters from the row's start finds it.
    pub fn byte_at(&self, w: &str, (row, col): (usize, u32)) -> Option<usize> {
        let row_byte = *self.starts.get(row)?;
        Some(self.byte_of_unit(w, self.unit_of_byte(row_byte) + col as usize))
    }

    /// The UTF-16 offset of `byte`, a character boundary of the text.
    pub fn unit_of_byte(&self, byte: usize) -> usize {
        let spare = match self.wide.partition_point(|e| e.byte < byte) {
            0 => 0,
            n => self.wide[n - 1].spare,
        };
        byte - spare
    }

    /// The byte at UTF-16 offset `unit`: the first character boundary at or
    /// past it (inside a surrogate pair, the boundary after the pair; past the
    /// end of the text, its end).
    pub fn byte_of_unit(&self, w: &str, target: usize) -> usize {
        let pos = match self.wide.partition_point(|e| e.unit < target) {
            0 => target,
            n => {
                let e = self.wide[n - 1];
                let (end16, end8) = (e.unit + e.len16, e.byte + e.len8);
                // Inside a surrogate pair, the count steps past it.
                if end16 >= target { end8 } else { end8 + (target - end16) }
            }
        };
        pos.min(w.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `WrittenIndex::byte_at` finds what counting characters from the row's
    /// start finds, for every (row, column) of a text with one-, two-, three-
    /// and four-byte characters (a column inside a surrogate pair included),
    /// CRLF and CR, and columns past a row's end and the text's.
    #[test]
    fn written_index_matches_a_count_from_the_row_start() {
        let w = "a é😀b\r\nΣΑΣ x\rq\n\n😀😀 [ref] é\nend";
        let naive = |row: usize, col: u32| -> Option<usize> {
            let starts: Vec<usize> =
                std::iter::once(0).chain(w.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1)).collect();
            let mut pos = *starts.get(row)?;
            let mut units = 0u32;
            for c in w[pos..].chars() {
                if units >= col {
                    break;
                }
                units += c.len_utf16() as u32;
                pos += c.len_utf8();
            }
            Some(pos)
        };
        let index = WrittenIndex::new(w);
        for row in 0..7 {
            for col in 0..60 {
                assert_eq!(index.byte_at(w, (row, col)), naive(row, col), "row {row} col {col}");
            }
        }
        let ascii = "ab\ncd";
        let index = WrittenIndex::new(ascii);
        assert_eq!(index.byte_at(ascii, (1, 1)), Some(4));
        assert_eq!(index.byte_at(ascii, (1, 9)), Some(5));
        assert_eq!(index.byte_at(ascii, (2, 0)), None);
    }

    /// A byte and its UTF-16 offset are found from each other, at every
    /// character boundary of a text with characters of one to four bytes; an
    /// offset inside a surrogate pair gives the boundary after the pair.
    #[test]
    fn units_and_bytes_are_found_from_each_other() {
        for w in ["", "plain ascii\n", "a é😀b\r\nΣΑΣ x\u{2028}q\n\n😀😀 [ref] é\nend", "😀", "\u{FEFF}x\u{A0}y"] {
            let index = WrittenIndex::new(w);
            let mut unit = 0usize;
            for (byte, c) in w.char_indices().chain(std::iter::once((w.len(), ' '))) {
                assert_eq!(index.unit_of_byte(byte), unit, "{w:?} byte {byte}");
                assert_eq!(index.byte_of_unit(w, unit), byte, "{w:?} unit {unit}");
                if byte < w.len() && c.len_utf16() == 2 {
                    assert_eq!(index.byte_of_unit(w, unit + 1), byte + 4, "{w:?} inside the pair at {unit}");
                }
                unit += c.len_utf16();
            }
            assert_eq!(index.byte_of_unit(w, unit + 5), w.len(), "{w:?} past the end");
        }
    }
}
