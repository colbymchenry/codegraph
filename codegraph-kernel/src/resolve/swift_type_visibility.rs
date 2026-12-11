//! `src/resolution/swift-type-visibility.ts`, statement for statement: where a
//! Swift reference to a type may land (`gateSwiftTypeTarget`, at
//! `resolveOne`'s seam), a call through a type path
//! (`resolveSwiftTypePathCall`, the name matcher's), and the leaves the
//! supertype walk calls (`swiftExtendedConformances`, `isSwiftExtension`,
//! `declaresExtension`).
//!
//! **Patterns**, each by hand beside its source; none goes through the regex
//! layer, none reads Unicode data (`\s` and `trim()` are JavaScript's fixed
//! set, `\w` and `\b` ASCII, no `u` or `i` flag) or depends on the V8 version:
//! - `DECLARATION_KEYWORD` `/\b(extension|class|struct|enum|actor|protocol)\b/`:
//!   the leftmost word start where one of the six words ends at a word end,
//!   the words tried in the pattern's order (`extension` and `enum` share a
//!   first letter, but no word is a prefix of another, so at most one matches);
//! - `/"(?:[^"\\\n]|\\.)*"/g` → `'""'` (`blank_string_literals`): from a `"`,
//!   content units (any but `"`, `\` and `\n`) and escapes (`\` and a unit
//!   that is no line terminator) to the next `"`; the engine gives back only
//!   whole items, after which a `\` or a content unit stands where `"` is
//!   wanted, so a start fails exactly when the scan meets `\n`, the end, or a
//!   `\` before a line terminator or the end, and the search moves to the next
//!   `"` (a quote that was escaped too). The scan's answer from each place is
//!   read once, backwards (`string_close`), so every start costs one lookup;
//! - `INHERITANCE_CLAUSE` (`inheritance_clause`; the head's blanks are runs of
//!   one or more `\s`): the match ends at the first `{` (no part holds one);
//!   the name `[A-Za-z_][\w.]*` is the whole run, and a shorter one leaves a
//!   name unit where a `<`, a `:` or a blank is wanted, so it is followed
//!   only by `where` after one of its dots; a `:` after the name and its
//!   type arguments always leads to a match, the clause ending at the first
//!   place from which blanks reach `where` (a word on its own) or the `{`;
//!   `<[^{}]*?>` is tried at each `>` before a `{` or `}`, in order;
//! - `GENERIC_ARGS` `/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g` (`generic_end`): from a
//!   `<`, angle units must alternate `<`, `>` pairs and end in a `>`; a pair
//!   broken by a second `<` fails the start, and the search moves on;
//! - `QUALIFIER_BEFORE` `/((?:SEG)+)$/` and the chain `^((?:SEG)+)NAME\b`,
//!   `SEG` = `[A-Za-z_]\w*(?:<…>)?\s*\.\s*` (`segment_end`): a segment is its
//!   whole word, its type arguments when a `<` follows (else no segment), blanks, a
//!   dot and blanks; on a window of at most 240 units. The qualifier before is
//!   the leftmost start from which whole segments reach the window's end; the
//!   chain takes as many segments as it can and gives them back one at a time
//!   (and the last one's trailing blanks, for a name that starts with one)
//!   until the name and a word boundary follow;
//! - `/^[ \t]*&[ \t]/`, `/\bextension\s+((?:[A-Za-z_]\w*\s*\.\s*)+[A-Za-z_]\w*)/`
//!   (`extended_path`: iterations as `SEG` without type arguments, the last
//!   word given back from the last iteration when no word follows it),
//!   `/@Reducer\b/`, `/^(.+)::(?:State|Action)$/` (the text before a final
//!   `::State` or `::Action`, holding no line terminator), `/^[A-Z]/`,
//!   `/^[A-Za-z_]\w*$/`, `/\s+/g`.
//!
//! **Built from the project's data**: the chain pattern (`escapeRegExp(name)`),
//! matched by hand on the name's units, for any name.
//!
//! **Its memo** (`Memo`: `extension`, `declaration`, `conformances`, `clauses`,
//! `inherited`, `owners`, per context object, dropped by
//! `clearSwiftTypeVisibility` from the resolver's `clearCaches`) is
//! `SeamMemos::swift`, per session and view, dropped the same way.
//!
//! **Where the reference reads more than the text**: the string-literal
//! pattern reads from each `"` of a head to its end when no `"` closes it
//! (a head of one long line with many quotes and no closing one: the square
//! of the line); the port reads each unit once.
//!
//! **Quirks kept**: an extension's own string arguments are blanked only
//! within a line (the head joins lines with a blank); a nested comment counts
//! its depth and a raw string ends only at its own count of `#`s; a clause is
//! cut at every comma, a generic argument list's too (`Dictionary<K, V>` names
//! nothing), and keeps its last dotted segment; a framework resolver's node
//! named after its file (`/` in the parent, or `.swift`) has no parent; a
//! qualifier in a line is read only from 240 units before the name; the
//! declaration memo keys by the file, the scope's qualified name, the written
//! name and the name joined with NUL (two keys that join alike are one); a
//! tie of directories leaves a reference unresolved; a type-path call with no
//! dot names everything but its last unit as the path.

use super::context::Context;
use super::js;
use super::node::Node;
use super::nodes_around::{nodes_around_line, nodes_named};
use super::outcome::{Outcome, Ref, Resolved};
use super::seam_gates::{branch, collapse_space, is_ident_start, lines_of, memos_of, occurrences, without_space, GateInput, GateOutcome, SeamMemos};
use crate::jstext::{is_boundary, is_line_terminator, is_space, is_word, trim};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

