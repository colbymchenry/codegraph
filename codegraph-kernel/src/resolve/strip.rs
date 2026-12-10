//! `src/resolution/strip-comments.ts`, the whole module: the per-language
//! comment strippers behind `stripCommentsForRegex(content, lang)`,
//! `blankStringContents(text, regexLiterals?)`, `templateLiteralTextAt(src)`,
//! `REGEX_START_BEFORE` and `REGEX_AFTER_KEYWORD`, statement for statement.
//! Every offset is a UTF-16 code unit, as the reference's are; a text may hold
//! a lone surrogate, `\r` without `\n`, U+2028, U+2029 or a NUL.
//!
//! Patterns (all written out by hand beside their JavaScript source; each runs
//! once per character or per `/`, where a general pattern engine would cost
//! more than the test itself):
//! - `REGEX_START_BEFORE` `/(?:^|[=(:,)!&|?;{}\[\]+*%~^<>-]|\b(?:return|…|instanceof))\s*$/`:
//!   [`regex_start_before`];
//! - `REGEX_AFTER_KEYWORD` `/(?:^|[^\w$])(?:return|…|instanceof)$/`: [`regex_after_keyword`];
//! - `/[\w$]/` on one unit in `slashOpensRegex`: [`is_word`] or `$`.
//!
//! What the reference does that a reader might not expect, kept as it is:
//! - The strippers blank comments (and Python's triple-quoted strings) only;
//!   a string's contents are kept, and a string only hides a comment opener.
//!   `BlankedText` keeps each `\n` of a blanked range and blanks a `\r`.
//! - A string ends at `\n`, never at `\r`, U+2028 or U+2029; an escape skips
//!   the unit after it whatever it is (a `\n` too), except as the last unit.
//! - C-style mode without single-quoted strings (Java, C#, Swift, C, C++): a
//!   `'` is code, so `'"'` opens a string at its `"`. A backtick opens a
//!   string in every C-style language, and its string runs over lines.
//! - Ruby: `=begin` counts only at a line's start (after spaces and tabs; a
//!   `\r` ends the line's start), `=beginx` and `=endx` count, and what follows
//!   `=end` on its line is blanked with the comment.
//! - Rust: block comments nest; a `'` opens a character literal up to the next
//!   `'` on the line, so a lifetime `'a` hides a comment opener up to the
//!   next `'` on its line. A Rust string runs over lines.
//! - Erlang: `$` takes the next unit (or an escape and the unit after it) as
//!   data; a string or quoted atom runs over lines.
//! - Go: a backtick string has no escapes and runs over lines.
//! - Python: an escape inside a triple-quoted string skips one unit, and an
//!   unterminated one is blanked to the end of the text.
//! - `stripCommentsForRegex` with a language outside its list returns the text.
//! - `blankStringContents`: a `/` opens a regex literal when the 32 units
//!   before it end (after white space) in `REGEX_START_BEFORE`'s punctuation
//!   or keyword, or are all white space (`^` is the window's start, not the
//!   line's); the literal must close on its line, but an escape skips a `\n`.
//!   A regex literal is left as it is, its offsets are reported in pairs (the
//!   opening and the closing `/`). An escape blanks both its units, an escaped
//!   `\n` too (the line count changes); a template keeps its own `\n`s (a
//!   `\r` is blanked); a quote that is not closed blanks to the end of its line
//!   (to the end of the text for a template).
//! - `templateLiteralTextAt`: a `/` opens a regex unless the last unit before
//!   it (past spaces, tabs, `\n`, `\r` only) is `)`, `]`, a quote or a backtick,
//!   or a word unit not ending a keyword within the 11 units up to it
//!   (`REGEX_AFTER_KEYWORD`'s `^` is that window's start). A string in code ends
//!   at `\n` or its quote; an escape skips a `\n`. A `}` with no open brace
//!   in an interpolation closes it.
//!
//! What costs more than the size of the text in the reference, kept equal in
//! output and made linear here (see docs/design/kernel-resolution.md):
//! - `BlankedText.blank` looks for the next `\n` past the end of each blanked
//!   range: a text of one line with many comments reads to its end for each.
//! - A `/` that may open a regex literal is read to the end of its line when it
//!   does not close: a line of `(/[` read from each `/` (blankStringContents and
//!   templateLiteralTextAt). Here the scan keeps its answers by (offset, class)
//!   once it has read past twice the text ([`SlashScan`]).

use crate::jstext::{is_space, is_word};

const SPACE: u16 = b' ' as u16;
const NL: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const DQ: u16 = b'"' as u16;
const SQ: u16 = b'\'' as u16;
const BT: u16 = b'`' as u16;

/// `src[i]` as the reference reads it: `None` past the end (`undefined`, `?? ''`).
#[inline]
fn at(src: &[u16], i: usize) -> Option<u16> {
    src.get(i).copied()
}

#[inline]
fn is(src: &[u16], i: usize, c: u16) -> bool {
    src.get(i) == Some(&c)
}

/// The keywords of both patterns, in their order.
const KEYWORDS: [&[u8]; 14] =
    [b"return", b"throw", b"case", b"yield", b"await", b"else", b"do", b"typeof", b"void", b"delete", b"new", b"in", b"of", b"instanceof"];

