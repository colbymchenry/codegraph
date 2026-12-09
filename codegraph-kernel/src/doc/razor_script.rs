//! `src/extraction/razor-script.ts`, all of it, on UTF-16 code units: the
//! JavaScript in a Razor view's `<script>` block with the Razor taken out,
//! offset for offset (`blankRazorInScript`), and a view with its `@* … *@`
//! comments blanked (`blankRazorComments`).
//!
//! Every function is ported as the reference writes it, every `slice(i, i +
//! N)` window included: a pattern there sees the window as the whole string,
//! so its `^` is the window's start and its `\b` holds at the window's end.
//! The reference's patterns are each ported by hand, and their comments say
//! how the backtracking resolves.
//!
//! The reference searches past the end of the range it works in (`indexOf`
//! from a place to the end of the text, a closing tag found after the range's
//! end): wherever such a result is used only when it falls inside the range,
//! the port looks it up in a table of the text's occurrences instead, which
//! answers the same. What it cannot answer that way is `pastBracket`, which
//! scans to the end of the text when a bracket never closes, again for each
//! one: that scan (and the string scan inside it) counts its steps against the
//! document's work budget ([`Scan`]), and a document past it defers
//! (`scan-budget`) rather than spend what the reference spends. The
//! reference's statements nest by recursion (`blankRazor` → `blankControl` →
//! `keepEmittedScript` → `blankRazor`), where a JavaScript stack that
//! overflows throws, and the reference skips that script block; the port
//! follows [`MAX_NESTING`] levels and defers a document nested deeper.

use super::text::{index_of, is_space, is_word, starts_with_ascii, Occurrences};

const NEWLINE: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const SPACE: u16 = b' ' as u16;
const ZERO: u16 = b'0' as u16;
const DOUBLE_QUOTE: u16 = b'"' as u16;
const SINGLE_QUOTE: u16 = b'\'' as u16;
const AT: u16 = b'@' as u16;
const STAR: u16 = b'*' as u16;
const SLASH: u16 = b'/' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const COLON: u16 = b':' as u16;
const DOT: u16 = b'.' as u16;
const QUESTION: u16 = b'?' as u16;
const LESS: u16 = b'<' as u16;
const GREATER: u16 = b'>' as u16;
const OPEN_PAREN: u16 = b'(' as u16;
const OPEN_BRACKET: u16 = b'[' as u16;
const OPEN_BRACE: u16 = b'{' as u16;

/// How deep Razor statements may nest in a script before the document defers.
/// Each level is three of the reference's frames; a JavaScript stack holds
/// thousands, so no text the port reads is one the reference gives up on.
pub const MAX_NESTING: usize = 64;

/// The reason a document's Razor scan stopped: its work passed the budget.
pub const RAZOR_SCAN_BUDGET_DEFER: &str =
    "defer: scan-budget: the Razor scan passed its work budget (a bracket or a brace the reference rescans to the end)";

/// The reason a document's Razor scan stopped: statements nested past [`MAX_NESTING`].
pub const RAZOR_NESTING_DEFER: &str =
    "defer: nesting too deep for the native walker (Razor statements in a script nested past 64 levels)";

/// The work budget of one document's Razor scans (the code blocks' brace
/// matching and every script's blanking), shared: 64 steps a code unit of the
/// document plus 2^20, as the markup scan of `sfc.rs` counts.
pub struct Scan {
    steps: u64,
    limit: u64,
    too_deep: bool,
}

impl Scan {
    pub fn new(document_units: usize) -> Scan {
        Scan { steps: 0, limit: 64 * document_units as u64 + (1 << 20), too_deep: false }
    }

    /// One step of work; false once the budget is spent (every scan then ends).
    #[inline]
    pub fn step(&mut self) -> bool {
        self.steps += 1;
        self.steps <= self.limit
    }

    fn over(&self) -> bool {
        self.steps > self.limit
    }

    /// `Err` with the deferral when a scan stopped short.
    pub fn check(&self) -> Result<(), String> {
        if self.too_deep {
            Err(RAZOR_NESTING_DEFER.to_string())
        } else if self.over() {
            Err(RAZOR_SCAN_BUDGET_DEFER.to_string())
        } else {
            Ok(())
        }
    }
}

