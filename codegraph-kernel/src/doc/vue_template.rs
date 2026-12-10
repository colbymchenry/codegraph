//! `src/extraction/vue-template-calls.ts`, line for line, on UTF-16 code
//! units: the calls written in a Vue component's root `<template>`.
//!
//! The text is masked first (every `<script>` and `<style>` element with a
//! body, then every `<!-- … -->`, each unit but `\n` turned to a space, so a
//! surrogate pair is two spaces), the root `<template>` is found by depth, and
//! its markup is scanned tag by tag; each expression Vue compiles (`{{ }}`, a
//! directive's value, `v-for`'s source) is read by the small lexer
//! `scanExpression`.
//!
//! Every pattern is ported by hand and matched as the JavaScript engine
//! matches it (each comment says how the backtracking resolves). Where the
//! reference reads a character past an expression's end (`s[q]`, `s[i + 1]`),
//! the port reads the same position of the whole masked text.
//!
//! Two corners cost the reference more than the text's length: a `/` read as
//! a regex that is none (it rescans to its line's end, again for each such
//! `/`), and a `<template` whose quote never closes (rescanned from each such
//! tag). The port counts its steps and defers past a budget (`scan-budget`).
//! The reference recurses once per template literal nested in a `${…}`; at
//! about a thousand levels its stack overflows and the extractor writes its
//! catch-all error, which the port cannot write: it defers far below that.

use std::collections::HashMap;

use super::sfc::{self, Tag};
use super::text::{is_space, is_word, starts_with_ascii, Occurrences, Text};

/// The deferral of a scan past its budget or its nesting cap.
pub const VUE_SCAN_BUDGET_DEFER: &str = "defer: scan-budget: a Vue scan passed its work budget (a construct the reference rescans)";
pub const VUE_SCAN_NESTING_DEFER: &str =
    "defer: scan-budget: a Vue scan passed its nesting cap (template literals nested where the reference's stack may overflow)";

/// How deep the scans' own recursion may go (each nested template literal
/// takes one to three levels; the reference overflowed at about a thousand
/// template literals, measured on Node 22).
pub const MAX_NESTING: usize = 256;

/// A step counter shared by the scans of one document.
pub struct Budget {
    steps: u64,
    limit: u64,
}

impl Budget {
    pub fn for_len(n: usize) -> Budget {
        Budget { steps: 0, limit: 64 * n as u64 + (1 << 20) }
    }

    #[inline]
    pub fn step(&mut self) -> Result<(), String> {
        self.add(1)
    }

    #[inline]
    pub fn add(&mut self, k: usize) -> Result<(), String> {
        self.steps += k as u64;
        if self.steps > self.limit {
            Err(VUE_SCAN_BUDGET_DEFER.to_string())
        } else {
            Ok(())
        }
    }
}

const VOID_ELEMENTS: [&str; 14] = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];

const TEMPLATE_GLOBALS: &[&str] = &[
    "Infinity", "undefined", "NaN", "isFinite", "isNaN", "parseFloat", "parseInt", "decodeURI", "decodeURIComponent", "encodeURI",
    "encodeURIComponent", "Math", "Number", "Date", "Array", "Object", "Boolean", "String", "RegExp", "Map", "Set", "JSON", "Intl",
    "BigInt", "console", "Error", "Symbol",
];

const KEYWORDS: &[&str] = &[
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "throw", "try", "catch", "finally",
    "function", "class", "new", "delete", "typeof", "void", "instanceof", "in", "of", "var", "let", "const", "this", "super", "import",
    "export", "await", "async", "yield", "with", "debugger", "true", "false", "null", "undefined",
];

fn is_keyword(w: &str) -> bool {
    KEYWORDS.contains(&w)
}

fn is_value_keyword(w: &str) -> bool {
    matches!(w, "this" | "super" | "true" | "false" | "null" | "undefined")
}

/// `[A-Za-z_$]`.
#[inline]
fn is_ident_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// `[\w$]`.
#[inline]
fn is_ident_char(c: u16) -> bool {
    is_word(c) || c == b'$' as u16
}

#[inline]
fn is_digit(c: u16) -> bool {
    (0x30..=0x39).contains(&c)
}

const GT: u16 = b'>' as u16;
const SLASH: u16 = b'/' as u16;
const DQ: u16 = b'"' as u16;
const SQ: u16 = b'\'' as u16;
const BT: u16 = b'`' as u16;
const EQ: u16 = b'=' as u16;
const NL: u16 = b'\n' as u16;
const BS: u16 = b'\\' as u16;

