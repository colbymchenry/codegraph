//! `src/resolution/synth-utils.ts`: the line of an offset in a text, a text's
//! lines, the function and the value a line is in, and where each of many
//! names first occurs in a text.
//!
//! The reference keeps the newline index of the last four long texts asked
//! about (`LINE_AT_TEXTS`, `LINES_OF_TEXTS`), found by the identity of the
//! string, and `releaseLineAtTexts` lets them go. Here a text is a value the
//! session keeps (`Text` = `Rc<SourceText>`: `readFile`'s answer, kept for the
//! epoch), and its newline index lives inside it, built the first time a line
//! is asked of it and dropped with it. A port that scans a text it made itself
//! (a stripped copy) makes it a `SourceText` once and asks every line of it.
//! `release_line_at_texts` releases nothing: nothing outlives its text.
//!
//! `enclosingFn` and `enclosingValue` keep their answer for each line asked by
//! the list of nodes (`ENCLOSING_FN`, `ENCLOSING_VALUE`, `WeakMap`s keyed by
//! the array): here in the list's own value, beside the lookups of
//! `nodes_around.rs`.
//!
//! Quirks kept (the reference is the definition of correct):
//! - `lineAt` on a text under 2,048 units, or at an index that is negative or
//!   NaN, is the idiom as written, `text.slice(0, idx).split('\n').length`:
//!   a negative index counts from the end, NaN reads as 0, a fraction is
//!   truncated. On a longer text at an index at or above zero it counts the
//!   newlines strictly before the index *as a number*: at a fractional index
//!   just past a newline (`5.5` with a newline at 5) it counts that newline,
//!   where the idiom (`slice(0, 5)`) does not. The two paths differ there, and
//!   the port keeps both.
//! - An `undefined` index (`slice(0, undefined)`: the whole text) is
//!   `f64::INFINITY` here: both paths then count every newline.
//! - Only `\n` ends a line: `\r`, U+2028 and U+2029 do not.
//! - `makeLineAt` answers `baseLine + count` for any `baseLine`, fractional
//!   or not; an index that is NaN or negative counts nothing.
//! - `enclosingFn` / `enclosingValue` take the node that starts last among
//!   those holding the line, and on a tie the later in the list (`>=`).
//! - `firstIndexOfEach` answers `0` for the empty name and puts it in its map
//!   before every other name, whatever the order the names came in: the empty
//!   name is set while the names are read, the others after the scan.

use super::context::Text;
use super::node::{Node, Nodes};
use super::nodes_around::nodes_around_line_in;
use crate::jsstring::JsMap;
use std::borrow::Cow;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

/// The kinds a call site can be attributed to.
pub const FN_KINDS: [&str; 3] = ["method", "function", "component"];

/// `FN_KINDS.has(kind)`.
pub fn is_fn_kind(kind: &str) -> bool {
    FN_KINDS.contains(&kind)
}

/// Below this length counting a text's lines outright is as quick as looking them up.
pub const LINE_AT_SHORT: usize = 2048;

/// A text as the reference holds it (UTF-16 code units), with its newline
/// index, built the first time a line is asked and dropped with the text.
pub struct SourceText {
    units: Vec<u16>,
    newlines: OnceCell<Vec<u32>>,
    bytes: Cell<usize>,
}

impl SourceText {
    pub fn new(units: Vec<u16>) -> SourceText {
        SourceText { units, newlines: OnceCell::new(), bytes: Cell::new(0) }
    }

    pub fn from_str(s: &str) -> SourceText {
        SourceText::new(s.encode_utf16().collect())
    }

    pub fn units(&self) -> &[u16] {
        &self.units
    }

    /// The offsets of the text's `\n`s, in order (makeLineAt's `nl`).
    pub fn newlines(&self) -> &[u32] {
        if self.newlines.get().is_none() {
            let nl = newline_positions(&self.units);
            let bytes = 32 + nl.capacity() * 4;
            let _ = self.newlines.set(nl);
            self.bytes.set(self.bytes.get() + bytes);
            super::js_context::index_grew(bytes);
        }
        self.newlines.get().unwrap()
    }

    /// Whether the newline index is built (test support).
    pub fn has_newline_index(&self) -> bool {
        self.newlines.get().is_some()
    }
}

impl std::ops::Deref for SourceText {
    type Target = [u16];
    fn deref(&self) -> &[u16] {
        &self.units
    }
}

