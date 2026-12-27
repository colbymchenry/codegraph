//! `src/extraction/sfc-script.ts`, all of it, on UTF-16 code units: the
//! script and style elements of a single-file component (both hosts of the
//! markup scanner, Svelte and Astro, and the two element patterns the Vue and
//! Razor extractors read), the lines they cover, whether a `<script>` is
//! JavaScript and which grammar reads it, and the SFC's own file node.
//!
//! Every pattern is ported by hand: they hold the sticky flag, a
//! backreference, a lazy body or a lookahead, which the `regex` crate has not.
//! Each one is matched as the JavaScript engine matches it, and its comment
//! says how the backtracking resolves.
//!
//! The markup scanner (`sfcMarkupElements`) is linear in the reference except
//! in corners where a JavaScript engine rescans a line (an escaped quote after
//! an escaped quote, an attribute value that never closes, repeated many
//! times): the port counts its steps, and a scan past a budget of many times
//! the text's length defers the document (`defer: scan-budget`) instead of
//! spending what the reference spends.

use std::collections::BTreeMap;

use super::text::{is_ascii_letter, is_space, starts_with_ascii, trim, Occurrences, Text};

const NEWLINE: u16 = 10;
const DOUBLE_QUOTE: u16 = 34;
const DOLLAR: u16 = 36;
const SINGLE_QUOTE: u16 = 39;
const STAR: u16 = 42;
const SLASH: u16 = 47;
const LESS: u16 = 60;
const EQUALS: u16 = 61;
const GREATER: u16 = 62;
const BACKSLASH: u16 = 92;
const BACKTICK: u16 = 96;
const OPEN_BRACE: u16 = 123;
const CLOSE_BRACE: u16 = 125;

/// How many opening tags that never close one scan looks into.
const MAX_UNCLOSED_ELEMENTS: usize = 64;
/// How deep a template literal's `${…}` may nest in the scan.
const MAX_TEMPLATE_NESTING: usize = 64;

/// The hosts whose markup `sfcMarkupElements` reads.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Host {
    Svelte,
    Astro,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tag {
    Script,
    Style,
}

impl Tag {
    pub fn name(self) -> &'static str {
        match self {
            Tag::Script => "script",
            Tag::Style => "style",
        }
    }
    fn len(self) -> usize {
        self.name().len()
    }
}

/// `SfcMarkupElement`: a `<script>` or `<style>` element written in a
/// component's markup. Ranges are `[from, to)` in code units.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarkupElement {
    pub tag: Tag,
    /// The offset of its `<`.
    pub index: usize,
    /// Its opening tag's attributes, with the whitespace before them.
    pub attrs: (usize, usize),
    /// Its body (`contentIndex` is its start); none for a self-closing tag.
    pub content: Option<(usize, usize)>,
    /// The offset after its closing tag, or after `/>`.
    pub end: usize,
}

/// The closing tags `</tag\s*>` of one tag, as `[start, end)`, in order.
fn closing_tags(u: &[u16], tag: Tag) -> Vec<(usize, usize)> {
    let opener: &[u8] = match tag {
        Tag::Script => b"</script",
        Tag::Style => b"</style",
    };
    let occ = Occurrences::of(u, opener);
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(at) = occ.next(from) {
        from = at + 1;
        let mut k = at + opener.len();
        while k < u.len() && is_space(u[k]) {
            k += 1;
        }
        if u.get(k) == Some(&GREATER) {
            out.push((at, k + 1));
        }
    }
    out
}

/// The first of `closing` that starts at or after `from`.
fn closing_from(closing: &[(usize, usize)], from: usize) -> Option<(usize, usize)> {
    let k = closing.partition_point(|&(s, _)| s < from);
    closing.get(k).copied()
}

/// The tag whose name follows the `<` at `at`.
fn tag_at(u: &[u16], at: usize) -> Option<Tag> {
    if starts_with_ascii(u, at + 1, b"script") {
        Some(Tag::Script)
    } else if starts_with_ascii(u, at + 1, b"style") {
        Some(Tag::Style)
    } else {
        None
    }
}