/// `IDENTIFIERS` (`/[A-Za-z_$][\w$]*/g`) over `u`: every match, in order.
pub fn identifiers(u: &[u16]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < u.len() {
        if is_ident_start(u[i]) {
            let mut j = i + 1;
            while j < u.len() && is_ident_char(u[j]) {
                j += 1;
            }
            out.push(String::from_utf16_lossy(&u[i..j]));
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// The text with every `<script>` / `<style>` element that has a body, and
/// then every HTML comment, blanked unit by unit (`\n` kept).
pub fn masked(u: &[u16]) -> Vec<u16> {
    let blank = |m: &mut [u16]| {
        for x in m.iter_mut() {
            if *x != NL {
                *x = b' ' as u16;
            }
        }
    };
    let mut m = u.to_vec();
    // `.replace(SFC_SCRIPT_OR_STYLE_ELEMENT, (m) => sfcElementHasBody(m) ? blank(m) : m)`:
    // a match ending in `/>` is the self-closing one, and only it (a body
    // ends in `</script\s*>`).
    for e in sfc::element_matches(u, &[Tag::Script, Tag::Style]) {
        if e.content.is_some() {
            blank(&mut m[e.index..e.end]);
        }
    }
    // `.replace(/<!--[\s\S]*?-->/g, blank)` on that: from each `<!--`, the
    // first `-->` at or after its end; the search goes on after the match.
    // An opener with none after it has none for any later opener either.
    let opens = Occurrences::of(&m, b"<!--");
    let closes = Occurrences::of(&m, b"-->");
    let mut from = 0;
    while let Some(p) = opens.next(from) {
        match closes.next(p + 4) {
            Some(q) => {
                blank(&mut m[p..q + 3]);
                from = q + 3;
            }
            None => break,
        }
    }
    m
}

/// The masked text and the lookups its scans share.
struct Src<'a> {
    s: &'a [u16],
    newlines: Occurrences,
    block_ends: Occurrences,
    double_quotes: Occurrences,
    single_quotes: Occurrences,
}

impl Src<'_> {
    /// `s[i]`, undefined past the end.
    #[inline]
    fn at(&self, i: usize) -> Option<u16> {
        self.s.get(i).copied()
    }

    #[inline]
    fn is(&self, i: usize, c: u8) -> bool {
        self.at(i) == Some(c as u16)
    }
}

/// `rootTemplate`: the content range of the root `<template>`, or none (no
/// root, or one in a language other than HTML).
///
/// `/<(\/?)template(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/g`: each item is
/// a unit that is no `>` and no quote, or a quoted run to the next same
/// quote; the items' first units tell them apart and each has one way to
/// match, so the greedy run ends at the first `>` outside quotes, and a quote
/// with no same quote after it fails the match at that `<` (giving items back
/// leaves a non-`>` before `>`). `(\/?)` takes the `/` when it is there (left
/// out, `template` would have to match at the `/`).
fn root_template(src: &Src, budget: &mut Budget) -> Result<Option<(usize, usize)>, String> {
    let s = src.s;
    let lts = Occurrences::of(s, b"<");
    let mut from = 0;
    let mut start: Option<usize> = None;
    let mut depth: usize = 0;
    while let Some(at) = lts.next(from) {
        from = at + 1;
        budget.step()?;
        let closing = src.is(at + 1, b'/');
        let name = if closing { at + 2 } else { at + 1 };
        if !starts_with_ascii(s, name, b"template") {
            continue;
        }
        let after = name + 8;
        match src.at(after) {
            Some(c) if is_space(c) || c == SLASH || c == GT => {}
            _ => continue,
        }
        // The items, to the `>`.
        let mut q = after;
        let gt = loop {
            budget.step()?;
            match src.at(q) {
                None => break None,
                Some(GT) => break Some(q),
                Some(DQ) => match src.double_quotes.next(q + 1) {
                    Some(e) => {
                        budget.add(e - q)?;
                        q = e + 1;
                    }
                    None => break None,
                },
                Some(SQ) => match src.single_quotes.next(q + 1) {
                    Some(e) => {
                        budget.add(e - q)?;
                        q = e + 1;
                    }
                    None => break None,
                },
                Some(_) => q += 1,
            }
        };
        let Some(gt) = gt else { continue };
        from = gt + 1;
        let attrs = &s[after..gt];
        let self_closing = trim_end(attrs).last() == Some(&SLASH);
        match start {
            None => {
                if closing || self_closing {
                    continue;
                }
                if let Some(lang) = lang_attribute(attrs) {
                    if !lang.eq_ignore_ascii_case(b"html") {
                        return Ok(None);
                    }
                }
                start = Some(gt + 1);
                depth = 1;
            }
            Some(st) => {
                if closing {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(Some((st, at)));
                    }
                } else if !self_closing {
                    depth += 1;
                }
            }
        }
    }
    Ok(start.map(|st| (st, s.len())))
}

/// JavaScript's `trimEnd()`.
fn trim_end(u: &[u16]) -> &[u16] {
    let end = u.iter().rposition(|&c| !is_space(c)).map_or(0, |k| k + 1);
    &u[..end]
}