/// `CLOSER[c]`: the closing bracket of an opening one.
fn closer(c: u16) -> Option<u16> {
    match c {
        0x28 => Some(0x29),
        0x5B => Some(0x5D),
        0x7B => Some(0x7D),
        _ => None,
    }
}

/// `[A-Za-z_]`.
fn is_name_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// `CONTROL`: Razor's statement keywords.
fn is_control(word: &[u16]) -> bool {
    const CONTROL: [&[u8]; 9] = [b"if", b"for", b"foreach", b"while", b"switch", b"lock", b"using", b"try", b"do"];
    CONTROL.iter().any(|k| k.len() == word.len() && k.iter().zip(word).all(|(&b, &u)| u16::from(b) == u))
}

/// `/^[A-Za-z_]\w*/.exec(window)?.[0].length` over `window`, or 0.
fn name_len(window: &[u16]) -> usize {
    match window.first() {
        Some(&c) if is_name_start(c) => 1 + window[1..].iter().take_while(|&&u| is_word(u)).count(),
        _ => 0,
    }
}

/// `CONTINUATION.test(window)`:
/// `/^\s*(?:else\s+if\b|else\b|catch\b|finally\b)/` on the window alone. The
/// spaces are greedy and give nothing back (a keyword starts with a letter);
/// `else\s+if\b` holds only where `else\b` does (a space follows `else`), so
/// the test is `else`, `catch` or `finally` with `\b` after it, and the
/// window's end is a boundary.
fn continuation(window: &[u16]) -> bool {
    let p = window.iter().take_while(|&&u| is_space(u)).count();
    [&b"else"[..], &b"catch"[..], &b"finally"[..]]
        .iter()
        .any(|k| starts_with_ascii(window, p, k) && super::text::is_boundary(window, p + k.len()))
}

/// `blank(out, from, to)`: spaces for everything but a line end.
fn blank(out: &mut [u16], from: usize, to: usize) {
    let to = to.min(out.len());
    for x in out.iter_mut().take(to).skip(from) {
        if *x != NEWLINE && *x != CR {
            *x = SPACE;
        }
    }
}

/// The text of one script and its output, with the occurrence tables the
/// `indexOf` calls read.
struct Blanker<'a> {
    s: &'a [u16],
    out: Vec<u16>,
    scan: &'a mut Scan,
    ats: Occurrences,
    star_ats: Occurrences,
    star_slashes: Occurrences,
    newlines: Occurrences,
    line_tags: Occurrences,
    text_opens: Occurrences,
    text_closes: Occurrences,
    depth: usize,
}

