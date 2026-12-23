//! VB.NET's `preParse` (languages/vbnet.ts): `ensureTrailingNewline`.
//!
//! The grammar has no end-of-file token, so a file must end in a line feed:
//! `source.endsWith('\n') ? source : source + '\n'`. The one hook that makes
//! the text longer (one unit, one byte, one more row: the file node's
//! `endLine` counts it). Nothing is read from the text as written: the walker
//! reads the text the hook wrote, as the reference does.

/// The cheap test, and the hook's own: the text does not end in a line feed
/// (exact: `\n` is one byte and one unit). The empty text does not either:
/// it becomes a line feed.
pub fn may_change(text: &str) -> bool {
    !text.ends_with('\n')
}

/// `ensureTrailingNewline(source)`: the text with a line feed appended, or
/// `None` for the text as it is. On the string, not on units: the hook
/// appends an ASCII unit and reads nothing else, so there is nothing to
/// convert, and nothing it writes can be half of a pair.
pub fn ensure_trailing_newline(text: &str) -> Option<String> {
    may_change(text).then(|| {
        let mut s = String::with_capacity(text.len() + 1);
        s.push_str(text);
        s.push('\n');
        s
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_final_line_feed_is_appended_where_there_is_none() {
        assert_eq!(ensure_trailing_newline("").as_deref(), Some("\n"));
        assert_eq!(ensure_trailing_newline("a").as_deref(), Some("a\n"));
        assert_eq!(ensure_trailing_newline("a\r").as_deref(), Some("a\r\n"));
        assert_eq!(ensure_trailing_newline("a\r\n"), None);
        assert_eq!(ensure_trailing_newline("a\n"), None);
        assert_eq!(ensure_trailing_newline("\n"), None);
        assert_eq!(ensure_trailing_newline("a\u{2028}").as_deref(), Some("a\u{2028}\n"));
        assert_eq!(ensure_trailing_newline("😀").as_deref(), Some("😀\n"));
        assert!(may_change(""));
    }
}