impl PartialEq for SourceText {
    fn eq(&self, other: &SourceText) -> bool {
        self.units == other.units
    }
}

impl std::fmt::Debug for SourceText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SourceText({:?})", String::from_utf16_lossy(&self.units))
    }
}

impl Drop for SourceText {
    fn drop(&mut self) {
        super::js_context::index_freed(self.bytes.get());
    }
}

fn newline_positions(u: &[u16]) -> Vec<u32> {
    u.iter().enumerate().filter(|(_, &c)| c == b'\n' as u16).map(|(i, _)| i as u32).collect()
}

/// The newlines strictly before `idx`, by a binary search (makeLineAt's loop).
fn newlines_before(nl: &[u32], idx: f64) -> usize {
    let mut lo = 0usize;
    let mut hi = nl.len();
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if (nl[mid] as f64) < idx {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// `makeLineAt(src, baseLine)`: the per-match line resolver over `src`,
/// 1-based at `baseLine`. The newline index is the text's own (built on the
/// first call, since most sources never produce a match), shared by every
/// resolver and `line_at` asked of the same text.
pub struct LineAt {
    src: Text,
    base_line: f64,
}

pub fn make_line_at(src: &Text, base_line: f64) -> LineAt {
    LineAt { src: src.clone(), base_line }
}

impl LineAt {
    /// The resolver's answer for `idx`: `baseLine` plus the newlines strictly before `idx`.
    pub fn at(&self, idx: f64) -> f64 {
        self.base_line + newlines_before(self.src.newlines(), idx) as f64
    }
}

/// `lineAt(text, idx)`: the 1-based line of `idx` in `text`.
pub fn line_at(text: &SourceText, idx: f64) -> f64 {
    // A short text, or an index the idiom reads from the end: as written.
    if text.len() < LINE_AT_SHORT || !(idx >= 0.0) {
        let (a, b) = super::js::slice_range(text.len(), 0.0, Some(idx));
        return (text[a..b].iter().filter(|&&c| c == b'\n' as u16).count() + 1) as f64;
    }
    (newlines_before(text.newlines(), idx) + 1) as f64
}

/// A text's lines (`text.split('\n')`), for reading: each line a slice of the text.
pub struct TextLines<'a> {
    text: &'a [u16],
    nl: Cow<'a, [u32]>,
}

impl<'a> TextLines<'a> {
    pub fn len(&self) -> usize {
        self.nl.len() + 1
    }
    pub fn is_empty(&self) -> bool {
        false
    }
    /// Line `i` (0-based), without its `\n`.
    pub fn get(&self, i: usize) -> Option<&'a [u16]> {
        if i > self.nl.len() {
            return None;
        }
        let start = if i == 0 { 0 } else { self.nl[i - 1] as usize + 1 };
        let end = if i < self.nl.len() { self.nl[i] as usize } else { self.text.len() };
        Some(&self.text[start..end])
    }
    pub fn iter(&self) -> impl Iterator<Item = &'a [u16]> + '_ {
        (0..self.len()).map(|i| self.get(i).unwrap())
    }
}

/// `linesOf(text)`: `text.split('\n')`. A long text's lines are read off its
/// newline index (kept with the text, as the reference keeps the split for
/// the text being read); a short one is split now and nothing is kept.
pub fn lines_of(text: &SourceText) -> TextLines<'_> {
    if text.len() < LINE_AT_SHORT {
        return TextLines { text, nl: Cow::Owned(newline_positions(text)) };
    }
    TextLines { text, nl: Cow::Borrowed(text.newlines()) }
}

/// `releaseLineAtTexts()`: in the kernel a text's index goes with the text,
/// so there is nothing to let go of. Kept so a port can call it where the
/// reference does.
pub fn release_line_at_texts() {}

/// Below this many nodes in a file, nothing is kept.
pub const KEEP_FROM_NODES: usize = 64;

/// A line as a `Map` key compares it: SameValueZero (every NaN one key, -0 and +0 one key).
fn line_key(line: f64) -> u64 {
    if line.is_nan() {
        f64::NAN.to_bits()
    } else if line == 0.0 {
        0
    } else {
        line.to_bits()
    }
}

