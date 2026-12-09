//! `blankStringContents` (src/resolution/strip-comments.ts) without its
//! `regexLiterals` argument, which none of the ported callers passes, and
//! `stripCommentsForRegex(text, 'javascript')`, which is the comment stripper
//! the CommonJS pass already ports (`commonjs::strip_c_style`). The rest of
//! strip-comments.ts is ported with the shared leaves.

use crate::jstext::{is_space, is_word};

const SPACE: u16 = b' ' as u16;

/// The keywords after which a `/` opens a regex literal (`REGEX_START_BEFORE`).
const REGEX_KEYWORDS: [&str; 14] =
    ["return", "throw", "case", "yield", "await", "else", "do", "typeof", "void", "delete", "new", "in", "of", "instanceof"];

/// `REGEX_START_BEFORE.test(window)`:
/// `/(?:^|[=(:,)!&|?;{}\[\]+*%~^<>-]|\b(?:return|throw|…|instanceof))\s*$/`.
/// Whatever the alternative, only white space may follow it to the end, and
/// none of them holds white space: so it ends where the window's trailing
/// white space begins (`^` when the window is all white space).
pub fn regex_start_before(window: &[u16]) -> bool {
    let end = window.iter().rposition(|&u| !is_space(u)).map_or(0, |k| k + 1);
    let r = &window[..end];
    let Some(&last) = r.last() else { return true };
    if last < 0x80 && b"=(:,)!&|?;{}[]+*%~^<>-".contains(&(last as u8)) {
        return true;
    }
    REGEX_KEYWORDS.iter().any(|k| {
        let k: Vec<u16> = k.bytes().map(u16::from).collect();
        r.ends_with(&k) && (r.len() == k.len() || !is_word(r[r.len() - k.len() - 1]))
    })
}

/// `blankStringContents(text)`: string contents blanked to spaces, quotes and
/// offsets kept, a template's own newlines kept, a regex literal skipped.
pub fn blank_string_contents(text: &[u16]) -> Vec<u16> {
    let mut out = text.to_vec();
    let blank = |out: &mut Vec<u16>, start: usize, end: usize| {
        if end > start {
            out[start..end].fill(SPACE);
        }
    };
    let n = text.len();
    let at = |i: usize, c: u8| i < n && text[i] == c as u16;
    let mut i = 0;
    while i < n {
        let c = text[i];
        if c == b'/' as u16 && regex_start_before(&text[i.saturating_sub(32)..i]) {
            let mut end = i + 1;
            let mut in_class = false;
            while end < n && text[end] != b'\n' as u16 {
                if text[end] == b'\\' as u16 {
                    end += 2;
                    continue;
                }
                if text[end] == b'[' as u16 {
                    in_class = true;
                }
                if text[end] == b']' as u16 {
                    in_class = false;
                }
                if text[end] == b'/' as u16 && !in_class {
                    break;
                }
                end += 1;
            }
            if at(end, b'/') {
                i = end + 1;
                continue;
            }
        }
        if c == b'"' as u16 || c == b'\'' as u16 || c == b'`' as u16 {
            let quote = c;
            i += 1;
            let mut run = i;
            while i < n && text[i] != quote {
                if text[i] == b'\\' as u16 && i + 1 < n {
                    i += 2;
                    continue;
                }
                if quote != b'`' as u16 && text[i] == b'\n' as u16 {
                    break;
                }
                if text[i] == b'\n' as u16 {
                    blank(&mut out, run, i);
                    run = i + 1;
                }
                i += 1;
            }
            blank(&mut out, run, i.min(n));
            if i < n && text[i] == quote {
                i += 1;
            }
            continue;
        }
        i += 1;
    }
    out
}

/// `stripCommentsForRegex(text, 'javascript')`.
pub fn strip_comments_javascript(text: &[u16]) -> Vec<u16> {
    crate::commonjs::strip_c_style(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::js::units;

    fn b(s: &str) -> String {
        String::from_utf16(&blank_string_contents(&units(s))).unwrap()
    }

    #[test]
    fn blanks_strings_and_skips_regexes() {
        assert_eq!(b("a = 'class' + \"x\\\"y\""), "a = '     ' + \"    \"");
        assert_eq!(b("`a\nclass`"), "` \n     `");
        assert_eq!(b("x = /'class'/; y = 'z'"), "x = /'class'/; y = ' '");
        assert_eq!(b("a / 'b' / c"), "a / ' ' / c");
        assert_eq!(b("'open\nclass'"), "'    \nclass'");
        assert_eq!(b("return /\"/.test(s)"), "return /\"/.test(s)");
        assert_eq!(b("'\\"), "' ");
        assert!(regex_start_before(&units("  ")));
        assert!(regex_start_before(&units("x = ")));
        assert!(regex_start_before(&units("typeof ")));
        assert!(!regex_start_before(&units("xreturn ")));
        assert!(regex_start_before(&units("$return")));
        assert!(!regex_start_before(&units("a ")));
    }
}
