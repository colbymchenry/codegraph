//! A Liquid template, or a Shopify theme's JSON template or section group:
//! `src/extraction/liquid-extractor.ts`, line for line, on UTF-16 code units.
//!
//! A path ending in `.json` (case-sensitive) is a theme file: each section's
//! `type` is a reference to `sections/<type>.liquid` (`liquid_json.rs` ports
//! the `jsonc-parser` functions it reads the file with). Any other path is a
//! template, read in the reference's order: snippets (`render`, `include`),
//! sections (`section`, `sections`), the `{% schema %}` blocks, then assigns
//! and captures. Liquid embeds no code the engine parses: a document of this
//! kind has no parts.
//!
//! Every pattern is ported by hand (each has a lazy body, a lookahead, or
//! `lastIndex` moved by the code), matched as the JavaScript engine matches
//! it; each comment says how the backtracking resolves. Every scan here is
//! linear in the text, with a binary search where the reference rescans to
//! the end of the text (a `{%` with no `%}` after it, a `{% schema %}` with no
//! `{% endschema %}`), so no scan has a budget.
//!
//! Deferral classes of their own (`defer:<class>`):
//! - `json-depth`: a theme file, or a schema's body, nested past
//!   `liquid_json::MAX_DEPTH`: the kernel's readers recurse, and so does the
//!   reference's for a theme file (`parseTree`, out of stack a few thousand
//!   deep on the main thread);
//! - `schema-name`: a schema whose name the reference keeps as a value that is
//!   not a string, or reads through a number;
//! - `lone-surrogate`: a section's `type`, a schema's name or a tag's name
//!   that holds half of a surrogate pair (a `\u` escape), which no string of
//!   the result can carry, or U+FFFD, which half of a pair written in the text
//!   itself becomes on its way into the kernel.

use super::liquid_json::{schema_name, theme_section_types, SchemaName, Theme, MAX_DEPTH};
use super::text::{is_space, is_word, starts_with_ascii, Occurrences, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, NONE, REF_LANG_NONE};
use crate::ids::{self, NodeIdAllocator};

const LF: u16 = 10;
const TAB: u16 = 9;
const SPACE: u16 = 32;
const DOUBLE_QUOTE: u16 = 34;
const HASH: u16 = 35;
const SINGLE_QUOTE: u16 = 39;
const MINUS: u16 = 45;
const EQUALS: u16 = 61;

/// One match of the tag pattern `/\{%[-]?\s*(\w+|#)([\s\S]*?)[-]?%\}/g`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Tag {
    /// Where `{%` is.
    index: usize,
    /// One past `%}`: the pattern's `lastIndex` after it.
    end: usize,
    /// The name (group 1).
    name: (usize, usize),
    /// The body (group 2).
    body: (usize, usize),
}

/// The tag pattern at `p`, where `{%` stands. `Err(())` when no `%}` stands
/// at or after where the name ends: then no later `{%` matches either.
///
/// `[-]?` takes a `-` when there is one; giving it back leaves `\s*` empty
/// and the name at the `-`, which fails, so it never matters. `\s*` takes the
/// whole run of JavaScript whitespace (a shorter run leaves the name at a
/// space). `\w+` takes the whole word (a shorter one leaves the body to start
/// with word units, which moves no `%}`); `#` is tried where no word starts.
/// The lazy body ends at the first `%}` at or after the name's end `q`, one
/// unit earlier when a `-` stands before it inside the body (`[-]?%\}` is
/// tried at each end in turn, and `-%}` at `q - 1` comes first).
fn tag_at(u: &[u16], p: usize, closes: &Occurrences) -> Result<Option<Tag>, ()> {
    let n = u.len();
    let mut s = p + 2;
    if u.get(s) == Some(&MINUS) {
        s += 1;
    }
    let mut t = s;
    while t < n && is_space(u[t]) {
        t += 1;
    }
    let name_end = match u.get(t) {
        Some(&c) if is_word(c) => {
            let mut e = t + 1;
            while e < n && is_word(u[e]) {
                e += 1;
            }
            e
        }
        Some(&HASH) => t + 1,
        _ => return Ok(None),
    };
    let Some(q) = closes.next(name_end) else { return Err(()) };
    let body_end = if q > name_end && u[q - 1] == MINUS { q - 1 } else { q };
    Ok(Some(Tag { index: p, end: q + 2, name: (t, name_end), body: (name_end, body_end) }))
}

