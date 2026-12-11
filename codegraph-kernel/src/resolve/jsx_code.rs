//! `src/resolution/jsx-code.ts`: `jsxCode(src)`, a JavaScript or JSX file's
//! code for a scan that reads JSX tags off it with a pattern (comments and
//! the contents of string, template and regex literals and of JSX attribute
//! strings blanked, every offset and line break kept), or `None` (the
//! reference's `null`) when the file does not read as one program that way.
//! Statement for statement; offsets in UTF-16 code units; a unit read past
//! the end is the reference's `NaN` (here -1: no comparison holds for it).
//!
//! Patterns: `blankRanges`' `/[\r\n]/.test(text) ? text.replace(/[^\r\n]/g, ' ')
//! : ' '.repeat(…)` is written out by hand: each unit of a blanked range
//! becomes a space unless it is `\r` or `\n` (both branches give that). The
//! module has no other pattern.
//!
//! What the reference does that a reader might not expect, kept as it is:
//! - White space is `isSpace`'s eight units (space, `\n`, `\r`, tab, VT, FF,
//!   U+00A0, U+FEFF): U+2028, U+2029 and every other unit above 127 that is
//!   not U+00A0 or U+FEFF is an identifier's unit, a lone surrogate too.
//! - A string ends at `\n` or `\r` (the file is then read again from the
//!   innermost element, or given up); an escape takes a `\r\n` whole.
//! - A regex literal must close on its line, an escaped line break ends it
//!   too; a `/` that does not close is a division, and the flags after a
//!   closed one are any identifier units.
//! - A `}` that closes a `${…}` or a JSX `{…}` leaves "the last token ends an
//!   expression" as the code inside left it.
//! - `<Name extends X>` is a type parameter list; type arguments
//!   (`<Select<Option>`) are read up to 1,000 units; a JSX attribute string
//!   has no escapes and runs over lines.
//! - The steps are counted (4 per unit of the text, plus 65,536) over every
//!   reading together, and at most 64 elements are read again: past either,
//!   `None`. A shebang is skipped only at offset 0.
//!
//! What costs more than the size of the text in the reference, kept equal in
//! output and made linear here: `regexEnd` reads a `/` that does not close to
//! the end of its line, and the lexer goes on one unit later, so a line of
//! `x = /[ ` read from each `/`. The scan keeps its answers once it has read
//! past twice the text (`strip::SlashScan`, rule `Jsx`). Reading the file
//! again from an element is bounded by the 64 rereads, as in the reference.

use super::strip::{index_of_star_slash, SlashRule, SlashScan};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
    Code,
    Template,
    Tag,
    Children,
}

struct Frame {
    mode: Mode,
    /// Code: braces opened in this frame and not closed yet.
    braces: u64,
    /// Tag and Children: the element's name as a range of the source.
    name: (usize, usize),
}

/// Where an element opened among code: what to undo to read its `<` again.
struct Root {
    at: usize,
    depth: usize,
    blanks: usize,
}

/// Keywords an expression follows: a `<` after one opens an element, a `/` a regex.
const BEFORE_EXPRESSION: [&[u8]; 15] =
    [b"return", b"typeof", b"instanceof", b"in", b"of", b"new", b"delete", b"void", b"throw", b"case", b"do", b"else", b"yield", b"await", b"default"];

/// How many elements may fail to read before the file is read as it is.
const MAX_REREADS: u32 = 64;

#[inline]
fn is_space(c: i32) -> bool {
    matches!(c, 32 | 10 | 13 | 9 | 11 | 12 | 0xa0 | 0xfeff)
}
#[inline]
fn is_id_start(c: i32) -> bool {
    (97..=122).contains(&c) || (65..=90).contains(&c) || c == 36 || c == 95 || (c > 127 && !is_space(c))
}
#[inline]
fn is_id_part(c: i32) -> bool {
    is_id_start(c) || (48..=57).contains(&c)
}
/// A JSX name's characters: an identifier's, and the `-`, `.` and `:` between its parts.
#[inline]
fn is_name_part(c: i32) -> bool {
    is_id_part(c) || c == 45 || c == 46 || c == 58
}