pub const TYPE_KINDS: [&str; 6] = ["class", "struct", "enum", "interface", "protocol", "type_alias"];
const PATH_MEMBER_KINDS: [&str; 3] = ["method", "function", "enum_member"];
const KEYWORDS: [&str; 6] = ["extension", "class", "struct", "enum", "actor", "protocol"];
const CLAUSE_KEYWORDS: [&str; 6] = ["class", "struct", "enum", "actor", "protocol", "extension"];
/// Past this many candidates `Math.max(-1, ...depths)` may throw in the reference: the port defers.
pub const MAX_SPREAD: usize = 16_384;

#[allow(non_snake_case)]
#[inline]
const fn U(b: u8) -> u16 {
    b as u16
}

fn units(s: &str) -> Vec<u16> {
    js::units(s)
}

fn is_type_kind(k: &str) -> bool {
    TYPE_KINDS.contains(&k)
}

// ---------------------------------------------------------------------------
// The readers of a text
// ---------------------------------------------------------------------------

/// `DECLARATION_KEYWORD.exec(head)`: the keyword's place and word.
pub fn declaration_keyword(head: &[u16]) -> Option<(usize, &'static str)> {
    let n = head.len();
    for k in 0..n {
        if k > 0 && is_word(head[k - 1]) {
            continue;
        }
        for w in KEYWORDS {
            let wu = units(w);
            if head[k..].starts_with(&wu) && !(k + wu.len() < n && is_word(head[k + wu.len()])) {
                return Some((k, w));
            }
        }
    }
    None
}

/// For each place `p`, where the content scan of `/"(?:[^"\\\n]|\\.)*"/` from
/// `p` meets its closing `"` (`u32::MAX`: it fails).
fn string_close(t: &[u16]) -> Vec<u32> {
    let n = t.len();
    let mut f = vec![u32::MAX; n + 2];
    for p in (0..n).rev() {
        let c = t[p];
        f[p] = if c == U(b'"') {
            p as u32
        } else if c == U(b'\n') {
            u32::MAX
        } else if c == U(b'\\') {
            if p + 1 < n && !is_line_terminator(t[p + 1]) { f[p + 2] } else { u32::MAX }
        } else {
            f[p + 1]
        };
    }
    f
}

/// `text.replace(/"(?:[^"\\\n]|\\.)*"/g, '""')`.
pub fn blank_string_literals(t: &[u16]) -> Vec<u16> {
    let f = string_close(t);
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if t[i] == U(b'"') && f[i + 1] != u32::MAX {
            out.push(U(b'"'));
            out.push(U(b'"'));
            i = f[i + 1] as usize + 1;
        } else {
            out.push(t[i]);
            i += 1;
        }
    }
    out
}

/// `[(lines[startLine - 1] ?? '').slice(startColumn), ...lines.slice(startLine, end)].join(sep)`.
fn head_lines(lines: &[Vec<u16>], start_line: f64, start_column: f64, end: f64, sep: u16) -> Vec<u16> {
    let mut out: Vec<u16> = match js::index(lines.len(), start_line - 1.0) {
        Some(i) => js::slice(&lines[i], start_column, None).to_vec(),
        None => Vec::new(),
    };
    let (a, b) = js::slice_range(lines.len(), start_line, Some(end));
    for line in &lines[a..b] {
        out.push(sep);
        out.extend_from_slice(line);
    }
    out
}

/// `declaresExtension(lines, node)`.
pub fn declares_extension(lines: &[Vec<u16>], start_line: f64, start_column: f64, end_line: f64) -> bool {
    let head = head_lines(lines, start_line, start_column, js::min(end_line, start_line + 4.0), U(b' '));
    declaration_keyword(&blank_string_literals(&head)).map(|(_, w)| w) == Some("extension")
}

/// `blankSwiftCommentsAndStrings(text)`.
pub fn blank_swift_comments_and_strings(text: &[u16]) -> Vec<u16> {
    let n = text.len();
    let mut out = text.to_vec();
    let blank = |out: &mut Vec<u16>, from: usize, to: usize| {
        for u in out.iter_mut().take(to.min(n)).skip(from) {
            if *u != U(b'\n') && *u != U(b'\r') {
                *u = U(b' ');
            }
        }
    };
    let starts = |i: usize, s: &[u16]| text.get(i..).is_some_and(|t| t.starts_with(s));
    let (sl, bo, bc, q3) = (units("//"), units("/*"), units("*/"), units("\"\"\""));
    let mut i = 0;
    while i < n {
        if starts(i, &sl) {
            let stop = (i..n).find(|&k| text[k] == U(b'\n')).unwrap_or(n);
            blank(&mut out, i, stop);
            i = stop;
            continue;
        }
        if starts(i, &bo) {
            let mut depth = 0i64;
            let mut j = i;
            loop {
                if starts(j, &bo) {
                    depth += 1;
                    j += 2;
                } else if starts(j, &bc) {
                    depth -= 1;
                    j += 2;
                } else {
                    j += 1;
                }
                if !(depth > 0 && j < n) {
                    break;
                }
            }
            blank(&mut out, i, j);
            i = j;
            continue;
        }
        let mut hashes = 0;
        while i + hashes < n && text[i + hashes] == U(b'#') {
            hashes += 1;
        }
        if !(i + hashes < n && text[i + hashes] == U(b'"')) {
            i += hashes.max(1);
            continue;
        }
        let multiline = starts(i + hashes, &q3);
        let mut close: Vec<u16> = if multiline { q3.clone() } else { vec![U(b'"')] };
        close.extend(std::iter::repeat(U(b'#')).take(hashes));
        let mut j = i + hashes + if multiline { 3 } else { 1 };
        while j < n && !starts(j, &close) {
            if !multiline && text[j] == U(b'\n') {
                break;
            }
            j += if hashes == 0 && text[j] == U(b'\\') { 2 } else { 1 };
        }
        j = if starts(j, &close) { j + close.len() } else { j.min(n) };
        blank(&mut out, i, j);
        i = j;
    }
    out
}