/// The global tag pattern's matches in order, from `exec` after `exec`;
/// `skip` may move `lastIndex` after a match, as `findTagOccurrences` does
/// past a silent region (it returns where to go on from, or `None`).
fn tag_matches(u: &[u16], opens: &Occurrences, closes: &Occurrences, mut skip: impl FnMut(&Tag) -> Option<usize>) -> Vec<Tag> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(p) = opens.next(from) {
        match tag_at(u, p, closes) {
            Err(()) => break,
            Ok(None) => from = p + 1,
            Ok(Some(tag)) => {
                from = skip(&tag).unwrap_or_else(|| {
                    out.push(tag);
                    tag.end
                });
            }
        }
    }
    out
}

fn is_ascii(u: &[u16], range: (usize, usize), word: &[u8]) -> bool {
    range.1 - range.0 == word.len() && starts_with_ascii(u, range.0, word)
}

/// `silentRegions`: `{% comment %}…{% endcomment %}` and `{% raw %}…{% endraw %}`,
/// each from its opening tag to the end of its closing one, or to the end of
/// the text when it never closes. In order, and apart.
fn silent_regions(u: &[u16], opens: &Occurrences, closes: &Occurrences) -> Vec<(usize, usize)> {
    let mut regions = Vec::new();
    let mut open: Option<(&'static [u8], usize)> = None;
    for tag in tag_matches(u, opens, closes, |_| None) {
        match open {
            Some((name, start)) => {
                let closer = if name == b"comment" { &b"endcomment"[..] } else { &b"endraw"[..] };
                if is_ascii(u, tag.name, closer) {
                    regions.push((start, tag.end));
                    open = None;
                }
            }
            None => {
                if is_ascii(u, tag.name, b"comment") {
                    open = Some((b"comment", tag.index));
                } else if is_ascii(u, tag.name, b"raw") {
                    open = Some((b"raw", tag.index));
                }
            }
        }
    }
    if let Some((_, start)) = open {
        regions.push((start, u.len()));
    }
    regions
}

/// `silentRegionAt`: the region holding `index`.
fn silent_at(regions: &[(usize, usize)], index: usize) -> Option<(usize, usize)> {
    let k = regions.partition_point(|&(start, _)| start <= index);
    k.checked_sub(1).map(|k| regions[k]).filter(|&(_, end)| index < end)
}

/// The four tag patterns `findTagOccurrences` is asked for.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pattern {
    /// `render|include`, `['"]([^'"]+)['"]`
    Snippet,
    /// `sections?`, `['"]([^'"]+)['"]`
    Section,
    /// `assign`, `(\w[\w-]*)\s*=`
    Assign,
    /// `capture`, `(?:'(\w[\w-]*)'|"(\w[\w-]*)"|(\w[\w-]*?))(?=\s|-?%\}|$)`
    Capture,
}

impl Pattern {
    /// The tag pattern's alternatives, in the order the engine tries them.
    fn names(self) -> &'static [&'static [u8]] {
        match self {
            Pattern::Snippet => &[b"render", b"include"],
            Pattern::Section => &[b"sections", b"section"],
            Pattern::Assign => &[b"assign"],
            Pattern::Capture => &[b"capture"],
        }
    }
}

/// One occurrence: where it starts, the end of its `fullMatch`, its tag
/// type, and the name it reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Occ {
    index: usize,
    full_end: usize,
    tag: (usize, usize),
    name: (usize, usize),
}