/// The markup scanner's state (`sfcMarkupElements`' closures).
struct Scanner<'a> {
    u: &'a [u16],
    n: usize,
    host: Host,
    found: BTreeMap<usize, MarkupElement>,
    wasted: usize,
    limit: usize,
    unclosed_elements: usize,
    no_comment_end_from: usize,
    no_block_comment_end_from: usize,
    comment_ends: Occurrences,
    block_comment_ends: Occurrences,
    newlines: Occurrences,
    double_quotes: Occurrences,
    single_quotes: Occurrences,
    closing_script: Vec<(usize, usize)>,
    closing_style: Vec<(usize, usize)>,
    steps: u64,
    step_budget: u64,
}

impl Scanner<'_> {
    /// One step of work; false once the budget is spent (every step then ends).
    #[inline]
    fn step(&mut self) -> bool {
        self.steps += 1;
        self.steps <= self.step_budget
    }

    fn over(&self) -> bool {
        self.steps > self.step_budget
    }

    fn at(&self, i: usize) -> Option<u16> {
        self.u.get(i).copied()
    }

    fn comment_end(&mut self, at: usize) -> usize {
        if at >= self.no_comment_end_from {
            return at + 4;
        }
        match self.comment_ends.next(at + 4) {
            Some(end) => end + 3,
            None => {
                self.no_comment_end_from = self.no_comment_end_from.min(at);
                at + 4
            }
        }
    }

    /// `MARKUP_ELEMENT_AT` at `at`:
    /// `/<(script|style)(\s(?:[^>"']|"[^"]*"|'[^']*')*?)?(?:\/>|>(?<content>[\s\S]*?)<\/\1\s*>)/y`.
    ///
    /// With the attributes group (a `\s` after the name), the lazy items are
    /// taken one at a time and the ending is tried before each: `/>` there, or
    /// `>` and the first closing tag after it. An item is a unit that is not
    /// `>` or a quote, or a quoted run to the next same quote; each unit allows
    /// one item only, so nothing else backtracks, and a `>` with no closing
    /// tag after it, or a quote that never closes, fails the group. Without the
    /// group (no `\s` after the name), the ending is tried at once.
    fn element_at(&mut self, at: usize) -> Option<MarkupElement> {
        let tag = tag_at(self.u, at)?;
        let p0 = at + 1 + tag.len();
        let content_to = |s: &Self, from: usize| {
            let closing = match tag {
                Tag::Script => &s.closing_script,
                Tag::Style => &s.closing_style,
            };
            closing_from(closing, from)
        };
        if self.at(p0).is_some_and(is_space) {
            let mut q = p0 + 1;
            loop {
                if !self.step() {
                    return None;
                }
                let c = self.at(q)?;
                if c == SLASH && self.at(q + 1) == Some(GREATER) {
                    return Some(MarkupElement { tag, index: at, attrs: (p0, q), content: None, end: q + 2 });
                }
                if c == GREATER {
                    let (cs, ce) = content_to(self, q + 1)?;
                    return Some(MarkupElement { tag, index: at, attrs: (p0, q), content: Some((q + 1, cs)), end: ce });
                }
                q = match c {
                    DOUBLE_QUOTE => self.double_quotes.next(q + 1)? + 1,
                    SINGLE_QUOTE => self.single_quotes.next(q + 1)? + 1,
                    _ => q + 1,
                };
            }
        }
        if self.at(p0) == Some(SLASH) && self.at(p0 + 1) == Some(GREATER) {
            return Some(MarkupElement { tag, index: at, attrs: (p0, p0), content: None, end: p0 + 2 });
        }
        if self.at(p0) == Some(GREATER) {
            let (cs, ce) = content_to(self, p0 + 1)?;
            return Some(MarkupElement { tag, index: at, attrs: (p0, p0), content: Some((p0 + 1, cs)), end: ce });
        }
        None
    }

    /// The offset after the `<script>` or `<style>` element at `at`.
    fn element_end(&mut self, at: usize) -> Option<usize> {
        let is_script = starts_with_ascii(self.u, at + 1, b"script");
        if !is_script && !starts_with_ascii(self.u, at + 1, b"style") {
            return None;
        }
        if let Some(known) = self.found.get(&at) {
            return Some(known.end);
        }
        if self.unclosed_elements >= MAX_UNCLOSED_ELEMENTS {
            return None;
        }
        match self.element_at(at) {
            Some(element) => {
                let end = element.end;
                self.found.insert(at, element);
                Some(end)
            }
            None => {
                // Not this element's name (`<scripts>`), or an opening tag that never closes.
                let next = self.at(at + if is_script { 7 } else { 6 });
                if next.is_some_and(|c| c == GREATER || c == SLASH || c <= 32) {
                    self.unclosed_elements += 1;
                }
                None
            }
        }
    }

    /// Whether a `<script>` or `<style>` tag, opening or closing, starts at `at`.
    fn is_element_tag(&self, at: usize) -> bool {
        let name = if self.at(at + 1) == Some(SLASH) { at + 2 } else { at + 1 };
        let length = if starts_with_ascii(self.u, name, b"script") {
            6
        } else if starts_with_ascii(self.u, name, b"style") {
            5
        } else {
            return false;
        };
        self.at(name + length).is_some_and(|c| c == GREATER || c == SLASH || c <= 32)
    }

    /// The offset after the quoted JavaScript string at `at`: a string ends on its own line.
    fn string_end(&mut self, at: usize, quote: u16) -> Option<usize> {
        let mut j = at + 1;
        while j < self.n {
            if !self.step() {
                return None;
            }
            let c = self.u[j];
            if c == BACKSLASH {
                j += 1;
            } else if c == quote {
                return Some(j + 1);
            } else if c == NEWLINE {
                break;
            }
            j += 1;
        }
        None
    }

    /// The offset after the template literal at `at`.
    fn template_end(&mut self, at: usize, nesting: usize) -> Option<usize> {
        if nesting > MAX_TEMPLATE_NESTING || self.wasted > self.limit {
            return None;
        }
        let mut j = at + 1;
        while j < self.n {
            if !self.step() {
                return None;
            }
            let c = self.u[j];
            if c == BACKSLASH {
                j += 2;
            } else if c == BACKTICK {
                return Some(j + 1);
            } else if c == DOLLAR && self.at(j + 1) == Some(OPEN_BRACE) {
                match self.expression_end(j + 1, nesting + 1) {
                    Some(end) => j = end,
                    None => break,
                }
            } else {
                j += 1;
            }
        }
        self.wasted += j - at;
        None
    }

    /// The offset after the `}` that closes the `{` at `at`.
    fn expression_end(&mut self, at: usize, nesting: usize) -> Option<usize> {
        if self.wasted > self.limit {
            return None;
        }
        let mut open: usize = 0;
        let mut j = at;
        while j < self.n {
            if !self.step() {
                return None;
            }
            let c = self.u[j];
            match c {
                OPEN_BRACE => {
                    open += 1;
                    j += 1;
                }
                CLOSE_BRACE => {
                    j += 1;
                    // `--open === 0`: the scan starts on a `{`, so `open` is at least 1 here.
                    open = open.wrapping_sub(1);
                    if open == 0 {
                        return Some(j);
                    }
                }
                DOUBLE_QUOTE | SINGLE_QUOTE => {
                    j = self.string_end(j, c).unwrap_or(j + 1);
                }
                BACKTICK => {
                    j = self.template_end(j, nesting).unwrap_or(j + 1);
                }
                SLASH => {
                    let next = self.at(j + 1);
                    if next == Some(SLASH) {
                        j = self.newlines.next(j).unwrap_or(self.n);
                    } else if next == Some(STAR) {
                        let end = if j >= self.no_block_comment_end_from { None } else { self.block_comment_ends.next(j + 2) };
                        if end.is_none() {
                            self.no_block_comment_end_from = self.no_block_comment_end_from.min(j);
                        }
                        j = end.map_or(j + 2, |e| e + 2);
                    } else {
                        j += 1;
                    }
                }
                LESS => {
                    if self.host == Host::Astro {
                        if starts_with_ascii(self.u, j, b"<!--") {
                            j = self.comment_end(j);
                        } else {
                            j = self.element_end(j).unwrap_or(j + 1);
                        }
                    } else if self.is_element_tag(j) {
                        break;
                    } else {
                        j += 1;
                    }
                }
                _ => j += 1,
            }
        }
        self.wasted += j - at;
        None
    }

    /// The offset after the quoted attribute value at `at`.
    fn attribute_end(&mut self, at: usize, quote: u16) -> Option<usize> {
        let mut j = at + 1;
        while j < self.n {
            if !self.step() {
                return None;
            }
            let c = self.u[j];
            if c == quote {
                return Some(j + 1);
            }
            if c == OPEN_BRACE && self.host == Host::Svelte {
                // `class="row {odd ? "odd" : ''}"`: the expression may hold the quote.
                j = self.expression_end(j, 0).unwrap_or(j + 1);
            } else {
                j += 1;
            }
        }
        self.wasted += j - at;
        None
    }

    /// The offset after the tag that starts at `at`, or `at + 1` when no tag does (`a < b`).
    fn tag_end(&mut self, at: usize) -> usize {
        let mut j = at + 1;
        let mut c = self.at(j);
        if c == Some(SLASH) {
            j += 1;
            c = self.at(j);
        }
        if !c.is_some_and(is_ascii_letter) || self.wasted > self.limit {
            return at + 1;
        }
        // A quote opens a value only after `=`.
        let mut after_equals = false;
        j += 1;
        while j < self.n {
            if !self.step() {
                return at + 1;
            }
            let c = self.u[j];
            if c == GREATER {
                return j + 1;
            }
            // A second tag before this one closed: this was text.
            if c == LESS {
                break;
            }
            if c == OPEN_BRACE {
                if let Some(end) = self.expression_end(j, 0) {
                    j = end - 1;
                }
            } else if after_equals && (c == DOUBLE_QUOTE || c == SINGLE_QUOTE || (c == BACKTICK && self.host == Host::Astro)) {
                let end = if c == BACKTICK { self.template_end(j, 0) } else { self.attribute_end(j, c) };
                if let Some(end) = end {
                    j = end - 1;
                }
            }
            if c == EQUALS {
                after_equals = true;
            } else if c > 32 {
                after_equals = false;
            }
            j += 1;
        }
        self.wasted += j - at;
        at + 1
    }
}