impl Blanker<'_> {
    fn at(&self, i: usize) -> Option<u16> {
        self.s.get(i).copied()
    }

    /// `skipString(s, at)`: past a C# string or char literal at `at`; a
    /// verbatim one (after `@`) runs on over line ends and doubles its quote.
    fn skip_string(&mut self, at: usize) -> usize {
        let s = self.s;
        let n = s.len();
        let quote = s[at];
        let verbatim = at > 0 && s[at - 1] == AT;
        let mut i = at + 1;
        while i < n {
            if !self.scan.step() {
                return n;
            }
            let c = s[i];
            if !verbatim && c == BACKSLASH {
                i += 1;
            } else if c == quote {
                if verbatim && s.get(i + 1) == Some(&quote) {
                    i += 1;
                } else {
                    return i + 1;
                }
            } else if c == NEWLINE && !verbatim {
                return i;
            }
            i += 1;
        }
        n
    }

    /// `pastBracket(s, open)`: just past the bracket closing the one at
    /// `open`, or `None` (-1). It scans to the end of the text when none
    /// closes, so each step counts against the budget.
    fn past_bracket(&mut self, open: usize) -> Option<usize> {
        let s = self.s;
        let n = s.len();
        let mut stack = vec![closer(s[open]).expect("an opening bracket")];
        let mut i = open + 1;
        while i < n {
            if !self.scan.step() {
                return None;
            }
            let c = s[i];
            if c == DOUBLE_QUOTE || c == SINGLE_QUOTE {
                i = self.skip_string(i) - 1;
            } else if c == SLASH && self.at(i + 1) == Some(SLASH) {
                while i < n && s[i] != NEWLINE {
                    if !self.scan.step() {
                        return None;
                    }
                    i += 1;
                }
            } else if c == SLASH && self.at(i + 1) == Some(STAR) {
                // `s.indexOf('*/', i + 2)`: none is the end of the scan.
                i = self.star_slashes.next(i + 2)? + 1;
            } else if let Some(close) = closer(c) {
                stack.push(close);
            } else if stack.last() == Some(&c) {
                stack.pop();
                if stack.is_empty() {
                    return Some(i + 1);
                }
            }
            i += 1;
        }
        None
    }

    /// `/^<[A-Z][\w.,\s<>?]*>\(/.test(s.slice(i, i + 80))`, for the `<` at `i`.
    /// The class takes its whole run and gives back to the `>` before a `(`:
    /// the `(` is not in the class, so the match is the run ending at the
    /// first unit outside it when that unit is `(` and the run ends in `>`.
    /// Returns where the `(` is: `s.indexOf('(', i)`.
    fn generic_call(&self, i: usize) -> Option<usize> {
        let end = (i + 80).min(self.s.len());
        let w = &self.s[..end];
        if !w.get(i + 1).is_some_and(|&c| (0x41..=0x5A).contains(&c)) {
            return None;
        }
        let in_class = |c: u16| is_word(c) || is_space(c) || matches!(c, 0x2E | 0x2C | 0x3C | 0x3E | 0x3F);
        let mut k = i + 2;
        while k < end && in_class(w[k]) {
            k += 1;
        }
        (k < end && w[k] == OPEN_PAREN && k >= i + 3 && w[k - 1] == GREATER).then_some(k)
    }

    /// `pastExpression(s, at)`: past an implicit expression starting at `at`
    /// (after the `@`): names, members, calls and indexers.
    fn past_expression(&mut self, at: usize) -> usize {
        let n = self.s.len();
        let mut i = at;
        // `/^await\s+/.exec(s.slice(i, i + 16))`.
        let window = &self.s[..(i + 16).min(n)];
        if starts_with_ascii(window, i, b"await") {
            let spaces = window[i + 5..].iter().take_while(|&&u| is_space(u)).count();
            if spaces > 0 {
                i += 5 + spaces;
            }
        }
        // `/^[A-Za-z_]\w*/.exec(s.slice(i, i + 128))`.
        let name = name_len(&self.s[i.min(n)..(i + 128).min(n)]);
        if name == 0 {
            return at;
        }
        i += name;
        loop {
            let c = self.at(i);
            if c == Some(OPEN_PAREN) || c == Some(OPEN_BRACKET) {
                match self.past_bracket(i) {
                    Some(end) => i = end,
                    None => return i,
                }
            } else if c == Some(LESS) && self.generic_call(i).is_some() {
                // A generic call: `@Html.Partial<Foo>(…)`.
                i = self.generic_call(i).expect("tested");
            } else if (c == Some(DOT) || (c == Some(QUESTION) && self.at(i + 1) == Some(DOT)))
                && self.at(i + if c == Some(DOT) { 1 } else { 2 }).is_some_and(is_name_start)
            {
                i += if c == Some(DOT) { 1 } else { 2 };
                // `/^\w+/.exec(s.slice(i, i + 128))`: at least the letter tested above.
                i += self.s[i..(i + 128).min(n)].iter().take_while(|&&u| is_word(u)).count();
            } else {
                return i;
            }
        }
    }

    /// `closingText(s, open, to)`: where the `</text>` closing the `<text>`
    /// at `open` starts, nested ones counted; `None` (-1) if none starts before
    /// `to`. The two tags cannot overlap, so `/<(\/?)text>/g` meets them in the
    /// order they stand.
    fn closing_text(&mut self, open: usize, to: usize) -> Option<usize> {
        let mut depth: i64 = 0;
        let mut from = open;
        loop {
            if !self.scan.step() {
                return None;
            }
            let opening = self.text_opens.next(from);
            let closing = self.text_closes.next(from);
            let (at, is_close) = match (opening, closing) {
                (Some(a), Some(b)) if b < a => (b, true),
                (Some(a), _) => (a, false),
                (None, Some(b)) => (b, true),
                (None, None) => return None,
            };
            if at >= to {
                return None;
            }
            depth += if is_close { -1 } else { 1 };
            if depth == 0 {
                return Some(at);
            }
            from = at + if is_close { 7 } else { 6 };
        }
    }

    /// `keepEmittedScript(s, out, from, to)`: keep what a statement block
    /// emits as JavaScript (a `<text>`'s body, an `@:` line), blank the C#.
    fn keep_emitted_script(&mut self, from: usize, to: usize) {
        let mut i = from;
        while i < to {
            if self.scan.over() || self.scan.too_deep {
                return;
            }
            let text_tag = self.text_opens.next(i).filter(|&a| a < to);
            let line_tag = self.line_tags.next(i).filter(|&a| a < to);
            let next = match (text_tag, line_tag) {
                (Some(a), Some(b)) => a.min(b),
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => {
                    blank(&mut self.out, i, to);
                    return;
                }
            };
            blank(&mut self.out, i, next);
            if Some(next) == line_tag {
                let stop = match self.newlines.next(next) {
                    Some(end) if end <= to => end,
                    _ => to,
                };
                blank(&mut self.out, next, next + 2);
                self.blank_razor(next + 2, stop);
                i = stop;
            } else {
                let Some(close) = self.closing_text(next, to) else {
                    blank(&mut self.out, next, to);
                    return;
                };
                blank(&mut self.out, next, next + 6);
                self.blank_razor(next + 6, close);
                blank(&mut self.out, close, close + 7);
                i = close + 7;
            }
        }
    }

    /// `blankControl(s, out, at, limit)`: blank a control statement whose
    /// keyword's `@` is at `at`, and each `else`, `catch` or `finally` that
    /// carries it on; where it ends.
    fn blank_control(&mut self, at: usize, limit: usize) -> usize {
        let s = self.s;
        let mut at = at;
        let mut i = at;
        loop {
            // The header: everything up to the block's `{`, brackets balanced.
            while i < limit && s[i] != OPEN_BRACE {
                if !self.scan.step() {
                    return limit;
                }
                if s[i] == OPEN_PAREN {
                    match self.past_bracket(i) {
                        Some(end) => i = end,
                        None => {
                            i = limit;
                            break;
                        }
                    }
                } else {
                    i += 1;
                }
            }
            if i >= limit {
                blank(&mut self.out, at, limit);
                return limit;
            }
            let end = match self.past_bracket(i) {
                Some(end) if end <= limit => end,
                _ => {
                    blank(&mut self.out, at, limit);
                    return limit;
                }
            };
            blank(&mut self.out, at, i + 1);
            self.keep_emitted_script(i + 1, end - 1);
            blank(&mut self.out, end - 1, end);
            // `CONTINUATION.exec(s.slice(end, end + 32))`.
            if !continuation(&s[end..(end + 32).min(s.len())]) {
                return end;
            }
            at = end;
            i = end;
        }
    }

    /// `blankRazor(s, out, from, to)`.
    fn blank_razor(&mut self, from: usize, to: usize) {
        // The script's own call, then one a level.
        if self.depth > MAX_NESTING {
            self.scan.too_deep = true;
            return;
        }
        self.depth += 1;
        self.blank_razor_in(from, to);
        self.depth -= 1;
    }

    fn blank_razor_in(&mut self, from: usize, to: usize) {
        let s = self.s;
        let mut i = from;
        while i < to {
            if self.scan.over() || self.scan.too_deep {
                return;
            }
            let at = match self.ats.next(i) {
                Some(at) if at < to => at,
                _ => return,
            };
            // `name@host` is text to Razor, as it is here.
            if at > 0 && is_word(s[at - 1]) {
                i = at + 1;
                continue;
            }
            let next = self.at(at + 1);
            if next == Some(AT) {
                blank(&mut self.out, at, at + 1);
                i = at + 2;
            } else if next == Some(STAR) {
                let stop = match self.star_ats.next(at + 2) {
                    Some(end) if end + 2 <= to => end + 2,
                    _ => to,
                };
                blank(&mut self.out, at, stop);
                i = stop;
            } else if next == Some(OPEN_BRACE) || next == Some(OPEN_PAREN) {
                let end = match self.past_bracket(at + 1) {
                    Some(end) if end <= to => end,
                    _ => return,
                };
                blank(&mut self.out, at, end);
                if next == Some(OPEN_PAREN) {
                    self.out[at] = ZERO;
                }
                i = end;
            } else if next == Some(COLON) {
                blank(&mut self.out, at, at + 2);
                i = at + 2;
            } else {
                // `/^[A-Za-z_]\w*/.exec(s.slice(at + 1, at + 33))?.[0]`.
                let n = s.len();
                let word = name_len(&s[(at + 1).min(n)..(at + 33).min(n)]);
                if word == 0 {
                    i = at + 1;
                } else if is_control(&s[at + 1..at + 1 + word]) {
                    i = self.blank_control(at, to);
                } else {
                    let end = self.past_expression(at + 1).min(to);
                    blank(&mut self.out, at, end);
                    self.out[at] = ZERO;
                    i = end.max(at + 1);
                }
            }
        }
    }
}

