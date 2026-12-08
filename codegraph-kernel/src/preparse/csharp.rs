//! C#'s `preParse`: `blankCsharpPreprocessorDirectives` (languages/csharp.ts).

use crate::jstext::{index_of, is_boundary, is_line_terminator, starts_with_ascii, Occurrences};

/// The cheap test: the reference's own first test, `source.indexOf('#') ===
/// -1` returns the text as it is. Exact: `#` is ASCII, one byte in UTF-8 and
/// one unit in UTF-16, so the bytes hold one where the units do.
pub fn may_change(text: &str) -> bool {
    text.as_bytes().contains(&b'#')
}

/// The hook on a whole file's text: the units it writes, or `None` for the
/// text as it is (no `#`, or no directive to blank).
pub fn pre_parse(text: &str) -> Option<Vec<u16>> {
    if !may_change(text) {
        return None;
    }
    blank_csharp_preprocessor_directives(&super::units_of(text))
}

/// `blankCsharpPreprocessorDirectives(source)`:
/// `/^([ \t]*)#[ \t]*(if|elif|else|endif)\b[^\n]*/gm`, each match written back
/// as its indent and a space for every other unit. `None` when the text has no
/// `#` or no match (the text as it is).
///
/// With the `m` flag `^` holds at the start and after each of JavaScript's
/// line terminators (`\n`, `\r`, U+2028, U+2029). A match starts at a `#`
/// whose run of spaces and tabs before it begins at such a place: the indent
/// is greedy and gives nothing back (`#` is not in its class), and inside the
/// run no `^` holds. The keywords start differently but for `elif` and
/// `else`, which part at their third letter, so at most one is spelled at a
/// place and `\b` decides it (`#ifdef`, `#elseif` and `#endregion` are no
/// match). `[^\n]*` runs to the line feed, a `\r` or U+2028 included, and the
/// next match is looked for from there: a `#` it ran over is not tried. Every
/// unit it blanks lies between a `#` and a line feed, so a surrogate pair is
/// blanked whole or not at all.
pub fn blank_csharp_preprocessor_directives(u: &[u16]) -> Option<Vec<u16>> {
    let hashes = Occurrences::of(u, b"#");
    let n = u.len();
    let indent = |c: u16| c == b' ' as u16 || c == b'\t' as u16;
    let mut out: Option<Vec<u16>> = None;
    let mut from = 0;
    while let Some(h) = hashes.next(from) {
        from = h + 1;
        let mut p = h;
        while p > 0 && indent(u[p - 1]) {
            p -= 1;
        }
        if p > 0 && !is_line_terminator(u[p - 1]) {
            continue;
        }
        let mut k = h + 1;
        while k < n && indent(u[k]) {
            k += 1;
        }
        let keyword = [&b"if"[..], &b"elif"[..], &b"else"[..], &b"endif"[..]].into_iter().find(|w| starts_with_ascii(u, k, w));
        let Some(keyword) = keyword else { continue };
        if !is_boundary(u, k + keyword.len()) {
            continue;
        }
        let end = index_of(u, b"\n", k + keyword.len()).unwrap_or(n);
        let blanked = out.get_or_insert_with(|| u.to_vec());
        for x in &mut blanked[h..end] {
            *x = b' ' as u16;
        }
        from = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn blank(s: &str) -> String {
        match blank_csharp_preprocessor_directives(&u(s)) {
            Some(out) => String::from_utf16(&out).unwrap(),
            None => s.to_string(),
        }
    }

    #[test]
    fn csharp_conditional_directives_are_blanked_at_a_line_start() {
        let text = "#if DEBUG\nint a;\n  # endif x\n#ifdef\n#region R\nx #if\n\r#else\u{2028}#elif A\n#endregion";
        let want = format!("{}\nint a;\n{}\n#ifdef\n#region R\nx #if\n\r{}\n#endregion", " ".repeat(9), " ".repeat(11), " ".repeat(13));
        assert_eq!(blank(text), want);
        assert_eq!(blank_csharp_preprocessor_directives(&u("#region R\n#pragma x")), None);
        assert_eq!(blank_csharp_preprocessor_directives(&u("int a;")), None);
        assert_eq!(blank("\t#endif"), "\t      ");
    }

    /// Each place `^` holds (the start, after `\n`, `\r`, U+2028, U+2029) and
    /// each it does not (after U+0085, a no-break space or a BOM, which are
    /// spaces to `\s` but no line terminators and not in `[ \t]`); `\b` after
    /// the keyword at the end of the text, before `_`, a digit, `é`; a keyword
    /// split by a space; `[^\n]*` running over CR, U+2028, a pair and later `#`.
    #[test]
    fn anchors_classes_and_the_rest_of_the_line() {
        for (text, want) in [
            ("#if", "   "),
            ("\n#if", "\n   "),
            ("\r#if", "\r   "),
            ("\u{2028}#if", "\u{2028}   "),
            ("\u{2029}#if", "\u{2029}   "),
            ("\u{85}#if", "\u{85}#if"),
            ("\u{A0}#if", "\u{A0}#if"),
            ("\u{FEFF}#if X", "\u{FEFF}#if X"),
            (" \t #\t if", " \t      "),
            ("#if_X", "#if_X"),
            ("#if1", "#if1"),
            ("#ifé", "    "),
            ("#e lse", "#e lse"),
            ("#elif", "     "),
            ("#if(X)", "      "),
            ("", ""),
        ] {
            assert_eq!(blank(text), want, "{text:?}");
        }
        // `[^\n]*` runs over a CR, U+2028, a pair and a later `#` on the line.
        assert_eq!(blank("#endif // é 😀 #if\r\n#else"), format!("{}\n{}", " ".repeat(19), " ".repeat(5)));
        assert_eq!(blank("a\n  #if A\u{2028}#endif\nb"), format!("a\n  {}\nb", " ".repeat(12)));
        assert!(may_change("a#b"));
        assert!(!may_change("abc é"));
        assert!(pre_parse("class A { }").is_none());
        assert!(pre_parse("class A { string s = \"#\"; }").is_none());
    }
}
