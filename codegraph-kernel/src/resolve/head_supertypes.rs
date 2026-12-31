//! The supertypes a class's own head names: the head-reading branches of
//! `declaredSupertypes` in `src/resolution/name-matcher.ts`, ported as leaves
//! over `Context`. What is ported: the reference's inner `names` (`names`),
//! Pascal's `= class(…)` (`pascal_parens`), Ruby's `class X < Base`
//! (`ruby_base`), PHP's `extends` (`keyword_group`), and the TypeScript
//! family's `tsClassHead` (`ts_class_head`, the head from the class keyword to
//! the body with type parameters and arguments left out, then the `extends`
//! group of it).
//!
//! Nothing is routed here and no memo is kept: the reference's `DECLARED_SUPERS`
//! only remembers answers that are pure functions of the class node and its
//! file's lines, so each function here is a leaf that is asked afresh.
//!
//! Dart, Swift, Objective-C and Scala answer `ByName` (the reference asks the
//! project by the class's name); Java, C#, Kotlin (`classHeadSupertypes`) and
//! Python (`pythonBaseList`) are read from the head's own lines.
//!
//! The core is `head_supertypes_of`: it takes the class's language, its name's
//! UTF-16 units, its start and end lines and its file's lines, and needs no
//! context. `head_supertypes` is the core on the lines a context gives.
//!
//! The debug step `headSupertypes` (see `debug_step`) frames a batch: one flag
//! says whether the batch's reference side gets `getFileLines`. Then each file
//! of the batch crosses once, either as its lines (with the flag) or as its whole
//! text (without it), and the port splits such a text with
//! `js_super_calls::split_lines`, the splitter `lines_of` uses for a context
//! without `getFileLines`. Each question names its file by index (an index past
//! the batch is an absent file, with no lines), so a question does not repeat its
//! file's lines.

use super::context::Context;
use super::js;
use super::json::Json;
use super::node::Node;
use super::seam_gates;
use crate::jstext::{is_boundary, is_line_terminator, is_space, is_word};
use std::rc::Rc;

const SPACE: u16 = b' ' as u16;
const DOT: u16 = b'.' as u16;
const COLON: u16 = b':' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const EQ: u16 = b'=' as u16;
const LT: u16 = b'<' as u16;
const GT: u16 = b'>' as u16;
const LPAREN: u16 = b'(' as u16;
const RPAREN: u16 = b')' as u16;
const LBRACE: u16 = b'{' as u16;

/// The answer of `head_supertypes`.
#[derive(Debug, Clone, PartialEq)]
pub enum HeadSupers {
    /// The names the head gives, in the order it gives them.
    Names(Vec<String>),
    /// The reference asks the project by the class's name (dart, swift, objc, scala).
    ByName,
}

/// `s[i..]` starts with `lit`, unit for unit (case as written).
fn lit_at(t: &[u16], i: usize, lit: &[u8]) -> bool {
    i + lit.len() <= t.len() && lit.iter().enumerate().all(|(k, &c)| t[i + k] == c as u16)
}

/// `s[i..]` starts with `lit` (lower-case ASCII) ignoring ASCII case, and nothing else.
fn ci_at(t: &[u16], i: usize, lit: &[u8]) -> bool {
    i + lit.len() <= t.len()
        && lit.iter().enumerate().all(|(k, &c)| {
            let u = t[i + k];
            u < 128 && (u as u8).to_ascii_lowercase() == c
        })
}

/// The first index from `i` on whose unit is not a blank.
fn skip_space(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && is_space(t[i]) {
        i += 1;
    }
    i
}

/// The first index from `i` on whose unit does not satisfy `pred`.
fn run_while(t: &[u16], mut i: usize, pred: impl Fn(u16) -> bool) -> usize {
    while i < t.len() && pred(t[i]) {
        i += 1;
    }
    i
}

/// `[\w.:\\]`: a unit of a name in a head (the reference's `names` run).
fn is_name_unit(u: u16) -> bool {
    is_word(u) || u == DOT || u == COLON || u == BACKSLASH
}

/// `[\w.\\]`: a unit of a PHP or TypeScript base name.
fn is_path_unit(u: u16) -> bool {
    is_word(u) || u == DOT || u == BACKSLASH
}

/// `[\w:]`: a unit of a Ruby constant.
fn is_constant_unit(u: u16) -> bool {
    is_word(u) || u == COLON
}

/// The piece after the last cut of a run: the cuts are `::`, `.` and `\`, read left to right
/// (at each place `::` first, then `.`, then `\`; a single `:` is no cut), and the last piece
/// may be empty.
fn last_piece(run: &[u16]) -> String {
    let mut last = 0;
    let mut k = 0;
    while k < run.len() {
        if run[k] == COLON && run.get(k + 1) == Some(&COLON) {
            last = k + 2;
            k += 2;
        } else if run[k] == DOT || run[k] == BACKSLASH {
            last = k + 1;
            k += 1;
        } else {
            k += 1;
        }
    }
    String::from_utf16_lossy(&run[last..])
}

/// `[...text.matchAll(/([A-Za-z_][\w.:\\]*)/g)].map((m) => m[1].split(/::|\.|\\/).pop())`
/// with `metaclass` and `object` left out (the reference's inner `names`).
pub fn names(text: Option<&[u16]>) -> Vec<String> {
    let Some(t) = text else { return Vec::new() };
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if !seam_gates::is_ident_start(t[i]) {
            i += 1;
            continue;
        }
        let e = run_while(t, i + 1, is_name_unit);
        let piece = last_piece(&t[i..e]);
        if piece != "metaclass" && piece != "object" {
            out.push(piece);
        }
        i = e;
    }
    out
}