fn kept_by_line(nodes: &Nodes, value: bool, line: f64, find: impl FnOnce() -> Option<u32>) -> Option<u32> {
    // A few nodes are gone through as quickly as an answer is looked up.
    if nodes.len() < KEEP_FROM_NODES {
        return find();
    }
    let ix = nodes.ix();
    let memo: &RefCell<HashMap<u64, Option<u32>>> = if value { &ix.enclosing_value } else { &ix.enclosing_fn };
    let key = line_key(line);
    if let Some(&found) = memo.borrow().get(&key) {
        return found;
    }
    let found = find();
    let grew = {
        let mut m = memo.borrow_mut();
        let before = m.capacity();
        m.insert(key, found);
        m.capacity() - before
    };
    if grew > 0 {
        ix.grew(grew * (std::mem::size_of::<(u64, Option<u32>)>() + 1));
    }
    found
}

/// The node that starts last among the nodes around `line` of a kind `keep`
/// takes whose lines hold it (the later on a tie).
fn innermost(nodes: &Nodes, line: f64, keep: impl Fn(&str) -> bool) -> Option<u32> {
    let mut best: Option<(u32, u32)> = None; // (index, startLine)
    let around = nodes_around_line_in(nodes, line);
    for i in around.positions() {
        let n = &nodes[i as usize];
        if !keep(n.kind) {
            continue;
        }
        // `n.endLine ?? n.startLine`: a node the kernel reads always has its end line.
        let end = n.end_line;
        if (n.start_line as f64) <= line && (end as f64) >= line && best.is_none_or(|(_, start)| n.start_line >= start) {
            best = Some((i, n.start_line));
        }
    }
    best.map(|(i, _)| i)
}

/// `enclosingFn(nodesInFile, line)`: the innermost function, method or
/// component node whose lines contain `line`.
pub fn enclosing_fn(nodes: &Nodes, line: f64) -> Option<Rc<Node>> {
    enclosing_fn_at(nodes, line).map(|i| nodes[i as usize].clone())
}

/// enclosingFn's node, by its place in the list.
pub fn enclosing_fn_at(nodes: &Nodes, line: f64) -> Option<u32> {
    kept_by_line(nodes, false, line, || innermost(nodes, line, is_fn_kind))
}

/// `enclosingValue(nodesInFile, line)`: the innermost `constant` / `variable`
/// node whose lines contain `line`.
pub fn enclosing_value(nodes: &Nodes, line: f64) -> Option<Rc<Node>> {
    enclosing_value_at(nodes, line).map(|i| nodes[i as usize].clone())
}

/// enclosingValue's node, by its place in the list.
pub fn enclosing_value_at(nodes: &Nodes, line: f64) -> Option<u32> {
    kept_by_line(nodes, true, line, || innermost(nodes, line, |k| k == "constant" || k == "variable"))
}