/// The reason a scan stopped short: its work passed the budget.
pub const SCAN_BUDGET_DEFER: &str =
    "defer: scan-budget: the markup scan passed its work budget (a construct the reference rescans)";

/// `sfcMarkupElements(source, host)`: the `<script>` and `<style>` elements
/// of a Svelte or Astro file, those written as elements, in the order they
/// are written. `Err` is the scan-budget deferral.
pub fn markup_elements(text: &Text, host: Host) -> Result<Vec<MarkupElement>, String> {
    let u = text.units();
    let n = u.len();
    let mut s = Scanner {
        u,
        n,
        host,
        found: BTreeMap::new(),
        wasted: 0,
        limit: 4 * n + 4096,
        unclosed_elements: 0,
        no_comment_end_from: n + 1,
        no_block_comment_end_from: n + 1,
        comment_ends: Occurrences::of(u, b"-->"),
        block_comment_ends: Occurrences::of(u, b"*/"),
        newlines: Occurrences::of(u, b"\n"),
        double_quotes: Occurrences::of(u, b"\""),
        single_quotes: Occurrences::of(u, b"'"),
        closing_script: closing_tags(u, Tag::Script),
        closing_style: closing_tags(u, Tag::Style),
        steps: 0,
        step_budget: 64 * n as u64 + (1 << 20),
    };
    let mut i = if host == Host::Astro { astro_frontmatter_end(text) } else { 0 };
    while i < n {
        if !s.step() {
            break;
        }
        let c = u[i];
        if c == LESS {
            if starts_with_ascii(u, i, b"<!--") {
                i = s.comment_end(i);
                continue;
            }
            i = match s.element_end(i) {
                Some(end) => end,
                None => s.tag_end(i),
            };
        } else if c == OPEN_BRACE {
            i = s.expression_end(i, 0).unwrap_or(i + 1);
        } else {
            i += 1;
        }
    }
    if s.over() {
        return Err(SCAN_BUDGET_DEFER.to_string());
    }
    Ok(s.found.into_values().collect())
}