/// `src.charCodeAt(k)`: -1 past the end.
#[inline]
fn cc(src: &[u16], k: usize) -> i32 {
    src.get(k).map_or(-1, |&u| i32::from(u))
}

fn skip_space(src: &[u16], mut k: usize) -> usize {
    while k < src.len() && is_space(i32::from(src[k])) {
        k += 1;
    }
    k
}

fn name_end(src: &[u16], mut k: usize) -> usize {
    while k < src.len() && is_name_part(i32::from(src[k])) {
        k += 1;
    }
    k
}

fn line_end(src: &[u16], mut k: usize) -> usize {
    while k < src.len() && src[k] != 10 && src[k] != 13 {
        k += 1;
    }
    k
}

/// `src.slice(a, b)` for offsets that may lie past the end.
fn slice(src: &[u16], a: usize, b: usize) -> &[u16] {
    let n = src.len();
    let a = a.min(n);
    &src[a..b.clamp(a, n)]
}

/// The quote closing the string opened at `start`, or `None` when it doesn't close.
fn string_end(src: &[u16], start: usize) -> Option<usize> {
    let quote = src[start];
    let mut k = start + 1;
    while k < src.len() {
        let c = src[k];
        if c == quote {
            return Some(k);
        }
        if c == 92 {
            k += if cc(src, k + 1) == 13 && cc(src, k + 2) == 10 { 2 } else { 1 };
        } else if c == 10 || c == 13 {
            return None;
        }
        k += 1;
    }
    None
}

/// `src` with the ranges (start and end pairs, in order) turned to spaces, line breaks kept.
fn blank_ranges(src: &[u16], blanks: &[usize]) -> Vec<u16> {
    if blanks.is_empty() {
        return src.to_vec();
    }
    let mut out = Vec::with_capacity(src.len());
    let mut from = 0;
    for pair in blanks.chunks_exact(2) {
        let (start, end) = (pair[0], pair[1]);
        if start < from {
            continue;
        }
        out.extend_from_slice(slice(src, from, start));
        out.extend(slice(src, start, end).iter().map(|&u| if u == 13 || u == 10 { u } else { 32 }));
        from = end;
    }
    out.extend_from_slice(slice(src, from, src.len()));
    out
}

/// `jsxCode(src)`.
pub fn jsx_code(src: &[u16]) -> Option<Vec<u16>> {
    JsxLexer::new(src).read()
}

struct JsxLexer<'a> {
    src: &'a [u16],
    n: usize,
    /// Ranges to blank, as start and end pairs, in source order.
    blanks: Vec<usize>,
    stack: Vec<Frame>,
    /// The elements opened among code that are still open, innermost last.
    roots: Vec<Root>,
    /// `<`s that failed to read as an element (at most 64: one per reread).
    operators: Vec<usize>,
    i: usize,
    /// Whether the last token ends an expression: a `<` then compares, a `/` divides.
    expr_end: bool,
    /// Whether the last token is a `.`, so a keyword is a property's name.
    after_dot: bool,
    rereads: u32,
    regex: SlashScan<'a>,
}