/// `firstIndexOfEach(text, names)`: where each name first occurs in `text`
/// (`text.indexOf(name)`, -1 for none), every name found in one pass over the
/// text (Aho–Corasick), in the reference's map order (the empty name first,
/// then the others in the order they came, each once).
pub fn first_index_of_each<'n>(text: &[u16], names: impl IntoIterator<Item = &'n [u16]>) -> JsMap<Vec<u16>, i64> {
    let mut found: JsMap<Vec<u16>, i64> = JsMap::new();
    // The trie. State 0 is its root; an edge is looked up by the state it leaves and its character.
    const EDGE: u64 = 0x10000;
    let mut edges: HashMap<u64, u32> = HashMap::new();
    let mut parent: Vec<u32> = vec![0];
    let mut via: Vec<u16> = vec![0];
    let mut depth: Vec<u32> = vec![0];
    let mut ends: JsMap<Vec<u16>, u32> = JsMap::new();
    for name in names {
        let key = name.to_vec();
        if ends.has(&key) || found.has(&key) {
            continue;
        }
        if name.is_empty() {
            found.set(key, 0);
            continue;
        }
        let mut state = 0u32;
        for &code in name {
            let k = state as u64 * EDGE + code as u64;
            let to = match edges.get(&k) {
                Some(&to) => to,
                None => {
                    let to = parent.len() as u32;
                    edges.insert(k, to);
                    parent.push(state);
                    via.push(code);
                    depth.push(depth[state as usize] + 1);
                    to
                }
            };
            state = to;
        }
        ends.set(key, state);
    }
    let states = parent.len();
    if states == 1 {
        return found;
    }

    // The states, shallowest first.
    let deepest = depth.iter().copied().max().unwrap_or(0) as usize;
    let mut start_of = vec![0usize; deepest + 2];
    for s in 0..states {
        start_of[depth[s] as usize + 1] += 1;
    }
    for d in 1..start_of.len() {
        start_of[d] += start_of[d - 1];
    }
    let mut order = vec![0u32; states];
    for s in 0..states {
        let d = depth[s] as usize;
        order[start_of[d]] = s as u32;
        start_of[d] += 1;
    }

    // For each state, the longest proper end of its string that the trie also spells.
    let mut fallback = vec![0u32; states];
    for &state in &order {
        let state = state as usize;
        if depth[state] <= 1 {
            continue;
        }
        let code = via[state] as u64;
        let mut from = fallback[parent[state] as usize];
        loop {
            if let Some(&to) = edges.get(&(from as u64 * EDGE + code)) {
                fallback[state] = to;
                break;
            }
            if from == 0 {
                break;
            }
            from = fallback[from as usize];
        }
    }

    // Where the text first reaches each state: the index of the character that brought it there.
    const NEVER: i64 = -1;
    let mut reached = vec![NEVER; states];
    let mut state = 0u32;
    for (i, &code) in text.iter().enumerate() {
        loop {
            if let Some(&to) = edges.get(&(state as u64 * EDGE + code as u64)) {
                state = to;
                break;
            }
            if state == 0 {
                break;
            }
            state = fallback[state as usize];
        }
        if state != 0 && reached[state as usize] == NEVER {
            reached[state as usize] = i as i64;
        }
    }
    // A state reached is its fallback reached too, at the same character: deepest first.
    for at in (1..states).rev() {
        let from = order[at] as usize;
        let to = fallback[from] as usize;
        if to == 0 || reached[from] == NEVER {
            continue;
        }
        if reached[to] == NEVER || reached[from] < reached[to] {
            reached[to] = reached[from];
        }
    }
    let ends: Vec<(Vec<u16>, u32)> = ends.iter().map(|(k, v)| (k.clone(), *v)).collect();
    for (name, end) in ends {
        let r = reached[end as usize];
        let len = name.len() as i64;
        found.set(name, if r == NEVER { -1 } else { r - len + 1 });
    }
    found
}

/// firstIndexOfEach over Rust strings (names a port holds as `String`s).
pub fn first_index_of_each_str<'n>(text: &[u16], names: impl IntoIterator<Item = &'n str>) -> JsMap<String, i64> {
    let units: Vec<Vec<u16>> = names.into_iter().map(|n| n.encode_utf16().collect()).collect();
    let found = first_index_of_each(text, units.iter().map(Vec::as_slice));
    let mut out = JsMap::new();
    for (k, v) in found.iter() {
        out.set(String::from_utf16(k).expect("a name of a Rust string"), *v);
    }
    out
}

// ---------------------------------------------------------------------------
// Test support