/// `/=\s*class\s*(?:sealed|abstract)?\s*\(([^)]*)\)/i`, group 1 (Pascal): the text
/// between the parentheses of the leftmost `=` the pattern holds at. Its three words match
/// ASCII case only. A `(` with no `)` after it ends the search: a later `=` would need a `)`
/// after its own `(`, and there is none.
fn pascal_parens(t: &[u16]) -> Option<&[u16]> {
    for i in 0..t.len() {
        if t[i] != EQ {
            continue;
        }
        let p = skip_space(t, i + 1);
        if !ci_at(t, p, b"class") {
            continue;
        }
        let q = skip_space(t, p + 5);
        // `(?:sealed|abstract)?` taken first, then not taken.
        let mut starts = [None, None, Some(q)];
        if ci_at(t, q, b"sealed") {
            starts[0] = Some(q + 6);
        } else if ci_at(t, q, b"abstract") {
            starts[1] = Some(q + 8);
        }
        for r0 in starts.into_iter().flatten() {
            let r = skip_space(t, r0);
            if t.get(r) == Some(&LPAREN) {
                let close = t[r + 1..].iter().position(|&u| u == RPAREN)?;
                return Some(&t[r + 1..r + 1 + close]);
            }
        }
    }
    None
}

/// `/\bclass\s+[\w:]+\s*<\s*([\w:]+)/`, group 1 (Ruby): the leftmost `class` with a
/// boundary before it that is followed by the constant, `<` and the base. A run is judged once:
/// the blanks, the run and the next unit are each read a single time from the keyword on.
fn ruby_base(t: &[u16]) -> Option<&[u16]> {
    for i in 0..t.len() {
        if !(lit_at(t, i, b"class") && is_boundary(t, i)) {
            continue;
        }
        let p = i + 5;
        if p >= t.len() || !is_space(t[p]) {
            continue;
        }
        let s = skip_space(t, p);
        let e = run_while(t, s, is_constant_unit);
        if e == s {
            continue;
        }
        let lt = skip_space(t, e);
        if t.get(lt) != Some(&LT) {
            continue;
        }
        let g = skip_space(t, lt + 1);
        let ge = run_while(t, g, is_constant_unit);
        if ge > g {
            return Some(&t[g..ge]);
        }
    }
    None
}

/// `/\bKEYWORD\s+([\w.\\]+)/`, group 1 (PHP's `extends`; TypeScript's on its head):
/// the leftmost KEYWORD with a boundary before it, a blank, and a run of path units.
fn keyword_group<'a>(t: &'a [u16], keyword: &[u8]) -> Option<&'a [u16]> {
    for i in 0..t.len() {
        if !(lit_at(t, i, keyword) && is_boundary(t, i)) {
            continue;
        }
        let p = i + keyword.len();
        if p >= t.len() || !is_space(t[p]) {
            continue;
        }
        let s = skip_space(t, p);
        let e = run_while(t, s, is_path_unit);
        if e > s {
            return Some(&t[s..e]);
        }
    }
    None
}

/// The index of the keyword a named head starts at (`tsClassHead`, its second step): the
/// leftmost `\b(?:class|interface)\s+NAME\b`, the name taken literally. The blanks may be split
/// between `\s+` and the name in more than one way; any of them answers the same index.
fn named_keyword(t: &[u16], name: &[u16]) -> Option<usize> {
    for i in 0..t.len() {
        let kw = if lit_at(t, i, b"class") {
            5
        } else if lit_at(t, i, b"interface") {
            9
        } else {
            continue;
        };
        if !is_boundary(t, i) {
            continue;
        }
        let p = i + kw;
        if p >= t.len() || !is_space(t[p]) {
            continue;
        }
        let blanks_end = skip_space(t, p);
        for k in (p + 1)..=blanks_end {
            let after = k + name.len();
            if after <= t.len() && t[k..after] == *name && is_boundary(t, after) {
                return Some(i);
            }
        }
    }
    None
}

/// The leftmost whole word `class` (`/\bclass\b/`).
fn bare_class(t: &[u16]) -> Option<usize> {
    (0..t.len()).find(|&i| lit_at(t, i, b"class") && is_boundary(t, i) && is_boundary(t, i + 5))
}

/// `tsClassHead(lines, cls)`: the head text from the class keyword on, over the
/// eight lines from the class's start line, with the type parameter and argument lists left
/// out and the walk stopped at the body's `{`. `start_line` is the class's start line as the
/// reference's arithmetic takes it (`slice(start - 1, start + 7)`, so 0 and past-the-end work).
pub fn ts_class_head(lines: &[Vec<u16>], start_line: f64, name: &[u16]) -> Vec<u16> {
    let text = seam_gates::join_lines(lines, start_line - 1.0, start_line + 7.0, SPACE);
    let at = named_keyword(&text, name).or_else(|| bare_class(&text)).unwrap_or(0);
    let mut head = Vec::new();
    let mut angles = 0usize;
    for i in at..text.len() {
        let c = text[i];
        if c == LT {
            angles += 1;
        } else if c == GT && angles > 0 && (i == 0 || text[i - 1] != EQ) {
            angles -= 1;
        } else if angles == 0 {
            if c == LBRACE {
                break;
            }
            head.push(c);
        }
    }
    head
}

// ---------------------------------------------------------------- Python

const HASH: u16 = b'#' as u16;
const LBRACKET: u16 = b'[' as u16;
const RBRACKET: u16 = b']' as u16;
const COMMA: u16 = b',' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const LF: u16 = b'\n' as u16;

/// A line's unit at `i`, or the empty text when the file does not have that line.
fn line_or_empty(lines: &[Vec<u16>], i: usize) -> &[u16] {
    match lines.get(i) {
        Some(l) => l.as_slice(),
        None => &[],
    }
}

/// `/^\s*class\s+\w+/` on a line: the length of its match, or None.
fn python_class_head_len(line: &[u16]) -> Option<usize> {
    let p = skip_space(line, 0);
    if !lit_at(line, p, b"class") {
        return None;
    }
    let q = p + 5;
    if q >= line.len() || !is_space(line[q]) {
        return None;
    }
    let w = skip_space(line, q);
    let e = run_while(line, w, is_word);
    (e > w).then_some(e)
}