/// `blankRazorInScript(source)`: `source` with its Razor blanked, every
/// offset and line kept; `None` when it holds no `@` (the reference returns
/// it as it is). A scan past the budget or nested too deep leaves its mark on
/// `scan` ([`Scan::check`]).
pub fn blank_razor_in_script(s: &[u16], scan: &mut Scan) -> Option<Vec<u16>> {
    index_of(s, b"@", 0)?;
    let mut b = Blanker {
        s,
        out: s.to_vec(),
        scan,
        ats: Occurrences::of(s, b"@"),
        star_ats: Occurrences::of(s, b"*@"),
        star_slashes: Occurrences::of(s, b"*/"),
        newlines: Occurrences::of(s, b"\n"),
        line_tags: Occurrences::of(s, b"@:"),
        text_opens: Occurrences::of(s, b"<text>"),
        text_closes: Occurrences::of(s, b"</text>"),
        depth: 0,
    };
    b.blank_razor(0, s.len());
    Some(b.out)
}

/// `blankRazorComments(source)`: each `@* … *@` blanked (an unclosed one is
/// left, with everything after it); `None` when there is no `@*`.
pub fn blank_razor_comments(s: &[u16]) -> Option<Vec<u16>> {
    let opens = Occurrences::of(s, b"@*");
    let mut at = opens.next(0)?;
    let closes = Occurrences::of(s, b"*@");
    let mut out = s.to_vec();
    while let Some(end) = closes.next(at + 2) {
        blank(&mut out, at, end + 2);
        // `at = end`, then the loop's `indexOf('@*', at + 2)`.
        match opens.next(end + 2) {
            Some(next) => at = next,
            None => break,
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn blanked(s: &str) -> String {
        let mut scan = Scan::new(s.len());
        let out = blank_razor_in_script(&u(s), &mut scan).unwrap_or_else(|| u(s));
        scan.check().expect("within the budget");
        String::from_utf16(&out).unwrap()
    }

    /// What survives, with runs of blanks closed up (the TypeScript test's `left`).
    fn left(s: &str) -> String {
        blanked(s).split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn expressions_become_values() {
        assert_eq!(left("var id = @Model.Id;"), "var id = 0 ;");
        assert_eq!(left("var sum = @(a + (b * 2));"), "var sum = 0 ;");
        assert_eq!(left("var one = @Model.Items[0].Name;"), "var one = 0 ;");
        assert_eq!(left("var safe = @Model?.Name;"), "var safe = 0 ;");
        assert_eq!(left("var part = @await Html.PartialAsync(\"Row\");"), "var part = 0 ;");
        assert_eq!(left("var link = @Url.Action(\"Add\", new { id = 1, name = \")\" });"), "var link = 0 ;");
        assert_eq!(left("var typed = @Html.Partial<Row>(\"x\");"), "var typed = 0 ;");
        assert_eq!(left("var a = 'me@example.com';"), "var a = 'me@example.com';");
        assert_eq!(left("var b = '@@scope/pkg';"), "var b = ' @scope/pkg';");
    }

    #[test]
    fn statements_keep_what_they_emit() {
        assert_eq!(left("@if (Model.Show) { <text>show();</text> } else { var y = Compute(); }"), "show();");
        assert_eq!(left("@foreach (var x in Model.Items) { @:add('@x.Name');\n } after();"), "add('0 '); after();");
        assert_eq!(left("@try { Risky(); } catch (Exception e) { <text>failed();</text> } finally { Done(); }"), "failed();");
        assert_eq!(left("@if (a) { <text>var id = @Model.Id; @if (b) { <text>nested();</text> } </text> }"), "var id = 0 ; nested();");
        assert_eq!(left("a(); @if (open"), "a();");
        assert_eq!(left("a(); @(open"), "a(); @(open");
        assert_eq!(left("a(); @* open"), "a();");
    }

    /// The windows: `\b` holds at a window's end, and a name is cut at it.
    #[test]
    fn windows_are_whole_strings() {
        // `else` ends the 32-unit window: a continuation, though `elsewhere`
        // follows, whose header runs to the end and is blanked with it.
        let s = format!("@if (a) {{ x }}{}elsewhere();", " ".repeat(28));
        assert_eq!(left(&s), "");
        let s = format!("@if (a) {{ x }}{}elsewhere();", " ".repeat(27));
        assert_eq!(left(&s), "elsewhere();");
        // A name of 128 units and more is cut there: the member after it is not read.
        let long = "a".repeat(130);
        assert_eq!(left(&format!("x = @{long}.b;")), "x = 0 aa.b;");
        // A generic call's `>(` must stand within 80 units of the `<`.
        assert_eq!(left("x = @F<A>(1);"), "x = 0 ;");
        let wide = format!("x = @F<A{}>(1);", " ".repeat(80));
        assert!(left(&wide).starts_with("x = 0 <A"));
    }

    #[test]
    fn lengths_and_lines_are_kept() {
        let src = "var id = @Model.Id;\r\n@if (Model.Show)\r\n{\r\n    <text>show();</text>\r\n}\r\ndone();";
        let out = blanked(src);
        assert_eq!(out.encode_utf16().count(), src.encode_utf16().count());
        assert_eq!(out.find("show();"), src.find("show();"));
        assert_eq!(out.matches('\n').count(), src.matches('\n').count());
        assert_eq!(out.matches('\r').count(), src.matches('\r').count());
    }

    #[test]
    fn comments_are_blanked() {
        let src = u("a @* <script>x();</script> *@ b @* open");
        let out = String::from_utf16(&blank_razor_comments(&src).unwrap()).unwrap();
        assert_eq!(out, format!("a {} b @* open", " ".repeat(27)));
        assert!(blank_razor_comments(&u("no comment")).is_none());
        // `@*@`: the close is looked for after the open's two units.
        let out = String::from_utf16(&blank_razor_comments(&u("@*@ x *@ y")).unwrap()).unwrap();
        assert_eq!(out, format!("{} y", " ".repeat(8)));
    }

    #[test]
    fn a_bracket_that_never_closes_spends_the_budget() {
        // Each `@a(` scans to the end: the square of the length.
        let s = u(&"@a( ".repeat(5000));
        let mut scan = Scan::new(s.len());
        blank_razor_in_script(&s, &mut scan);
        assert!(scan.check().unwrap_err().starts_with("defer: scan-budget: "));
        // A few of them are read.
        let s = u(&"@a( ".repeat(200));
        let mut scan = Scan::new(s.len());
        let out = blank_razor_in_script(&s, &mut scan).unwrap();
        assert!(scan.check().is_ok());
        assert_eq!(String::from_utf16(&out).unwrap(), "0 ( ".repeat(200));
    }

    #[test]
    fn statements_nested_too_deep_defer() {
        let deep = |k: usize| format!("{}x();{}", "@if (a) { <text>".repeat(k), "</text> }".repeat(k));
        let mut scan = Scan::new(1 << 20);
        blank_razor_in_script(&u(&deep(MAX_NESTING)), &mut scan);
        assert!(scan.check().is_ok());
        let mut scan = Scan::new(1 << 20);
        blank_razor_in_script(&u(&deep(MAX_NESTING + 1)), &mut scan);
        assert!(scan.check().unwrap_err().starts_with("defer: nesting too deep for the native walker"));
    }
}