/// A text step's input: `u32` unit count, the text's UTF-16LE units, then
/// `u32` name count and each name as `u32` length and units.
fn read_text_input(data: &[u8]) -> Result<(Vec<u16>, Vec<Vec<u16>>), String> {
    let mut at = 0usize;
    let u32_at = |at: &mut usize| -> Result<usize, String> {
        let b = data.get(*at..*at + 4).ok_or("a short text input")?;
        *at += 4;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    let units = |at: &mut usize, n: usize| -> Result<Vec<u16>, String> {
        let b = data.get(*at..*at + 2 * n).ok_or("a short text input")?;
        *at += 2 * n;
        Ok(b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    };
    let n = u32_at(&mut at)?;
    let text = units(&mut at, n)?;
    let mut names = Vec::new();
    if at < data.len() {
        let count = u32_at(&mut at)?;
        for _ in 0..count {
            let n = u32_at(&mut at)?;
            names.push(units(&mut at, n)?);
        }
    }
    Ok((text, names))
}

fn json_units(u: &[u16]) -> String {
    String::from_utf16(&crate::jsstring::json_stringify(u)).expect("JSON.stringify leaves no lone surrogate")
}

fn numbers(arg: &str) -> Result<Vec<f64>, String> {
    arg.split(',').filter(|s| !s.is_empty()).map(super::nodes_around::number_arg).collect()
}

fn number_list(v: impl Iterator<Item = f64>) -> String {
    v.map(crate::jsstring::number_to_string).collect::<Vec<_>>().join(",")
}

/// The steps this module answers.
///
/// On a text (`read_text_input`):
/// - `lineAt`: `arg` indexes, comma-joined; the lines, comma-joined
///   (`String(number)` each).
/// - `makeLineAt`: `arg` `<baseLine>;<indexes>`; the answers.
/// - `linesOf`: the lines as `JSON.stringify(text.split('\n'))` writes them;
///   `arg` `twice` asks again and answers `kept` when the second answer is the
///   first's (a long text's split read off its index).
/// - `firstIndexOfEach`: the names after the text; `JSON.stringify([...map])`.
///
/// On a packed node list (`arg` lines, one per line):
/// - `enclosingFn`, `enclosingValue`: the node's index in the list, or `null`.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let text_step = |f: &dyn Fn(Rc<SourceText>, Vec<Vec<u16>>) -> Result<String, String>| -> Result<String, String> {
        let (text, names) = read_text_input(data)?;
        f(Rc::new(SourceText::new(text)), names)
    };
    let node_step = |value: bool| -> Result<String, String> {
        let list: Nodes = Rc::new(super::node::NodeList::new(super::node::decode_nodes(data)?));
        let mut out = Vec::new();
        for q in arg.split('\n').filter(|q| !q.is_empty()) {
            out.push(super::nodes_around::node_query(&list, if value { "enclosingValue" } else { "enclosingFn" }, q)?);
        }
        Ok(out.join("\n"))
    };
    Some(match name {
        "lineAt" => text_step(&|t, _| Ok(number_list(numbers(arg)?.into_iter().map(|i| line_at(&t, i))))),
        "makeLineAt" => text_step(&|t, _| {
            let (base, idx) = arg.split_once(';').ok_or("no base line")?;
            let at = make_line_at(&t, super::nodes_around::number_arg(base)?);
            Ok(number_list(numbers(idx)?.into_iter().map(|i| at.at(i))))
        }),
        "linesOf" => text_step(&|t, _| {
            let lines = lines_of(&t);
            let text = format!("[{}]", lines.iter().map(json_units).collect::<Vec<_>>().join(","));
            if arg == "twice" {
                let again = lines_of(&t);
                let kept = match (&lines.nl, &again.nl) {
                    (Cow::Borrowed(a), Cow::Borrowed(b)) => std::ptr::eq(a.as_ptr(), b.as_ptr()),
                    _ => false,
                };
                return Ok(if kept { "kept".into() } else { "split".into() });
            }
            Ok(text)
        }),
        "firstIndexOfEach" => text_step(&|t, names| {
            let found = first_index_of_each(&t, names.iter().map(Vec::as_slice));
            Ok(format!("[{}]", found.iter().map(|(k, v)| format!("[{},{}]", json_units(k), v)).collect::<Vec<_>>().join(",")))
        }),
        "lineAtTimes" => text_step(&|t, _| {
            // `arg`: `<passes>;<indexes>`: the nanoseconds of the first index
            // (the newline index built) and of the passes after it, and the indexes asked.
            let (passes, idx) = arg.split_once(';').ok_or("no passes")?;
            let passes: usize = passes.parse().map_err(|_| "no passes")?;
            let idx = numbers(idx)?;
            let t0 = std::time::Instant::now();
            std::hint::black_box(line_at(&t, *idx.first().ok_or("no index")?));
            let built = t0.elapsed().as_nanos();
            let t1 = std::time::Instant::now();
            let mut count = 0usize;
            for _ in 0..passes {
                for &i in &idx {
                    std::hint::black_box(line_at(&t, i));
                    count += 1;
                }
            }
            Ok(format!("{} {} {}", built, t1.elapsed().as_nanos(), count))
        }),
        "enclosingFn" => node_step(false),
        "enclosingValue" => node_step(true),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> SourceText {
        SourceText::from_str(s)
    }

    /// `text.slice(0, idx).split('\n').length` for an integer index at or above zero.
    fn idiom(s: &[u16], idx: usize) -> f64 {
        (s[..idx.min(s.len())].iter().filter(|&&c| c == 10).count() + 1) as f64
    }

    #[test]
    fn line_at_is_the_idiom_on_both_paths() {
        for text in ["", "a", "\n", "a\nb", "\r\n\r\n", &format!("{}\n{}\n\n{}\n", "a".repeat(3000), "b".repeat(10), "c".repeat(3000))] {
            let st = t(text);
            for idx in 0..=st.len() + 2 {
                assert_eq!(line_at(&st, idx as f64), idiom(&st, idx), "{idx}");
            }
        }
    }

    #[test]
    fn a_fraction_past_a_newline_differs_on_the_long_path() {
        let long = t(&format!("{}\n{}", "a".repeat(3000), "b".repeat(10)));
        // The short path truncates (slice(0, 3000.5) is slice(0, 3000)); the long one compares as numbers.
        assert_eq!(line_at(&long, 3000.5), 2.0);
        let short = t("aaaa\nbbbb");
        assert_eq!(line_at(&short, 4.5), 1.0);
        // Negative and NaN: the idiom, on any text.
        assert_eq!(line_at(&long, -1.0), 2.0);
        assert_eq!(line_at(&long, -10.0), 2.0);
        assert_eq!(line_at(&long, -11.0), 1.0);
        assert_eq!(line_at(&long, f64::NAN), 1.0);
        assert_eq!(line_at(&long, f64::INFINITY), 2.0);
        assert_eq!(line_at(&long, f64::NEG_INFINITY), 1.0);
    }

    #[test]
    fn make_line_at_counts_from_its_base() {
        let src: Text = Rc::new(t("a\nb\nc"));
        let at = make_line_at(&src, 10.0);
        assert_eq!(at.at(0.0), 10.0);
        assert_eq!(at.at(2.0), 11.0);
        assert_eq!(at.at(1.5), 11.0);
        assert_eq!(at.at(f64::NAN), 10.0);
        assert_eq!(at.at(-3.0), 10.0);
        assert_eq!(make_line_at(&src, 0.5).at(100.0), 2.5);
    }

    #[test]
    fn lines_of_splits_on_line_feeds_only() {
        let st = t("a\r\nb\u{2028}c\rd\n\n");
        let l: Vec<String> = lines_of(&st).iter().map(String::from_utf16_lossy).collect();
        assert_eq!(l, vec!["a\r", "b\u{2028}c\rd", "", ""]);
        let long = t(&"x\n".repeat(2000));
        assert_eq!(lines_of(&long).len(), 2001);
        assert!(long.has_newline_index());
        assert!(!st.has_newline_index(), "a short text keeps nothing");
    }

    #[test]
    fn first_index_of_each_is_index_of() {
        let text: Vec<u16> = "  disabledOnPress?: boolean;\n  onPress?: () => void;\n  on: string;\n".encode_utf16().collect();
        let names = ["on", "onPress", "Press", "ress", "nP", "disabledOnPress", "o", "missing", "", "on"];
        let found = first_index_of_each_str(&text, names);
        let s = String::from_utf16(&text).unwrap();
        for n in names {
            assert_eq!(*found.get(&n.to_string()).unwrap(), s.find(n).map_or(-1, |i| i as i64), "{n}");
        }
        assert_eq!(found.first_key().map(String::as_str), Some(""), "the empty name comes first");
        assert_eq!(found.len(), 9);
    }

    #[test]
    fn the_innermost_function_and_value() {
        let mk = |i: u32, kind: &'static str, s: u32, e: u32| {
            let mut n = Node::new(&format!("n{i}"), kind, "x", "x", "f", "typescript");
            n.start_line = s;
            n.end_line = e;
            Rc::new(n)
        };
        for count in [5u32, 100] {
            let mut v = vec![mk(0, "class", 1, 50), mk(1, "function", 2, 40), mk(2, "method", 5, 10), mk(3, "method", 5, 12), mk(4, "constant", 6, 6)];
            for i in 5..count {
                v.push(mk(i, "variable", 100 + i, 100 + i));
            }
            let list: Nodes = Rc::new(super::super::node::NodeList::new(v));
            for _ in 0..2 {
                assert_eq!(enclosing_fn(&list, 7.0).unwrap().id, "n3", "the later on a tie");
                assert_eq!(enclosing_fn(&list, 11.0).unwrap().id, "n3");
                assert_eq!(enclosing_fn(&list, 30.0).unwrap().id, "n1");
                assert!(enclosing_fn(&list, 45.0).is_none());
                assert_eq!(enclosing_value(&list, 6.0).unwrap().id, "n4");
                assert!(enclosing_value(&list, 7.0).is_none());
                assert!(enclosing_fn(&list, f64::NAN).is_none());
            }
            assert_eq!(list.ix().enclosing_fn.borrow().len(), if count < 64 { 0 } else { 5 });
        }
    }
}