/// `astroFrontmatterEnd`: the offset after Astro's frontmatter, a `---` fence
/// on the first non-blank line and the next line that is one; 0 when there is
/// none or it never closes.
pub fn astro_frontmatter_end(text: &Text) -> usize {
    let u = text.units();
    let mut open = false;
    for (from, to) in text.lines() {
        if from >= u.len() {
            break;
        }
        let line = trim(&u[from..to]);
        let next = if to < u.len() { to + 1 } else { u.len() };
        let fence = line.len() == 3 && starts_with_ascii(line, 0, b"---");
        if open {
            if fence {
                return next;
            }
        } else if !line.is_empty() {
            if !fence {
                return 0;
            }
            open = true;
        }
    }
    0
}

/// `sfcElementLineRanges`: the lines (0-indexed, inclusive) of each element
/// with a body. Its `lineAt` counts on from where it last stopped, and moves
/// back when asked about an earlier offset (elements of an Astro file may
/// overlap): ported as it counts.
pub fn element_line_ranges(text: &Text, elements: &[MarkupElement]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut line = 0usize;
    let mut counted = 0usize;
    let mut line_at = |offset: usize| {
        line += text.newlines_between(counted, offset);
        counted = offset;
        line
    };
    for element in elements {
        if element.content.is_none() {
            continue;
        }
        let start = line_at(element.index);
        ranges.push((start, line_at(element.end)));
    }
    ranges
}