/// Taken off the text as `/#.*$/` would: the first `#` at or after the index past the last
/// line terminator, and everything after it, is dropped.
fn python_cut_comment(text: &[u16]) -> &[u16] {
    let t = text.iter().rposition(|&u| is_line_terminator(u)).map_or(0, |k| k + 1);
    match text[t..].iter().position(|&u| u == HASH) {
        Some(k) => &text[..t + k],
        None => text,
    }
}

/// `python_base_list` (5.1): the base list of the Python class whose head starts at `start_line`, as
/// written up to the `)` that closes it. The lines read run from the start line to the index
/// `max(end_line, start_line)` (exclusive); the first of them is the line the head matched on.
/// ```js
/// const head = /^\s*class\s+\w+/.exec(lines[cls.startLine - 1] ?? '');
/// // for each line i from the start line below max(endLine, startLine): the text (from the head on
/// // for the first line), `.replace(/#.*$/, '')`; in the list only parentheses count, and a
/// // unit at depth 0 other than `(`, a bracket or a blank (outside brackets) ends the search.
/// ```
pub fn python_base_list(start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> Option<Vec<u16>> {
    if start_line == 0 {
        return None;
    }
    let first = start_line as usize - 1;
    let line0 = lines.get(first)?;
    let h = python_class_head_len(line0)?;
    let stop = end_line.max(start_line) as usize;
    let mut list: Vec<u16> = Vec::new();
    let mut depth = 0usize;
    let mut params: i64 = 0;
    for i in first..stop {
        let raw: &[u16] = if i == first { &line0[h..] } else { line_or_empty(lines, i) };
        for &u in python_cut_comment(raw) {
            if depth == 0 {
                if u == LBRACKET {
                    params += 1;
                } else if u == RBRACKET {
                    params -= 1;
                } else if params == 0 && u == LPAREN {
                    depth = 1;
                } else if params == 0 && !is_space(u) {
                    return None;
                }
                continue;
            }
            if u == LPAREN {
                depth += 1;
            } else if u == RPAREN {
                depth -= 1;
                if depth == 0 {
                    return Some(list);
                }
            }
            list.push(u);
        }
        if depth > 0 {
            list.push(SPACE);
        }
    }
    None
}

/// `/\[[^[\]]*\]/` removed innermost first, group by group, until none is left, in one pass: a `[` whose
/// matching `]` (the nearest open one, by a stack) is found takes everything between them with it;
/// an unmatched bracket stays.
fn python_remove_brackets(t: &[u16]) -> Vec<u16> {
    let mut partner: Vec<Option<usize>> = vec![None; t.len()];
    let mut open: Vec<usize> = Vec::new();
    for (i, &u) in t.iter().enumerate() {
        if u == LBRACKET {
            open.push(i);
        } else if u == RBRACKET {
            if let Some(o) = open.pop() {
                partner[o] = Some(i);
            }
        }
    }
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if let Some(j) = partner[i] {
            i = j + 1;
            continue;
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `/\w+\s*=\s*[\w.]+/g` taken to nothing. A maximal run of word units is judged once: a
/// run that is not followed by `=` and a name fails at every start inside it alike.
fn python_remove_assignments(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if !is_word(t[i]) {
            out.push(t[i]);
            i += 1;
            continue;
        }
        let e = run_while(t, i, is_word);
        let p = skip_space(t, e);
        if t.get(p) == Some(&EQ) {
            let q = skip_space(t, p + 1);
            let r = run_while(t, q, |u| is_word(u) || u == DOT);
            if r > q {
                i = r;
                continue;
            }
        }
        out.extend_from_slice(&t[i..e]);
        i = e;
    }
    out
}

/// `/([A-Za-z_][\w.]*)\.\w+\s*\(/g` to `$1 (`. A run of `[\w.]` units starting at an
/// ASCII letter or `_` is judged once: its match is through its LAST dot, when a word run ends the
/// run after that dot and a `(` follows it after blanks; any other start in the run fails alike.
fn python_cut_calls(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if !seam_gates::is_ident_start(t[i]) {
            out.push(t[i]);
            i += 1;
            continue;
        }
        let e = run_while(t, i, |u| is_word(u) || u == DOT);
        if let Some(d) = (i + 1..e).rev().find(|&k| t[k] == DOT) {
            if d + 1 < e {
                let p = skip_space(t, e);
                if t.get(p) == Some(&LPAREN) {
                    out.extend_from_slice(&t[i..d]);
                    out.push(SPACE);
                    out.push(LPAREN);
                    i = p + 1;
                    continue;
                }
            }
        }
        out.extend_from_slice(&t[i..e]);
        i = e;
    }
    out
}

/// The names of a Python class's base list (5.2): the list with its bracket groups, its `name=`
/// arguments and its call prefixes taken out, read as the reference's `names` reads them.
pub fn python_names(start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> Vec<String> {
    let Some(list) = python_base_list(start_line, end_line, lines) else {
        return Vec::new();
    };
    let no_brackets = python_remove_brackets(&list);
    let no_assign = python_remove_assignments(&no_brackets);
    let calls = python_cut_calls(&no_assign);
    names(Some(&calls))
}

// ---------------------------------------------------------------- Java, C#, Kotlin

/// Step 1 of `classHeadSupertypes`: the `//` comment (to the next `\n`, or the end of the text) and
/// the `/* … */` comment (`/\*.*?\*\/`: the `*/` starts at least two units after the `/*`, and no
/// line terminator comes before it) are each one space. A `/*` whose search fails reads no further:
/// every `/*` before the line terminator (or the end) that stopped it fails the same way.
fn strip_java_comments(t: &[u16]) -> Vec<u16> {
    let n = t.len();
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    let mut no_close_before = 0usize;
    while i < n {
        if t[i] == SLASH && i + 1 < n {
            if t[i + 1] == SLASH {
                out.push(SPACE);
                i = run_while(t, i, |u| u != LF);
                continue;
            }
            if t[i + 1] == STAR && i >= no_close_before {
                match block_comment_end(t, i) {
                    Ok(end) => {
                        out.push(SPACE);
                        i = end;
                        continue;
                    }
                    Err(stop) => no_close_before = stop,
                }
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// The index after the `*/` that closes the `/*` at `p`, or the index where the search stopped (a
/// line terminator, or the end of the text).
fn block_comment_end(t: &[u16], p: usize) -> Result<usize, usize> {
    let mut j = p + 2;
    while j < t.len() {
        if t[j] == STAR && j + 1 < t.len() && t[j + 1] == SLASH {
            return Ok(j + 2);
        }
        if is_line_terminator(t[j]) {
            return Err(j);
        }
        j += 1;
    }
    Err(t.len())
}

/// Steps 1 and 2 of `classHeadSupertypes`: the nine lines from the class's start line, joined by
/// spaces, comments taken out, and the text at depth 0 up to the body's `{` (the parentheses and
/// the angle brackets around it are not kept).
/// ```js
/// lines.slice(cls.startLine - 1, cls.startLine + 8).join(' ').replace(/\/\/[^\n]*|\/\*.*?\*\//g, ' ')
/// // then: `{` at depth 0 ends the walk; `<` or `(` adds one to depth; `>` or `)` takes one off
/// // (never below 0); any other unit is kept when depth is 0.
/// ```
pub fn class_head_text(start_line: u32, lines: &[Vec<u16>]) -> Vec<u16> {
    let s = start_line as f64;
    let text = seam_gates::join_lines(lines, s - 1.0, s + 8.0, SPACE);
    let mut depth = 0usize;
    let mut head = Vec::new();
    for c in strip_java_comments(&text) {
        if c == LBRACE && depth == 0 {
            break;
        }
        if c == LT || c == LPAREN {
            depth += 1;
        } else if c == GT || c == RPAREN {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            head.push(c);
        }
    }
    head
}

/// Step 3 of `classHeadSupertypes`: the clause after the leftmost whole word `extends` or
/// `implements` (`/\b(?:extends|implements)\b([\s\S]*)$/`); when there is none, the text after the
/// first `:` that follows the leftmost `class|interface|struct|record|object` with blanks and a word
/// after it (`/\b(?:class|interface|struct|record|object)\s+\w+[^:]*:([\s\S]*)$/`); else nothing.
fn class_clause(head: &[u16]) -> Vec<u16> {
    for i in 0..head.len() {
        for kw in [&b"extends"[..], &b"implements"[..]] {
            if lit_at(head, i, kw) && is_boundary(head, i) && is_boundary(head, i + kw.len()) {
                return head[i + kw.len()..].to_vec();
            }
        }
    }
    let colons: Vec<usize> = (0..head.len()).filter(|&k| head[k] == COLON).collect();
    for i in 0..head.len() {
        for kw in [&b"class"[..], &b"interface"[..], &b"struct"[..], &b"record"[..], &b"object"[..]] {
            if !(lit_at(head, i, kw) && is_boundary(head, i)) {
                continue;
            }
            let p = i + kw.len();
            if p >= head.len() || !is_space(head[p]) {
                continue;
            }
            let w = skip_space(head, p);
            let e = run_while(head, w, is_word);
            if e == w {
                continue;
            }
            let k = colons.partition_point(|&c| c < e);
            if let Some(&c) = colons.get(k) {
                return head[c + 1..].to_vec();
            }
        }
    }
    Vec::new()
}

/// `/\bwhere\b[\s\S]*$/` taken off the clause (step 4): from the leftmost whole word `where`.
fn cut_where(c: &[u16]) -> &[u16] {
    match (0..c.len()).find(|&i| lit_at(c, i, b"where") && is_boundary(c, i) && is_boundary(c, i + 5)) {
        Some(i) => &c[..i],
        None => c,
    }
}

/// Step 5 of `classHeadSupertypes`: `/([A-Z]\w*)\s*(?=,|$|\bimplements\b)/g` read left to right. A
/// capital starts a name when its run of word units is followed by blanks and then `,`, the end of
/// the clause, or the whole word `implements`. Every capital of one run meets the same end, so a run
/// that fails is passed over whole.
fn java_names(c: &[u16]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        if !(b'A' as u16..=b'Z' as u16).contains(&c[i]) {
            i += 1;
            continue;
        }
        let e = run_while(c, i, is_word);
        let p = skip_space(c, e);
        let ok = p == c.len() || c[p] == COMMA || (is_boundary(c, p) && lit_at(c, p, b"implements") && is_boundary(c, p + 10));
        if ok {
            out.push(String::from_utf16_lossy(&c[i..e]));
            i = p;
        } else {
            i = e;
        }
    }
    out
}

/// `classHeadSupertypes`: the simple names a Java-family class's head extends or
/// implements, from the class's start line.
pub fn class_head_supertypes(start_line: u32, lines: &[Vec<u16>]) -> Vec<String> {
    let head = class_head_text(start_line, lines);
    let clause = class_clause(&head);
    java_names(cut_where(&clause))
}

/// The supertypes of one class from its language, its name's units, its start and end lines and
/// its file's lines (an absent file: the empty list of lines). This is the core: it takes the
/// lines directly, so a context is only the way to fetch them (`head_supertypes`).
pub fn head_supertypes_of(language: &str, name: &[u16], start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> HeadSupers {
    match language {
        "dart" | "swift" | "objc" | "scala" => return HeadSupers::ByName,
        _ => {}
    }
    let start = start_line as f64;
    let three = || seam_gates::join_lines(lines, start - 1.0, start + 2.0, SPACE);
    let found = match language {
        "pascal" => names(pascal_parens(&three())),
        "python" => python_names(start_line, end_line, lines),
        "java" | "csharp" | "kotlin" => class_head_supertypes(start_line, lines),
        "ruby" => names(ruby_base(&three())),
        "php" => names(keyword_group(&three(), b"extends")),
        "typescript" | "tsx" | "javascript" | "jsx" => {
            let head = ts_class_head(lines, start, name);
            names(keyword_group(&head, b"extends"))
        }
        _ => Vec::new(),
    };
    HeadSupers::Names(found)
}

/// The supertypes of one class, as `declaredSupertypes` answers them: the core on the lines the
/// context gives for the class's file (`seam_gates::lines_of`). The languages the core does not
/// read the lines of are answered before the context is asked.
pub fn head_supertypes(cls: &Node, ctx: &dyn Context) -> HeadSupers {
    if matches!(cls.language.as_str(), "dart" | "swift" | "objc" | "scala") {
        return head_supertypes_of(&cls.language, &[], cls.start_line, cls.end_line, &[]);
    }
    let file_lines: Option<Rc<Vec<Vec<u16>>>> = seam_gates::lines_of(ctx, &cls.file_path);
    let lines: &[Vec<u16>] = match &file_lines {
        Some(l) => l.as_slice(),
        None => &[],
    };
    head_supertypes_of(&cls.language, &js::units(&cls.name), cls.start_line, cls.end_line, lines)
}

// ---------------------------------------------------------------- debug steps

/// A file of a `headSupertypes` batch: its lines, or its whole text (split by the port).
enum FileForm {
    Lines(Vec<Vec<u16>>),
    Text(Vec<u16>),
}

/// Reads a binary frame: little-endian `u8`, `u32`, `f64`, and texts (`u32` units, then the
/// units as UTF-16LE).
struct Reader<'a> {
    data: &'a [u8],
    k: usize,
}

impl Reader<'_> {
    fn u8(&mut self) -> Result<u8, String> {
        let b = *self.data.get(self.k).ok_or("a short frame")?;
        self.k += 1;
        Ok(b)
    }
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.data.get(self.k..self.k + 4).ok_or("a short frame")?;
        self.k += 4;
        Ok(u32::from_le_bytes(b.try_into().unwrap()))
    }
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let len = self.u32()? as usize;
        let bytes = self.data.get(self.k..self.k + 2 * len).ok_or("a short text")?;
        self.k += 2 * len;
        Ok(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
    fn at_end(&self) -> bool {
        self.k >= self.data.len()
    }
}

/// An answer as the JSON text the debug steps write: a list of names, or the text of
/// `ByName`.
fn answer_json(a: &HeadSupers) -> String {
    match a {
        HeadSupers::Names(v) => names_json(v),
        HeadSupers::ByName => "\"byName\"".into(),
    }
}

fn names_json(v: &[String]) -> String {
    let parts: Vec<String> = v.iter().map(|s| Json::Str(s.clone()).to_text()).collect();
    format!("[{}]", parts.join(","))
}

/// A text as the list of its UTF-16 unit numbers.
fn units_json(t: &[u16]) -> String {
    let parts: Vec<String> = t.iter().map(|u| u.to_string()).collect();
    format!("[{}]", parts.join(","))
}

/// The debug steps of this module, in the binary frame form. `headSupertypes`: `u8` whether
/// the batch's reference side gets `getFileLines`; `u32` the file count, then each file: with
/// the flag its `u32` line count and the lines, without it its text (split by the port); `u32`
/// the question count, then per question its language text, name text (units), `u32` start
/// line, `u32` end line and `u32` file index (`u32::MAX`, or any index past the batch: no
/// file, no lines). `headNames`: per text a
/// `u8` (1: a text, 0: no text) then the text. `tsClassHead`: per question a `u32` line count,
/// the lines as texts, the name text and a `u32` start line. Each answers JSON; `time:<step>`
/// answers the milliseconds the questions took (after the frame is read).
pub fn debug_step(name: &str, data: &[u8], _arg: &str) -> Option<Result<String, String>> {
    let (timed, step) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    if !matches!(step, "headSupertypes" | "headNames" | "tsClassHead" | "pythonBaseList" | "classHead") {
        return None;
    }
    let run = || -> Result<String, String> {
        let mut r = Reader { data, k: 0 };
        let t0;
        let out: String = match step {
            "headSupertypes" => {
                // Each file is its lines (the batch's reference side gets getFileLines) or its whole
                // text (it gets only readFile): the text is split by the function `lines_of` uses.
                let lines_given = r.u8()? == 1;
                let nf = r.u32()? as usize;
                let mut files: Vec<FileForm> = Vec::with_capacity(nf);
                for _ in 0..nf {
                    if lines_given {
                        let nl = r.u32()? as usize;
                        let mut lines = Vec::with_capacity(nl);
                        for _ in 0..nl {
                            lines.push(r.text()?);
                        }
                        files.push(FileForm::Lines(lines));
                    } else {
                        files.push(FileForm::Text(r.text()?));
                    }
                }
                let nq = r.u32()? as usize;
                let mut qs = Vec::with_capacity(nq);
                for _ in 0..nq {
                    let lang = String::from_utf16_lossy(&r.text()?);
                    let n = r.text()?;
                    let start = r.u32()?;
                    let end = r.u32()?;
                    let file = r.u32()?;
                    qs.push((lang, n, start, end, file));
                }
                t0 = std::time::Instant::now();
                // A file's lines, split once: an absent file (NO_FILE, or an index past the batch) has none.
                let lines_of_file: Vec<Vec<Vec<u16>>> = files
                    .into_iter()
                    .map(|f| match f {
                        FileForm::Lines(l) => l,
                        FileForm::Text(t) => super::js_super_calls::split_lines(&t),
                    })
                    .collect();
                let parts: Vec<String> = qs
                    .iter()
                    .map(|(lang, n, start, end, file)| {
                        let lines: &[Vec<u16>] = lines_of_file.get(*file as usize).map_or(&[], |l| l.as_slice());
                        answer_json(&head_supertypes_of(lang, n, *start, *end, lines))
                    })
                    .collect();
                format!("[{}]", parts.join(","))
            }
            "headNames" => {
                let mut texts: Vec<Option<Vec<u16>>> = Vec::new();
                while !r.at_end() {
                    let present = r.u8()? == 1;
                    let t = r.text()?;
                    texts.push(if present { Some(t) } else { None });
                }
                t0 = std::time::Instant::now();
                let parts: Vec<String> = texts.iter().map(|t| names_json(&names(t.as_deref()))).collect();
                format!("[{}]", parts.join(","))
            }
            "pythonBaseList" | "classHead" => {
                // Per question: its start and end lines (u32), the line count (u32) and the lines (texts).
                let mut qs: Vec<(u32, u32, Vec<Vec<u16>>)> = Vec::new();
                while !r.at_end() {
                    let start = r.u32()?;
                    let end = r.u32()?;
                    let nl = r.u32()? as usize;
                    let mut lines = Vec::with_capacity(nl);
                    for _ in 0..nl {
                        lines.push(r.text()?);
                    }
                    qs.push((start, end, lines));
                }
                t0 = std::time::Instant::now();
                let parts: Vec<String> = qs
                    .iter()
                    .map(|(start, end, lines)| {
                        if step == "pythonBaseList" {
                            python_base_list(*start, *end, lines).map_or("null".to_string(), |l| units_json(&l))
                        } else {
                            units_json(&class_head_text(*start, lines))
                        }
                    })
                    .collect();
                format!("[{}]", parts.join(","))
            }
            _ => {
                let mut qs: Vec<(Vec<Vec<u16>>, Vec<u16>, u32)> = Vec::new();
                while !r.at_end() {
                    let nl = r.u32()? as usize;
                    let mut lines = Vec::with_capacity(nl);
                    for _ in 0..nl {
                        lines.push(r.text()?);
                    }
                    let n = r.text()?;
                    let start = r.u32()?;
                    qs.push((lines, n, start));
                }
                t0 = std::time::Instant::now();
                let parts: Vec<String> = qs.iter().map(|(lines, n, start)| units_json(&ts_class_head(lines, *start as f64, n))).collect();
                format!("[{}]", parts.join(","))
            }
        };
        if timed {
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            std::hint::black_box(&out);
            return Ok(format!("{ms}"));
        }
        Ok(out)
    };
    Some(run())
}

#[cfg(test)]
mod tests {
    use super::super::data_context::DataContext;
    use super::*;

    #[test]
    fn a_lone_surrogate_breaks_a_name_run() {
        // `extends Foo<0xD800>Bar {`: the path run is `Foo`, the surrogate ends it.
        let mut head = u("class A extends Foo");
        head.push(0xD800);
        head.extend(u("Bar {"));
        let got = head_supertypes_of("php", &[], 1, 1, &[head.clone()]);
        assert_eq!(got, HeadSupers::Names(vec!["Foo".into()]));
        // Through a context (which holds UTF-8, so the surrogate reads as U+FFFD, which also ends the run).
        let mut ctx = DataContext::default();
        ctx.files.insert("f.php".into(), String::from_utf16_lossy(&head));
        let mut node = Node::new("n", "class", "A", "A", "f.php", "php");
        node.start_line = 1;
        node.end_line = 1;
        assert_eq!(head_supertypes(&node, &ctx), HeadSupers::Names(vec!["Foo".into()]));
    }

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn n(s: &str) -> Vec<String> {
        names(Some(&u(s)))
    }

    fn pascal(h: &str) -> Vec<String> {
        names(pascal_parens(&u(h)))
    }

    fn ruby(h: &str) -> Vec<String> {
        names(ruby_base(&u(h)))
    }

    fn php(h: &str) -> Vec<String> {
        names(keyword_group(&u(h), b"extends"))
    }

    fn ts(lines: &[&str], name: &str, start: f64) -> Vec<String> {
        let ls: Vec<Vec<u16>> = lines.iter().map(|l| u(l)).collect();
        let head = ts_class_head(&ls, start, &u(name));
        names(keyword_group(&head, b"extends"))
    }

    fn v(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn names_rows() {
        assert_eq!(n("Foo"), v(&["Foo"]));
        assert_eq!(n("a.b.Foo"), v(&["Foo"]));
        assert_eq!(n("A::B::C"), v(&["C"]));
        assert_eq!(n("App\\Models\\User"), v(&["User"]));
        assert_eq!(n("Foo, Bar"), v(&["Foo", "Bar"]));
        assert_eq!(n("Foo."), v(&[""]));
        assert_eq!(n("a:::b"), v(&[":b"]));
        assert_eq!(n("a:b"), v(&["a:b"]));
        assert_eq!(n("object, metaclass, Object"), v(&["Object"]));
        assert_eq!(n("x.object"), Vec::<String>::new());
        assert_eq!(n("9lives"), v(&["lives"]));
        assert_eq!(n("_a-b"), v(&["_a", "b"]));
        assert_eq!(n(""), Vec::<String>::new());
        assert_eq!(names(None), Vec::<String>::new());
    }

    #[test]
    fn pascal_rows() {
        assert_eq!(pascal("TFoo = class(TBase, IFoo)"), v(&["TBase", "IFoo"]));
        assert_eq!(pascal("TFoo = CLASS SEALED (TBase)"), v(&["TBase"]));
        assert_eq!(pascal("TFoo = class abstract(Unit1.TBase)"), v(&["TBase"]));
        assert_eq!(pascal("TFoo = class (TBase)"), v(&["TBase"]));
        assert_eq!(pascal("TFoo = class of TBar"), Vec::<String>::new());
        assert_eq!(pascal("TFoo = class(TBase"), Vec::<String>::new());
        assert_eq!(pascal("TFoo = class helper(TBase) for TBar"), Vec::<String>::new());
        assert_eq!(pascal("x = y; TFoo = class(TObject)"), v(&["TObject"]));
        assert_eq!(pascal("TFoo = class(object)"), Vec::<String>::new());
    }

    /// The session's Pascal matcher (pascal_text.rs) gives the same answer as this one.
    #[test]
    fn pascal_matches_the_session_matcher() {
        use super::super::pascal_text;
        let mut heads: Vec<String> = [
            "TFoo = class(TBase, IFoo)",
            "TFoo = CLASS SEALED (TBase)",
            "TFoo = class abstract(Unit1.TBase)",
            "TFoo = class (TBase)",
            "TFoo = class of TBar",
            "TFoo = class(TBase",
            "TFoo = class helper(TBase) for TBar",
            "x = y; TFoo = class(TObject)",
            "TFoo = class(object)",
            "TFoo = class sealedfoo(X)",
            "a = class(A) = class(B)",
            "= class = class(C)",
            "T = Class Abstract ( D , E ) )",
            "T = class(ſ)",
            "T = clasS(K)",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        heads.push("T = class(A".repeat(3));
        for h in heads {
            let t = u(&h);
            let session = pascal_text::class_parents(&t).map(|(s, e)| pascal_text::supertype_names(&t[s..e]));
            let here = pascal_parens(&t).map(|g| names(Some(g)));
            let session = session.unwrap_or_default();
            assert_eq!(here.unwrap_or_default(), session, "{h}");
        }
    }

    #[test]
    fn ruby_rows() {
        assert_eq!(ruby("class Foo < Bar"), v(&["Bar"]));
        assert_eq!(ruby("class A::B < C::D"), v(&["D"]));
        assert_eq!(ruby("class Foo<Bar"), v(&["Bar"]));
        assert_eq!(ruby("class Foo < ::Base"), v(&["Base"]));
        assert_eq!(ruby("class Foo < bar"), v(&["bar"]));
        assert_eq!(ruby("class Foo < Struct.new(:a)"), v(&["Struct"]));
        assert_eq!(ruby("class << self"), Vec::<String>::new());
        assert_eq!(ruby("class Foo"), Vec::<String>::new());
        assert_eq!(ruby("subclass Foo < Bar"), Vec::<String>::new());
        assert_eq!(ruby("class << self; end; class Foo < Bar"), v(&["Bar"]));
    }

    #[test]
    fn php_rows() {
        assert_eq!(php("class Foo extends Bar"), v(&["Bar"]));
        assert_eq!(php("class Foo extends \\App\\Base implements X"), v(&["Base"]));
        assert_eq!(php("interface A extends B, C"), v(&["B"]));
        assert_eq!(php("class Foo implements Bar"), Vec::<String>::new());
        assert_eq!(php("myextends Foo"), Vec::<String>::new());
        assert_eq!(php("extends(Foo)"), Vec::<String>::new());
        assert_eq!(php("extends( A) extends  Foo.Bar"), v(&["Bar"]));
    }

    #[test]
    fn typescript_rows() {
        let one = |l: &str, name: &str| ts(&[l], name, 1.0);
        assert_eq!(one("export class EditorPane<M extends object = object> extends Composite<M> {", "EditorPane"), v(&["Composite"]));
        assert_eq!(one("class A<T = () => void> extends B {", "A"), v(&["B"]));
        assert_eq!(one("class A extends ns.Base {", "A"), v(&["Base"]));
        assert_eq!(one("@Component({selector: 'x'}) class A extends B {", "A"), v(&["B"]));
        assert_eq!(one("class A {", "A"), Vec::<String>::new());
        assert_eq!(one("interface I extends J, K {", "I"), v(&["J"]));
        assert_eq!(one("const x = class extends Base {", "x"), v(&["Base"]));
        assert_eq!(one("class A {} class B extends C {", "B"), v(&["C"]));
        assert_eq!(one("class A {} class B extends C {", "Z"), Vec::<String>::new());
        assert_eq!(one("class A {} class B$ extends C {", "B$"), Vec::<String>::new());
        assert_eq!(one("class A {} class B$x extends C {", "B$"), v(&["C"]));
        assert_eq!(ts(&["class A", "  extends B", "{"], "A", 1.0), v(&["B"]));
        assert_eq!(one("class A extends f(() => 1) {", "A"), v(&["f"]));
    }

    #[test]
    fn ts_start_lines_follow_slice() {
        // slice(-1, 2) of a two-line file is its last line; of a longer file, nothing.
        let two = vec![u("class A {"), u("class B extends C {")];
        let head = ts_class_head(&two, 0.0, &u("B"));
        assert_eq!(names(keyword_group(&head, b"extends")), v(&["C"]));
        let long = vec![u("class A extends Q {"), u("x"), u("y")];
        let head = ts_class_head(&long, 0.0, &u("A"));
        assert_eq!(names(keyword_group(&head, b"extends")), Vec::<String>::new());
        // Past the file: the head is empty.
        assert_eq!(ts_class_head(&long, 9.0, &u("A")), Vec::<u16>::new());
    }

    #[test]
    fn dispatcher_answers_by_language() {
        let mut ctx = DataContext::default();
        ctx.files.insert("f.dart".into(), "class A extends B {}".into());
        ctx.files.insert("f.php".into(), "class A extends B {}".into());
        let node = |lang: &str, file: &str| {
            let mut c = Node::new("n", "class", "A", "A", file, lang);
            c.start_line = 1;
            c.end_line = 1;
            c
        };
        assert_eq!(head_supertypes(&node("go", "f.php"), &ctx), HeadSupers::Names(vec![]));
        assert_eq!(head_supertypes(&node("dart", "f.dart"), &ctx), HeadSupers::ByName);
        assert_eq!(head_supertypes(&node("swift", "f.dart"), &ctx), HeadSupers::ByName);
        assert_eq!(head_supertypes(&node("objc", "f.dart"), &ctx), HeadSupers::ByName);
        assert_eq!(head_supertypes(&node("scala", "f.dart"), &ctx), HeadSupers::ByName);
        assert_eq!(head_supertypes(&node("java", "f.php"), &ctx), HeadSupers::Names(vec!["B".into()]));
        assert_eq!(head_supertypes(&node("php", "f.php"), &ctx), HeadSupers::Names(vec!["B".into()]));
        assert_eq!(head_supertypes(&node("php", "missing.php"), &ctx), HeadSupers::Names(vec![]));
        assert_eq!(head_supertypes(&node("typescript", "missing.ts"), &ctx), HeadSupers::Names(vec![]));
    }

    #[test]
    fn units_json_and_names_json() {
        assert_eq!(units_json(&u("ab")), "[97,98]");
        assert_eq!(names_json(&v(&["A\\B", "C"])), "[\"A\\\\B\",\"C\"]");
    }
}

#[cfg(test)]
mod h2_tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn ls(s: &str) -> Vec<Vec<u16>> {
        super::super::js_super_calls::split_lines(&u(s))
    }

    fn names_of(h: HeadSupers) -> Vec<String> {
        match h {
            HeadSupers::Names(v) => v,
            other => panic!("{other:?}"),
        }
    }

    fn v(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|x| x.to_string()).collect()
    }

    /// A Python class head from one class at start line 1, read to `end` (default: the last line).
    fn py(text: &str, end: Option<u32>) -> Vec<String> {
        let lines = ls(text);
        let end = end.unwrap_or(lines.len() as u32);
        names_of(head_supertypes_of("python", &[], 1, end, &lines))
    }

    fn head(language: &str, text: &str) -> Vec<String> {
        let lines = ls(text);
        names_of(head_supertypes_of(language, &[], 1, lines.len() as u32, &lines))
    }

    #[test]
    fn python_rows() {
        assert_eq!(py("class A(B, C):", None), v(&["B", "C"]));
        assert_eq!(py("class A(Base[T], metaclass=ABCMeta):", None), v(&["Base"]));
        assert_eq!(py("class A(models.Model):", None), v(&["Model"]));
        assert_eq!(py("class Manager(BaseManager.from_queryset(QuerySet)):", None), v(&["BaseManager", "QuerySet"]));
        assert_eq!(py("class A:", None), Vec::<String>::new());
        assert_eq!(py("class A(object):", None), Vec::<String>::new());
        assert_eq!(py("class Repo[T: (int, str)](Base[T]):", None), v(&["Base"]));
        assert_eq!(py("class A(\n    B,  # note\n    C,\n):", None), v(&["B", "C"]));
        assert_eq!(py("class A(\n    B,  # note\n    C,\n):", Some(2)), Vec::<String>::new());
        assert_eq!(py("    class Inner(Base):", None), v(&["Base"]));
        assert_eq!(py("class A (B):", None), v(&["B"]));
        assert_eq!(py("class A(B, x == y):", None), v(&["B", "x", "y"]));
        assert_eq!(py("class A(B, **kwargs):", None), v(&["B", "kwargs"]));
        assert_eq!(py("class A(Generic[T], Protocol):", None), v(&["Generic", "Protocol"]));
        assert_eq!(py("class A(b.c.D, e):", None), v(&["D", "e"]));
        assert_eq!(py("class A](B):", None), Vec::<String>::new());
        assert_eq!(py("class A(B", Some(1)), Vec::<String>::new());
        assert_eq!(py("class A(B):  # (C)", None), v(&["B"]));
        assert_eq!(py("# class A(B):", None), Vec::<String>::new());
        assert_eq!(py("class A(B, metaclass=Meta, x=1):", None), v(&["B"]));
        assert_eq!(py("class A(B[C[D]], E[F]):", None), v(&["B", "E"]));
        // The unmatched `[` stays: the list is `B[C`, its names are B and C.
        assert_eq!(py("class A(B[C):", None), v(&["B", "C"]));
    }

    #[test]
    fn java_family_rows() {
        assert_eq!(head("java", "public class Foo extends Bar implements Baz, Qux {"), v(&["Bar", "Baz", "Qux"]));
        assert_eq!(head("java", "class Foo<T extends Comparable<T>> extends Bar<T> {"), v(&["Bar"]));
        assert_eq!(head("csharp", "public class Foo : Bar, IBaz where T : class {"), v(&["Bar", "IBaz"]));
        assert_eq!(head("kotlin", "class Foo(val x: Int) : Bar(), Baz {"), v(&["Bar", "Baz"]));
        assert_eq!(head("kotlin", "data class Foo(x: Int)"), Vec::<String>::new());
        assert_eq!(head("java", "interface Foo extends Bar, Baz {"), v(&["Bar", "Baz"]));
        assert_eq!(head("java", "public class Foo {"), Vec::<String>::new());
        assert_eq!(head("java", "class Foo extends myList, Other {"), v(&["List", "Other"]));
        assert_eq!(head("java", "class Foo extends Bar // note {\nimplements Baz {"), v(&["Bar"]));
        assert_eq!(head("java", "class Foo /* extends X */ extends Bar {"), v(&["Bar"]));
        assert_eq!(head("java", "class Foo /* note\n */ extends Bar {"), v(&["Bar"]));
        assert_eq!(head("kotlin", "object Foo : Bar()"), v(&["Bar"]));
        assert_eq!(head("kotlin", "class Foo : Bar.Baz, Qux"), v(&["Baz", "Qux"]));
        assert_eq!(head("java", "record Point(int x, int y) implements Shape {"), v(&["Shape"]));
        assert_eq!(head("java", "class Foo extends Bar implementsBaz {"), v(&["Baz"]));
        assert_eq!(head("csharp", "public sealed class Foo : Bar<int>, IDisposable"), v(&["Bar", "IDisposable"]));
        assert_eq!(head("csharp", "struct S : IEquatable<S> {"), v(&["IEquatable"]));
        assert_eq!(head("kotlin", "class Foo : Bar where T : Any {"), v(&["Bar"]));
        // `/*/ extends X */` is one comment, closed by the later `*/`.
        assert_eq!(head("java", "class Foo /*/ extends X */ extends Bar {"), v(&["Bar"]));
        // A lone CR is not a line terminator for the comment's `.`, so the comment is its own.
        assert_eq!(head("java", "class Foo extends Bar\r/* x */ implements Baz {"), v(&["Bar", "Baz"]));
    }

    #[test]
    fn a_block_comment_needs_its_close_two_units_on() {
        assert_eq!(strip_java_comments(&u("/*/")), u("/*/"));
        assert_eq!(strip_java_comments(&u("/**/x")), [&u(" ")[..], &u("x")[..]].concat());
    }
}