/// The `{% capture %}` lookahead `(?=\s|-?%\}|$)` at `k`, the input ending at `limit`.
fn capture_lookahead(u: &[u16], k: usize, limit: usize) -> bool {
    let percent_close = |at: usize| at + 1 < limit && u[at] == b'%' as u16 && u[at + 1] == b'}' as u16;
    k == limit || is_space(u[k]) || percent_close(k) || (u[k] == MINUS && percent_close(k + 1))
}

/// The end of the run of `[\w-]` from `from`, before `limit`.
fn word_dash_run(u: &[u16], from: usize, limit: usize) -> usize {
    let mut r = from;
    while r < limit && (is_word(u[r]) || u[r] == MINUS) {
        r += 1;
    }
    r
}

/// The argument pattern of `pattern` at `w`, where the separator's whitespace
/// ended, the input ending at `limit`: the end of the match and the name.
fn argument(u: &[u16], pattern: Pattern, w: usize, limit: usize) -> Option<(usize, (usize, usize))> {
    if w >= limit {
        return None;
    }
    match pattern {
        // A quote, `[^'"]+` (the whole run: a shorter one ends at no quote),
        // then a quote: either quote on either side.
        Pattern::Snippet | Pattern::Section => {
            if u[w] != SINGLE_QUOTE && u[w] != DOUBLE_QUOTE {
                return None;
            }
            let mut r = w + 1;
            while r < limit && u[r] != SINGLE_QUOTE && u[r] != DOUBLE_QUOTE {
                r += 1;
            }
            (r > w + 1 && r < limit).then_some((r + 1, (w + 1, r)))
        }
        // `\w[\w-]*` takes the whole run (giving back leaves a `[\w-]` unit
        // where `\s*=` needs a space or `=`), then `\s*` the whole space.
        Pattern::Assign => {
            if !is_word(u[w]) {
                return None;
            }
            let r = word_dash_run(u, w + 1, limit);
            let mut j = r;
            while j < limit && is_space(u[j]) {
                j += 1;
            }
            (j < limit && u[j] == EQUALS).then_some((j + 1, (w, r)))
        }
        // The quoted alternatives: the whole run between the quotes (a shorter
        // one ends at no quote), then the lookahead; neither other
        // alternative starts at a quote. The bare one is lazy: the first end
        // after one word unit where the lookahead holds (inside the run only
        // before `-%}`).
        Pattern::Capture => {
            let quote = u[w];
            if quote == SINGLE_QUOTE || quote == DOUBLE_QUOTE {
                if !(w + 1 < limit && is_word(u[w + 1])) {
                    return None;
                }
                let r = word_dash_run(u, w + 2, limit);
                return (r < limit && u[r] == quote && capture_lookahead(u, r + 1, limit)).then_some((r + 1, (w + 1, r)));
            }
            if !is_word(u[w]) {
                return None;
            }
            let r = word_dash_run(u, w + 1, limit);
            (w + 1..=r).find(|&k| capture_lookahead(u, k, limit)).map(|k| (k, (w, k)))
        }
    }
}