/// A match of `SFC_SCRIPT_ELEMENT` or `SFC_SCRIPT_OR_STYLE_ELEMENT`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ElementMatch {
    pub tag: Tag,
    pub index: usize,
    pub end: usize,
    /// Group of the attributes: `None` when it did not take part.
    pub attrs: Option<(usize, usize)>,
    /// The body; `None` for a self-closing tag.
    pub content: Option<(usize, usize)>,
}

/// Every match of `/<(tag)(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/\1\s*>)/g` over
/// `u`, for the tags given (`SFC_SCRIPT_ELEMENT` is `script` alone,
/// `SFC_SCRIPT_OR_STYLE_ELEMENT` both).
///
/// With the attributes group, the lazy `[^>]*?` stops at the first `>`: a `/`
/// right before it (after the `\s`) ends a self-closing tag, and otherwise
/// the `>` opens a body that ends at the first closing tag after it, or the
/// match fails there. Without the group, `/>` or `>` must follow the name.
pub fn element_matches(u: &[u16], tags: &[Tag]) -> Vec<ElementMatch> {
    let gts = Occurrences::of(u, b">");
    let opens = Occurrences::of(u, b"<");
    let closing: Vec<(Tag, Vec<(usize, usize)>)> = tags.iter().map(|&t| (t, closing_tags(u, t))).collect();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(at) = opens.next(from) {
        from = at + 1;
        let Some(tag) = tag_at(u, at).filter(|t| tags.contains(t)) else { continue };
        let close = &closing.iter().find(|(t, _)| *t == tag).expect("tag is listed").1;
        let p0 = at + 1 + tag.len();
        let found = if u.get(p0).is_some_and(|&c| is_space(c)) {
            gts.next(p0 + 1).and_then(|g| {
                if g >= p0 + 2 && u[g - 1] == SLASH {
                    Some(ElementMatch { tag, index: at, end: g + 1, attrs: Some((p0, g - 1)), content: None })
                } else {
                    closing_from(close, g + 1).map(|(cs, ce)| ElementMatch {
                        tag,
                        index: at,
                        end: ce,
                        attrs: Some((p0, g)),
                        content: Some((g + 1, cs)),
                    })
                }
            })
        } else if u.get(p0) == Some(&SLASH) && u.get(p0 + 1) == Some(&GREATER) {
            Some(ElementMatch { tag, index: at, end: p0 + 2, attrs: None, content: None })
        } else if u.get(p0) == Some(&GREATER) {
            closing_from(close, p0 + 1).map(|(cs, ce)| ElementMatch {
                tag,
                index: at,
                end: ce,
                attrs: None,
                content: Some((p0 + 1, cs)),
            })
        } else {
            None
        };
        if let Some(m) = found {
            from = m.end.max(at + 1);
            out.push(m);
        }
    }
    out
}