fn ends_with_ascii(r: &[u16], k: &[u8]) -> bool {
    r.len() >= k.len() && r[r.len() - k.len()..].iter().zip(k).all(|(&u, &b)| u == u16::from(b))
}

// ---------------------------------------------------------------------------
// REGEX_START_BEFORE, REGEX_AFTER_KEYWORD

/// `REGEX_START_BEFORE.test(window)`:
/// `/(?:^|[=(:,)!&|?;{}\[\]+*%~^<>-]|\b(?:return|throw|case|yield|await|else|do|typeof|void|delete|new|in|of|instanceof))\s*$/`.
/// Whatever the alternative, only white space may follow it to the end, and
/// none of them holds white space: so it ends where the window's trailing
/// white space begins (`^` when the window is all white space). `\b` before a
/// keyword (whose first unit is a word unit): the unit before is no `\w`.
pub fn regex_start_before(window: &[u16]) -> bool {
    let end = window.iter().rposition(|&u| !is_space(u)).map_or(0, |k| k + 1);
    let r = &window[..end];
    let Some(&last) = r.last() else { return true };
    if last < 0x80 && b"=(:,)!&|?;{}[]+*%~^<>-".contains(&(last as u8)) {
        return true;
    }
    KEYWORDS.iter().any(|k| ends_with_ascii(r, k) && (r.len() == k.len() || !is_word(r[r.len() - k.len() - 1])))
}

/// `REGEX_AFTER_KEYWORD.test(window)`:
/// `/(?:^|[^\w$])(?:return|throw|case|yield|await|else|do|typeof|void|delete|new|in|of|instanceof)$/`.
/// A keyword ends the window, and the unit before it is no `[\w$]` or there is none.
pub fn regex_after_keyword(window: &[u16]) -> bool {
    KEYWORDS.iter().any(|k| {
        ends_with_ascii(window, k) && (window.len() == k.len() || {
            let u = window[window.len() - k.len() - 1];
            !(is_word(u) || u == b'$' as u16)
        })
    })
}

// ---------------------------------------------------------------------------
// The regex literal's closing slash

/// Which loop reads a regex literal to its closing `/`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SlashRule {
    /// blankStringContents and templateLiteralTextAt: from `start + 1` while
    /// the unit is no `\n`; `\` skips the next unit (a `\n` too); `[` opens a
    /// class, `]` closes it, `/` outside one closes the literal.
    StripComments,
    /// jsx-code.ts `regexEnd`: a `\n` or `\r` ends the scan, an escaped one too.
    Jsx,
}

/// The `/` closing a regex literal opened at `start`, as the reference's loop
/// finds it, answered in time linear in the text over every start: once the
/// scans have read past twice the text, each (offset, in-class) state the
/// scan reaches keeps its answer, and a later scan stops at the first state
/// it meets with one. The answer of a state does not depend on where the scan
/// started (the loop is a function of its state alone).
pub(crate) struct SlashScan<'a> {
    text: &'a [u16],
    rule: SlashRule,
    /// Per state `2 * offset + in_class`: 0 unknown, 1 no close, `k + 2` the close at `k`.
    memo: Vec<u32>,
    path: Vec<u32>,
    /// States read without the memo; past `2n + 4096` the memo is made.
    unkept: usize,
}