/// `findTagOccurrences(tagPattern, argPattern)` for `pattern`: the braced
/// tags of `chain` (the tag pattern's matches outside the silent regions),
/// then the lines of each `{% liquid %}` body, sorted by index.
fn occurrences(u: &[u16], chain: &[Tag], pattern: Pattern) -> Vec<Occ> {
    let mut found = Vec::new();
    let mut blocks = Vec::new();
    for tag in chain {
        if is_ascii(u, tag.name, b"liquid") {
            blocks.push(tag.body);
            continue;
        }
        // `^\{%[-]?\s*(names)\s+arg` on the tag's own text: its name group
        // starts where the tag's does (the same `[-]?\s*`), and must be followed
        // by `\s`, so it is the tag's whole name.
        if !pattern.names().iter().any(|w| is_ascii(u, tag.name, w)) {
            continue;
        }
        let mut w = tag.name.1;
        while w < tag.end && is_space(u[w]) {
            w += 1;
        }
        if w == tag.name.1 {
            continue;
        }
        if let Some((full_end, name)) = argument(u, pattern, w, tag.end) {
            found.push(Occ { index: tag.index, full_end, tag: tag.name, name });
        }
    }
    // `^[ \t]*(names)[ \t]+arg` on each line of a `{% liquid %}` body, after
    // the comment and raw lines (`/^[ \t]*(\w+)/` names a line).
    for (start, end) in blocks {
        let mut suppressed: Option<&'static [u8]> = None;
        let mut line = start;
        loop {
            let line_end = (line..end).find(|&k| u[k] == LF).unwrap_or(end);
            let mut w0 = line;
            while w0 < line_end && (u[w0] == SPACE || u[w0] == TAB) {
                w0 += 1;
            }
            let mut word_end = w0;
            while word_end < line_end && is_word(u[word_end]) {
                word_end += 1;
            }
            let word = (w0, word_end);
            if let Some(name) = suppressed {
                let closer = if name == b"comment" { &b"endcomment"[..] } else { &b"endraw"[..] };
                if is_ascii(u, word, closer) {
                    suppressed = None;
                }
            } else if is_ascii(u, word, b"comment") {
                suppressed = Some(b"comment");
            } else if is_ascii(u, word, b"raw") {
                suppressed = Some(b"raw");
            } else {
                // An alternative followed by a space or a tab; `sections`
                // before `section`, which would then need `[ \t]` at its `s`.
                let alt = pattern
                    .names()
                    .iter()
                    .map(|w| (w0, w0 + w.len()))
                    .zip(pattern.names())
                    .find(|&((a, b), w)| b < line_end && starts_with_ascii(u, a, w) && (u[b] == SPACE || u[b] == TAB))
                    .map(|(range, _)| range);
                if let Some(tag) = alt {
                    let mut w = tag.1;
                    while w < line_end && (u[w] == SPACE || u[w] == TAB) {
                        w += 1;
                    }
                    if let Some((full_end, name)) = argument(u, pattern, w, line_end) {
                        found.push(Occ { index: w0, full_end, tag, name });
                    }
                }
            }
            if line_end >= end {
                break;
            }
            line = line_end + 1;
        }
    }
    // Stable, as Array.prototype.sort is; no two occurrences share an index.
    found.sort_by_key(|o| o.index);
    found
}

/// The `{% schema %}` tags: `\{%[-]?\s*schema\s*[-]?%\}` and its `endschema`
/// twin at `p`, where `{%` stands: the end of the tag. Each part is decided
/// where it stands (`\s*` takes the whole space; a `[-]?` given back leaves a
/// `-` where a space, the word or `%}` must be).
fn schema_tag(u: &[u16], p: usize, word: &[u8]) -> Option<usize> {
    let n = u.len();
    let mut s = p + 2;
    if u.get(s) == Some(&MINUS) {
        s += 1;
    }
    while s < n && is_space(u[s]) {
        s += 1;
    }
    if !starts_with_ascii(u, s, word) {
        return None;
    }
    s += word.len();
    while s < n && is_space(u[s]) {
        s += 1;
    }
    if u.get(s) == Some(&MINUS) {
        s += 1;
    }
    starts_with_ascii(u, s, b"%}").then_some(s + 2)
}

/// Where each line starts (`lineStarts`).
struct Lines {
    starts: Vec<usize>,
}

impl Lines {
    /// `getLineNumber`: one more than the newlines before `index`.
    fn line(&self, index: usize) -> usize {
        if index == 0 {
            return 1;
        }
        self.starts.partition_point(|&s| s <= index)
    }

    /// `getLineStart` of a line `getLineNumber` gave (its other branches
    /// answer lines no caller asks for).
    fn start(&self, line: usize) -> usize {
        if line <= 1 {
            0
        } else {
            self.starts[line - 1]
        }
    }
}

const LONE_SURROGATE: &str = "defer: lone-surrogate: a string the result would hold has half of a surrogate pair, or U+FFFD";

/// U+FFFD, which half of a surrogate pair in the reference's text becomes on
/// its way into the kernel: a string holding it may be one the reference
/// holds with the half, so the kernel cannot write it.
const REPLACEMENT: u16 = 0xFFFD;