/// `sfcBlockLineRanges`: the lines (0-indexed, inclusive) of each
/// `<script>` and `<style>` element with a body.
pub fn block_line_ranges(text: &Text) -> Vec<(usize, usize)> {
    element_matches(text.units(), &[Tag::Script, Tag::Style])
        .into_iter()
        .filter(|m| m.content.is_some())
        .map(|m| {
            let start = text.newlines_before(m.index);
            (start, start + text.newlines_between(m.index, m.end))
        })
        .collect()
}

/// `isJavaScriptBlock(attrs)`: no `type`, or one a browser or a build step
/// runs. The type is the first match of
/// `/(?:^|\s)type\s*=\s*["']([^"']*)["']/i` (ASCII case only: without the
/// `u` flag no character outside ASCII folds to one inside), cut at `;`,
/// trimmed and lowercased. A type with a character outside ASCII is never
/// accepted: no such character lowercases to a letter the accepted types use
/// (the Kelvin sign's `k` is in none of them).
pub fn is_javascript_block(attrs: &[u16]) -> bool {
    let Some(value) = type_attribute(attrs) else { return true };
    let cut = match value.iter().position(|&c| c == b';' as u16) {
        Some(k) => &value[..k],
        None => value,
    };
    let t = trim(cut);
    if t.is_empty() {
        return true;
    }
    if t.iter().any(|&c| c > 127) {
        return false;
    }
    let lower: Vec<u8> = t.iter().map(|&c| (c as u8).to_ascii_lowercase()).collect();
    accepted_script_type(&lower)
}

/// The value of the first `type` attribute, as the pattern reads it.
fn type_attribute(u: &[u16]) -> Option<&[u16]> {
    let n = u.len();
    for p in 0..n {
        if p + 4 > n {
            break;
        }
        if !(p == 0 || is_space(u[p - 1])) {
            continue;
        }
        let word = &u[p..p + 4];
        if !word.iter().zip(b"type").all(|(&c, &b)| c < 128 && (c as u8).eq_ignore_ascii_case(&b)) {
            continue;
        }
        let mut j = p + 4;
        while j < n && is_space(u[j]) {
            j += 1;
        }
        if u.get(j) != Some(&EQUALS) {
            continue;
        }
        j += 1;
        while j < n && is_space(u[j]) {
            j += 1;
        }
        if !matches!(u.get(j), Some(&DOUBLE_QUOTE) | Some(&SINGLE_QUOTE)) {
            continue;
        }
        let start = j + 1;
        let mut k = start;
        while k < n && u[k] != DOUBLE_QUOTE && u[k] != SINGLE_QUOTE {
            k += 1;
        }
        if k < n {
            return Some(&u[start..k]);
        }
    }
    None
}

/// `/^(?:module|(?:(?:text|application)\/)?(?:x-)?(?:javascript|ecmascript|typescript|babel|jsx|tsx|js|ts)|text\/partytown)$/`.
fn accepted_script_type(t: &[u8]) -> bool {
    if t == b"module" || t == b"text/partytown" {
        return true;
    }
    let rest = t.strip_prefix(b"text/").or_else(|| t.strip_prefix(b"application/")).unwrap_or(t);
    let base = rest.strip_prefix(b"x-").unwrap_or(rest);
    matches!(base, b"javascript" | b"ecmascript" | b"typescript" | b"babel" | b"jsx" | b"tsx" | b"js" | b"ts")
}

/// The grammar a `<script>` block is read with (`sfcScriptLanguage`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ScriptLanguage {
    TypeScript,
    Tsx,
    JavaScript,
}

impl ScriptLanguage {
    pub fn name(self) -> &'static str {
        match self {
            ScriptLanguage::TypeScript => "typescript",
            ScriptLanguage::Tsx => "tsx",
            ScriptLanguage::JavaScript => "javascript",
        }
    }
}

/// The hosts `sfcScriptLanguage` is asked for: only Vue reads `tsx`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ScriptHost {
    Vue,
    Other,
}