/// `/\blang\s*=\s*["']?([\w-]+)/.exec(attrs)?.[1]`, as ASCII bytes.
///
/// From each `lang` with `\b` before it: the `\s*`s are greedy and giving
/// one back puts a space where `=` or the value must start; the optional
/// quote is taken when there, and leaving it out puts the quote where
/// `[\w-]` must match. So the value is the run of `[\w-]` after it, and an
/// empty run fails this `lang` (the search goes on to the next).
fn lang_attribute(u: &[u16]) -> Option<Vec<u8>> {
    let occ = Occurrences::of(u, b"lang");
    let mut from = 0;
    while let Some(at) = occ.next(from) {
        from = at + 1;
        if at > 0 && is_word(u[at - 1]) {
            continue;
        }
        let mut j = at + 4;
        while j < u.len() && is_space(u[j]) {
            j += 1;
        }
        if u.get(j) != Some(&EQ) {
            continue;
        }
        j += 1;
        while j < u.len() && is_space(u[j]) {
            j += 1;
        }
        if matches!(u.get(j), Some(&DQ) | Some(&SQ)) {
            j += 1;
        }
        let v = j;
        while j < u.len() && (is_word(u[j]) || u[j] == b'-' as u16) {
            j += 1;
        }
        if j > v {
            return Some(u[v..j].iter().map(|&c| c as u8).collect());
        }
    }
    None
}

/// An attribute of an opening tag: its name, and its value's range (`None`
/// for an attribute without `=`).
struct Attr {
    name: (usize, usize),
    value: Option<(usize, usize)>,
}

struct OpenTag {
    name: (usize, usize),
    attrs: Vec<Attr>,
    close: usize,
    self_closing: bool,
}