/// The code units as a string, or the `lone-surrogate` deferral.
fn whole(units: &[u16]) -> Result<String, String> {
    if units.contains(&REPLACEMENT) {
        return Err(LONE_SURROGATE.to_string());
    }
    String::from_utf16(units).map_err(|_| LONE_SURROGATE.to_string())
}

struct Doc<'a> {
    file_path: &'a str,
    text: Text,
    lines: Lines,
    ids: NodeIdAllocator,
    out: Values,
    contains: u8,
    references: u8,
}

impl Doc<'_> {
    fn units(&self) -> &[u16] {
        self.text.units()
    }

    fn string(&self, range: (usize, usize)) -> String {
        self.text.string(range.0, range.1)
    }

    /// A node of `kind` at `place`: its lines (start, end) and columns (start, end).
    fn node(&mut self, kind: &str, name: String, qualified_name: String, place: [usize; 4], id: String, signature: Option<String>) -> u32 {
        let [start_line, end_line, start_column, end_column] = place;
        self.out.nodes.push(VNode {
            kind: node_kind_index(kind).expect("node kind"),
            visibility: 0,
            flags: 0,
            start_line: start_line as u32,
            end_line: end_line as u32,
            start_column: start_column as u32,
            end_column: end_column as u32,
            name,
            qualified_name,
            id,
            docstring: None,
            signature,
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        });
        (self.out.nodes.len() - 1) as u32
    }

    fn contain(&mut self, row: u32) {
        self.out.edges.push(VEdge { source: End::Row(0), target: End::Row(row), kind: self.contains, provenance: 0, line: NONE, column: NONE, metadata_json: None });
    }

    fn reference(&mut self, name: String, line: usize, column: usize) {
        self.out.refs.push(VRef {
            from: End::Row(0),
            kind: self.references,
            line: line as u32,
            column: column as u32,
            name,
            candidates: None,
            file_path: false,
            language: REF_LANG_NONE,
        });
    }

    /// The line and column of `index`.
    fn at(&self, index: usize) -> (usize, usize) {
        let line = self.lines.line(index);
        (line, index - self.lines.start(line))
    }

    /// `extractSnippetReferences` and `extractSectionReferences`: an import
    /// node, a component node, a contains edge each, and a reference.
    fn tag_references(&mut self, found: &[Occ], section: bool) -> Result<(), String> {
        for o in found {
            // The name is in the signature, the ids and the reference.
            whole(&self.units()[o.name.0..o.name.1])?;
            let (line, column) = self.at(o.index);
            let full = self.string((o.index, o.full_end));
            let end_column = column + (o.full_end - o.index);
            let tag = self.string(o.tag);
            let name = self.string(o.name);
            let fp = self.file_path;
            let import_id = self.ids.generate(fp, "import", &name, line as u32, column as u32);
            let row = self.node("import", name.clone(), format!("{fp}::import:{name}"), [line, line, column, end_column], import_id, Some(full));
            self.contain(row);
            let component_id = self.ids.generate(fp, "component", &format!("{tag}:{name}"), line as u32, column as u32);
            let row = self.node("component", name.clone(), format!("{fp}::{tag}:{name}"), [line, line, column, end_column], component_id, None);
            self.contain(row);
            let target = if !section {
                format!("snippets/{name}.liquid")
            } else if tag == "sections" {
                format!("sections/{name}.json")
            } else {
                format!("sections/{name}.liquid")
            };
            self.reference(target, line, column);
        }
        Ok(())
    }

    /// `extractSchema`.
    fn schemas(&mut self, opens: &Occurrences, regions: &[(usize, usize)]) -> Result<(), String> {
        let u = self.units();
        let ends: Vec<(usize, usize)> = {
            let mut v = Vec::new();
            let mut from = 0;
            while let Some(c) = opens.next(from) {
                if let Some(end) = schema_tag(u, c, b"endschema") {
                    v.push((c, end));
                }
                from = c + 1;
            }
            v
        };
        let mut found = Vec::new();
        // `exec` from `lastIndex` (`from`): the first `{%` there that opens a
        // schema the lazy body closes, at the first `endschema` tag after it.
        // With none after one opening, none after a later one either (no `{%`
        // stands inside an opening tag): the search ends.
        let mut from = 0usize;
        while let Some(p) = opens.next(from) {
            let Some(open_end) = schema_tag(u, p, b"schema") else {
                from = p + 1;
                continue;
            };
            let k = ends.partition_point(|&(c, _)| c < open_end);
            let Some(&(close, close_end)) = ends.get(k) else { break };
            // A schema inside a comment or raw region: look again after it.
            if let Some((_, end)) = silent_at(regions, p) {
                from = end;
                continue;
            }
            found.push((p, open_end, close, close_end));
            from = close_end;
        }
        for (p, open_end, close, close_end) in found {
            let start_line = self.lines.line(p);
            let end_line = self.lines.line(close_end);
            let column = p - self.lines.start(start_line);
            let name = match schema_name(&self.units()[open_end..close]) {
                SchemaName::Default => "schema".to_string(),
                SchemaName::Name(units) => whole(&units)?,
                SchemaName::NotAString => {
                    return Err("defer: schema-name: the schema's name is a value that is not a string, or is read through a number".to_string())
                }
                SchemaName::Deep => return Err(json_depth()),
            };
            let fp = self.file_path;
            let id = self.ids.generate(fp, "constant", &format!("schema:{name}"), start_line as u32, column as u32);
            let row = self.node("constant", name.clone(), format!("{fp}::schema:{name}"), [start_line, end_line, column, 0], id, None);
            self.contain(row);
        }
        Ok(())
    }

    /// `addVariable`.
    fn variable(&mut self, name: String, o: &Occ) {
        let (line, column) = self.at(o.index);
        let fp = self.file_path;
        let id = self.ids.generate(fp, "variable", &name, line as u32, column as u32);
        let row = self.node("variable", name.clone(), format!("{fp}::{name}"), [line, line, column, column + (o.full_end - o.index)], id, None);
        self.contain(row);
    }
}