/// `lang\s*=\s*["']` + one of `values` + `["']`, anywhere in `u`.
fn lang_attribute_is(u: &[u16], values: &[&[u8]]) -> bool {
    let occ = Occurrences::of(u, b"lang");
    let mut from = 0;
    while let Some(at) = occ.next(from) {
        from = at + 1;
        let mut j = at + 4;
        while j < u.len() && is_space(u[j]) {
            j += 1;
        }
        if u.get(j) != Some(&EQUALS) {
            continue;
        }
        j += 1;
        while j < u.len() && is_space(u[j]) {
            j += 1;
        }
        if !matches!(u.get(j), Some(&DOUBLE_QUOTE) | Some(&SINGLE_QUOTE)) {
            continue;
        }
        j += 1;
        // The alternatives in order; each is followed by any quote.
        for v in values {
            if starts_with_ascii(u, j, v) && matches!(u.get(j + v.len()), Some(&DOUBLE_QUOTE) | Some(&SINGLE_QUOTE)) {
                return true;
            }
        }
    }
    false
}

/// `sfcScriptLanguage(attrs, host)`: `TS_LANG_ATTR`
/// (`/lang\s*=\s*["'](ts|typescript)["']/`), then for Vue `TSX_LANG_ATTR`.
pub fn script_language(attrs: &[u16], host: ScriptHost) -> ScriptLanguage {
    if lang_attribute_is(attrs, &[b"ts", b"typescript"]) {
        return ScriptLanguage::TypeScript;
    }
    if host == ScriptHost::Vue && lang_attribute_is(attrs, &[b"tsx"]) {
        return ScriptLanguage::Tsx;
    }
    ScriptLanguage::JavaScript
}

/// `path.basename(filePath)`, as the platform's `path` module answers it.
pub fn basename(path: &str) -> &str {
    #[cfg(windows)]
    {
        basename_win32(path)
    }
    #[cfg(not(windows))]
    {
        basename_posix(path)
    }
}

/// `path.posix.basename`: the last segment, trailing `/` dropped. Called by
/// `basename` everywhere but Windows, and by the tests on every platform.
#[cfg_attr(windows, allow(dead_code))]
pub fn basename_posix(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "";
    }
    match trimmed.rfind('/') {
        Some(k) => &trimmed[k + 1..],
        None => trimmed,
    }
}