/// `parseOpenTag(s, at, end)`: quote-aware; a value that never closes (or
/// closes past `end`) runs to `end`.
fn parse_open_tag(src: &Src, at: usize, end: usize, budget: &mut Budget) -> Result<OpenTag, String> {
    let s = src.s;
    let mut p = at + 1;
    let name_start = p;
    // `/[\s/>]/`.
    let stops_name = |c: u16| is_space(c) || c == SLASH || c == GT;
    while p < end && !stops_name(s[p]) {
        p += 1;
    }
    budget.add(p - at)?;
    let name = (name_start, p);
    let mut attrs = Vec::new();
    while p < end {
        budget.step()?;
        while p < end && is_space(s[p]) {
            p += 1;
        }
        if p >= end {
            break;
        }
        let c = s[p];
        if c == GT {
            return Ok(OpenTag { name, attrs, close: p + 1, self_closing: false });
        }
        if c == SLASH && src.is(p + 1, b'>') {
            return Ok(OpenTag { name, attrs, close: p + 2, self_closing: true });
        }
        let attr_start = p;
        // `/[\s"'>/=]/`.
        while p < end && !(is_space(s[p]) || matches!(s[p], DQ | SQ | GT | SLASH | EQ)) {
            p += 1;
        }
        if p == attr_start {
            p += 1; // a stray `/`, quote or `=`
            continue;
        }
        budget.add(p - attr_start)?;
        let attr_name = (attr_start, p);
        let mut q = p;
        while q < end && is_space(s[q]) {
            q += 1;
        }
        if src.at(q) != Some(EQ) {
            attrs.push(Attr { name: attr_name, value: None });
            continue;
        }
        q += 1;
        while q < end && is_space(s[q]) {
            q += 1;
        }
        let quote = src.at(q);
        if quote == Some(DQ) || quote == Some(SQ) {
            let occ = if quote == Some(DQ) { &src.double_quotes } else { &src.single_quotes };
            let value_end = match occ.next(q + 1) {
                Some(cq) if cq <= end => cq,
                _ => end,
            };
            budget.add(value_end.saturating_sub(q))?;
            attrs.push(Attr { name: attr_name, value: Some((q + 1, value_end.max(q + 1))) });
            // `s.slice(q + 1, valueEnd)` is empty when `valueEnd` < `q + 1`
            // (a quote at `end` itself): `valueStart` stays `q + 1`.
            p = value_end + 1;
        } else {
            let value_start = q;
            while q < end && !(is_space(s[q]) || s[q] == GT) {
                q += 1;
            }
            budget.add(q - value_start)?;
            attrs.push(Attr { name: attr_name, value: Some((value_start, q)) });
            p = q;
        }
    }
    Ok(OpenTag { name, attrs, close: end, self_closing: false })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Directive {
    For,
    Slot,
    On,
    Expr,
}

/// `directiveKind(name)`.
fn directive_kind(name: &[u16]) -> Option<Directive> {
    let eq = |a: &[u8]| name.len() == a.len() && starts_with_ascii(name, 0, a);
    let starts = |a: &[u8]| starts_with_ascii(name, 0, a);
    if eq(b"v-for") {
        return Some(Directive::For);
    }
    if starts(b"#") || eq(b"v-slot") || starts(b"v-slot:") || eq(b"slot-scope") || eq(b"scope") {
        return Some(Directive::Slot);
    }
    if starts(b"@") || eq(b"v-on") || starts(b"v-on:") {
        return Some(Directive::On);
    }
    if starts(b":") || starts(b".") || starts(b"v-") {
        return Some(Directive::Expr);
    }
    None
}

/// `FOR_ALIAS.exec(value)`: `/([\s\S]*?)\s+(?:in|of)\s+(\S[\s\S]*)/` →
/// (aliases' end, source's start), offsets into `v`.
///
/// The lazy group grows from the first position; at each length `L` the rest
/// is tried: `\s+` takes the whole run of spaces at `L` (giving one back puts
/// a space where `in`/`of` must start), then `in` or `of`, then a run of
/// spaces that a non-space follows (`\s+` greedy, and giving one back puts a
/// space where `\S` must match). The group can match anything, so the match
/// starts at 0 whenever any `L` works, and the group is the shortest.
fn for_alias(v: &[u16]) -> Option<(usize, usize)> {
    let n = v.len();
    let mut l = 0;
    while l < n {
        if !is_space(v[l]) {
            l += 1;
            continue;
        }
        // The run of spaces from `l` (every `L` inside it ends the same way).
        let mut r = l;
        while r < n && is_space(v[r]) {
            r += 1;
        }
        if starts_with_ascii(v, r, b"in") || starts_with_ascii(v, r, b"of") {
            let mut k = r + 2;
            let spaces = k;
            while k < n && is_space(v[k]) {
                k += 1;
            }
            if k > spaces && k < n {
                return Some((l, k));
            }
        }
        l = r;
    }
    None
}

/// The scan's frames: each open element's tag (lowercased, as the closing
/// tag search compares it), the names it binds, and `v-pre`.
struct Frames {
    stack: Vec<Frame>,
    /// How many frames bind each name (`stack.some(f => f.locals?.has(n))`).
    locals: HashMap<String, usize>,
    /// The frames of each lowercased tag, bottom to top.
    by_tag: HashMap<String, Vec<usize>>,
    pre: usize,
}

struct Frame {
    lower: String,
    locals: Vec<String>,
    pre: bool,
}

impl Frames {
    fn in_scope(&self, name: &str) -> bool {
        self.locals.get(name).is_some_and(|&k| k > 0)
    }

    fn push(&mut self, lower: String, locals: Vec<String>, pre: bool) {
        let idx = self.stack.len();
        for l in &locals {
            *self.locals.entry(l.clone()).or_insert(0) += 1;
        }
        if pre {
            self.pre += 1;
        }
        self.by_tag.entry(lower.clone()).or_default().push(idx);
        self.stack.push(Frame { lower, locals, pre });
    }

    /// `stack.length = k` for the topmost frame whose tag lowercases as `lower` does.
    fn close(&mut self, lower: &str) {
        let Some(&k) = self.by_tag.get(lower).and_then(|v| v.last()) else { return };
        while self.stack.len() > k {
            let f = self.stack.pop().expect("a frame");
            for l in &f.locals {
                if let Some(c) = self.locals.get_mut(l) {
                    *c -= 1;
                }
            }
            if f.pre {
                self.pre -= 1;
            }
            if let Some(v) = self.by_tag.get_mut(&f.lower) {
                v.pop();
            }
        }
    }
}

/// JavaScript's `toLowerCase()` on a tag name (ASCII by the quick path).
fn lower(u: &[u16]) -> String {
    if u.iter().all(|&c| c < 128) {
        u.iter().map(|&c| (c as u8).to_ascii_lowercase() as char).collect()
    } else {
        String::from_utf16_lossy(u).to_lowercase()
    }
}

/// The calls of `vueTemplateCalls(source)`, `(callee, offset)`, sorted by
/// offset (stably). `Err` is a deferral.
pub fn template_calls(text: &Text) -> Result<Vec<(String, usize)>, String> {
    let m = masked(text.units());
    let src = Src {
        s: &m,
        newlines: Occurrences::of(&m, b"\n"),
        block_ends: Occurrences::of(&m, b"*/"),
        double_quotes: Occurrences::of(&m, b"\""),
        single_quotes: Occurrences::of(&m, b"'"),
    };
    let mut budget = Budget::for_len(m.len());
    let Some((start, end)) = root_template(&src, &mut budget)? else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    scan_markup(&src, start, end, &mut out, &mut budget)?;
    // `calls.sort((a, b) => a.offset - b.offset)`: stable.
    out.sort_by_key(|c: &(String, usize)| c.1);
    Ok(out)
}

/// `scanMarkup(s, start, end, out)`.
fn scan_markup(src: &Src, start: usize, end: usize, out: &mut Vec<(String, usize)>, budget: &mut Budget) -> Result<(), String> {
    let s = src.s;
    let mustaches = Occurrences::of(s, b"{{");
    let mustache_ends = Occurrences::of(s, b"}}");
    let lts = Occurrences::of(s, b"<");
    let mut frames = Frames { stack: Vec::new(), locals: HashMap::new(), by_tag: HashMap::new(), pre: 0 };
    let mut next_mustache: Option<usize> = None;
    let mut i = start;
    while i < end {
        budget.step()?;
        if next_mustache.is_none_or(|nm| nm < i) {
            next_mustache = Some(match mustaches.next(i) {
                Some(mu) if mu < end => mu,
                _ => end,
            });
        }
        let nm = next_mustache.expect("set above");
        let next_tag = match lts.next(i) {
            Some(lt) if lt < end => lt,
            _ => end,
        };
        if nm < next_tag {
            // A `{{ }}` interpolation runs to the first `}}`.
            let expr_end = match mustache_ends.next(nm + 2) {
                Some(close) if close <= end => close,
                _ => end,
            };
            if frames.pre == 0 {
                let local = |n: &str| frames.in_scope(n);
                scan_expression(src, nm + 2, expr_end, &local, out, budget, 0)?;
            }
            i = expr_end + 2;
            continue;
        }
        if next_tag >= end {
            break;
        }

        // `/<\/([A-Za-z][^\s/>]*)\s*>/y` at the `<`: the name's run takes every
        // unit that is no space, `/` or `>`; giving one back puts a unit of the
        // run where `\s*>` must match, which it cannot. So: the whole run, the
        // spaces after it, and `>`.
        if src.is(next_tag + 1, b'/') && src.at(next_tag + 2).is_some_and(super::text::is_ascii_letter) {
            let mut r = next_tag + 3;
            while r < s.len() && !(is_space(s[r]) || s[r] == SLASH || s[r] == GT) {
                r += 1;
            }
            let mut k = r;
            while k < s.len() && is_space(s[k]) {
                k += 1;
            }
            budget.add(k - next_tag)?;
            if src.at(k) == Some(GT) {
                frames.close(&lower(&s[next_tag + 2..r]));
                i = k + 1;
                continue;
            }
        }
        if !src.at(next_tag + 1).is_some_and(super::text::is_ascii_letter) {
            i = next_tag + 1; // a `<` in text, not a tag
            continue;
        }

        let tag = parse_open_tag(src, next_tag, end, budget)?;
        i = tag.close;
        // Names this element binds for itself and its subtree.
        let mut own: Option<std::collections::HashSet<String>> = None;
        let mut pre = false;
        let mut for_source: Option<(usize, usize)> = None;
        for a in &tag.attrs {
            let name = &s[a.name.0..a.name.1];
            if name.len() == 5 && starts_with_ascii(name, 0, b"v-pre") {
                pre = true;
            }
            let Some((vs, ve)) = a.value else { continue };
            match directive_kind(name) {
                Some(Directive::For) => {
                    if let Some((alias_end, source_start)) = for_alias(&s[vs..ve]) {
                        own.get_or_insert_with(Default::default).extend(identifiers(&s[vs..vs + alias_end]));
                        // `start: valueStart + value.length - fm[2].length`.
                        for_source = Some((vs + source_start, ve));
                    }
                }
                Some(Directive::Slot) => {
                    own.get_or_insert_with(Default::default).extend(identifiers(&s[vs..ve]));
                }
                _ => {}
            }
            budget.add(ve - vs)?;
        }
        if !pre && frames.pre == 0 {
            let local = |n: &str| own.as_ref().is_some_and(|o| o.contains(n)) || frames.in_scope(n);
            for a in &tag.attrs {
                let Some((vs, ve)) = a.value else { continue };
                match directive_kind(&s[a.name.0..a.name.1]) {
                    Some(Directive::Expr) | Some(Directive::On) => scan_expression(src, vs, ve, &local, out, budget, 0)?,
                    Some(Directive::For) => {
                        if let Some((fs, fe)) = for_source {
                            scan_expression(src, fs, fe, &local, out, budget, 0)?;
                        }
                    }
                    _ => {}
                }
            }
        }
        let tag_lower = lower(&s[tag.name.0..tag.name.1]);
        if !tag.self_closing && !VOID_ELEMENTS.contains(&tag_lower.as_str()) {
            frames.push(tag_lower, own.map(|o| o.into_iter().collect()).unwrap_or_default(), pre);
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Prev {
    Start,
    Operand,
    Dot,
    New,
    Decl,
}

struct Paren {
    open: usize,
    call: Option<usize>,
    params: bool,
}

/// `skipWs(k)`: bounded by `end`.
#[inline]
fn skip_ws(s: &[u16], mut k: usize, end: usize) -> usize {
    while k < end && is_space(s[k]) {
        k += 1;
    }
    k
}

/// `scanExpression(s, start, end, outerLocal, out)`. `depth` counts the
/// recursion through template literals.
#[allow(clippy::too_many_arguments)]
fn scan_expression(
    src: &Src,
    start: usize,
    end: usize,
    outer_local: &dyn Fn(&str) -> bool,
    out: &mut Vec<(String, usize)>,
    budget: &mut Budget,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_NESTING {
        return Err(VUE_SCAN_NESTING_DEFER.to_string());
    }
    let s = src.s;
    let mut params: std::collections::HashSet<String> = std::collections::HashSet::new();
    // (name, offset, dropped)
    let mut found: Vec<(String, usize, bool)> = Vec::new();
    let mut parens: Vec<Paren> = Vec::new();
    let mut last_group: Option<(usize, usize)> = None;
    let mut last_ident = String::new();
    let mut function_pending = false;
    let mut prev = Prev::Start;
    let word_end = |mut k: usize| {
        while k < end && is_ident_char(s[k]) {
            k += 1;
        }
        k
    };

    let mut i = start;
    while i < end {
        budget.step()?;
        let c = s[i];
        if is_space(c) {
            i += 1;
            continue;
        }
        if c == DQ || c == SQ {
            i = skip_string(s, i, end, budget)?;
            prev = Prev::Operand;
            continue;
        }
        if c == BT {
            let mut subs = Vec::new();
            i = skip_template_literal(src, i, end, Some(&mut subs), budget, depth + 1)?;
            {
                let local = |n: &str| params.contains(n) || outer_local(n);
                for (a, b) in subs {
                    scan_expression(src, a, b, &local, out, budget, depth + 1)?;
                }
            }
            prev = Prev::Operand;
            continue;
        }
        if c == SLASH {
            if src.is(i + 1, b'/') {
                i = match src.newlines.next(i) {
                    Some(nl) if nl <= end => nl,
                    _ => end,
                };
                continue;
            }
            if src.is(i + 1, b'*') {
                i = match src.block_ends.next(i + 2) {
                    Some(close) if close <= end => close + 2,
                    _ => end,
                };
                continue;
            }
            if prev != Prev::Operand {
                i = skip_regex(s, i, end, budget)?;
                prev = Prev::Operand;
                continue;
            }
            i += 1;
            prev = Prev::Start;
            continue;
        }
        if is_digit(c) || (c == b'.' as u16 && src.at(i + 1).is_some_and(is_digit)) {
            i += 1;
            while i < end && (is_word(s[i]) || s[i] == b'.' as u16) {
                i += 1;
            }
            prev = Prev::Operand;
            continue;
        }
        if is_ident_start(c) {
            let w_end = word_end(i);
            let word = String::from_utf16_lossy(&s[i..w_end]);
            if prev == Prev::Dot {
                // A member tail of something that is not a plain path.
                i = w_end;
                prev = Prev::Operand;
                last_ident.clear();
                continue;
            }
            if is_keyword(&word) {
                i = w_end;
                last_ident.clear();
                if word == "new" {
                    prev = Prev::New;
                } else if word == "function" || word == "class" {
                    prev = Prev::Decl;
                    if word == "function" {
                        function_pending = true;
                    }
                } else {
                    prev = if is_value_keyword(&word) { Prev::Operand } else { Prev::Start };
                }
                continue;
            }
            if prev == Prev::Decl {
                i = w_end;
                prev = Prev::Operand;
                continue;
            }
            // The member path rooted here: `a`, `a.b.c`, `a?.b`, TS `a!.b`.
            let mut segments: Vec<(usize, usize)> = vec![(i, w_end)];
            let mut p = w_end;
            loop {
                budget.step()?;
                let mut q = skip_ws(s, p, end);
                if src.is(q, b'!') && src.is(q + 1, b'.') {
                    q += 1;
                }
                let r = if src.is(q, b'.') && !src.is(q + 1, b'.') {
                    skip_ws(s, q + 1, end)
                } else if src.is(q, b'?') && src.is(q + 1, b'.') && !src.at(q + 2).is_some_and(is_digit) {
                    skip_ws(s, q + 2, end)
                } else {
                    break;
                };
                if !src.at(r).is_some_and(is_ident_start) {
                    break;
                }
                let seg_end = word_end(r);
                segments.push((r, seg_end));
                p = seg_end;
            }
            // Called? `path(`, or optionally `path?.(`.
            let mut q = skip_ws(s, p, end);
            if src.is(q, b'?') && src.is(q + 1, b'.') && src.is(skip_ws(s, q + 2, end), b'(') {
                q = skip_ws(s, q + 2, end);
            }
            if src.is(q, b'(') {
                let mut call = None;
                let root = &word;
                if prev != Prev::New
                    && !root.starts_with('$')
                    && !TEMPLATE_GLOBALS.contains(&root.as_str())
                    && !params.contains(root.as_str())
                    && !outer_local(root)
                {
                    let name: Vec<String> = segments.iter().map(|&(a, b)| String::from_utf16_lossy(&s[a..b])).collect();
                    found.push((name.join("."), i, false));
                    call = Some(found.len() - 1);
                }
                parens.push(Paren { open: q, call, params: false });
                i = q + 1;
                prev = Prev::Start;
                last_ident.clear();
                continue;
            }
            i = p;
            prev = Prev::Operand;
            if segments.len() == 1 {
                last_ident = word;
            } else {
                last_ident.clear();
            }
            continue;
        }
        // Punctuation.
        if c == b'(' as u16 {
            parens.push(Paren { open: i, call: None, params: function_pending });
            function_pending = false;
            i += 1;
            prev = Prev::Start;
            continue;
        }
        if c == b')' as u16 {
            if let Some(paren) = parens.pop() {
                last_group = Some((paren.open, i));
                if paren.params {
                    for id in identifiers(&s[paren.open + 1..i]) {
                        params.insert(id);
                    }
                }
                // `{ fmt(v) { … } }`: an object literal's method, not a call.
                if let Some(call) = paren.call {
                    if src.is(skip_ws(s, i + 1, end), b'{') {
                        found[call].2 = true;
                    }
                }
            }
            i += 1;
            prev = Prev::Operand;
            last_ident.clear();
            continue;
        }
        if c == EQ && src.is(i + 1, b'>') {
            // Arrow parameters: `(a, { b }) =>` or `a =>`.
            if !last_ident.is_empty() {
                params.insert(last_ident.clone());
            } else if let Some((open, close)) = last_group {
                if Some(close) == previous_non_ws(s, i, start) {
                    for id in identifiers(&s[open + 1..close]) {
                        params.insert(id);
                    }
                }
            }
            i += 2;
            prev = Prev::Start;
            last_ident.clear();
            continue;
        }
        if c == b'.' as u16 {
            if src.is(i + 1, b'.') && src.is(i + 2, b'.') {
                i += 3;
                prev = Prev::Start;
            } else {
                i += 1;
                prev = Prev::Dot;
            }
            last_ident.clear();
            continue;
        }
        if c == b'?' as u16 && src.is(i + 1, b'.') && !src.at(i + 2).is_some_and(is_digit) {
            i += 2;
            prev = Prev::Dot;
            last_ident.clear();
            continue;
        }
        i += 1;
        prev = if c == b']' as u16 || c == b'}' as u16 { Prev::Operand } else { Prev::Start };
        last_ident.clear();
    }

    for (name, offset, dropped) in found {
        if !dropped {
            out.push((name, offset));
        }
    }
    Ok(())
}

/// `previousNonWs(s, i, floor)`: `None` for `floor - 1` (no such unit at or
/// after `floor`), which no group's close equals.
fn previous_non_ws(s: &[u16], i: usize, floor: usize) -> Option<usize> {
    let mut k = i;
    while k > floor {
        if !is_space(s[k - 1]) {
            return Some(k - 1);
        }
        k -= 1;
    }
    None
}

/// `skipString(s, i, end)`.
fn skip_string(s: &[u16], i: usize, end: usize, budget: &mut Budget) -> Result<usize, String> {
    let quote = s[i];
    let mut k = i + 1;
    while k < end {
        let c = s[k];
        if c == BS {
            k += 2;
        } else if c == quote {
            budget.add(k - i)?;
            return Ok(k + 1);
        } else {
            k += 1;
        }
    }
    budget.add(end.saturating_sub(i))?;
    Ok(end)
}

/// `skipTemplateLiteral(s, i, end, onSubstitution)`: each `${…}`'s range is
/// collected into `subs` when given, for the caller to scan at once, in
/// order (the reference scans each as it is met; nothing between two of
/// them depends on the scan).
fn skip_template_literal(
    src: &Src,
    i: usize,
    end: usize,
    mut subs: Option<&mut Vec<(usize, usize)>>,
    budget: &mut Budget,
    depth: usize,
) -> Result<usize, String> {
    if depth > MAX_NESTING {
        return Err(VUE_SCAN_NESTING_DEFER.to_string());
    }
    let s = src.s;
    let mut k = i + 1;
    while k < end {
        budget.step()?;
        let c = s[k];
        if c == BS {
            k += 2;
        } else if c == BT {
            return Ok(k + 1);
        } else if c == b'$' as u16 && src.is(k + 1, b'{') {
            let close = matching_brace(src, k + 2, end, budget, depth + 1)?;
            if let Some(subs) = subs.as_deref_mut() {
                subs.push((k + 2, close));
            }
            k = close + 1;
        } else {
            k += 1;
        }
    }
    Ok(end)
}

/// `matchingBrace(s, i, end)`.
fn matching_brace(src: &Src, i: usize, end: usize, budget: &mut Budget, depth: usize) -> Result<usize, String> {
    if depth > MAX_NESTING {
        return Err(VUE_SCAN_NESTING_DEFER.to_string());
    }
    let s = src.s;
    let mut level = 0usize;
    let mut k = i;
    while k < end {
        budget.step()?;
        let c = s[k];
        if c == DQ || c == SQ {
            k = skip_string(s, k, end, budget)?;
        } else if c == BT {
            k = skip_template_literal(src, k, end, None, budget, depth + 1)?;
        } else if c == b'{' as u16 {
            level += 1;
            k += 1;
        } else if c == b'}' as u16 {
            if level == 0 {
                return Ok(k);
            }
            level -= 1;
            k += 1;
        } else {
            k += 1;
        }
    }
    Ok(end)
}

/// `skipRegex(s, i, end)`: past a regex literal, or `i + 1` when the `/`
/// opens none (a newline or `end` before its closing `/`).
fn skip_regex(s: &[u16], i: usize, end: usize, budget: &mut Budget) -> Result<usize, String> {
    let mut k = i + 1;
    let mut in_class = false;
    while k < end {
        let c = s[k];
        if c == BS {
            k += 2;
            continue;
        }
        if c == NL {
            budget.add(k - i)?;
            return Ok(i + 1);
        }
        if c == b'[' as u16 {
            in_class = true;
        } else if c == b']' as u16 {
            in_class = false;
        } else if c == SLASH && !in_class {
            k += 1;
            // `/[a-z]/i` without the `u` flag: ASCII letters only.
            while k < end && super::text::is_ascii_letter(s[k]) {
                k += 1;
            }
            budget.add(k - i)?;
            return Ok(k);
        }
        k += 1;
    }
    budget.add(end.saturating_sub(i))?;
    Ok(i + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn calls(src: &str) -> Vec<(String, usize)> {
        template_calls(&Text::new(src)).unwrap()
    }

    fn names(src: &str) -> Vec<String> {
        calls(src).into_iter().map(|c| c.0).collect()
    }

    #[test]
    fn masking_keeps_offsets() {
        let u: Vec<u16> = "<script>a😀</script><!-- b -->c<style/>".encode_utf16().collect();
        let m = String::from_utf16(&masked(&u)).unwrap();
        assert_eq!(m, format!("{}{}c<style/>", " ".repeat(19 + 1), " ".repeat(10)));
    }

    #[test]
    fn the_root_template_by_depth() {
        let src = "<template><div><template #a>{{ f() }}</template></div>{{ g() }}</template>{{ h() }}";
        assert_eq!(names(src), ["f", "g"]);
        assert!(names("<template lang=\"pug\">{{ f() }}</template>").is_empty());
        assert_eq!(names("<template lang=\"HTML\">{{ f() }}</template>"), ["f"]);
        assert_eq!(names("<template/><template>{{ f() }}"), ["f"]);
        assert!(names("<template a=\"x>{{ f() }}").is_empty());
    }

    #[test]
    fn expressions() {
        let src = "<template><p :a=\"x.y(1)\" @click=\"save(item)\" v-if=\"$t('a') || Math.max(1) || can?.(u)\">{{ fmt(a, (b) => b(1)) }}</p></template>";
        assert_eq!(names(src), ["x.y", "save", "can", "fmt"]);
        let src = "<template><li v-for=\"(it, i) in list(src)\" :k=\"it.k(i)\">{{ it() }} {{ g(`${h(1)}`) }}</li>{{ it() }}</template>";
        assert_eq!(names(src), ["list", "g", "h", "it"]);
        let src = "<template><a :o=\"{ fmt(v) { return w(v) } }\" :n=\"new Foo(1)\" :r=\"/x(/.test(s)\"></a></template>";
        assert_eq!(names(src), ["w"]);
        let src = "<template><a v-pre>{{ f() }}<b :c=\"g()\"></b></a>{{ h() }}</template>";
        assert_eq!(names(src), ["h"]);
        let src = "<template><Comp #item=\"{ row }\">{{ row.f() }}</Comp>{{ row.g() }}</template>";
        assert_eq!(names(src), ["row.g"]);
        let src = "<template><a :x=\"function (p) { return p(1) + q(2) }\"></a></template>";
        assert_eq!(names(src), ["q"]);
        let src = "<template><a :x=\"a ? .5 : b?.c.d(1)\"></a></template>";
        assert_eq!(names(src), ["b.c.d"]);
    }

    #[test]
    fn for_aliases() {
        let u = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
        assert_eq!(for_alias(&u("(a, i) in f(b)")), Some((6, 10)));
        assert_eq!(for_alias(&u("a  of  b")), Some((1, 7)));
        assert_eq!(for_alias(&u(" in b")), Some((0, 4)));
        assert_eq!(for_alias(&u("a inner b")), None);
        assert_eq!(for_alias(&u("a in ")), None);
        assert_eq!(for_alias(&u("a b in c")), Some((3, 7)));
    }

    #[test]
    fn closing_tags_pop_by_lowercased_name() {
        let src = "<template><Ul v-for=\"x in xs\"><li>{{ x() }}</UL>{{ x() }}</template>";
        assert_eq!(names(src), ["x"]);
        // `x` is the v-for local inside `<Ul>` and closed by `</UL>`; the
        // call after it is the one call read.
        assert_eq!(calls(src).len(), 1);
        assert_eq!(calls(src)[0].1, src.rfind("x()").unwrap());
    }

    #[test]
    fn nesting_defers() {
        let mut e = String::from("f()");
        for _ in 0..200 {
            e = format!("`${{{e}}}`");
        }
        let err = template_calls(&Text::new(&format!("<template>{{{{ {e} }}}}</template>"))).unwrap_err();
        assert!(err.starts_with("defer: scan-budget: "), "{err}");
    }

    #[test]
    fn a_regex_that_is_none_rescans_and_defers_past_the_budget() {
        // Each `/` after a `[` starts a regex literal whose class never
        // closes: it is scanned to the end of the expression, then given up.
        let src = format!("<template><p :a=\"{}\"></p></template>", "/[".repeat(5000));
        let err = template_calls(&Text::new(&src)).unwrap_err();
        assert!(err.starts_with("defer: scan-budget: "), "{err}");
    }
}