impl<'a> JsxLexer<'a> {
    fn new(src: &'a [u16]) -> JsxLexer<'a> {
        JsxLexer {
            src,
            n: src.len(),
            blanks: Vec::new(),
            stack: vec![Frame { mode: Mode::Code, braces: 0, name: (0, 0) }],
            roots: Vec::new(),
            operators: Vec::new(),
            i: 0,
            expr_end: false,
            after_dot: false,
            rereads: 0,
            regex: SlashScan::new(src, SlashRule::Jsx),
        }
    }

    fn read(mut self) -> Option<Vec<u16>> {
        let budget = 4 * self.n as u64 + 65536;
        let mut steps = 0u64;
        loop {
            while self.i < self.n {
                steps += 1;
                if steps > budget {
                    return None;
                }
                let top = self.stack.len() - 1;
                let c = i32::from(self.src[self.i]);
                let ok = match self.stack[top].mode {
                    Mode::Code => self.code(top, c),
                    Mode::Template => self.template(c),
                    Mode::Tag => self.tag(top, c),
                    Mode::Children => self.children(top, c),
                };
                if !ok {
                    return None;
                }
            }
            if self.stack.len() == 1 && self.stack[0].braces == 0 {
                break;
            }
            if !self.reread() {
                return None;
            }
        }
        Some(blank_ranges(self.src, &self.blanks))
    }

    fn blank(&mut self, from: usize, to: usize) {
        if to > from {
            self.blanks.push(from);
            self.blanks.push(to.min(self.n));
        }
    }

    fn code_frame(&mut self) {
        self.stack.push(Frame { mode: Mode::Code, braces: 0, name: (0, 0) });
        self.expr_end = false;
        self.after_dot = false;
    }

    /// Undo back to the innermost element still open among code and read its
    /// `<` again as an operator. False when there is none, or too many have failed.
    fn reread(&mut self) -> bool {
        let Some(root) = self.roots.pop() else { return false };
        self.rereads += 1;
        if self.rereads > MAX_REREADS {
            return false;
        }
        debug_assert!(root.depth <= self.stack.len() && root.blanks <= self.blanks.len());
        self.stack.truncate(root.depth);
        self.blanks.truncate(root.blanks);
        self.operators.retain(|&k| k <= root.at);
        if !self.operators.contains(&root.at) {
            self.operators.push(root.at);
        }
        self.i = root.at;
        self.expr_end = false;
        self.after_dot = false;
        true
    }

    /// Open the element whose `<` is at `lt`. False when it cannot be one.
    fn open_element(&mut self, lt: usize) -> bool {
        let src = self.src;
        if cc(src, lt + 1) == 62 {
            self.stack.push(Frame { mode: Mode::Children, braces: 0, name: (0, 0) });
            self.i = lt + 2;
            return true;
        }
        let mut k = name_end(src, lt + 1);
        let name = (lt + 1, k);
        // `<Entry extends BaseEntity>(…) =>`: a generic arrow function's type parameters.
        let next = skip_space(src, k);
        if next > k && slice(src, next, next + 7).iter().copied().eq("extends".encode_utf16()) && is_space(cc(src, next + 7)) {
            return false;
        }
        if cc(src, k) == 60 {
            // `<Select<Option> …>`: the element's type arguments.
            let mut depth = 0i64;
            let limit = self.n.min(k + 1000);
            while k < limit {
                let c = src[k];
                if c == 60 {
                    depth += 1;
                } else if c == 62 {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                k += 1;
            }
            if depth != 0 {
                return false;
            }
            k += 1;
        }
        self.stack.push(Frame { mode: Mode::Tag, braces: 0, name });
        self.i = k;
        true
    }

    /// Close the innermost element. Closing an element opened among code ends an expression.
    fn close_element(&mut self) {
        self.stack.pop();
        if self.stack.last().map(|f| f.mode) == Some(Mode::Code) {
            self.roots.pop();
            self.expr_end = true;
            self.after_dot = false;
        }
    }

    fn set(&mut self, i: usize, expr_end: bool, after_dot: bool) -> bool {
        self.i = i;
        self.expr_end = expr_end;
        self.after_dot = after_dot;
        true
    }

    /// One step among code. False when the file is given up.
    fn code(&mut self, top: usize, c: i32) -> bool {
        let src = self.src;
        let i = self.i;
        if is_space(c) {
            self.i = i + 1;
            return true;
        }
        if c == 47 {
            let d = cc(src, i + 1);
            if d == 47 {
                let end = line_end(src, i);
                self.blank(i, end);
                self.i = end;
                return true;
            }
            if d == 42 {
                let Some(end) = index_of_star_slash(src, i + 2) else { return self.reread() };
                self.blank(i, end + 2);
                self.i = end + 2;
                return true;
            }
            if self.expr_end {
                // `/>` among code: an element read as code.
                if d == 62 {
                    return self.reread();
                }
                return self.set(i + 1, false, false);
            }
            let Some(end) = self.regex.close(i) else {
                self.i = i + 1;
                return true;
            };
            self.blank(i + 1, end);
            let mut k = end + 1;
            while k < self.n && is_id_part(i32::from(src[k])) {
                k += 1;
            }
            return self.set(k, true, false);
        }
        if c == 34 || c == 39 {
            let Some(end) = string_end(src, i) else { return self.reread() };
            self.blank(i + 1, end);
            return self.set(end + 1, true, false);
        }
        if c == 96 {
            self.stack.push(Frame { mode: Mode::Template, braces: 0, name: (0, 0) });
            self.i = i + 1;
            return true;
        }
        if c == 60 {
            let d = cc(src, i + 1);
            if !self.expr_end && (d == 62 || is_id_start(d)) && !self.operators.contains(&i) {
                self.roots.push(Root { at: i, depth: self.stack.len(), blanks: self.blanks.len() });
                return self.open_element(i) || self.reread();
            }
            // `</` among code: a closing tag read as code.
            if d == 47 {
                return self.reread();
            }
            return self.set(i + if d == 60 || d == 61 { 2 } else { 1 }, false, false);
        }
        if c == 123 {
            self.stack[top].braces += 1;
            return self.set(i + 1, false, false);
        }
        if c == 125 {
            if self.stack[top].braces > 0 {
                self.stack[top].braces -= 1;
                return self.set(i + 1, false, false);
            }
            if self.stack.len() == 1 {
                return self.reread();
            }
            // The end of a JSX `{…}` or of a template's `${…}`.
            self.stack.pop();
            self.i = i + 1;
            return true;
        }
        if is_id_start(c) {
            let mut end = i + 1;
            while end < self.n && is_id_part(i32::from(src[end])) {
                end += 1;
            }
            let word = &src[i..end];
            let before_expression = BEFORE_EXPRESSION.iter().any(|k| word.iter().copied().eq(k.iter().map(|&b| u16::from(b))));
            self.expr_end = self.after_dot || !before_expression;
            self.after_dot = false;
            self.i = end;
            return true;
        }
        let d = cc(src, i + 1);
        if (48..=57).contains(&c) || (c == 46 && (48..=57).contains(&d)) {
            let mut end = i + 1;
            while end < self.n && (is_id_part(i32::from(src[end])) || src[end] == 46) {
                end += 1;
            }
            return self.set(end, true, false);
        }
        if c == 46 {
            if d == 46 && cc(src, i + 2) == 46 {
                return self.set(i + 3, false, false);
            }
            return self.set(i + 1, false, true);
        }
        if c == 41 || c == 93 {
            return self.set(i + 1, true, false);
        }
        // `++` and `--` leave the expression where it was, and so does TypeScript's `x!`.
        if (c == 43 || c == 45) && d == c {
            self.i = i + 2;
            return true;
        }
        if c == 33 && self.expr_end && d != 61 {
            self.i = i + 1;
            return true;
        }
        if c == 35 && i == 0 && d == 33 {
            self.i = line_end(src, 0);
            return true;
        }
        self.set(i + 1, false, false)
    }

    /// One step in a template's text.
    fn template(&mut self, c: i32) -> bool {
        let src = self.src;
        let i = self.i;
        if c == 96 {
            self.stack.pop();
            return self.set(i + 1, true, false);
        }
        if c == 92 {
            self.blank(i, i + 2);
            self.i = i + 2;
            return true;
        }
        if c == 36 && cc(src, i + 1) == 123 {
            self.code_frame();
            self.i = i + 2;
            return true;
        }
        let mut end = i + 1;
        while end < self.n && !matches!(src[end], 96 | 92 | 36) {
            end += 1;
        }
        self.blank(i, end);
        self.i = end;
        true
    }

    /// One step in an element's opening tag. False when the file is given up.
    fn tag(&mut self, top: usize, c: i32) -> bool {
        let src = self.src;
        let i = self.i;
        if is_space(c) {
            self.i = i + 1;
            return true;
        }
        if c == 62 {
            self.stack[top].mode = Mode::Children;
            self.i = i + 1;
            return true;
        }
        if c == 47 {
            let d = cc(src, i + 1);
            if d == 62 {
                self.i = i + 2;
                self.close_element();
                return true;
            }
            if d == 47 {
                let end = line_end(src, i);
                self.blank(i, end);
                self.i = end;
                return true;
            }
            if d == 42 {
                if let Some(end) = index_of_star_slash(src, i + 2) {
                    self.blank(i, end + 2);
                    self.i = end + 2;
                    return true;
                }
            }
            return self.reread();
        }
        if c == 123 {
            self.code_frame();
            self.i = i + 1;
            return true;
        }
        if is_id_start(c) {
            let end = name_end(src, i + 1);
            let eq = skip_space(src, end);
            if cc(src, eq) != 61 {
                self.i = end;
                return true;
            }
            let value = skip_space(src, eq + 1);
            let q = cc(src, value);
            if q == 34 || q == 39 {
                // JSX strings have no escapes and may span lines.
                let close = (value + 1..self.n).find(|&k| i32::from(src[k]) == q);
                let Some(close) = close else { return self.reread() };
                self.blank(value + 1, close);
                self.i = close + 1;
                return true;
            }
            if q == 123 {
                self.code_frame();
                self.i = value + 1;
                return true;
            }
            let next = cc(src, value + 1);
            if q == 60 && (next == 62 || is_id_start(next)) && self.open_element(value) {
                return true;
            }
        }
        self.reread()
    }

    /// One step among an element's children. False when the file is given up.
    fn children(&mut self, top: usize, c: i32) -> bool {
        let src = self.src;
        let i = self.i;
        if c == 123 {
            self.code_frame();
            self.i = i + 1;
            return true;
        }
        if c == 60 {
            let d = cc(src, i + 1);
            if d == 47 {
                let start = skip_space(src, i + 2);
                let end = name_end(src, start);
                let gt = skip_space(src, end);
                let (a, b) = self.stack[top].name;
                if cc(src, gt) != 62 || slice(src, start, end) != slice(src, a, b) {
                    return self.reread();
                }
                self.i = gt + 1;
                self.close_element();
                return true;
            }
            if (d == 62 || is_id_start(d)) && self.open_element(i) {
                return true;
            }
            return self.reread();
        }
        // JSX text can't hold a `>` or a `}`: code read as text.
        if c == 62 || c == 125 {
            return self.reread();
        }
        let mut end = i + 1;
        while end < self.n && !matches!(src[end], 123 | 60 | 62 | 125) {
            end += 1;
        }
        self.i = end;
        true
    }
}

/// The step of this module (the two forms of `strip::steps`): `jsxCode`,
/// the code as a JSON string, or `null`.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    super::strip::steps(name, text, arg, |name, input, _arg| match name {
        "jsxCode" => Some(input.units().map(|u| match jsx_code(u) {
            Some(code) => super::strip::json_units(&code),
            None => "null".to_string(),
        })),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::js::units;

    fn j(s: &str) -> Option<String> {
        jsx_code(&units(s)).map(|u| String::from_utf16(&u).unwrap())
    }

    #[test]
    fn blanks_what_only_mentions_a_tag() {
        assert_eq!(j("const a = <p>Don't</p>;").as_deref(), Some("const a = <p>Don't</p>;"));
        assert_eq!(j("f('<Router>') // <X/>").as_deref(), Some("f('        ')        "));
        assert_eq!(j("x = /<a>/g;").as_deref(), Some("x = /   /g;"));
        assert_eq!(j("<a href=\"x\nb\">t</a>").as_deref(), Some("<a href=\" \n \">t</a>"));
        assert_eq!(j("`a${<b/>}c`").as_deref(), Some("` ${<b/>} `"));
        assert_eq!(j("const f = <T,>(x: T) => x;").as_deref(), Some("const f = <T,>(x: T) => x;"));
        assert_eq!(j("'open"), None);
        assert_eq!(j("<a></b>"), None);
        assert_eq!(j("{"), None);
        assert_eq!(j("a < b; c > d").as_deref(), Some("a < b; c > d"));
    }
}