/// `path.win32.basename`: either separator, and a drive's `C:` is no segment.
#[allow(dead_code)]
pub fn basename_win32(path: &str) -> &str {
    let b = path.as_bytes();
    let start = if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' { 2 } else { 0 };
    let rest = &path[start..];
    let trimmed = rest.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "";
    }
    match trimmed.rfind(['/', '\\']) {
        Some(k) => &trimmed[k + 1..],
        None => trimmed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Text {
        Text::new(s)
    }

    fn summary(text: &Text, els: &[MarkupElement]) -> Vec<String> {
        els.iter()
            .map(|e| {
                let attrs = text.string(e.attrs.0, e.attrs.1);
                match e.content {
                    Some((a, b)) => format!("{}@{}[{}]{{{}}}..{}", e.tag.name(), e.index, attrs, text.string(a, b), e.end),
                    None => format!("{}@{}[{}]/..{}", e.tag.name(), e.index, attrs, e.end),
                }
            })
            .collect()
    }

    #[test]
    fn markup_elements_step_over_what_is_not_markup() {
        let src = "<script>a</script>\n{@html `<script>x</script>`}\n<!-- <script>c</script> -->\n<div title=\"<script>d</script>\"></div>\n<style lang=\"scss\">s</style>\n<script src=\"x.js\" />";
        let text = t(src);
        let got = summary(&text, &markup_elements(&text, Host::Svelte).unwrap());
        assert_eq!(
            got,
            vec![
                "script@0[]{a}..18".to_string(),
                format!("style@{}[ lang=\"scss\"]{{s}}..{}", src.find("<style").unwrap(), src.find("</style>").unwrap() + 8),
                format!("script@{}[ src=\"x.js\" ]/..{}", src.rfind("<script").unwrap(), src.len()),
            ]
        );
    }

    #[test]
    fn a_quoted_value_may_hold_a_greater_than() {
        let src = "<script lang=\"ts\" generics=\"T extends Record<string, unknown>\">let a</script>";
        let text = t(src);
        let els = markup_elements(&text, Host::Svelte).unwrap();
        assert_eq!(els.len(), 1);
        assert_eq!(text.string(els[0].content.unwrap().0, els[0].content.unwrap().1), "let a");
    }

    #[test]
    fn an_unclosed_script_is_text() {
        let text = t("<script>let a\n<p>{b()}</p>");
        assert!(markup_elements(&text, Host::Svelte).unwrap().is_empty());
    }

    #[test]
    fn line_ranges_count_on() {
        let text = t("a\n<script>\nb\n</script>\n<style/>\n<style>\n</style>");
        let els = markup_elements(&text, Host::Svelte).unwrap();
        assert_eq!(element_line_ranges(&text, &els), vec![(1, 3), (5, 6)]);
        assert_eq!(block_line_ranges(&text), vec![(1, 3), (5, 6)]);
    }

    #[test]
    fn element_patterns() {
        let text = t("<script setup lang=\"ts\">a</script><script src=x/><script>b</script ><scripts>");
        let m = element_matches(text.units(), &[Tag::Script]);
        assert_eq!(m.len(), 3);
        assert_eq!(m[0].attrs.map(|(a, b)| text.string(a, b)), Some(" setup lang=\"ts\"".to_string()));
        assert_eq!(m[1].content, None);
        assert_eq!(m[1].attrs.map(|(a, b)| text.string(a, b)), Some(" src=x".to_string()));
        assert_eq!(m[2].attrs, None);
        assert_eq!(m[2].content.map(|(a, b)| text.string(a, b)), Some("b".to_string()));
    }

    #[test]
    fn script_types() {
        let u = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
        for (attrs, want) in [
            ("", true),
            (" type=\"module\"", true),
            (" TYPE='text/javascript; charset=utf-8'", true),
            (" type=\"application/ld+json\"", false),
            (" data-type=\"x\" type=\"ts\"", true),
            (" data-type=\"x\"", true),
            (" type=\" \"", true),
            (" type=\"text/x-typescript\"", true),
            (" type=\"x-text/javascript\"", false),
            (" type=\"importmap\"", false),
            (" type=\"text/partytown\"", true),
            (" type=\"\u{212A}s\"", false),
            ("type=\"text/babel\"", true),
            (" type=\"module", true),
        ] {
            assert_eq!(is_javascript_block(&u(attrs)), want, "{attrs:?}");
        }
        assert_eq!(script_language(&u(" lang=\"ts\""), ScriptHost::Other), ScriptLanguage::TypeScript);
        assert_eq!(script_language(&u(" lang = 'typescript\""), ScriptHost::Other), ScriptLanguage::TypeScript);
        assert_eq!(script_language(&u(" lang=\"tsx\""), ScriptHost::Other), ScriptLanguage::JavaScript);
        assert_eq!(script_language(&u(" lang=\"tsx\""), ScriptHost::Vue), ScriptLanguage::Tsx);
        assert_eq!(script_language(&u(" lang=\"tsc\""), ScriptHost::Vue), ScriptLanguage::JavaScript);
    }

    #[test]
    fn frontmatter() {
        assert_eq!(astro_frontmatter_end(&t("\n  ---\nconst a = 1\n--- \n<p/>")), 24);
        assert_eq!(astro_frontmatter_end(&t("---\nx")), 0);
        assert_eq!(astro_frontmatter_end(&t("<p/>\n---\n---")), 0);
    }

    #[test]
    fn basenames() {
        assert_eq!(basename_posix("src/a/B.svelte"), "B.svelte");
        assert_eq!(basename_posix("B.svelte/"), "B.svelte");
        assert_eq!(basename_posix("/"), "");
        assert_eq!(basename_posix("a\\b.svelte"), "a\\b.svelte");
        assert_eq!(basename_win32("C:\\a\\b.svelte"), "b.svelte");
        assert_eq!(basename_win32("C:x"), "x");
        assert_eq!(basename_win32("a/b\\"), "b");
    }
}