fn json_depth() -> String {
    format!("defer: json-depth: JSON nested more than {MAX_DEPTH} deep, where the reference's reader may run out of stack")
}

/// Read a Liquid template or a theme JSON file as the reference does. `Err`
/// is the document's deferral.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let mut starts = vec![0usize];
    for (i, &c) in text.units().iter().enumerate() {
        if c == LF {
            starts.push(i + 1);
        }
    }
    let mut doc = Doc {
        file_path,
        lines: Lines { starts },
        ids: NodeIdAllocator::default(),
        out: Values::default(),
        contains: edge_kind_index("contains").expect("contains"),
        references: edge_kind_index("references").expect("references"),
        text,
    };

    // The file (`createFileNode`): its id is a hash like any node's, its
    // name the last `/` segment (or the whole path when that is empty).
    let last_line = doc.text.lines().last().map_or(0, |(a, b)| b - a);
    let name = file_path.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    let line_count = doc.text.line_count();
    doc.node("file", name.to_string(), file_path.to_string(), [1, line_count, 0, last_line], ids::node_id(file_path, "file", file_path, 1), None);

    if file_path.ends_with(".json") {
        // `extractShopifyJsonSections`.
        match theme_section_types(doc.units()) {
            Theme::Deep => return Err(json_depth()),
            Theme::Types(types) => {
                for (offset, ty) in types {
                    let value = whole(&ty)?;
                    let (line, column) = doc.at(offset);
                    doc.reference(format!("sections/{value}.liquid"), line, column);
                }
            }
        }
        return Ok(doc.out);
    }

    let u = doc.units();
    let opens = Occurrences::of(u, b"{%");
    let closes = Occurrences::of(u, b"%}");
    let regions = silent_regions(u, &opens, &closes);
    // The tag pattern's matches `findTagOccurrences` reads, a silent region
    // skipped whole (`lastIndex` moved to its end). Each call of it reads the
    // same ones.
    let chain = tag_matches(u, &opens, &closes, |tag| silent_at(&regions, tag.index).map(|(_, end)| end));
    let snippets = occurrences(u, &chain, Pattern::Snippet);
    let sections = occurrences(u, &chain, Pattern::Section);
    let assigns = occurrences(u, &chain, Pattern::Assign);
    let captures = occurrences(u, &chain, Pattern::Capture);

    doc.tag_references(&snippets, false)?;
    doc.tag_references(&sections, true)?;
    doc.schemas(&opens, &regions)?;
    // Assigns, then captures (an assign keeps its id when a capture of the
    // same name shares its line).
    for o in assigns.iter().chain(&captures) {
        let name = doc.string(o.name);
        doc.variable(name, o);
    }
    Ok(doc.out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn chain(s: &str) -> Vec<(String, String, usize, usize)> {
        let u = u(s);
        let opens = Occurrences::of(&u, b"{%");
        let closes = Occurrences::of(&u, b"%}");
        tag_matches(&u, &opens, &closes, |_| None)
            .into_iter()
            .map(|t| (String::from_utf16_lossy(&u[t.name.0..t.name.1]), String::from_utf16_lossy(&u[t.body.0..t.body.1]), t.index, t.end))
            .collect()
    }

    #[test]
    fn the_tag_pattern() {
        let c = |a: &str, b: &str, i, e| (a.to_string(), b.to_string(), i, e);
        assert_eq!(chain("{% a b %}"), vec![c("a", " b ", 0, 9)]);
        assert_eq!(chain("{%-a-%}{%#x%}"), vec![c("a", "", 0, 7), c("#", "x", 7, 13)]);
        // A `-` that is the body's last unit is the closer's.
        assert_eq!(chain("{%a--%}"), vec![c("a", "-", 0, 7)]);
        // No name, or nothing after `-`: the next `{%`.
        assert_eq!(chain("{% %}{%- -x %}{% y %}"), vec![c("y", " ", 14, 21)]);
        // The body runs over lines and `{%` to the first `%}`.
        assert_eq!(chain("{% a\n{% b %}"), vec![c("a", "\n{% b ", 0, 12)]);
        // No `%}` after the name: nothing more.
        assert_eq!(chain("{% a %} {% b"), vec![c("a", " ", 0, 7)]);
        // JavaScript's \s: U+FEFF and U+2028 are spaces, U+0085 is not.
        assert_eq!(chain("{%\u{feff}\u{2028}a%}{%\u{85}b%}"), vec![c("a", "", 0, 7)]);
    }

    fn occs(s: &str, pattern: Pattern) -> Vec<(usize, String, String, String)> {
        let u = u(s);
        let opens = Occurrences::of(&u, b"{%");
        let closes = Occurrences::of(&u, b"%}");
        let regions = silent_regions(&u, &opens, &closes);
        let chain = tag_matches(&u, &opens, &closes, |tag| silent_at(&regions, tag.index).map(|(_, end)| end));
        occurrences(&u, &chain, pattern)
            .into_iter()
            .map(|o| {
                let s = |r: (usize, usize)| String::from_utf16_lossy(&u[r.0..r.1]);
                (o.index, s((o.index, o.full_end)), s(o.tag), s(o.name))
            })
            .collect()
    }

    fn o(i: usize, full: &str, tag: &str, name: &str) -> (usize, String, String, String) {
        (i, full.to_string(), tag.to_string(), name.to_string())
    }

    #[test]
    fn snippets_and_sections() {
        assert_eq!(occs("{% render 'a' %}{%- include \"b' -%}", Pattern::Snippet), vec![o(0, "{% render 'a'", "render", "a"), o(16, "{%- include \"b'", "include", "b")]);
        assert_eq!(occs("{% render '' %}{% render 'a %}{% renders 'x' %}{%render'y'%}", Pattern::Snippet), vec![]);
        assert_eq!(occs("{% sections 'g' %}{% section \"s\" %}", Pattern::Section), vec![o(0, "{% sections 'g'", "sections", "g"), o(18, "{% section \"s\"", "section", "s")]);
        // A `{% liquid %}` body, line by line; comment and raw lines suppressed; sorted by index.
        let text = "{% render 'z' %}{% liquid\n  render 'a', x: 1\ncomment\nrender 'no'\nendcomment\n\trender\t\"b\"\n%}{% include 'c' %}";
        assert_eq!(
            occs(text, Pattern::Snippet),
            vec![o(0, "{% render 'z'", "render", "z"), o(28, "render 'a'", "render", "a"), o(77, "render\t\"b\"", "render", "b"), o(90, "{% include 'c'", "include", "c")]
        );
        // Inside {% comment %} or {% raw %}, to the end when it never closes.
        assert_eq!(occs("{% comment %}{% render 'a' %}{% endcomment %}{% render 'b' %}{% raw %}{% render 'c' %}", Pattern::Snippet), vec![o(45, "{% render 'b'", "render", "b")]);
        // A single-line liquid tag.
        assert_eq!(occs("{% liquid section 's' %}", Pattern::Section), vec![o(10, "section 's'", "section", "s")]);
    }

    #[test]
    fn assigns_and_captures() {
        assert_eq!(occs("{% assign a-b = 1 %}{% assign x.y = 2 %}{%assign  c=3%}", Pattern::Assign), vec![o(0, "{% assign a-b =", "assign", "a-b"), o(40, "{%assign  c=", "assign", "c")]);
        assert_eq!(occs("{% assign a- = 1 %}{% assign a -= 1 %}", Pattern::Assign), vec![o(0, "{% assign a- =", "assign", "a-")]);
        let caps = occs("{% capture t-%}{% capture 'q' %}{% capture \"d\"-%}{% capture a-b-%}{% capture x.y %}{% capture 'a %}", Pattern::Capture);
        assert_eq!(
            caps,
            vec![o(0, "{% capture t", "capture", "t"), o(15, "{% capture 'q'", "capture", "q"), o(32, "{% capture \"d\"", "capture", "d"), o(49, "{% capture a-b", "capture", "a-b")]
        );
        // The end of a line is `$` in a liquid body.
        assert_eq!(occs("{% liquid\ncapture z\r\ncapture w\n%}", Pattern::Capture), vec![o(10, "capture z", "capture", "z"), o(21, "capture w", "capture", "w")]);
    }

    #[test]
    fn schema_tags() {
        assert_eq!(schema_tag(&u("{%- schema -%}"), 0, b"schema"), Some(14));
        assert_eq!(schema_tag(&u("{%schema%}"), 0, b"schema"), Some(10));
        assert_eq!(schema_tag(&u("{% schema - %}"), 0, b"schema"), None);
        assert_eq!(schema_tag(&u("{% schemas %}"), 0, b"schema"), None);
        assert_eq!(schema_tag(&u("{% endschema\n%}"), 0, b"endschema"), Some(15));
    }

    #[test]
    fn strings_with_half_a_pair_or_a_replacement() {
        assert_eq!(whole(&u("a😀")), Ok("a😀".to_string()));
        assert!(whole(&[0x61, 0xD800]).unwrap_err().starts_with("defer: lone-surrogate:"));
        assert!(whole(&[0xDC00]).is_err());
        assert!(whole(&u("a\u{fffd}")).is_err());
        // In a tag's name too.
        assert!(extract("a.liquid", "{% render 'a\u{fffd}' %}").err().unwrap().starts_with("defer: lone-surrogate:"));
        assert!(extract("a.liquid", "\u{fffd}{% render 'a' %}").is_ok());
    }

    #[test]
    fn line_numbers_and_starts() {
        let lines = Lines { starts: vec![0, 3, 4] };
        assert_eq!([0, 1, 2, 3, 4, 9].map(|i| lines.line(i)), [1, 1, 1, 2, 3, 3]);
        assert_eq!([1, 2, 3].map(|l| lines.start(l)), [0, 3, 4]);
    }
}