impl<'a> SlashScan<'a> {
    pub(crate) fn new(text: &'a [u16], rule: SlashRule) -> SlashScan<'a> {
        SlashScan { text, rule, memo: Vec::new(), path: Vec::new(), unkept: 0 }
    }

    pub(crate) fn close(&mut self, start: usize) -> Option<usize> {
        let t = self.text;
        let n = t.len();
        let mut pos = start + 1;
        let mut class = false;
        self.path.clear();
        let found = loop {
            if pos >= n {
                break None;
            }
            let c = t[pos];
            if c == NL || (self.rule == SlashRule::Jsx && c == CR) {
                break None;
            }
            let state = 2 * pos + usize::from(class);
            if self.memo.is_empty() {
                self.unkept += 1;
                if self.unkept > 2 * n + 4096 {
                    self.memo = vec![0; 2 * n + 2];
                }
            }
            if !self.memo.is_empty() {
                match self.memo[state] {
                    0 => self.path.push(state as u32),
                    1 => break None,
                    k => break Some(k as usize - 2),
                }
            }
            if c == BACKSLASH {
                if self.rule == SlashRule::Jsx && matches!(at(t, pos + 1), Some(NL) | Some(CR)) {
                    break None;
                }
                pos += 2;
                continue;
            }
            if c == b'[' as u16 {
                class = true;
            } else if c == b']' as u16 {
                class = false;
            } else if c == SLASH && !class {
                break Some(pos);
            }
            pos += 1;
        };
        if !self.memo.is_empty() {
            let v = found.map_or(1, |k| k as u32 + 2);
            for &s in &self.path {
                self.memo[s as usize] = v;
            }
        }
        found
    }
}

// ---------------------------------------------------------------------------
// blankStringContents

/// `blankStringContents(text, regexLiterals)`: string contents blanked to
/// spaces, quotes and offsets kept, a template's own `\n`s kept, a regex
/// literal skipped (its opening and closing `/` pushed to `regex_literals`).
pub fn blank_string_contents(text: &[u16], mut regex_literals: Option<&mut Vec<usize>>) -> Vec<u16> {
    let mut out = text.to_vec();
    // `blank(start, end)`: spaces over [start, end) (the reference's slices
    // never hold a `\n` here: a run ends at each one).
    let blank = |out: &mut Vec<u16>, start: usize, end: usize| {
        if end > start {
            out[start..end].fill(SPACE);
        }
    };
    let n = text.len();
    let mut scan = SlashScan::new(text, SlashRule::StripComments);
    let mut i = 0;
    while i < n {
        let c = text[i];
        if c == SLASH && regex_start_before(&text[i.saturating_sub(32)..i]) {
            if let Some(end) = scan.close(i) {
                if let Some(r) = regex_literals.as_deref_mut() {
                    r.push(i);
                    r.push(end);
                }
                i = end + 1;
                continue;
            }
        }
        if c == DQ || c == SQ || c == BT {
            let quote = c;
            i += 1;
            let mut run = i;
            while i < n && text[i] != quote {
                if text[i] == BACKSLASH && i + 1 < n {
                    i += 2;
                    continue;
                }
                if quote != BT && text[i] == NL {
                    break;
                }
                if text[i] == NL {
                    blank(&mut out, run, i);
                    run = i + 1;
                }
                i += 1;
            }
            blank(&mut out, run, i);
            if i < n && text[i] == quote {
                i += 1;
            }
            continue;
        }
        i += 1;
    }
    out
}

// ---------------------------------------------------------------------------
// templateLiteralTextAt

/// `slashOpensRegex(src, at)`: whether the `/` at `at` opens a regex literal.
pub fn slash_opens_regex(src: &[u16], at_: usize) -> bool {
    let mut j = at_;
    while j > 0 && matches!(src[j - 1], 0x20 | 0x09 | NL | CR) {
        j -= 1;
    }
    if j == 0 {
        return true;
    }
    let j = j - 1;
    let before = src[j];
    if before == b')' as u16 || before == b']' as u16 || before == DQ || before == SQ || before == BT {
        return false;
    }
    if is_word(before) || before == b'$' as u16 {
        return regex_after_keyword(&src[j.saturating_sub(10)..j + 1]);
    }
    true
}

/// The answer of `templateLiteralTextAt(src)`: the template text spans,
/// `[start, end)` pairs in order.
#[derive(Clone, Debug, PartialEq)]
pub struct TemplateText {
    spans: Vec<usize>,
}

impl TemplateText {
    /// The closure's answer at `at` (any number, as the reference's `at`).
    pub fn at(&self, at_: f64) -> bool {
        let count = self.spans.len() / 2;
        let (mut lo, mut hi) = (0usize, count);
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if (self.spans[2 * mid + 1] as f64) <= at_ {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo < count && (self.spans[2 * lo] as f64) <= at_
    }
}

enum Open {
    Text(usize),
    Braces(i64),
}

/// `templateLiteralTextAt(src)`: where template-literal text lies, or `None`
/// (the reference's `null`) when a template or an interpolation never closes.
pub fn template_literal_text_at(src: &[u16]) -> Option<TemplateText> {
    let mut spans: Vec<usize> = Vec::new();
    let mut open: Vec<Open> = Vec::new();
    let n = src.len();
    let mut scan = SlashScan::new(src, SlashRule::StripComments);
    let mut i = 0usize;
    while i < n {
        let c = src[i];
        if let Some(Open::Text(text)) = open.last() {
            let text = *text;
            if c == BACKSLASH {
                i += 1;
            } else if c == BT {
                spans.push(text);
                spans.push(i);
                open.pop();
            } else if c == b'$' as u16 && is(src, i + 1, b'{' as u16) {
                spans.push(text);
                spans.push(i);
                open.push(Open::Braces(0));
                i += 1;
            }
            i += 1;
            continue;
        }
        let in_braces = !open.is_empty();
        if c == BT {
            open.push(Open::Text(i + 1));
        } else if c == DQ || c == SQ {
            i += 1;
            while i < n && src[i] != c && src[i] != NL {
                if src[i] == BACKSLASH {
                    i += 1;
                }
                i += 1;
            }
        } else if c == SLASH && is(src, i + 1, SLASH) {
            while i < n && src[i] != NL {
                i += 1;
            }
        } else if c == SLASH && is(src, i + 1, STAR) {
            i = match index_of_star_slash(src, i + 2) {
                Some(close) => close + 1,
                None => n,
            };
        } else if c == SLASH && slash_opens_regex(src, i) {
            if let Some(j) = scan.close(i) {
                i = j;
            }
        } else if in_braces && c == b'{' as u16 {
            if let Some(Open::Braces(b)) = open.last_mut() {
                *b += 1;
            }
        } else if in_braces && c == b'}' as u16 {
            // `top.braces-- === 0`: the count goes down either way.
            let closes = match open.last_mut() {
                Some(Open::Braces(b)) => {
                    let was = *b;
                    *b -= 1;
                    was == 0
                }
                _ => false,
            };
            if closes {
                open.pop();
                // A `${…}` is opened only inside a template's text.
                if let Some(Open::Text(t)) = open.last_mut() {
                    *t = i + 1;
                }
            }
        }
        i += 1;
    }
    if !open.is_empty() {
        return None;
    }
    Some(TemplateText { spans })
}

/// `src.indexOf('*/', from)`.
pub(crate) fn index_of_star_slash(src: &[u16], from: usize) -> Option<usize> {
    let mut k = from;
    while k + 1 < src.len() {
        if src[k] == STAR && src[k + 1] == SLASH {
            return Some(k);
        }
        k += 1;
    }
    None
}

// ---------------------------------------------------------------------------
// stripCommentsForRegex

/// The languages `stripCommentsForRegex` knows (`CommentLang`).
pub const COMMENT_LANGS: [&str; 13] = ["python", "javascript", "typescript", "php", "ruby", "java", "csharp", "swift", "go", "rust", "c", "cpp", "erlang"];

/// `stripCommentsForRegex(content, lang)`.
pub fn strip_comments_for_regex(content: &[u16], lang: &str) -> Vec<u16> {
    match lang {
        "python" => strip_python(content),
        "ruby" => strip_ruby(content),
        "rust" => strip_rust(content),
        "erlang" => strip_erlang(content),
        "php" => strip_php(content),
        "go" => strip_go(content),
        "javascript" | "typescript" | "java" | "csharp" | "swift" | "c" | "cpp" => {
            strip_c_style(content, lang == "javascript" || lang == "typescript")
        }
        _ => content.to_vec(),
    }
}

/// `stripCommentsForRegex(text, 'javascript')`.
pub fn strip_comments_javascript(text: &[u16]) -> Vec<u16> {
    strip_c_style(text, true)
}

/// `BlankedText`: the source with ranges blanked, each `\n` kept. The
/// strippers blank in order and never overlap (each range starts at or after
/// the last one's end), so blanking in place gives what the reference's
/// slices give.
struct BlankedText {
    out: Vec<u16>,
}

impl BlankedText {
    fn new(src: &[u16]) -> BlankedText {
        BlankedText { out: src.to_vec() }
    }
    fn blank(&mut self, start: usize, end: usize) {
        if end <= start {
            return;
        }
        for u in &mut self.out[start..end] {
            if *u != NL {
                *u = SPACE;
            }
        }
    }
    fn text(self) -> Vec<u16> {
        self.out
    }
}

/// A quoted string from just past its opening quote: the reference's
/// `while (i < n && src[i] !== quote) { escape; if (newline_ends && src[i] === '\n') break; i++ }`
/// then `if (i < n && src[i] === quote) i++`. Returns the new `i`.
#[inline]
fn skip_string(src: &[u16], mut i: usize, quote: u16, newline_ends: bool) -> usize {
    let n = src.len();
    while i < n && src[i] != quote {
        if src[i] == BACKSLASH && i + 1 < n {
            i += 2;
            continue;
        }
        if newline_ends && src[i] == NL {
            break;
        }
        i += 1;
    }
    if i < n && src[i] == quote {
        i += 1;
    }
    i
}

/// A line comment from `i`: to the next `\n` (not included) or the end.
#[inline]
fn line_end(src: &[u16], mut i: usize) -> usize {
    while i < src.len() && src[i] != NL {
        i += 1;
    }
    i
}

/// A block comment opened at `i` (`/*`): past its `*/`, or the end.
#[inline]
fn block_end(src: &[u16], mut i: usize) -> usize {
    let n = src.len();
    i += 2;
    while i < n && !(src[i] == STAR && is(src, i + 1, SLASH)) {
        i += 1;
    }
    if i < n {
        i += 2;
    }
    i
}

/// `stripPython`.
pub fn strip_python(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        let c2 = at(src, i + 1);
        let c3 = at(src, i + 2);
        if (c == DQ || c == SQ) && c2 == Some(c) && c3 == Some(c) {
            let quote = c;
            let start = i;
            i += 3;
            while i < n {
                if src[i] == BACKSLASH && i + 1 < n {
                    i += 2;
                    continue;
                }
                if src[i] == quote && is(src, i + 1, quote) && is(src, i + 2, quote) {
                    i += 3;
                    break;
                }
                i += 1;
            }
            out.blank(start, i);
            continue;
        }
        if c == DQ || c == SQ {
            i = skip_string(src, i + 1, c, true);
            continue;
        }
        if c == b'#' as u16 {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            continue;
        }
        i += 1;
    }
    out.text()
}

/// `stripRuby`.
pub fn strip_ruby(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    let mut at_line_start = true;
    let begin: Vec<u16> = "=begin".encode_utf16().collect();
    let end_mark: Vec<u16> = "=end".encode_utf16().collect();
    while i < n {
        let c = src[i];
        if at_line_start && c == b'=' as u16 && src[i..].starts_with(&begin) {
            let start = i;
            i += begin.len();
            while i < n {
                if src[i] == NL {
                    let mut j = i + 1;
                    while j < n && (src[j] == SPACE || src[j] == b'\t' as u16) {
                        j += 1;
                    }
                    if src[j.min(n)..].starts_with(&end_mark) {
                        i = j + end_mark.len();
                        while i < n && src[i] != NL {
                            i += 1;
                        }
                        break;
                    }
                }
                i += 1;
            }
            out.blank(start, i);
            at_line_start = i > 0 && is(src, i - 1, NL);
            continue;
        }
        if c == DQ || c == SQ {
            i = skip_string(src, i + 1, c, true);
            at_line_start = false;
            continue;
        }
        if c == b'#' as u16 {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            at_line_start = false;
            continue;
        }
        if c == NL {
            at_line_start = true;
            i += 1;
            continue;
        }
        if c == SPACE || c == b'\t' as u16 {
            i += 1;
            continue;
        }
        at_line_start = false;
        i += 1;
    }
    out.text()
}

/// `stripCStyle(src, allowSingleQuoteStrings)`.
pub fn strip_c_style(src: &[u16], allow_single_quote_strings: bool) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        let c2 = at(src, i + 1);
        if c == SLASH && c2 == Some(STAR) {
            let start = i;
            i = block_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == SLASH && c2 == Some(SLASH) {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == DQ || (allow_single_quote_strings && c == SQ) || c == BT {
            // A template literal can span lines; other strings end at a newline.
            i = skip_string(src, i + 1, c, c != BT);
            continue;
        }
        i += 1;
    }
    out.text()
}

/// `stripPhp`.
pub fn strip_php(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        let c2 = at(src, i + 1);
        if c == SLASH && c2 == Some(STAR) {
            let start = i;
            i = block_end(src, i);
            out.blank(start, i);
            continue;
        }
        if (c == SLASH && c2 == Some(SLASH)) || c == b'#' as u16 {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == DQ || c == SQ || c == BT {
            i = skip_string(src, i + 1, c, true);
            continue;
        }
        i += 1;
    }
    out.text()
}

/// `stripGo`.
pub fn strip_go(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        let c2 = at(src, i + 1);
        if c == SLASH && c2 == Some(STAR) {
            let start = i;
            i = block_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == SLASH && c2 == Some(SLASH) {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == BT {
            // A raw string: no escapes, over lines.
            i += 1;
            while i < n && src[i] != BT {
                i += 1;
            }
            if i < n {
                i += 1;
            }
            continue;
        }
        if c == DQ || c == SQ {
            i = skip_string(src, i + 1, c, true);
            continue;
        }
        i += 1;
    }
    out.text()
}

/// `stripRust`.
pub fn strip_rust(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        let c2 = at(src, i + 1);
        if c == SLASH && c2 == Some(STAR) {
            let start = i;
            i += 2;
            let mut depth = 1u64;
            while i < n && depth > 0 {
                if src[i] == SLASH && is(src, i + 1, STAR) {
                    depth += 1;
                    i += 2;
                } else if src[i] == STAR && is(src, i + 1, SLASH) {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            out.blank(start, i);
            continue;
        }
        if c == SLASH && c2 == Some(SLASH) {
            let start = i;
            i = line_end(src, i);
            out.blank(start, i);
            continue;
        }
        if c == DQ {
            // A Rust string runs over lines.
            i = skip_string(src, i + 1, DQ, false);
            continue;
        }
        if c == SQ {
            i = skip_string(src, i + 1, SQ, true);
            continue;
        }
        i += 1;
    }
    out.text()
}

/// `stripErlang`.
pub fn strip_erlang(src: &[u16]) -> Vec<u16> {
    let mut out = BlankedText::new(src);
    let n = src.len();
    let mut i = 0;
    while i < n {
        let c = src[i];
        if c == DQ || c == SQ {
            let quote = c;
            i += 1;
            while i < n && src[i] != quote {
                if src[i] == BACKSLASH && i + 1 < n {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            if i < n {
                i += 1;
            }
            continue;
        }
        if c == b'$' as u16 {
            i += 1;
            if i < n && src[i] == BACKSLASH {
                i += 1;
            }
            i += 1;
            continue;
        }
        if c == b'%' as u16 {
            let end = line_end(src, i);
            out.blank(i, end);
            i = end;
            continue;
        }
        i += 1;
    }
    out.text()
}

// ---------------------------------------------------------------------------
// Test support: the steps, and the JSON they cross in

/// A value of the steps' JSON input: what `JSON.stringify` writes of a
/// string (lone surrogates as `\u` escapes, kept as units here), a number, a
/// list, `null`, a boolean.
#[derive(Clone, Debug, PartialEq)]
pub enum In {
    Str(Vec<u16>),
    Num(f64),
    Arr(Vec<In>),
    Null,
    Bool(bool),
}

impl In {
    pub fn units(&self) -> Result<&[u16], String> {
        match self {
            In::Str(u) => Ok(u),
            _ => Err("not a string".into()),
        }
    }
    pub fn num(&self) -> Result<f64, String> {
        match self {
            In::Num(x) => Ok(*x),
            _ => Err("not a number".into()),
        }
    }
    pub fn arr(&self) -> Result<&[In], String> {
        match self {
            In::Arr(a) => Ok(a),
            _ => Err("not a list".into()),
        }
    }
}

/// Read the JSON the steps take (strings, numbers, lists, `null`, booleans).
pub fn parse_in(text: &str) -> Result<In, String> {
    let u: Vec<u16> = text.encode_utf16().collect();
    let mut k = 0;
    let v = parse_value(&u, &mut k)?;
    skip_ws(&u, &mut k);
    if k != u.len() {
        return Err("text after the value".into());
    }
    Ok(v)
}

fn skip_ws(u: &[u16], k: &mut usize) {
    while *k < u.len() && matches!(u[*k], 0x20 | 0x09 | 0x0A | 0x0D) {
        *k += 1;
    }
}

fn parse_value(u: &[u16], k: &mut usize) -> Result<In, String> {
    skip_ws(u, k);
    let lit = |k: &mut usize, w: &str, v: In| -> Result<In, String> {
        let w: Vec<u16> = w.encode_utf16().collect();
        if u[*k..].starts_with(&w) {
            *k += w.len();
            Ok(v)
        } else {
            Err("bad literal".into())
        }
    };
    match u.get(*k).copied() {
        Some(0x22) => {
            *k += 1;
            let mut s = Vec::new();
            loop {
                let c = *u.get(*k).ok_or("an open string")?;
                *k += 1;
                match c {
                    0x22 => break,
                    0x5C => {
                        let e = *u.get(*k).ok_or("an open escape")?;
                        *k += 1;
                        s.push(match e {
                            0x22 => 0x22,
                            0x5C => 0x5C,
                            0x2F => 0x2F,
                            0x62 => 0x08,
                            0x66 => 0x0C,
                            0x6E => 0x0A,
                            0x72 => 0x0D,
                            0x74 => 0x09,
                            0x75 => {
                                let hex = u.get(*k..*k + 4).ok_or("a short \\u")?;
                                *k += 4;
                                let h = String::from_utf16(hex).map_err(|_| "bad \\u")?;
                                u16::from_str_radix(&h, 16).map_err(|_| "bad \\u")?
                            }
                            _ => return Err("bad escape".into()),
                        });
                    }
                    _ => s.push(c),
                }
            }
            Ok(In::Str(s))
        }
        Some(0x5B) => {
            *k += 1;
            let mut items = Vec::new();
            skip_ws(u, k);
            if u.get(*k) == Some(&0x5D) {
                *k += 1;
                return Ok(In::Arr(items));
            }
            loop {
                items.push(parse_value(u, k)?);
                skip_ws(u, k);
                match u.get(*k).copied() {
                    Some(0x2C) => *k += 1,
                    Some(0x5D) => {
                        *k += 1;
                        break;
                    }
                    _ => return Err("bad list".into()),
                }
            }
            Ok(In::Arr(items))
        }
        Some(0x6E) => lit(k, "null", In::Null),
        Some(0x74) => lit(k, "true", In::Bool(true)),
        Some(0x66) => lit(k, "false", In::Bool(false)),
        Some(_) => {
            let start = *k;
            while *k < u.len() && matches!(u[*k], 0x2D | 0x2B | 0x2E | 0x30..=0x39 | 0x45 | 0x65) {
                *k += 1;
            }
            let s = String::from_utf16(&u[start..*k]).map_err(|_| "bad number")?;
            s.parse::<f64>().map(In::Num).map_err(|_| format!("bad number {s:?}"))
        }
        None => Err("no value".into()),
    }
}

/// `JSON.stringify(units)` of a string, as a Rust string: `"` and `\` escaped,
/// `\b \f \n \r \t` by name, every other unit below U+0020 and every lone
/// surrogate as `\u` and four lower-case hex digits, a surrogate pair and every
/// other unit as itself (so the result is well formed).
pub fn json_units(u: &[u16]) -> String {
    let mut out = String::with_capacity(u.len() + 2);
    out.push('"');
    for c in char::decode_utf16(u.iter().copied()) {
        match c {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

/// A list of integers as `JSON.stringify` writes it.
pub fn json_ints<T: std::fmt::Display>(items: impl IntoIterator<Item = T>) -> String {
    let mut s = String::from("[");
    for (k, x) in items.into_iter().enumerate() {
        if k > 0 {
            s.push(',');
        }
        s.push_str(&x.to_string());
    }
    s.push(']');
    s
}

/// The steps' forms: `name` with a well-formed `text` (the answer as JSON);
/// `json:name` with `text` a JSON list of inputs (each as `JSON.stringify`
/// writes it, so a lone surrogate crosses) and the answer a JSON list of
/// answers; `time:name` (below). `run` answers one input, `None` for a name
/// it does not know.
pub fn steps(name: &str, text: &str, arg: &str, run: impl Fn(&str, &In, &str) -> Option<Result<String, String>>) -> Option<Result<String, String>> {
    // `time:name`: `text` is one input as JSON; the answer is the milliseconds
    // the step took (writing its answer as JSON included, reading the input not).
    if let Some(name) = name.strip_prefix("time:") {
        let input = match parse_in(text) {
            Ok(v) => v,
            Err(e) => return Some(Err(e)),
        };
        let t0 = std::time::Instant::now();
        let out = run(name, &input, arg)?;
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        return Some(out.map(|s| {
            std::hint::black_box(s);
            format!("{ms}")
        }));
    }
    if let Some(name) = name.strip_prefix("json:") {
        let inputs = match parse_in(text) {
            Ok(In::Arr(items)) => items,
            Ok(_) => return Some(Err("json: wants a list".into())),
            Err(e) => return Some(Err(e)),
        };
        let mut out = String::from("[");
        for (k, input) in inputs.iter().enumerate() {
            if k > 0 {
                out.push(',');
            }
            match run(name, input, arg)? {
                Ok(s) => out.push_str(&s),
                Err(e) => return Some(Err(e)),
            }
        }
        out.push(']');
        return Some(Ok(out));
    }
    run(name, &In::Str(text.encode_utf16().collect()), arg)
}

/// The steps of this module (see `steps` for the two forms):
/// `stripCommentsForRegex` (`arg` the language), each stripper alone
/// (`stripPython`, `stripRuby`, `stripRust`, `stripErlang`, `stripPhp`,
/// `stripGo`, `stripCStyle` without and `stripCStyleSingleQuotes` with
/// single-quoted strings), `blankStringContents` (the text),
/// `blankStringContentsRegexLiterals` (`{"text":…,"regexLiterals":[…]}`),
/// `templateLiteralTextAt` (`null`, or a JSON string of `1` and `0`: the
/// answer at every offset from -1 to the length + 1), `regexStartBefore`,
/// `regexAfterKeyword`, and
/// `stripCommentsForRegexJavascript` (kept for the base's tests).
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    steps(name, text, arg, run_step)
}

fn run_step(name: &str, input: &In, arg: &str) -> Option<Result<String, String>> {
    let strip = |f: fn(&[u16]) -> Vec<u16>| Some(input.units().map(|u| json_units(&f(u))));
    match name {
        "stripCommentsForRegex" => Some(input.units().map(|u| json_units(&strip_comments_for_regex(u, arg)))),
        "stripPython" => strip(strip_python),
        "stripRuby" => strip(strip_ruby),
        "stripRust" => strip(strip_rust),
        "stripErlang" => strip(strip_erlang),
        "stripPhp" => strip(strip_php),
        "stripGo" => strip(strip_go),
        "stripCStyle" => strip(|u| strip_c_style(u, false)),
        "stripCStyleSingleQuotes" => strip(|u| strip_c_style(u, true)),
        "stripCommentsForRegexJavascript" => strip(strip_comments_javascript),
        "blankStringContents" => strip(|u| blank_string_contents(u, None)),
        "blankStringContentsRegexLiterals" => Some(input.units().map(|u| {
            let mut offsets = Vec::new();
            let out = blank_string_contents(u, Some(&mut offsets));
            format!("{{\"text\":{},\"regexLiterals\":{}}}", json_units(&out), json_ints(offsets))
        })),
        "templateLiteralTextAt" => Some(input.units().map(|u| match template_literal_text_at(u) {
            None => "null".to_string(),
            Some(t) => {
                let mut s = String::from("\"");
                for k in -1..=(u.len() as i64 + 1) {
                    s.push(if t.at(k as f64) { '1' } else { '0' });
                }
                s.push('"');
                s
            }
        })),
        "regexStartBefore" => Some(input.units().map(|u| regex_start_before(u).to_string())),
        "regexAfterKeyword" => Some(input.units().map(|u| regex_after_keyword(u).to_string())),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::js::units;

    fn s(u: &[u16]) -> String {
        String::from_utf16(u).unwrap()
    }
    fn b(t: &str) -> String {
        s(&blank_string_contents(&units(t), None))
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
        // An escaped newline is blanked with its backslash.
        assert_eq!(b("'a\\\nb' c"), "'    ' c");
        let mut offs = Vec::new();
        blank_string_contents(&units("x = /a/; y = (/[/]/)"), Some(&mut offs));
        assert_eq!(offs, vec![4, 6, 14, 18]);
        assert!(regex_start_before(&units("  ")));
        assert!(regex_start_before(&units("")));
        assert!(regex_start_before(&units("x = ")));
        assert!(regex_start_before(&units("typeof ")));
        assert!(!regex_start_before(&units("xreturn ")));
        assert!(regex_start_before(&units("$return")));
        assert!(!regex_start_before(&units("a ")));
        assert!(regex_start_before(&units("a\u{feff}=\u{2028}")));
        assert!(regex_after_keyword(&units("return")));
        assert!(regex_after_keyword(&units(" in")));
        assert!(!regex_after_keyword(&units("$in")));
        assert!(!regex_after_keyword(&units("_in")));
        assert!(regex_after_keyword(&units("\u{e9}in")));
    }

    #[test]
    fn strippers_keep_offsets_and_newlines() {
        let t = |lang: &str, src: &str| s(&strip_comments_for_regex(&units(src), lang));
        assert_eq!(t("python", "x = 1  # c\nreal"), "x = 1     \nreal");
        assert_eq!(t("python", "'''a\nb''' x"), "    \n     x");
        assert_eq!(t("ruby", "=begin\nx\n=end y\nz"), "      \n \n      \nz");
        assert_eq!(t("ruby", "a\r\n=begin\n"), "a\r\n      \n");
        assert_eq!(t("rust", "/* a /* b */ c */d"), "                 d");
        assert_eq!(t("rust", "'a // b' // c"), "'a // b'     ");
        assert_eq!(t("erlang", "$% x % c"), "$% x    ");
        assert_eq!(t("php", "# a\r\nb"), "    \nb");
        assert_eq!(t("go", "`/*` // x"), "`/*`     ");
        assert_eq!(t("java", "'\"' // x\n\" // y"), "'\"' // x\n\" // y");
        assert_eq!(t("typescript", "'\"' // x"), "'\"'     ");
        assert_eq!(t("kotlin", "// x"), "// x");
        assert_eq!(t("cpp", "a /* 😀 */ b"), "a          b");
    }

    #[test]
    fn template_text() {
        let src = units("const a = `TEXT ${CODE} MORE`;\nAFTER");
        let t = template_literal_text_at(&src).unwrap();
        let find = |w: &str| s(&src).find(w).unwrap() as f64;
        assert!(t.at(find("TEXT")));
        assert!(!t.at(find("CODE")));
        assert!(t.at(find("MORE")));
        assert!(!t.at(find("AFTER")));
        assert!(template_literal_text_at(&units("if (ok) /`/.test(s)\nAFTER")).is_none());
        assert!(!t.at(f64::NAN));
    }

    /// The base's CommonJS pass ported the reference's C-style stripper with
    /// single-quoted strings (`commonjs::strip_c_style`); it and this one agree.
    #[test]
    fn the_commonjs_stripper_is_this_one() {
        let atoms = ["/", "*", "\"", "'", "`", "\\", "\n", "\r", "x", " ", "😀", "\u{2028}"];
        let mut seed = 7u64;
        for _ in 0..20_000 {
            let mut t = String::new();
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            for _ in 0..(seed >> 59) {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                t.push_str(atoms[(seed >> 33) as usize % atoms.len()]);
            }
            let u = units(&t);
            assert_eq!(crate::commonjs::strip_c_style(&u), strip_c_style(&u, true), "{t:?}");
        }
    }

    /// The memo the slash scan keeps gives the plain loop's answer, from every start.
    #[test]
    fn the_slash_scan_memo_is_the_loop() {
        let atoms = ["/", "[", "]", "\\", "\n", "\r", "x", "("];
        let mut seed = 11u64;
        for rule in [SlashRule::StripComments, SlashRule::Jsx] {
            for _ in 0..2_000 {
                let mut t = Vec::new();
                for _ in 0..300 {
                    seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    t.extend(units(atoms[(seed >> 33) as usize % atoms.len()]));
                }
                let mut plain = SlashScan::new(&t, rule);
                let mut kept = SlashScan::new(&t, rule);
                kept.memo = vec![0; 2 * t.len() + 2];
                for start in 0..t.len() {
                    plain.unkept = 0;
                    assert_eq!(plain.close(start), kept.close(start));
                }
            }
        }
    }

    #[test]
    fn json_in_keeps_lone_surrogates() {
        assert_eq!(parse_in(r#"["a\ud800", 3, [1.5, null, true]]"#).unwrap(), In::Arr(vec![
            In::Str(vec![97, 0xD800]),
            In::Num(3.0),
            In::Arr(vec![In::Num(1.5), In::Null, In::Bool(true)])
        ]));
        assert_eq!(json_units(&[0xD800, 97]), "\"\\ud800a\"");
    }

    /// `json_units` writes what `JSON.stringify` writes: every unit below U+0020,
    /// lone surrogates of both halves (alone, reversed, at either end), pairs.
    #[test]
    fn json_units_is_json_stringify() {
        let named = [(8, "\\b"), (9, "\\t"), (10, "\\n"), (12, "\\f"), (13, "\\r")];
        for c in 0u16..0x20 {
            let want = named.iter().find(|n| n.0 == c).map_or(format!("\\u{c:04x}"), |n| n.1.to_string());
            assert_eq!(json_units(&[c]), format!("\"{want}\""), "unit {c:#x}");
        }
        let u = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(json_units(&u("a\"b\\c/")), r#""a\"b\\c/""#);
        assert_eq!(json_units(&u("\u{7f}\u{2028}\u{2029}\u{feff}é😀")), "\"\u{7f}\u{2028}\u{2029}\u{feff}é😀\"");
        assert_eq!(json_units(&[]), "\"\"");
        assert_eq!(json_units(&[0xDC00]), r#""\udc00""#);
        assert_eq!(json_units(&[0xDBFF, 0xD800]), r#""\udbff\ud800""#);
        assert_eq!(json_units(&[0xDC00, 0xD800]), r#""\udc00\ud800""#);
        assert_eq!(json_units(&[0xD83D, 0xDE00, 0xD83D]), "\"😀\\ud83d\"");
        assert_eq!(json_units(&[0x41, 0xDFFF, 0x0]), r#""A\udfff\u0000""#);
        assert_eq!(debug_step("json:stripPython", r##"["# \udc00x\nb"]"##, "").unwrap().unwrap(), r#"["    \nb"]"#);
    }
}