/// `GENERIC_ARGS` from the `<` at `o`: the place after its `>`, or `None`.
fn generic_end(t: &[u16], o: usize) -> Option<usize> {
    let n = t.len();
    let plain = |mut p: usize| {
        while p < n && t[p] != U(b'<') && t[p] != U(b'>') {
            p += 1;
        }
        p
    };
    let mut p = plain(o + 1);
    loop {
        if p >= n {
            return None;
        }
        if t[p] == U(b'>') {
            return Some(p + 1);
        }
        let q = plain(p + 1);
        if q < n && t[q] == U(b'>') {
            p = plain(q + 1);
        } else {
            return None;
        }
    }
}

/// `s.replace(GENERIC_ARGS, '')`.
pub fn without_generic_args(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if t[i] == U(b'<') {
            if let Some(e) = generic_end(t, i) {
                i = e;
                continue;
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `INHERITANCE_CLAUSE.exec(h)`: `None` no match, `Some(None)` a match without
/// a clause, `Some(Some(span))` the clause (see the module comment).
pub fn inheritance_clause(h: &[u16]) -> Option<Option<(usize, usize)>> {
    let n = h.len();
    let kw = CLAUSE_KEYWORDS.iter().map(|k| units(k)).find(|k| h.starts_with(k))?;
    let mut next_ns = vec![n; n + 1];
    for k in (0..n).rev() {
        next_ns[k] = if is_space(h[k]) { next_ns[k + 1] } else { k };
    }
    let next = |p: usize| if p >= n { n } else { next_ns[p] };
    let at = |p: usize, u: u8| p < n && h[p] == U(u);
    let where_at = |y: usize| {
        y + 5 <= n && h[y..y + 5] == units("where")[..] && !(y > 0 && is_word(h[y - 1])) && !(y + 5 < n && is_word(h[y + 5]))
    };
    let mut p = kw.len();
    if !(p < n && is_space(h[p])) {
        return None;
    }
    p = next(p);
    if !(p < n && is_ident_start(h[p])) {
        return None;
    }
    let s = p;
    let brace = (s..n).find(|&k| h[k] == U(b'{'))?;
    let mut e_max = s + 1;
    while e_max < n && (is_word(h[e_max]) || h[e_max] == U(b'.')) {
        e_max += 1;
    }
    // From p3 (after the type arguments and blanks): `(?::\s*([^{]*?))?\s*(?:\bwhere\b[^{]*)?\{`.
    let tail = |p3: usize| -> Option<Option<(usize, usize)>> {
        if at(p3, b':') {
            let c0 = next(p3 + 1);
            let mut x = c0;
            while x <= brace {
                let y = next(x);
                if where_at(y) || at(y, b'{') {
                    return Some(Some((c0, x)));
                }
                x += 1;
            }
            return None;
        }
        let y = next(p3);
        (where_at(y) || at(y, b'{')).then_some(None)
    };
    let p1 = next(e_max);
    if at(p1, b'<') {
        for g in p1 + 1..n {
            if h[g] == U(b'{') || h[g] == U(b'}') {
                break;
            }
            if h[g] == U(b'>') {
                if let Some(r) = tail(next(g + 1)) {
                    return Some(r);
                }
            }
        }
    } else if let Some(r) = tail(p1) {
        return Some(r);
    }
    for e in (s + 1..e_max).rev() {
        if h[e - 1] == U(b'.') && where_at(e) {
            return Some(None);
        }
    }
    None
}

/// The supertypes a head names (`declaredSupertypes` once the lines are read).
pub fn read_declared_supertypes(lines: &[Vec<u16>], start_line: f64, start_column: f64, end_line: f64) -> Vec<String> {
    let raw = head_lines(lines, start_line, start_column, js::min(end_line, start_line + 6.0), U(b'\n'));
    let head = collapse_space(&blank_swift_comments_and_strings(&raw));
    let Some((k, _)) = declaration_keyword(&head) else { return Vec::new() };
    let Some(Some((a, b))) = inheritance_clause(&head[k..]) else { return Vec::new() };
    let clause = &head[k + a..k + b];
    if clause.is_empty() {
        return Vec::new();
    }
    clause
        .split(|&u| u == U(b','))
        .filter_map(|part| {
            let t = without_generic_args(part);
            let t = trim(&t);
            let last = t.split(|&u| u == U(b'.')).next_back().unwrap_or(&[]);
            let name = trim(last);
            (!name.is_empty() && is_ident_start(name[0]) && name[1..].iter().all(|&u| is_word(u))).then(|| String::from_utf16_lossy(name))
        })
        .collect()
}

// ---------------------------------------------------------------------------
// The memoized functions of a node
// ---------------------------------------------------------------------------

/// `isSwiftExtension(node, context)`.
pub fn is_swift_extension(node: &Node, ctx: &dyn Context) -> bool {
    is_swift_extension_with(node, ctx, &memos_of(ctx))
}

pub fn is_swift_extension_with(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> bool {
    if node.language != "swift" || node.kind != "class" {
        return false;
    }
    if let Some(&hit) = memos.swift.borrow().extension.get(&node.id) {
        return hit;
    }
    let extension = lines_of(ctx, &node.file_path).is_some_and(|lines| declares_extension(&lines, node.start_line as f64, node.start_column as f64, node.end_line as f64));
    memos.swift.borrow_mut().extension.insert(node.id.clone(), extension);
    extension
}

/// `declaredSupertypes(node, context)`.
fn declared_supertypes(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Rc<Vec<String>> {
    if let Some(hit) = memos.swift.borrow().clauses.get(&node.id) {
        return hit.clone();
    }
    let names = Rc::new(match lines_of(ctx, &node.file_path) {
        Some(lines) => read_declared_supertypes(&lines, node.start_line as f64, node.start_column as f64, node.end_line as f64),
        None => Vec::new(),
    });
    memos.swift.borrow_mut().clauses.insert(node.id.clone(), names.clone());
    names
}

/// `swiftExtendedConformances(node, context)`.
pub fn swift_extended_conformances(node: &Node, ctx: &dyn Context) -> Rc<Vec<String>> {
    let memos = memos_of(ctx);
    if node.language != "swift" {
        return Rc::new(Vec::new());
    }
    if let Some(hit) = memos.swift.borrow().conformances.get(&node.id) {
        return hit.clone();
    }
    let names: Vec<String> = declared_supertypes(node, ctx, &memos)
        .iter()
        .filter(|name| {
            let typed: Vec<Rc<Node>> = ctx.get_nodes_by_name(name).iter().filter(|n| n.language == "swift" && is_type_kind(n.kind)).cloned().collect();
            !typed.is_empty() && typed.iter().all(|n| is_swift_extension_with(n, ctx, &memos))
        })
        .cloned()
        .collect();
    let names = Rc::new(names);
    memos.swift.borrow_mut().conformances.insert(node.id.clone(), names.clone());
    names
}

/// `inheritedTypeNames(typeName, context)`.
fn inherited_type_names(type_name: &str, ctx: &dyn Context, memos: &SeamMemos) -> Rc<HashSet<String>> {
    if let Some(hit) = memos.swift.borrow().inherited.get(type_name) {
        return hit.clone();
    }
    let mut found: HashSet<String> = HashSet::new();
    let mut frontier = vec![type_name.to_string()];
    let mut depth = 0;
    while depth < 4 && !frontier.is_empty() {
        let mut next = Vec::new();
        for name in &frontier {
            for node in ctx.get_nodes_by_name(name).iter() {
                if node.language != "swift" || !is_type_kind(node.kind) {
                    continue;
                }
                for sup in declared_supertypes(node, ctx, memos).iter() {
                    if sup == type_name || found.contains(sup) {
                        continue;
                    }
                    found.insert(sup.clone());
                    next.push(sup.clone());
                }
            }
        }
        frontier = next;
        depth += 1;
    }
    let found = Rc::new(found);
    memos.swift.borrow_mut().inherited.insert(type_name.to_string(), found.clone());
    found
}

/// `parentPath(node)`.
fn parent_path(node: &Node) -> Option<&str> {
    let sep = node.qualified_name.rfind("::")?;
    if sep == 0 {
        return None;
    }
    let parent = &node.qualified_name[..sep];
    if parent.contains('/') || parent.ends_with(".swift") {
        return None;
    }
    Some(parent)
}

/// `bareScopeDepth(target, from, context)`.
fn bare_scope_depth(target: &Node, from: Option<&Node>, ctx: &dyn Context, memos: &SeamMemos) -> Option<usize> {
    let Some(parent) = parent_path(target) else { return Some(0) };
    let from = from?;
    let scope = from.qualified_name.as_str();
    let inside = |path: &str| -> bool {
        let segs: Vec<&str> = path.split("::").collect();
        (0..segs.len()).any(|i| {
            let suffix = segs[i..].join("::");
            scope == suffix || scope.starts_with(&format!("{suffix}::"))
        })
    };
    let depth = parent.split("::").count();
    if inside(&target.qualified_name) {
        return Some(depth + 1);
    }
    if inside(parent) {
        return Some(depth);
    }
    let parent_name = parent.split("::").last().unwrap_or("");
    for name in scope.split("::") {
        if inherited_type_names(name, ctx, memos).contains(parent_name) {
            return Some(depth);
        }
    }
    None
}

/// `[A-Za-z_]\w*(?:<…>)?\s*\.\s*` from `p` of `w`: where the segment ends.
fn segment_end(w: &[u16], p: usize) -> Option<usize> {
    let n = w.len();
    if p >= n || !is_ident_start(w[p]) {
        return None;
    }
    let mut q = p + 1;
    while q < n && is_word(w[q]) {
        q += 1;
    }
    if q < n && w[q] == U(b'<') {
        q = generic_end(w, q)?;
    }
    while q < n && is_space(w[q]) {
        q += 1;
    }
    if !(q < n && w[q] == U(b'.')) {
        return None;
    }
    q += 1;
    while q < n && is_space(w[q]) {
        q += 1;
    }
    Some(q)
}

/// `QUALIFIER_BEFORE.exec(w)?.[1]`: the leftmost start from which whole segments reach the end.
pub fn qualifier_before(w: &[u16]) -> Option<usize> {
    let m = w.len();
    let mut ok = vec![false; m + 1];
    let mut first = None;
    for p in (0..m).rev() {
        if let Some(q) = segment_end(w, p) {
            if q == m || ok[q] {
                ok[p] = true;
                first = Some(p);
            }
        }
    }
    first
}

/// `^((?:SEG)+)NAME\b` on `w`: the length of group 1.
pub fn qualifier_chain(w: &[u16], name: &[u16]) -> Option<usize> {
    let mut ends = vec![0usize];
    let mut dots = vec![0usize];
    while let Some(q) = segment_end(w, *ends.last().unwrap()) {
        // The place after the segment's dot (its trailing blanks start there).
        let mut d = q;
        while d > 0 && is_space(w[d - 1]) {
            d -= 1;
        }
        ends.push(q);
        dots.push(d);
    }
    for j in (1..ends.len()).rev() {
        for e in (dots[j]..=ends[j]).rev() {
            if w[e..].starts_with(name) && is_boundary(w, e + name.len()) {
                return Some(e);
            }
            // Blanks given back can matter only before a name that starts with one.
            if name.first().is_none_or(|&u| !is_space(u)) {
                break;
            }
        }
    }
    None
}

/// `writtenName(ref, context)`.
pub fn written_name(r: &Ref, ctx: &dyn Context) -> Vec<u16> {
    let name = units(&r.reference_name);
    if r.reference_name.contains('.') {
        return name;
    }
    let Some(lines) = lines_of(ctx, &r.file_path) else { return name };
    let Some(i) = js::index(lines.len(), r.line - 1.0) else { return name };
    written_name_in(&lines[i], &name, r.column)
}

/// `writtenName` on its line.
pub fn written_name_in(text: &[u16], name: &[u16], ref_column: f64) -> Vec<u16> {
    if text.is_empty() {
        return name.to_vec();
    }
    let clean = |q: &[u16]| {
        let mut out = without_space(&without_generic_args(q));
        out.extend_from_slice(name);
        out
    };
    let amp = {
        let mut p = 0;
        while p < text.len() && (text[p] == U(b' ') || text[p] == U(b'\t')) {
            p += 1;
        }
        p + 1 < text.len() && text[p] == U(b'&') && (text[p + 1] == U(b' ') || text[p + 1] == U(b'\t'))
    };
    let column = if !js::starts_with_at(text, name, ref_column) && amp && js::starts_with_at(text, name, ref_column + 1.0) { ref_column + 1.0 } else { ref_column };
    if js::starts_with_at(text, name, column) {
        let w = js::slice(text, js::max(0.0, column - 240.0), Some(column));
        return match qualifier_before(w) {
            Some(p) => clean(&w[p..]),
            None => name.to_vec(),
        };
    }
    let w = js::slice(text, ref_column, Some(ref_column + 240.0));
    match qualifier_chain(w, name) {
        Some(e) => clean(&w[..e]),
        None => name.to_vec(),
    }
}

/// `writtenPath(written, name)`: the segments up to the last that is `name`, joined by `::`.
fn written_path(written: &[u16], name: &[u16]) -> Option<Vec<u16>> {
    let segs: Vec<&[u16]> = written.split(|&u| u == U(b'.')).collect();
    let at = segs.iter().rposition(|s| *s == name)?;
    let mut out = Vec::new();
    for (k, s) in segs[..=at].iter().enumerate() {
        if k > 0 {
            out.extend_from_slice(&units("::"));
        }
        out.extend_from_slice(s);
    }
    Some(out)
}

fn ends_with_sep(s: &[u16], tail: &[u16]) -> bool {
    s.len() >= tail.len() + 2 && s.ends_with(tail) && s[s.len() - tail.len() - 2..s.len() - tail.len()] == [U(b':'), U(b':')]
}

fn contains_sep(s: &[u16]) -> bool {
    s.windows(2).any(|w| w == [U(b':'), U(b':')])
}

/// `getNodesByName(name).some(n => n.language === 'swift' && TYPE_KINDS.has(n.kind))`
/// (a name that is no string the kernel holds names no node).
fn names_a_swift_type(name: &[u16], ctx: &dyn Context) -> bool {
    match String::from_utf16(name) {
        Ok(s) => ctx.get_nodes_by_name(&s).iter().any(|n| n.language == "swift" && is_type_kind(n.kind)),
        Err(_) => false,
    }
}

/// `fitsPath(node, path, context)`.
fn fits_path(node: &Node, path: &[u16], ctx: &dyn Context) -> bool {
    let qn = units(&node.qualified_name);
    if qn == path || ends_with_sep(&qn, path) {
        return true;
    }
    if !ends_with_sep(path, &qn) {
        return false;
    }
    if contains_sep(&qn) {
        return true;
    }
    let head = &path[..path.len() - qn.len() - 2];
    let parent_name = last_segment(head);
    if let Ok(pn) = String::from_utf16(parent_name) {
        if nodes_named(ctx, &node.file_path, Some(&pn)).iter().any(|p| p.name == pn && is_type_kind(p.kind) && p.id != node.id) {
            return true;
        }
    }
    !contains_sep(head) && !names_a_swift_type(head, ctx)
}

/// `s.split('::').pop()`.
fn last_segment(s: &[u16]) -> &[u16] {
    let mut start = 0;
    let mut k = 0;
    while k + 1 < s.len() {
        if s[k] == U(b':') && s[k + 1] == U(b':') {
            start = k + 2;
            k += 2;
        } else {
            k += 1;
        }
    }
    &s[start..]
}

/// `sharedDirs(a, b)`.
fn shared_dirs(a: &str, b: &str) -> usize {
    let da: Vec<&str> = a.split('/').collect();
    let db: Vec<&str> = b.split('/').collect();
    let (da, db) = (&da[..da.len() - 1], &db[..db.len() - 1]);
    let mut n = 0;
    while n < da.len() && n < db.len() && da[n] == db[n] {
        n += 1;
    }
    n
}

/// `declarationFor(name, written, ref, from, context)`: the declaration's id; `Err` defers.
fn declaration_for(name: &str, written: &[u16], r: &Ref, from: Option<&Node>, ctx: &dyn Context, memos: &SeamMemos) -> Result<Option<String>, String> {
    let mut key = units(&r.file_path);
    key.push(0);
    key.extend(units(from.map_or("", |f| f.qualified_name.as_str())));
    key.push(0);
    key.extend_from_slice(written);
    key.push(0);
    key.extend(units(name));
    let key = String::from_utf16_lossy(&key);
    // The key holds units of the line (`written`); a lone surrogate in it would
    // join two keys lossily: those calls do not keep or read the memo.
    let keyed = written.iter().all(|&u| !(0xD800..0xE000).contains(&u));
    if keyed {
        if let Some(hit) = memos.swift.borrow().declaration.get(&key) {
            return Ok(hit.clone());
        }
    }
    let name_u = units(name);
    let bare = !written.contains(&U(b'.'));
    let path = if bare { None } else { written_path(written, &name_u) };
    let mut scored: Vec<(Rc<Node>, usize)> = Vec::new();
    for node in ctx.get_nodes_by_name(name).iter() {
        if node.language != "swift" || !is_type_kind(node.kind) || is_swift_extension_with(node, ctx, memos) {
            continue;
        }
        if let Some(p) = &path {
            if fits_path(node, p, ctx) {
                scored.push((node.clone(), 0));
            }
            continue;
        }
        let depth = if bare { bare_scope_depth(node, from, ctx, memos) } else { Some(0) };
        if let Some(d) = depth {
            scored.push((node.clone(), d));
        }
    }
    if scored.len() > MAX_SPREAD {
        return Err("Math.max over a spread past the bound the reference may throw at".into());
    }
    let deepest = scored.iter().map(|(_, d)| *d as i64).max().unwrap_or(-1).max(-1);
    let mut by_file: Vec<(String, Rc<Node>)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for (node, depth) in &scored {
        if *depth as i64 != deepest {
            continue;
        }
        match at.get(&node.file_path) {
            None => {
                at.insert(node.file_path.clone(), by_file.len());
                by_file.push((node.file_path.clone(), node.clone()));
            }
            Some(&k) => {
                let had = &by_file[k].1;
                if node.end_line as i64 - node.start_line as i64 > had.end_line as i64 - had.start_line as i64 {
                    by_file[k].1 = node.clone();
                }
            }
        }
    }
    let declarations: Vec<Rc<Node>> = by_file.into_iter().map(|(_, n)| n).collect();
    let found = if declarations.len() == 1 {
        Some(declarations[0].id.clone())
    } else if declarations.len() > 1 {
        match declarations.iter().find(|n| n.file_path == r.file_path) {
            Some(n) => Some(n.id.clone()),
            None => {
                let near = declarations.iter().map(|n| shared_dirs(&n.file_path, &r.file_path)).max().unwrap_or(0);
                let nearest: Vec<&Rc<Node>> = declarations.iter().filter(|n| shared_dirs(&n.file_path, &r.file_path) == near).collect();
                (nearest.len() == 1).then(|| nearest[0].id.clone())
            }
        }
    } else {
        None
    };
    if keyed {
        memos.swift.borrow_mut().declaration.insert(key, found.clone());
    }
    Ok(found)
}

/// `gateSwiftTypeTarget(result, ref, context)` for a result that is not null,
/// a Swift reference that is no import.
pub fn gate_swift_type_target(input: &GateInput, r: &Ref, ctx: &dyn Context) -> GateOutcome {
    let memos = memos_of(ctx);
    let Some(Some(target)) = ctx.get_node_by_id(&input.target_node_id) else {
        branch("gateSwiftTypeTarget:no target");
        return GateOutcome::Keep;
    };
    if target.language != "swift" || !is_type_kind(target.kind) {
        branch("gateSwiftTypeTarget:not a Swift type");
        return GateOutcome::Keep;
    }
    let from = ctx.get_node_by_id(&r.from_node_id).flatten();
    let written = written_name(r, ctx);
    if !is_swift_extension_with(&target, ctx, &memos) {
        if !written.contains(&U(b'.')) {
            if bare_scope_depth(&target, from.as_deref(), ctx, &memos).is_some() {
                branch("gateSwiftTypeTarget:bare, in scope");
                return GateOutcome::Keep;
            }
        } else {
            match written_path(&written, &units(&target.name)) {
                None => {
                    branch("gateSwiftTypeTarget:qualified, name not on the path");
                    return GateOutcome::Keep;
                }
                Some(path) => {
                    if fits_path(&target, &path, ctx) {
                        branch("gateSwiftTypeTarget:qualified, fits");
                        return GateOutcome::Keep;
                    }
                }
            }
        }
    }
    match declaration_for(&target.name, &written, r, from.as_deref(), ctx, &memos) {
        Err(why) => GateOutcome::Defer(why),
        Ok(None) => {
            branch("gateSwiftTypeTarget:no declaration");
            GateOutcome::Null
        }
        Ok(Some(id)) if id == input.target_node_id => {
            branch("gateSwiftTypeTarget:its own declaration");
            GateOutcome::Keep
        }
        Ok(Some(id)) => {
            branch("gateSwiftTypeTarget:another declaration");
            GateOutcome::to(&id)
        }
    }
}

// ---------------------------------------------------------------------------
// resolveSwiftTypePathCall
// ---------------------------------------------------------------------------

/// `SWIFT_TYPE_PATH_CALL` `/^(?!Self\.)[A-Z]\w*(?:\.[A-Z]\w*)+\.[A-Za-z_]\w*$/`:
/// words joined by dots, at least three, every one but the last capitalized,
/// the last `[A-Za-z_]\w*`, not starting with `Self.`.
pub fn is_swift_type_path_call(name: &str) -> bool {
    if name.starts_with("Self.") {
        return false;
    }
    let parts: Vec<&str> = name.split('.').collect();
    if parts.len() < 3 {
        return false;
    }
    let word = |s: &str, first: fn(u8) -> bool| {
        let b = s.as_bytes();
        !b.is_empty() && first(b[0]) && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
    };
    parts[..parts.len() - 1].iter().all(|p| word(p, |c| c.is_ascii_uppercase())) && word(parts[parts.len() - 1], |c| c.is_ascii_alphabetic() || c == b'_')
}

/// `resolveSwiftTypePathCall(ref, context)`.
pub fn resolve_swift_type_path_call(r: &Ref, ctx: &dyn Context) -> Outcome {
    let memos = memos_of(ctx);
    let name: Vec<u16> = units(&r.reference_name);
    let dot = name.iter().rposition(|&u| u == U(b'.'));
    let member_u = match dot {
        Some(d) => &name[d + 1..],
        None => &name[..],
    };
    // `name.slice(0, dot)`: with no dot, `slice(0, -1)`.
    let head = js::slice(&name, 0.0, Some(dot.map_or(-1.0, |d| d as f64)));
    let path_u: Vec<u16> = {
        let mut out = Vec::new();
        for (k, s) in head.split(|&u| u == U(b'.')).enumerate() {
            if k > 0 {
                out.extend_from_slice(&units("::"));
            }
            out.extend_from_slice(s);
        }
        out
    };
    let (Ok(member), Ok(path)) = (String::from_utf16(member_u), String::from_utf16(&path_u)) else {
        return Outcome::Defer("a name the kernel cannot cut exactly".into());
    };
    let on_path = |kinds: &[&str]| -> Vec<Rc<Node>> {
        let mut exact = Vec::new();
        let mut shortened = Vec::new();
        for n in ctx.get_nodes_by_name(&member).iter() {
            if n.language != "swift" || !kinds.contains(&n.kind) {
                continue;
            }
            if is_type_kind(n.kind) && is_swift_extension_with(n, ctx, &memos) {
                continue;
            }
            let Some(owner) = owner_path(n, ctx, &memos) else { continue };
            if owner == path {
                exact.push(n.clone());
            } else if owner.ends_with(&format!("::{path}")) || module_qualified(&owner, &path, ctx) {
                shortened.push(n.clone());
            }
        }
        if !exact.is_empty() { exact } else { shortened }
    };
    let mut fit = if member.as_bytes().first().is_some_and(u8::is_ascii_uppercase) { on_path(&TYPE_KINDS) } else { Vec::new() };
    let mut how = 0;
    if fit.is_empty() {
        fit = on_path(&PATH_MEMBER_KINDS);
        how = 1;
    }
    if fit.is_empty() {
        how = 2;
        if let Some(reducer) = reducer_of(&path) {
            fit = ctx
                .get_nodes_by_name(&member)
                .iter()
                .filter(|n| {
                    if n.language != "swift" || n.kind != "enum_member" {
                        return false;
                    }
                    let Some(owner) = owner_path(n, ctx, &memos) else { return false };
                    (owner == reducer || owner.ends_with(&format!("::{reducer}"))) && is_reducer_enum(n, ctx)
                })
                .cloned()
                .collect();
        }
    }
    if fit.is_empty() {
        branch("resolveSwiftTypePathCall:nothing on the path");
        return Outcome::Stop;
    }
    let owners: HashSet<Option<String>> = fit.iter().map(|n| owner_path(n, ctx, &memos)).collect();
    if owners.len() > 1 {
        branch("resolveSwiftTypePathCall:two types on the path");
        return Outcome::Stop;
    }
    branch(match how {
        0 => "resolveSwiftTypePathCall:a nested type",
        1 => "resolveSwiftTypePathCall:a member",
        _ => "resolveSwiftTypePathCall:a reducer's case",
    });
    let mut target = fit[0].clone();
    for b in &fit[1..] {
        let a = &target;
        let keep_a = crate::jsstring::cmp_str(&a.file_path, &b.file_path) == std::cmp::Ordering::Less || (a.file_path == b.file_path && a.start_line <= b.start_line);
        if !keep_a {
            target = b.clone();
        }
    }
    Outcome::Resolved(Resolved::new(&target.id, 0.9, "qualified-name"))
}

/// `/^(.+)::(?:State|Action)$/.exec(path)?.[1]`.
fn reducer_of(path: &str) -> Option<&str> {
    let head = path.strip_suffix("::State").or_else(|| path.strip_suffix("::Action"))?;
    (!head.is_empty() && !head.encode_utf16().any(is_line_terminator)).then_some(head)
}

/// `isReducerEnum(member, context)`.
fn is_reducer_enum(member: &Node, ctx: &dyn Context) -> bool {
    let mut owner: Option<Rc<Node>> = None;
    for t in nodes_around_line(ctx, &member.file_path, member.start_line as f64).iter() {
        if t.kind == "enum" && t.start_line <= member.start_line && t.end_line >= member.end_line && owner.as_ref().is_none_or(|inner| t.start_line >= inner.start_line) {
            owner = Some(t.clone());
        }
    }
    let Some(owner) = owner else { return false };
    let lines = lines_of(ctx, &owner.file_path);
    let lines: &[Vec<u16>] = lines.as_deref().map_or(&[], |l| l);
    has_reducer_attribute(lines, owner.start_line)
}

/// `/@Reducer\b/.test(lines.slice(Math.max(0, startLine - 2), startLine + 1).join(' '))`.
pub fn has_reducer_attribute(lines: &[Vec<u16>], start_line: u32) -> bool {
    let s = start_line as f64;
    let text = super::seam_gates::join_lines(lines, js::max(0.0, s - 2.0), s + 1.0, U(b' '));
    let needle = units("@Reducer");
    occurrences(&text, &needle).into_iter().any(|k| !(k + needle.len() < text.len() && is_word(text[k + needle.len()])))
}

/// `moduleQualified(owner, path, context)`.
fn module_qualified(owner: &str, path: &str, ctx: &dyn Context) -> bool {
    if !path.ends_with(&format!("::{owner}")) {
        return false;
    }
    let head = &path[..path.len() - owner.len() - 2];
    !head.contains("::") && !ctx.get_nodes_by_name(head).iter().any(|n| n.language == "swift" && is_type_kind(n.kind))
}

/// `ownerPath(member, context)`.
fn owner_path(member: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Option<String> {
    if let Some(hit) = memos.swift.borrow().owners.get(&member.id) {
        return hit.clone();
    }
    let mut path = member.qualified_name.rfind("::").map(|cut| member.qualified_name[..cut].to_string());
    if let Some(p) = &path {
        let first = p.split("::").next().unwrap_or("").to_string();
        let mut outer: Option<Rc<Node>> = None;
        for t in nodes_around_line(ctx, &member.file_path, member.start_line as f64).iter() {
            if t.name == first && is_type_kind(t.kind) && t.start_line <= member.start_line && t.end_line >= member.end_line && outer.as_ref().is_none_or(|out| t.start_line < out.start_line) {
                outer = Some(t.clone());
            }
        }
        let extended = outer.and_then(|o| extended_path(&o, ctx, memos));
        if let Some(ext) = extended {
            path = Some(format!("{}{}", ext, &p[first.len()..]));
        }
    }
    memos.swift.borrow_mut().owners.insert(member.id.clone(), path.clone());
    path
}

/// `extendedPath(node, context)`.
fn extended_path(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Option<String> {
    if !is_swift_extension_with(node, ctx, memos) {
        return None;
    }
    let lines = lines_of(ctx, &node.file_path)?;
    read_extended_path(&lines, node.start_line as f64, node.start_column as f64)
}

/// `extendedPath`'s reading once the lines are read.
pub fn read_extended_path(lines: &[Vec<u16>], start_line: f64, start_column: f64) -> Option<String> {
    let head = blank_string_literals(&head_lines(lines, start_line, start_column, start_line + 3.0, U(b' ')));
    let n = head.len();
    let kw = units("extension");
    let ws = |mut p: usize| {
        while p < n && is_space(head[p]) {
            p += 1;
        }
        p
    };
    let word_end = |mut p: usize| {
        while p < n && is_word(head[p]) {
            p += 1;
        }
        p
    };
    for k in occurrences(&head, &kw) {
        if k > 0 && is_word(head[k - 1]) {
            continue;
        }
        let mut p = k + kw.len();
        if !(p < n && is_space(head[p])) {
            continue;
        }
        p = ws(p);
        let start = p;
        // Iterations: a word, blanks, a dot, blanks.
        let mut iters: Vec<usize> = Vec::new();
        let mut q = p;
        while q < n && is_ident_start(head[q]) {
            let r = ws(word_end(q));
            if r < n && head[r] == U(b'.') {
                iters.push(q);
                q = ws(r + 1);
            } else {
                break;
            }
        }
        let end = if !iters.is_empty() && q < n && is_ident_start(head[q]) {
            Some(word_end(q))
        } else if iters.len() >= 2 {
            Some(word_end(*iters.last().unwrap()))
        } else {
            None
        };
        if let Some(end) = end {
            let written = without_space(&head[start..end]);
            let s = String::from_utf16_lossy(&written);
            return Some(s.split('.').collect::<Vec<_>>().join("::"));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Test support
// ---------------------------------------------------------------------------

/// The readers alone (`debugResolveStep`, the forms of `strip::steps`):
/// - `swDeclaresExtension`: `[lines, startLine, startColumn, endLine]` → a boolean;
/// - `swSupertypes`: the same → `declaredSupertypes`' names once the lines are read;
/// - `swBlank`: a text → `blankSwiftCommentsAndStrings`;
/// - `swStrings`: a text → `replace(/"(?:[^"\\\n]|\\.)*"/g, '""')`;
/// - `swGenericArgs`: a text → `replace(GENERIC_ARGS, '')`;
/// - `swClause`: a head → `INHERITANCE_CLAUSE.exec(head)`: null, `[]` (no clause) or `[clause]`;
/// - `swKeyword`: a head → `[index, word]` or null;
/// - `swWritten`: `[line, name, column]` → `writtenName` on that line;
/// - `swExtendedPath`: `[lines, startLine, startColumn]` → the path or null;
/// - `swReducer`: `[lines, startLine]` → the `@Reducer` test;
/// - `swPathCall`: a name → `SWIFT_TYPE_PATH_CALL.test(name)` (a name that is not well formed holds a
///   unit no part of the pattern matches: false).
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    use super::strip::{json_units, steps, In};
    const NAMES: [&str; 11] = ["swDeclaresExtension", "swSupertypes", "swBlank", "swStrings", "swGenericArgs", "swClause", "swKeyword", "swWritten", "swExtendedPath", "swReducer", "swPathCall"];
    if !NAMES.contains(&name.trim_start_matches("json:").trim_start_matches("time:")) {
        return None;
    }
    let lines_in = |x: &In| -> Result<Vec<Vec<u16>>, String> { x.arr()?.iter().map(|l| l.units().map(<[u16]>::to_vec)).collect() };
    steps(name, text, arg, |name, input, _arg| {
        let run = || -> Result<String, String> {
            Ok(match name {
                "swDeclaresExtension" | "swSupertypes" => {
                    let a = input.arr()?;
                    let lines = lines_in(&a[0])?;
                    let (s, c, e) = (a[1].num()?, a[2].num()?, a[3].num()?);
                    if name == "swDeclaresExtension" {
                        declares_extension(&lines, s, c, e).to_string()
                    } else {
                        let v = read_declared_supertypes(&lines, s, c, e);
                        format!("[{}]", v.iter().map(|x| json_units(&units(x))).collect::<Vec<_>>().join(","))
                    }
                }
                "swBlank" => json_units(&blank_swift_comments_and_strings(input.units()?)),
                "swStrings" => json_units(&blank_string_literals(input.units()?)),
                "swGenericArgs" => json_units(&without_generic_args(input.units()?)),
                "swClause" => {
                    let h = input.units()?;
                    match inheritance_clause(h) {
                        None => "null".into(),
                        Some(None) => "[]".into(),
                        Some(Some((a, b))) => format!("[{}]", json_units(&h[a..b])),
                    }
                }
                "swKeyword" => match declaration_keyword(input.units()?) {
                    None => "null".into(),
                    Some((k, w)) => format!("[{k},\"{w}\"]"),
                },
                "swWritten" => {
                    let a = input.arr()?;
                    json_units(&written_name_in(a[0].units()?, a[1].units()?, a[2].num()?))
                }
                "swExtendedPath" => {
                    let a = input.arr()?;
                    match read_extended_path(&lines_in(&a[0])?, a[1].num()?, a[2].num()?) {
                        None => "null".into(),
                        Some(p) => json_units(&units(&p)),
                    }
                }
                "swReducer" => {
                    let a = input.arr()?;
                    has_reducer_attribute(&lines_in(&a[0])?, a[1].num()? as u32).to_string()
                }
                "swPathCall" => String::from_utf16(input.units()?).is_ok_and(|n| is_swift_type_path_call(&n)).to_string(),
                _ => return Err(format!("no step {name}")),
            })
        };
        Some(run())
    })
}
