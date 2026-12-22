//! A CFML file: `src/extraction/cfml-extractor.ts`, line for line.
//!
//! A file whose first token is not `<` (`isBareScriptCfml`) is a bare-script
//! component, read whole as one `cfscript` part and renamed after the file.
//! Any other file is walked tag by tag over the `cfml` tag grammar's tree,
//! parsed here as UTF-16, the reference's own tree: `<cfcomponent>`,
//! `<cfinterface>`, `<cffunction>` and `<cfinclude>` make the file's symbols,
//! each `<cfscript>` body is read as a `cfscript` part and each `<cfquery>`
//! body as a `cfquery` part, and the expressions written in tags are copied
//! out into one more `cfscript` part whose references go back to their tags.
//! A `<cfscript>` block the tag grammar read past its first `</cfscript>`
//! is blanked up to there and the text parsed again, as the reference does
//! (`repairTagErrors`, `overrunClose`), at most sixteen times.
//!
//! The document's own deferral classes, beside the parts' (`mod.rs`):
//!
//! - `tag-timeout`: a parse of the tag text (the first, a re-parse after a
//!   blanking) or of a `<cfscript>` body checked for an overrun ran past the
//!   document's deadline: the reference would have parsed it under its own
//!   budget, so it reads the file;
//! - `tag-depth`: the tag walk went deeper than the reference's recursion is
//!   sure to reach on a JavaScript stack (`TAG_DEPTH_CAP`); past it the
//!   reference may stop with a `RangeError` and keep what it had;
//! - `tag-range`: a line or column the reference's arithmetic takes below
//!   zero, which a row cannot carry (a tag expression's reference among
//!   overlapping expressions on different lines; an unclosed block's line,
//!   which cannot go below 1 on a text the tag grammar parsed).

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use tree_sitter as ts;

use super::parts::read_part;
use super::text::{is_space, is_word, trim, Text};
use super::values::{End, JVal, Result as Values, VEdge, VError, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, BoolFlags, FLAG_IS_EXPORTED, NONE, REF_LANG_FILE};
use crate::cfscript::interpolation_ranges;
use crate::ids::{self, NodeIdAllocator};

/// Re-parses of a tag file at most (`MAX_SCRIPT_REPARSES`).
const MAX_SCRIPT_REPARSES: u32 = 16;

/// How deep the tag walk goes before the document defers (`tag-depth`). The
/// reference recurses `visitTag` → `delegateNestedTags` → `visitTag` once a
/// level, and a `RangeError` there leaves the file with what the walk had
/// made (`CFML extraction error: Maximum call stack size exceeded`). On
/// Node's main thread, the smaller stack (a parse worker's is larger), it
/// overflowed between 5,000 and 6,000 levels of nested `<div>` and between
/// 8,000 and 10,000 of nested `<cfif>`; the cap is a fifth of the smaller.
const TAG_DEPTH_CAP: usize = 1000;

/// `TAG_EXPRESSION_PARENTS`.
const TAG_EXPRESSION_PARENTS: [&str; 5] = ["cf_set_tag", "cf_if_tag", "cf_elseif_tag", "cf_return_tag", "hash_expression"];

/// `TAG_EXPRESSION_TYPES`.
const TAG_EXPRESSION_TYPES: [&str; 20] = [
    "call_expression",
    "member_expression",
    "subscript_expression",
    "new_expression",
    "assignment_expression",
    "augmented_assignment_expression",
    "binary_expression",
    "unary_expression",
    "not_expression",
    "update_expression",
    "ternary_expression",
    "elvis_expression",
    "parenthesized_expression",
    "sequence_expression",
    "string",
    "array",
    "object",
    "ordered_struct",
    "function_expression",
    "arrow_function",
];

/// `isBareScriptCfml(source)`: the first unit that is not a space, a BOM or
/// in a `//` or `/* */` comment is not `<` (an empty text is script).
pub fn is_bare_script(u: &[u16]) -> bool {
    let len = u.len();
    let mut i = 0;
    while i < len {
        let ch = u[i];
        if matches!(ch, 0x20 | 0x09 | 0x0A | 0x0D | 0xFEFF) {
            i += 1;
        } else if ch == b'/' as u16 && u.get(i + 1) == Some(&(b'/' as u16)) {
            i = match (i..len).find(|&k| u[k] == b'\n' as u16) {
                Some(nl) => nl + 1,
                None => len,
            };
        } else if ch == b'/' as u16 && u.get(i + 1) == Some(&(b'*' as u16)) {
            // `source.indexOf('*/', i + 2)`
            i = match (i + 2..len.saturating_sub(1)).find(|&k| u[k] == b'*' as u16 && u[k + 1] == b'/' as u16) {
                Some(end) => end + 2,
                None => len,
            };
        } else {
            return ch != b'<' as u16;
        }
    }
    true
}

/// `componentNameFromPath()`: the file name without `.cfc`, `.cfm` or `.cfs`
/// at its end, ASCII case ignored (`/\.(cfc|cfm|cfs)$/i`).
pub fn component_name_from_path(file_path: &str) -> String {
    let file_name = basename(file_path);
    let b = file_name.as_bytes();
    if b.len() >= 4 {
        let tail = &b[b.len() - 4..];
        let ext = [tail[1].to_ascii_lowercase(), tail[2].to_ascii_lowercase(), tail[3].to_ascii_lowercase()];
        if tail[0] == b'.' && (ext == *b"cfc" || ext == *b"cfm" || ext == *b"cfs") {
            return file_name[..file_name.len() - 4].to_string();
        }
    }
    file_name.to_string()
}

/// `filePath.split(/[/\\]/).pop() || filePath`.
fn basename(file_path: &str) -> &str {
    file_path.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(file_path)
}

/// ASCII case ignored, every unit ASCII: `text.toLowerCase() === want` for a
/// lowercase ASCII `want` without a `k` (only U+212A lowercases to an ASCII
/// letter, `k`; U+0130 lowercases to two units).
fn eq_ascii_ci(units: &[u16], want: &str) -> bool {
    units.len() == want.len() && units.iter().zip(want.bytes()).all(|(&u, b)| u < 0x80 && (u as u8).to_ascii_lowercase() == b)
}

/// Read a CFML file as the reference does. `Err` is the document's deferral
/// or a kernel failure.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    if is_bare_script(text.units()) {
        return extract_bare_script(file_path, source);
    }
    Walk::new(file_path, text).run()
}

/// `extractBareScript`: the whole file as one cfscript part, its anonymous
/// component named after the file.
fn extract_bare_script(file_path: &str, source: &str) -> Result<Values, String> {
    let mut r = read_part(file_path, source, "cfscript")?.result;
    let component_name = component_name_from_path(file_path);
    let class = node_kind_index("class").expect("class");
    let interface = node_kind_index("interface").expect("interface");
    for node in &mut r.nodes {
        if node.name == "<anonymous>" && (node.kind == class || node.kind == interface) {
            node.name = component_name.clone();
            node.qualified_name = format!("{file_path}::{component_name}");
        } else if node.qualified_name == "<anonymous>" || node.qualified_name.starts_with("<anonymous>::") {
            node.qualified_name = format!("{component_name}{}", &node.qualified_name["<anonymous>".len()..]);
        }
    }
    for rf in &mut r.refs {
        rf.language = REF_LANG_FILE;
    }
    Ok(r)
}

/// The node and edge kinds the walk writes.
struct Kinds {
    file: u8,
    class: u8,
    interface: u8,
    function: u8,
    method: u8,
    import: u8,
    variable: u8,
    constant: u8,
    contains: u8,
    imports: u8,
    extends: u8,
    implements: u8,
}

impl Kinds {
    fn new() -> Kinds {
        let n = |k: &str| node_kind_index(k).expect("a node kind");
        let e = |k: &str| edge_kind_index(k).expect("an edge kind");
        Kinds {
            file: n("file"),
            class: n("class"),
            interface: n("interface"),
            function: n("function"),
            method: n("method"),
            import: n("import"),
            variable: n("variable"),
            constant: n("constant"),
            contains: e("contains"),
            imports: e("imports"),
            extends: e("extends"),
            implements: e("implements"),
        }
    }
}

/// An expression in tag markup (`TagExpression`): where it is in the file,
/// its start column in the synthesized source, and the row of its scope.
#[derive(Clone, Copy, Debug)]
struct TagExpr {
    start: usize,
    end: usize,
    row: usize,
    column: usize,
    text_column: usize,
    scope: u32,
}

/// `tagAttrValueNode`'s three answers: no such attribute (`undefined`), a
/// value that is not plain text (`null`), or the `attribute_value` node.
enum Attr<'t> {
    Missing,
    Null,
    Value(ts::Node<'t>),
}

// Positions in the tag tree, parsed as UTF-16: byte offsets and columns are
// two per code unit.
#[inline]
fn si(n: ts::Node) -> usize {
    n.start_byte() / 2
}
#[inline]
fn ei(n: ts::Node) -> usize {
    n.end_byte() / 2
}
#[inline]
fn row(n: ts::Node) -> usize {
    n.start_position().row
}
#[inline]
fn col(n: ts::Node) -> usize {
    n.start_position().column / 2
}
#[inline]
fn end_row(n: ts::Node) -> usize {
    n.end_position().row
}
#[inline]
fn end_col(n: ts::Node) -> usize {
    n.end_position().column / 2
}

/// `node.namedChildren`.
fn named(n: ts::Node) -> Vec<ts::Node> {
    let mut cursor = n.walk();
    n.named_children(&mut cursor).collect()
}

/// `node.namedChildren.find((c) => types.includes(c.type))`.
fn first_named<'t>(n: ts::Node<'t>, types: &[&str]) -> Option<ts::Node<'t>> {
    let mut cursor = n.walk();
    let found = n.named_children(&mut cursor).find(|c| types.contains(&c.kind()));
    found
}

/// `source.substring(a, b)`: the smaller index first.
fn js_substring(a: usize, b: usize) -> (usize, usize) {
    (a.min(b), a.max(b))
}

/// A parse of tag text or of a script body under the document's deadline; a
/// parse past it defers the document (`tag-timeout`).
fn parse_units(parser: &mut ts::Parser, units: &[u16], what: &str) -> Result<ts::Tree, String> {
    parser.reset();
    crate::parse_budget::parse_utf16(parser, units).map_err(|e| {
        if e.starts_with("timeout:") {
            format!("defer: tag-timeout: a parse of {what} ran past the document's parse budget ({e})")
        } else {
            e
        }
    })
}

fn parser_for(language: &str) -> Result<ts::Parser, String> {
    let grammar = crate::langs::grammar_for(language).ok_or_else(|| format!("no {language} grammar"))?;
    let mut parser = ts::Parser::new();
    parser.set_language(&grammar).map_err(|e| format!("set_language({language}) failed: {e}"))?;
    Ok(parser)
}

/// End of an uninterrupted run of #expressions# before any attributes.
fn adjacent_hashes(text: &[u16], start: usize, limit: usize, tag_starts: &[usize]) -> usize {
    let mut end = start;
    for span in interpolation_ranges(&text[start..limit], Some(tag_starts), false) {
        if start + span.start != end + 1 {
            break;
        }
        end = start + span.end + 1;
    }
    end
}

/// The scanner stops at the first inner hash of x-#wrap(#inner()#)#.
/// A damaged parse can swallow the closing name and the following methods.
/// Hide inner hashes on both sides for one tentative parse. A name fits
/// in 64 characters plus a final #, at most 130 UTF-16 units.
fn mask_prefixed_names(source: &[u16], masked: &mut [u16]) -> (HashMap<usize, usize>, Vec<std::ops::Range<usize>>) {
    let mut names = HashMap::new();
    let mut checks = Vec::new();
    let hash = b'#' as u16;
    if !source.contains(&hash) {
        return (names, checks);
    }
    let name_char = |u| is_word(u) || u == b':' as u16 || u == b'-' as u16;
    for (at, &unit) in source.iter().enumerate() {
        if unit != b'<' as u16 {
            continue;
        }
        let start = at + if source.get(at + 1) == Some(&(b'/' as u16)) { 2 } else { 1 };
        let rest = &source[start..source.len().min(start + 130)];
        if !rest.first().copied().is_some_and(name_char) || rest.get(..2).is_some_and(|p| eq_ascii_ci(p, "cf")) {
            continue;
        }
        let mut end = 1;
        while end < 63 && rest.get(end).is_some_and(|&u| name_char(u) || u == b'.' as u16) {
            end += 1;
        }
        if rest.get(end) != Some(&hash) {
            continue;
        }
        let limit = rest.iter().position(|&u| matches!(u, 0x3c | 0x3e | 0x0d | 0x0a)).unwrap_or(rest.len());
        let name = &rest[..limit];
        let mut changed = false;
        let first = checks.len();
        for span in interpolation_ranges(name, None, true) {
            if span.start != end + 1 {
                break;
            }
            checks.push(start + span.start..start + span.end);
            for unit in &mut masked[start + span.start..start + span.end] {
                if *unit == hash {
                    *unit = b' ' as u16;
                    changed = true;
                }
            }
            end = span.end + 1;
            while name.get(end).copied().is_some_and(name_char) {
                end += 1;
            }
        }
        if changed {
            names.insert(start, start + end);
        } else {
            checks.truncate(first);
        }
    }
    (names, checks)
}

/// Confirm every edit in a complete self-closing element or an explicit
/// pair. Reject strings, comments, broken tags and mismatched names.
fn confirmed_prefixed_names(root: ts::Node, names: &HashMap<usize, usize>, source: &[u16]) -> bool {
    if root.has_error() {
        return false;
    }
    let edited = |node: &ts::Node| node.kind() == "tag_name" && names.get(&si(*node)) == Some(&ei(*node));
    let count = |element: ts::Node| {
        let Some(first) = element.named_child(0) else { return 0 };
        let Some(open) = first.named_child(0).filter(edited) else { return 0 };
        if first.kind() == "self_closing_tag" {
            return 1;
        }
        let last = element.named_child(element.named_child_count() - 1);
        let Some(last) = last.filter(|n| n.kind() == "end_tag") else { return 0 };
        let Some(close) = last.named_child(0).filter(edited) else { return 0 };
        let fold = |&u: &u16| if u < 128 { (u as u8).to_ascii_uppercase() as u16 } else { u };
        if first.kind() == "start_tag" && source[si(open)..ei(open)].iter().map(fold).eq(source[si(close)..ei(close)].iter().map(fold)) {
            2
        } else {
            0
        }
    };
    let mut confirmed = 0;
    let mut cursor = root.walk();
    loop {
        if cursor.node().kind() == "element" {
            confirmed += count(cursor.node());
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return confirmed == names.len();
            }
        }
    }
}

#[derive(Default)]
struct TagErrors {
    scripts: Vec<(usize, usize, ts::Point)>,
    tails: Vec<(usize, usize)>,
    checks: Vec<(usize, std::ops::Range<usize>)>,
}

#[derive(Clone, Copy)]
struct Opening {
    start: usize,
    end: usize,
    tag_end: usize,
}

enum ElementKind {
    Dynamic(Opening),
    Void,
    Other,
}

/// Only a name beginning with # can start a dynamic pair. Leave unusual
/// openings to the parsed tag, as `startsWithStaticName` does.
fn starts_with_static_name(element: ts::Node, text: &[u16]) -> bool {
    let start = si(element);
    text.get(start) == Some(&(b'<' as u16))
        && text.get(start + 1).is_some_and(|&u| u < 128 && (u as u8).is_ascii_alphabetic())
}

/// The grammar can attach </#...#> to a void element instead of the
/// enclosing dynamic tag. Only a real container blocks that outer pairing.
fn element_kind(element: ts::Node, text: &[u16]) -> ElementKind {
    let Some(tag) = element.named_child(0).filter(|n| n.kind() == "start_tag") else { return ElementKind::Other };
    let Some(name) = tag.named_child(0).filter(|n| n.kind() == "tag_name") else { return ElementKind::Other };
    let units = &text[si(name)..ei(name)];
    if name.named_child_count() > 0 && units.first() == Some(&(b'#' as u16)) {
        return ElementKind::Dynamic(Opening { start: si(name), end: ei(name), tag_end: ei(tag) });
    }
    const VOID: &[&str] = &["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"];
    if units.len() <= 6 && VOID.iter().any(|name| eq_ascii_ci(units, name)) {
        return ElementKind::Void;
    }
    ElementKind::Other
}

/// `tagErrors`: only enter subtrees with errors.
fn tag_errors(root: ts::Node, text: &[u16]) -> TagErrors {
    let mut found = TagErrors::default();
    // Bound each scan by the next parsed candidate even if a quote in
    // the current closing name never terminates.
    let mut pending = None;
    let mut dynamic_opens = 0usize;
    let mut outer_opens = Vec::new();
    let mut tag_starts = Vec::new();
    let mut first_html_tag = None;
    let finish_tail = |found: &mut TagErrors, pending: Option<(usize, bool)>, limit: usize, tags: &[usize], html: Option<usize>| {
        let Some((start, literal)) = pending.filter(|&(start, _)| start < limit) else { return };
        let tail = adjacent_hashes(text, start, limit, tags);
        if tail > start && text[tail..limit].iter().copied().find(|&u| !is_space(u)) == Some(b'>' as u16) {
            if literal {
                // Outside output only the first # is the name. Keep it to
                // pair the tags and never blank past a markup boundary.
                if !text[start..tail].iter().any(|&u| u == b'<' as u16 || u == b'>' as u16) {
                    found.tails.push((start + 1, tail));
                }
                return;
            }
            found.tails.push((start, tail));
            // After a missing #, a quote or comment marker in ordinary text
            // can hide markup. Check the proposed code before erasing it.
            if html.is_some_and(|at| at < tail) || tags.first().is_some_and(|&at| at < tail - start) {
                for span in interpolation_ranges(&text[start..tail], Some(&[]), false) {
                    found.checks.push((start, start + span.start..start + span.end));
                }
            }
        }
    };
    let mut cursor = root.walk();
    let mut parents: Vec<&'static str> = Vec::new();
    loop {
        let node = cursor.node();
        // Only a <#...#> start can pair with a repaired </#...#>. An
        // argument in a prefixed name may contain a quoted dynamic close.
        if node.kind() == "start_tag" && text.get(si(node) + 1) == Some(&(b'#' as u16)) {
            dynamic_opens += 1;
        }
        if node.kind() == "end_tag" && text.get(si(node) + 2) == Some(&(b'#' as u16)) {
            dynamic_opens = dynamic_opens.saturating_sub(1);
        }
        if let Some((start, _)) = pending {
            if !node.has_error() && si(node) >= start {
                let kind = node.kind();
                if kind.starts_with("cf_") && kind.ends_with("_tag") {
                    tag_starts.push(si(node) - start);
                } else if first_html_tag.is_none()
                    && matches!(kind, "element" | "script_element" | "style_element" | "start_tag" | "self_closing_tag" | "end_tag")
                {
                    // A sequence like x<y>z can also parse as markup. Let
                    // the batch expression parse distinguish comparisons.
                    first_html_tag = Some(si(node));
                }
            }
        }
        if parents.last() == Some(&"ERROR") {
            if node.kind() == "cf_script_content" {
                found.scripts.push((si(node), ei(node), node.start_position()));
            }
            // In </#a()##b()#> the grammar accepts #a()# in output and just
            // # elsewhere. Check the complete run before hiding the remainder.
            let split = node.kind() == "hash_expression" && text.get(ei(node)) == Some(&(b'#' as u16));
            let literal = node.kind() == "hash_single";
            if dynamic_opens > 0 && (split || literal) && text[..si(node)].ends_with(&[b'<' as u16, b'/' as u16])
            {
                dynamic_opens -= 1;
                finish_tail(&mut found, pending, si(node) - 2, &tag_starts, first_html_tag);
                tag_starts.clear();
                first_html_tag = None;
                pending = Some((if literal { si(node) } else { ei(node) }, literal));
            }
        }
        if node.has_error() && cursor.goto_first_child() {
            if node.kind() == "element" {
                // A void element can take the close of a dynamic parent,
                // shifting any further dynamic closes outward by one level.
                let barrier = matches!(element_kind(node, text), ElementKind::Other);
                outer_opens.push((dynamic_opens, barrier));
                if barrier {
                    dynamic_opens = 0;
                }
            }
            parents.push(node.kind());
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                finish_tail(&mut found, pending, text.len(), &tag_starts, first_html_tag);
                return found;
            }
            if parents.pop() == Some("element") {
                let (count, barrier) = outer_opens.pop().expect("saved on entry to element");
                dynamic_opens = if barrier { count } else { count.min(dynamic_opens) };
            }
        }
    }
}

/// The offsets of every `</cfscript` in `u`, ASCII case ignored, in order.
fn script_closes(u: &[u16]) -> Vec<usize> {
    const NEEDLE: &[u8; 10] = b"</cfscript";
    let mut out = Vec::new();
    if u.len() < NEEDLE.len() {
        return out;
    }
    for at in 0..=u.len() - NEEDLE.len() {
        if u[at] == b'<' as u16 && eq_ascii_ci(&u[at..at + NEEDLE.len()], "</cfscript") {
            out.push(at);
        }
    }
    out
}

/// `indexOfIgnoreCase(text, '</cfscript', from, to)` over the offsets
/// [`script_closes`] found: the first at or after `from` ends by `to`, or
/// none does (the reference stops at its first `<` that would not).
fn index_of_close(closes: &[usize], from: usize, to: usize) -> Option<usize> {
    let i = closes.partition_point(|&at| at < from);
    closes.get(i).copied().filter(|&at| at + 10 <= to)
}

/// `tagExpressionAt`: the last recorded expression starting at or before a
/// synthesized-source position, by the reference's binary search.
fn tag_expression_at(exprs: &[TagExpr], row: i64, column: i64) -> usize {
    let (mut lo, mut hi) = (0i64, exprs.len() as i64 - 1);
    let mut found = 0usize;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        let e = &exprs[mid as usize];
        if (e.row as i64) < row || (e.row as i64 == row && e.text_column as i64 <= column) {
            found = mid as usize;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    found
}

/// `error.severity` / `error.code`.
fn field<'e>(e: &'e VError, key: &str) -> Option<&'e str> {
    e.fields.iter().find(|(k, _)| *k == key).and_then(|(_, v)| match v {
        JVal::Str(s) => Some(s.as_str()),
        JVal::Num(_) => None,
    })
}

/// The tag walk of one file (`CfmlExtractor` on a tag-based file).
struct Walk<'a> {
    file_path: &'a str,
    text: Text,
    k: Kinds,
    out: Values,
    ids: NodeIdAllocator,
    /// The first row of each node id (`this.nodes.find((n) => n.id === id)`).
    first_row: HashMap<String, u32>,
    exprs: Vec<TagExpr>,
    tag_name_exprs: Vec<TagExpr>,
    /// Unpaired dynamic starts. A real HTML container is a barrier.
    dynamic_starts: Vec<Option<Opening>>,
    /// Blanked `<cfscript>` bodies by where they end: their original offset and position.
    blanked: HashMap<usize, (usize, ts::Point)>,
    /// The text the tag grammar parses next.
    tag_text: Vec<u16>,
    reparses: u32,
    /// Closed blocks whose body ran over a close tag: start, position, close.
    overrun: Vec<(usize, ts::Point, usize)>,
    overrun_checks: bool,
    closes: Vec<usize>,
    script_parser: Option<ts::Parser>,
    component_name: String,
}

impl<'a> Walk<'a> {
    fn new(file_path: &'a str, text: Text) -> Walk<'a> {
        let tag_text = text.units().to_vec();
        let closes = script_closes(text.units());
        Walk {
            file_path,
            text,
            k: Kinds::new(),
            out: Values::default(),
            ids: NodeIdAllocator::default(),
            first_row: HashMap::new(),
            exprs: Vec::new(),
            tag_name_exprs: Vec::new(),
            dynamic_starts: Vec::new(),
            blanked: HashMap::new(),
            tag_text,
            reparses: 0,
            overrun: Vec::new(),
            overrun_checks: true,
            closes,
            script_parser: None,
            component_name: component_name_from_path(file_path),
        }
    }

    /// `extractTagBased`.
    fn run(mut self) -> Result<Values, String> {
        let mut parser = parser_for("cfml")?;
        let (names, checks) = mask_prefixed_names(self.text.units(), &mut self.tag_text);
        let mut tree = parse_units(&mut parser, &self.tag_text, "the tag text")?;
        // Opaque tokens can hide a malformed adjacent expression. Validate
        // all spans in changed names together under the document deadline.
        if !names.is_empty() && (!confirmed_prefixed_names(tree.root_node(), &names, self.text.units())
            || !self.valid_tag_name_expressions(checks.into_iter())?.into_iter().all(|ok| ok))
        {
            drop(tree);
            self.tag_text.copy_from_slice(self.text.units());
            tree = parse_units(&mut parser, &self.tag_text, "the original tag text")?;
        }
        drop(names);
        loop {
            let mut warnings = Vec::new();
            if tree.root_node().has_error() {
                let (next, left) = self.repair_tag_errors(&mut parser, tree)?;
                tree = next;
                warnings = left;
            }
            self.start_walk(warnings);
            let file_row = self.create_file_node();
            self.walk_program(tree.root_node(), file_row)?;
            if self.overrun.is_empty() {
                break;
            }
            for (start, position, close) in std::mem::take(&mut self.overrun) {
                self.blank_script_body(start, position, close);
            }
            match self.reparse_tag_text(&mut parser)? {
                Some(next) => tree = next,
                None => self.overrun_checks = false,
            }
        }
        drop(tree);
        self.extract_tag_expressions()?;
        Ok(self.out)
    }

    /// `repairTagErrors`: the tree to walk and the warnings of the
    /// blocks it still leaves unclosed.
    fn repair_tag_errors(&mut self, parser: &mut ts::Parser, first: ts::Tree) -> Result<(ts::Tree, Vec<VError>), String> {
        let mut tree = first;
        loop {
            let mut errors = tag_errors(tree.root_node(), &self.tag_text);
            if !errors.checks.is_empty() {
                let valid = self.valid_tag_name_expressions(errors.checks.iter().map(|(_, span)| span.clone()))?;
                let rejected: HashSet<_> = errors.checks.iter().zip(valid).filter_map(|((start, _), ok)| (!ok).then_some(*start)).collect();
                errors.tails.retain(|(start, _)| !rejected.contains(start));
            }
            let mut left = Vec::new();
            let mut blanked = false;
            // Let the grammar pair the first hashes and restore the enclosing
            // output or function. Read every expression from the original text.
            if self.reparses < MAX_SCRIPT_REPARSES {
                for (start, end) in errors.tails {
                    self.blank_tag_text(start, end);
                    blanked = true;
                }
            }
            let len = self.text.units().len();
            for (start, end, position) in errors.scripts {
                let close = if self.reparses < MAX_SCRIPT_REPARSES { index_of_close(&self.closes, start, len) } else { None };
                match close {
                    Some(close) if end > close && !self.blanked.contains_key(&close) => {
                        self.blank_script_body(start, position, close);
                        blanked = true;
                    }
                    _ => left.push((start, position.row)),
                }
            }
            let next = if blanked { self.reparse_tag_text(parser)? } else { None };
            match next {
                Some(next) => tree = next,
                None => {
                    let warnings = left.into_iter().map(|(start, row)| self.unclosed_script_warning(start, row)).collect::<Result<_, _>>()?;
                    return Ok((tree, warnings));
                }
            }
        }
    }

    /// `blankScriptBody`: every unit of `[start, close)` but a line
    /// terminator made a space, once per close.
    fn blank_script_body(&mut self, start: usize, position: ts::Point, close: usize) {
        if self.blanked.contains_key(&close) {
            return;
        }
        self.blanked.insert(close, (start, position));
        self.blank_tag_text(start, close);
    }

    fn blank_tag_text(&mut self, start: usize, close: usize) {
        if start < close {
            for u in &mut self.tag_text[start..close] {
                if !matches!(*u, 0x0D | 0x0A | 0x2028 | 0x2029) {
                    *u = b' ' as u16;
                }
            }
        }
    }

    /// `reparseTagText`: `None` past `MAX_SCRIPT_REPARSES`.
    fn reparse_tag_text(&mut self, parser: &mut ts::Parser) -> Result<Option<ts::Tree>, String> {
        if self.reparses >= MAX_SCRIPT_REPARSES {
            return Ok(None);
        }
        self.reparses += 1;
        parse_units(parser, &self.tag_text, "the blanked tag text").map(Some)
    }

    /// `startWalk`.
    fn start_walk(&mut self, warnings: Vec<VError>) {
        self.out = Values::default();
        self.out.errors = warnings;
        self.ids = NodeIdAllocator::default();
        self.first_row.clear();
        self.exprs.clear();
        self.tag_name_exprs.clear();
        self.dynamic_starts.clear();
        self.overrun.clear();
    }

    /// `overrunClose`: the block's first `</cfscript` when its body holds one
    /// and the cfscript grammar's tree of the body has an error.
    fn overrun_close(&mut self, start: usize, end: usize) -> Result<Option<usize>, String> {
        let Some(close) = index_of_close(&self.closes, start, end) else { return Ok(None) };
        if self.script_parser.is_none() {
            self.script_parser = Some(parser_for("cfscript")?);
        }
        let parser = self.script_parser.as_mut().expect("made above");
        let (a, b) = js_substring(start, end);
        let tree = parse_units(parser, &self.text.units()[a..b], "a <cfscript> body")?;
        Ok(tree.root_node().has_error().then_some(close))
    }

    /// `unclosedScriptWarning`: the warning at the block's own tag.
    fn unclosed_script_warning(&self, start: usize, row: usize) -> Result<VError, String> {
        let u = self.text.units();
        // `source.lastIndexOf('<', start - 1)`: `-1` reads index 0 alone.
        let tag_start: Option<usize> = if start == 0 {
            (u.first() == Some(&(b'<' as u16))).then_some(0)
        } else {
            (0..start.min(u.len())).rev().find(|&i| u[i] == b'<' as u16)
        };
        // `indexOf('\n', -1)` reads from 0.
        let from = tag_start.unwrap_or(0);
        let line = row as i64 - self.text.newlines_between(from, start) as i64 + 1;
        let line = u32::try_from(line).map_err(|_| "defer: tag-range: an unclosed <cfscript>'s line is below 1".to_string())?;
        Ok(self.partial_parse("cfscript", line))
    }

    fn partial_parse(&self, tag: &str, line: u32) -> VError {
        VError {
            fields: vec![
                (
                    "message",
                    JVal::Str(format!(
                        "{}: <{tag}> at line {line} has a syntax error — the rest of the file is indexed, but calls inside that block may be missing from the graph",
                        self.file_path
                    )),
                ),
                ("line", JVal::Num(line)),
                ("severity", JVal::Str("warning".to_string())),
                ("code", JVal::Str("partial_parse".to_string())),
            ],
        }
    }

    fn push_node(&mut self, node: VNode) -> u32 {
        let row = self.out.nodes.len() as u32;
        self.first_row.entry(node.id.clone()).or_insert(row);
        self.out.nodes.push(node);
        row
    }

    fn contains(&mut self, source: u32, target: u32) {
        self.out.edges.push(VEdge {
            source: End::Row(source),
            target: End::Row(target),
            kind: self.k.contains,
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: None,
        });
    }

    fn reference(&mut self, from: u32, kind: u8, name: String, line: usize, column: usize) {
        self.out.refs.push(VRef {
            from: End::Row(from),
            kind,
            line: line as u32,
            column: column as u32,
            name,
            candidates: None,
            file_path: true,
            language: REF_LANG_FILE,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn node(&self, kind: u8, name: String, qualified_name: String, id: String, start: (usize, usize), end: (usize, usize), exported: bool) -> VNode {
        let mut flags = BoolFlags::default();
        if exported {
            flags.set(FLAG_IS_EXPORTED, true);
        }
        VNode {
            kind,
            visibility: 0,
            flags: flags.0,
            start_line: start.0 as u32,
            end_line: end.0 as u32,
            start_column: start.1 as u32,
            end_column: end.1 as u32,
            name,
            qualified_name,
            id,
            docstring: None,
            signature: None,
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        }
    }

    /// `createFileNode`.
    fn create_file_node(&mut self) -> u32 {
        let last = self.text.lines().last().map_or(0, |(a, b)| b - a);
        let lines = self.text.line_count();
        let id = ids::node_id(self.file_path, "file", self.file_path, 1);
        let node = self.node(self.k.file, basename(self.file_path).to_string(), self.file_path.to_string(), id, (1, 0), (lines, last), false);
        self.push_node(node)
    }

    /// `walkProgram`: the root's children from its first named one, a
    /// component taking the siblings up to its close tag.
    fn walk_program(&mut self, root: ts::Node, file_row: u32) -> Result<(), String> {
        let mut cursor = root.walk();
        let children: Vec<ts::Node> = root.children(&mut cursor).collect();
        let root_type = root.kind();
        let Some(mut i) = children.iter().position(|c| c.is_named()) else { return Ok(()) };
        while i < children.len() {
            let child = children[i];
            if child.kind() == "cf_component_open_tag" {
                i = self.extract_component(&children, i, root_type, file_row)? + 1;
                continue;
            }
            self.visit_tag(child, root_type, file_row, None, true, 0, false)?;
            i += 1;
        }
        Ok(())
    }

    /// `extractComponent`: the index of the last sibling it took.
    fn extract_component(&mut self, siblings: &[ts::Node], at: usize, parent_type: &str, container: u32) -> Result<usize, String> {
        let open = siblings[at];
        let name = self.tag_attr(open, "name").unwrap_or_else(|| self.component_name.clone());
        let line = row(open) + 1;
        let id = self.ids.generate(self.file_path, "class", &name, line as u32, col(open) as u32);
        let qualified_name = format!("{}::{name}", self.file_path);
        let node = self.node(self.k.class, name.clone(), qualified_name, id, (line, col(open)), (line, end_col(open)), true);
        let class_row = self.push_node(node);
        self.contains(container, class_row);
        if let Some(extends) = self.tag_attr(open, "extends").filter(|s| !s.is_empty()) {
            self.reference(class_row, self.k.extends, extends, line, col(open));
        }
        let implements = self.tag_attr(open, "implements");
        self.push_inheritance_refs(class_row, implements, self.k.implements, open);

        let class_name: Option<Rc<str>> = (!name.is_empty()).then(|| Rc::from(name.as_str()));
        let mut last = at;
        let mut j = at + 1;
        let hash_context = self.output_enabled(open);
        while j < siblings.len() {
            let sibling = siblings[j];
            if sibling.kind() == "cf_component_close_tag" {
                last = j;
                break;
            }
            self.visit_tag(sibling, parent_type, class_row, class_name.clone(), true, 0, hash_context)?;
            last = j;
            j += 1;
        }
        self.out.nodes[class_row as usize].end_line = end_row(siblings[last]) as u32 + 1;
        Ok(last)
    }

    /// `extractInterfaceTag`.
    fn extract_interface_tag(&mut self, tag: ts::Node, container: u32, depth: usize, hash_context: bool) -> Result<(), String> {
        let start_tag = self.cf_start_tag(tag).unwrap_or(tag);
        let name = self.tag_attr(start_tag, "name").unwrap_or_else(|| self.component_name.clone());
        let line = row(tag) + 1;
        let id = self.ids.generate(self.file_path, "interface", &name, line as u32, col(tag) as u32);
        let qualified_name = format!("{}::{name}", self.file_path);
        let node = self.node(self.k.interface, name.clone(), qualified_name, id, (line, col(tag)), (end_row(tag) + 1, end_col(tag)), true);
        let interface_row = self.push_node(node);
        self.contains(container, interface_row);
        let extends = self.tag_attr(start_tag, "extends");
        self.push_inheritance_refs(interface_row, extends, self.k.extends, start_tag);
        let class_name: Option<Rc<str>> = (!name.is_empty()).then(|| Rc::from(name.as_str()));
        self.delegate_nested_tags(tag, interface_row, class_name, true, depth, hash_context)
    }

    /// `pushInheritanceRefs`: one reference per name of a comma-separated list.
    fn push_inheritance_refs(&mut self, from: u32, list: Option<String>, kind: u8, tag: ts::Node) {
        let Some(list) = list.filter(|s| !s.is_empty()) else { return };
        let units: Vec<u16> = list.encode_utf16().collect();
        for piece in units.split(|&u| u == b',' as u16) {
            let name = trim(piece);
            if name.is_empty() {
                continue;
            }
            self.reference(from, kind, String::from_utf16_lossy(name), row(tag) + 1, col(tag));
        }
    }

    /// `extractFunctionTag`.
    fn extract_function_tag(&mut self, tag: ts::Node, method: bool, container: u32, class_name: Option<Rc<str>>, depth: usize, hash_context: bool) -> Result<(), String> {
        let Some(name) = self.tag_attr(tag, "name").filter(|s| !s.is_empty()) else { return Ok(()) };
        let (kind, kind_name) = if method { (self.k.method, "method") } else { (self.k.function, "function") };
        let line = row(tag) + 1;
        let id = self.ids.generate(self.file_path, kind_name, &name, line as u32, col(tag) as u32);
        let access = self.tag_attr(tag, "access");
        let visibility = match access.as_deref() {
            Some("private") => 2,
            Some("package") => 4,
            Some(a) if !a.is_empty() => 1,
            _ => 0,
        };
        let qualified_name = match &class_name {
            Some(class) => format!("{class}::{name}"),
            None => format!("{}::{name}", self.file_path),
        };
        let mut node = self.node(kind, name, qualified_name, id, (line, col(tag)), (end_row(tag) + 1, end_col(tag)), false);
        node.visibility = visibility;
        node.return_type = self.tag_attr(tag, "returntype");
        let fn_row = self.push_node(node);
        self.contains(container, fn_row);
        self.delegate_nested_tags(tag, fn_row, None, false, depth, hash_context || self.output_enabled(tag))
    }

    /// `visitTag`.
    fn visit_tag(&mut self, node: ts::Node, parent_type: &str, container: u32, class_name: Option<Rc<str>>, decl_scope: bool, depth: usize, mut hash_context: bool) -> Result<(), String> {
        if crate::stack::exhausted() {
            // The stack guard defers the document when the walk returns.
            return Ok(());
        }
        if depth > TAG_DEPTH_CAP {
            return Err(format!("defer: tag-depth: the tag walk passed {TAG_DEPTH_CAP} levels"));
        }
        let kind = node.kind();
        match kind {
            "cf_output_tag" => hash_context = true,
            "cf_script_tag" => return self.delegate_script_tag(node, container, class_name.as_deref()),
            "cf_query_tag" => self.delegate_query_tag(node, container)?,
            "cf_function_tag" => {
                if decl_scope {
                    self.extract_function_tag(node, class_name.is_some(), container, class_name, depth, hash_context)?;
                }
                return Ok(());
            }
            "cf_selfclose_tag" => {
                if self.self_close_is_include(node) {
                    self.extract_include_tag(node, container);
                }
            }
            "cf_tag" => {
                if decl_scope && class_name.is_none() && self.cf_tag_name_is(node, "interface") {
                    return self.extract_interface_tag(node, container, depth, hash_context);
                }
                if self.cf_tag_name_is(node, "mail") || self.cf_tag_name_is(node, "objectcache") {
                    hash_context = true;
                }
                if self.cf_tag_name_is(node, "loop") {
                    let start = self.cf_start_tag(node).unwrap_or(node);
                    if let Attr::Value(condition) = self.tag_attr_value(start, "condition", false) {
                        self.add_tag_expression(condition, container);
                    }
                }
            }
            "tag_name" => {
                if !matches!(parent_type, "start_tag" | "self_closing_tag" | "end_tag") {
                    return Ok(());
                }
                if node.named_child_count() > 0 {
                    return self.delegate_nested_tags(node, container, class_name, decl_scope, depth, hash_context);
                }
                if hash_context {
                    self.add_tag_name_expressions(node, container, None, ei(node));
                }
                return Ok(());
            }
            _ => {
                if TAG_EXPRESSION_PARENTS.contains(&parent_type) && TAG_EXPRESSION_TYPES.contains(&kind) {
                    self.add_tag_expression(node, container);
                    return Ok(());
                }
            }
        }
        self.delegate_nested_tags(node, container, class_name, decl_scope && kind != "ERROR", depth, hash_context)
    }

    /// `delegateNestedTags`.
    fn delegate_nested_tags(&mut self, node: ts::Node, container: u32, class_name: Option<Rc<str>>, decl_scope: bool, depth: usize, hash_context: bool) -> Result<(), String> {
        let parent_type = node.kind();
        let saved_depth = self.dynamic_starts.len();
        if parent_type == "element" && (saved_depth > 0 || !starts_with_static_name(node, &self.tag_text)) {
            match element_kind(node, &self.tag_text) {
                ElementKind::Dynamic(open) => self.dynamic_starts.push(Some(open)),
                ElementKind::Other => self.dynamic_starts.push(None),
                ElementKind::Void => {}
            }
        }
        for child in named(node) {
            if child.kind() == "end_tag" {
                if parent_type != "element" {
                    continue;
                }
                let Some(close) = child.named_child(0).filter(|n| n.kind() == "tag_name") else { continue };
                // A parsed hash_expression survives recovery even if the output setting did not.
                let opaque = close.named_child_count() == 0;
                let text = &self.text.units()[si(close)..ei(close)];
                if opaque && (!hash_context || !text.contains(&(b'#' as u16))) {
                    continue;
                }
                // Use each opener once even when the grammar left its
                // element implicitly closed and put this end on a void child.
                let dynamic = self.dynamic_starts.last().copied().flatten()
                    .filter(|_| !opaque && text.first() == Some(&(b'#' as u16)));
                let open = if let Some(open) = dynamic {
                    self.dynamic_starts.pop();
                    open
                } else {
                    let Some(start_tag) = node.named_child(0) else { continue };
                    let Some(name) = start_tag.named_child(0) else { continue };
                    Opening { start: si(name), end: ei(name), tag_end: ei(start_tag) }
                };
                if !opaque && self.text.units().get(ei(close)) == Some(&(b'#' as u16)) && self.tag_text.get(ei(close)) == Some(&(b' ' as u16)) {
                    // Opening hashes after the first are parsed as attributes.
                    // Stop at the first gap so a real attribute never matches.
                    let end = adjacent_hashes(self.text.units(), open.end, open.tag_end, &[]);
                    self.add_tag_name_expressions(close, container, Some(open.start..end), ei(child) - 1);
                    continue;
                }
                if &self.text.units()[open.start..open.end] == text {
                    continue;
                }
                if opaque {
                    self.add_tag_name_expressions(close, container, Some(open.start..open.end), ei(close));
                    continue;
                }
            }
            self.visit_tag(child, parent_type, container, class_name.clone(), decl_scope, depth + 1, hash_context)?;
        }
        self.dynamic_starts.truncate(saved_depth);
        Ok(())
    }

    /// `addTagNameExpressions`: compare each expression exactly even when HTML paired the names ignoring case.
    fn add_tag_name_expressions(&mut self, node: ts::Node, container: u32, open: Option<std::ops::Range<usize>>, end: usize) {
        let start = si(node);
        let text = &self.text.units()[start..end];
        if open.is_none() && !text.contains(&(b'#' as u16)) {
            return;
        }
        // Group nested hashes in both prefixed names before comparing them.
        // Recovered closing names keep the grouping used to find their tail.
        let prefixed_name = end == ei(node) && &self.tag_text[start..end] != text;
        let tag_starts = (end > ei(node)).then_some(&[] as &[usize]);
        let opening = open.map(|range| &self.text.units()[range]).unwrap_or_default();
        let mut previous = interpolation_ranges(opening, tag_starts, prefixed_name);
        let (mut line, mut column, mut pos) = (row(node), col(node), 0);
        for span in interpolation_ranges(text, tag_starts, prefixed_name) {
            for &unit in &text[pos..span.start] {
                if unit == b'\n' as u16 {
                    line += 1;
                    column = 0;
                } else {
                    column += 1;
                }
            }
            pos = span.start;
            if previous.next().is_some_and(|pair| opening[pair] == text[span.clone()]) {
                continue;
            }
            // Masked names were already validated together before the tag walk.
            let expressions = if prefixed_name { &mut self.exprs } else { &mut self.tag_name_exprs };
            expressions.push(TagExpr {
                start: start + span.start,
                end: start + span.end,
                row: line,
                column,
                text_column: 0,
                scope: container,
            });
        }
    }

    /// Check proposed name expressions in one parse before a dangling
    /// operator can consume a structural tag.
    fn valid_tag_name_expressions(&mut self, expressions: impl ExactSizeIterator<Item = std::ops::Range<usize>>) -> Result<Vec<bool>, String> {
        let mut valid = vec![false; expressions.len()];
        let mut synth = Vec::new();
        let mut candidates = HashMap::new();
        for (index, expr) in expressions.enumerate() {
            candidates.insert(synth.len(), (index, synth.len() + expr.len() + 2));
            synth.push(b'(' as u16);
            synth.extend_from_slice(&self.text.units()[expr]);
            synth.extend(b");\n".map(u16::from));
        }
        if self.script_parser.is_none() {
            self.script_parser = Some(parser_for("cfscript")?);
        }
        let parser = self.script_parser.as_mut().expect("made above");
        let tree = parse_units(parser, &synth, "tag name expressions")?;
        let mut pending = vec![tree.root_node()];
        while let Some(node) = pending.pop() {
            if !node.has_error() && matches!(node.kind(), "parenthesized_expression" | "arguments") {
                if let Some(&(index, end)) = candidates.get(&si(node)) {
                    if ei(node) == end {
                        valid[index] = true;
                        continue;
                    }
                }
            }
            pending.extend(named(node));
        }
        Ok(valid)
    }

    /// `addTagExpression`.
    fn add_tag_expression(&mut self, node: ts::Node, scope: u32) {
        if ei(node) <= si(node) {
            return;
        }
        self.exprs.push(TagExpr { start: si(node), end: ei(node), row: row(node), column: col(node), text_column: 0, scope });
    }

    /// `extractTagExpressions`: the expressions copied out in order, each on
    /// its own line and ended with `;`, read as one cfscript part, and each
    /// reference handed back to its expression's scope.
    fn extract_tag_expressions(&mut self) -> Result<(), String> {
        if !self.tag_name_exprs.is_empty() {
            let expressions = std::mem::take(&mut self.tag_name_exprs);
            let valid = self.valid_tag_name_expressions(expressions.iter().map(|expr| expr.start..expr.end))?;
            self.exprs.extend(expressions.into_iter().zip(valid).filter_map(|(expr, ok)| ok.then_some(expr)));
        }
        if self.exprs.is_empty() {
            return Ok(());
        }
        self.exprs.sort_by_key(|e| e.start);
        let u = self.text.units();
        let mut synth: Vec<u16> = Vec::new();
        let mut pos = 0usize;
        let mut column = 0usize;
        for e in &mut self.exprs {
            if pos > 0 {
                synth.push(b';' as u16);
                column += 1;
            }
            let breaks = self.text.newlines_between(pos, e.start);
            if breaks > 0 {
                synth.extend(std::iter::repeat_n(b'\n' as u16, breaks));
                column = 0;
            }
            e.text_column = column;
            let text = &u[e.start..e.end];
            synth.extend_from_slice(text);
            column = match text.iter().rposition(|&c| c == b'\n' as u16) {
                None => column + text.len(),
                Some(last_break) => text.len() - last_break - 1,
            };
            pos = e.end;
        }
        let part = read_part(self.file_path, &String::from_utf16_lossy(&synth), "cfscript")?.result;
        for mut rf in part.refs {
            let ref_row = rf.line as i64 - 1;
            let e = self.exprs[tag_expression_at(&self.exprs, ref_row, rf.column as i64)];
            if ref_row == e.row as i64 {
                let column = rf.column as i64 + e.column as i64 - e.text_column as i64;
                rf.column = u32::try_from(column).map_err(|_| "defer: tag-range: a tag expression's reference has a column below 0".to_string())?;
            }
            rf.from = End::Row(e.scope);
            rf.file_path = true;
            rf.language = REF_LANG_FILE;
            self.out.refs.push(rf);
        }
        for error in part.errors {
            if field(&error, "severity") == Some("error") {
                self.out.errors.push(error);
            }
        }
        Ok(())
    }

    /// `cfStartTag`.
    fn cf_start_tag<'t>(&self, tag: ts::Node<'t>) -> Option<ts::Node<'t>> {
        first_named(tag, &["cf_start_tag", "cf_start_tag_with_selfclose"])
    }

    /// `cfTagName(tag) === want`.
    fn cf_tag_name_is(&self, tag: ts::Node, want: &str) -> bool {
        let Some(start) = self.cf_start_tag(tag) else { return false };
        let Some(name) = first_named(start, &["cf_tag_name"]) else { return false };
        let (a, b) = js_substring(si(name), ei(name));
        eq_ascii_ci(&self.text.units()[a..b], want)
    }

    /// `selfCloseTagName(tag) === 'include'`: `/^<cf([A-Za-z_]\w*)/i` over
    /// the 64 units from the tag's start.
    fn self_close_is_include(&self, tag: ts::Node) -> bool {
        let u = self.text.units();
        let s = si(tag);
        let lim = u.len().min(s + 64);
        if s + 3 >= lim || u[s] != b'<' as u16 || (u[s + 1] | 0x20) != b'c' as u16 || (u[s + 2] | 0x20) != b'f' as u16 {
            return false;
        }
        let first = u[s + 3];
        if !(super::text::is_ascii_letter(first) || first == b'_' as u16) {
            return false;
        }
        let mut e = s + 4;
        while e < lim && is_word(u[e]) {
            e += 1;
        }
        eq_ascii_ci(&u[s + 3..e], "include")
    }

    /// `extractIncludeTag`.
    fn extract_include_tag(&mut self, tag: ts::Node, scope: u32) {
        let template = match self.tag_attr_value(tag, "template", true) {
            Attr::Value(v) => {
                let (a, b) = js_substring(si(v), ei(v));
                String::from_utf16_lossy(trim(&self.text.units()[a..b]))
            }
            _ => String::new(),
        };
        if template.is_empty() {
            return;
        }
        // `this.nodes.find((n) => n.id === scopeId)`.
        let scope_id = &self.out.nodes[scope as usize].id;
        let found = &self.out.nodes[self.first_row[scope_id] as usize];
        let prefix = if found.kind == self.k.file {
            String::new()
        } else if found.kind == self.k.method {
            found.qualified_name.clone()
        } else {
            found.name.clone()
        };
        let line = row(tag) + 1;
        let column = col(tag);
        let id = self.ids.generate(self.file_path, "import", &template, line as u32, column as u32);
        let qualified_name = if prefix.is_empty() { template.clone() } else { format!("{prefix}::{template}") };
        let mut node = self.node(self.k.import, template.clone(), qualified_name, id, (line, column), (end_row(tag) + 1, end_col(tag)), false);
        let (a, b) = js_substring(si(tag), ei(tag));
        node.signature = Some(String::from_utf16_lossy(trim(&self.text.units()[a..b])));
        let import_row = self.push_node(node);
        self.contains(scope, import_row);
        self.reference(scope, self.k.imports, template, line, column);
    }

    /// `delegateScriptTag`: a `<cfscript>` body read as a cfscript part and
    /// merged, its top-level functions a component's methods at component scope.
    fn delegate_script_tag(&mut self, tag: ts::Node, parent: u32, class_name: Option<&str>) -> Result<(), String> {
        let Some(content) = first_named(tag, &["cf_script_content"]) else { return Ok(()) };
        let (cs, ce) = (si(content), ei(content));
        let blanked = self.blanked.get(&ce).copied();
        if blanked.is_none() && self.overrun_checks && self.reparses < MAX_SCRIPT_REPARSES {
            if let Some(close) = self.overrun_close(cs, ce)? {
                // Read past its close tag: the walk starts over once it is done.
                self.overrun.push((cs, content.start_position(), close));
                return Ok(());
            }
        }
        let (start, position) = blanked.unwrap_or((cs, content.start_position()));
        let (start_line, start_column) = (position.row, position.column / 2);
        let (a, b) = js_substring(start, ce);
        let inner = self.text.string(a, b);
        let part = read_part(self.file_path, &inner, "cfscript")?.result;
        let k = &self.k;
        let (file_kind, function, method, variable, constant, contains) = (k.file, k.function, k.method, k.variable, k.constant, k.contains);

        let ids: Vec<String> = part.nodes.iter().map(|n| n.id.clone()).collect();
        let id_of = |e: &End| -> String {
            match e {
                End::Row(r) => ids[*r as usize].clone(),
                End::Id(id) => id.clone(),
            }
        };
        let inner_file: Option<String> = part.nodes.iter().find(|n| n.kind == file_kind).map(|n| n.id.clone());
        let is_inner_file = |id: &str| inner_file.as_deref() == Some(id);
        let top_level: HashSet<String> =
            part.edges.iter().filter(|e| e.kind == contains && is_inner_file(&id_of(&e.source))).map(|e| id_of(&e.target)).collect();
        let local_vars: HashSet<String> =
            part.nodes.iter().filter(|n| top_level.contains(&n.id) && (n.kind == variable || n.kind == constant)).map(|n| n.id.clone()).collect();

        let mut row_of: Vec<Option<u32>> = vec![None; part.nodes.len()];
        for (i, mut node) in part.nodes.into_iter().enumerate() {
            if node.kind == file_kind {
                continue;
            }
            if node.start_line == 1 {
                node.start_column += start_column as u32;
            }
            if node.end_line == 1 {
                node.end_column += start_column as u32;
            }
            node.start_line += start_line as u32;
            node.end_line += start_line as u32;
            if let Some(class) = class_name {
                if node.kind == function && top_level.contains(&node.id) {
                    node.kind = method;
                }
                node.qualified_name = format!("{class}::{}", node.qualified_name);
            }
            let r = self.push_node(node);
            row_of[i] = Some(r);
            self.contains(parent, r);
        }
        let moved = |e: End| -> End {
            match e {
                End::Row(r) => match row_of[r as usize] {
                    Some(row) => End::Row(row),
                    None => End::Id(ids[r as usize].clone()),
                },
                id => id,
            }
        };
        for mut edge in part.edges {
            if is_inner_file(&id_of(&edge.source)) || is_inner_file(&id_of(&edge.target)) {
                continue;
            }
            if edge.line != NONE && edge.line != 0 {
                edge.line += start_line as u32;
            }
            edge.source = moved(edge.source);
            edge.target = moved(edge.target);
            self.out.edges.push(edge);
        }
        for mut rf in part.refs {
            if rf.line == 1 {
                rf.column += start_column as u32;
            }
            rf.line += start_line as u32;
            rf.file_path = true;
            rf.language = REF_LANG_FILE;
            let from = id_of(&rf.from);
            rf.from = if from.is_empty() || is_inner_file(&from) || local_vars.contains(&from) { End::Row(parent) } else { moved(rf.from) };
            self.out.refs.push(rf);
        }
        self.add_block_errors(part.errors, row(tag), "cfscript", start_line);
        Ok(())
    }

    /// `addBlockErrors`: a block's "no symbols" warning becomes a
    /// `partial_parse` warning at its tag; other errors move by the block's lines.
    fn add_block_errors(&mut self, errors: Vec<VError>, tag_row: usize, tag: &str, line_offset: usize) {
        for mut error in errors {
            if field(&error, "severity") == Some("warning") && field(&error, "code") == Some("parse_error") {
                let e = self.partial_parse(tag, tag_row as u32 + 1);
                self.out.errors.push(e);
                continue;
            }
            if let Some(line) = error.line_mut() {
                if *line != 0 {
                    *line += line_offset as u32;
                }
            }
            self.out.errors.push(error);
        }
    }

    /// `delegateQueryTag`: a `<cfquery>` body's nodes and references, read as a cfquery part.
    fn delegate_query_tag(&mut self, tag: ts::Node, parent: u32) -> Result<(), String> {
        let Some(content) = first_named(tag, &["cf_query_content"]) else { return Ok(()) };
        let (a, b) = js_substring(si(content), ei(content));
        let start_line = row(content);
        let start_column = col(content) as u32;
        let sql = self.text.string(a, b);
        let part = read_part(self.file_path, &sql, "cfquery")?.result;
        let file_kind = self.k.file;
        let ids: Vec<String> = part.nodes.iter().map(|n| n.id.clone()).collect();
        let inner_file: Option<String> = part.nodes.iter().find(|n| n.kind == file_kind).map(|n| n.id.clone());

        let scope_id = &self.out.nodes[parent as usize].id;
        let found = &self.out.nodes[self.first_row[scope_id] as usize];
        let prefix = if found.kind == self.k.file {
            String::new()
        } else if found.kind == self.k.method {
            found.qualified_name.clone()
        } else {
            found.name.clone()
        };

        for mut node in part.nodes {
            if node.kind == file_kind {
                continue;
            }
            if node.start_line == 1 {
                node.start_column += start_column;
            }
            if node.end_line == 1 {
                node.end_column += start_column;
            }
            node.start_line += start_line as u32;
            node.end_line += start_line as u32;
            node.qualified_name = if prefix.is_empty() { node.name.clone() } else { format!("{prefix}::{}", node.name) };
            let kind_name = crate::buffers::NODE_KINDS[node.kind as usize];
            node.id = self.ids.generate(self.file_path, kind_name, &node.name, node.start_line, node.start_column);
            let r = self.push_node(node);
            self.contains(parent, r);
        }
        for mut rf in part.refs {
            if rf.line == 1 {
                rf.column += start_column;
            }
            rf.line += start_line as u32;
            rf.file_path = true;
            rf.language = REF_LANG_FILE;
            let from = match rf.from {
                End::Row(r) => ids[r as usize].clone(),
                End::Id(id) => id,
            };
            // The part's nodes are not kept: a reference from one keeps its id.
            rf.from = if from.is_empty() || inner_file.as_deref() == Some(from.as_str()) { End::Row(parent) } else { End::Id(from) };
            self.out.refs.push(rf);
        }
        self.add_block_errors(part.errors, row(tag), "cfquery", start_line);
        Ok(())
    }

    /// `tagAttr`: the attribute's text, `''` for a value that is not plain text.
    fn tag_attr(&self, tag: ts::Node, name: &str) -> Option<String> {
        match self.tag_attr_value(tag, name, false) {
            Attr::Missing => None,
            Attr::Null => Some(String::new()),
            Attr::Value(v) => {
                let (a, b) = js_substring(si(v), ei(v));
                Some(self.text.string(a, b))
            }
        }
    }

    /// `tagAttrValueNode`.
    fn tag_attr_value<'t>(&self, tag: ts::Node<'t>, name: &str, whole_value: bool) -> Attr<'t> {
        let wrapper = match self.tag_attr_value_wrapper(tag, name) {
            Attr::Value(wrapper) => wrapper,
            other => return other,
        };
        if whole_value && wrapper.named_child_count() != 1 {
            return Attr::Null;
        }
        first_named(wrapper, &["attribute_value"]).map_or(Attr::Null, Attr::Value)
    }

    /// Literal output values that enable interpolation in a component or function body.
    fn output_enabled(&self, tag: ts::Node) -> bool {
        let Attr::Value(wrapper) = self.tag_attr_value_wrapper(tag, "output") else { return false };
        let text = self.text.string(si(wrapper), ei(wrapper));
        let text = match text.as_bytes().first() {
            Some(b'\'' | b'"') if text.len() > 1 && text.as_bytes().first() == text.as_bytes().last() => &text[1..text.len() - 1],
            _ => text.as_str(),
        };
        let positive = !text.is_empty() && text.len() <= 7 && text.bytes().all(|b| b.is_ascii_digit()) && text.bytes().any(|b| b != b'0');
        positive || ["true", "yes", "#true#"].iter().any(|value| text.eq_ignore_ascii_case(value))
    }

    fn tag_attr_value_wrapper<'t>(&self, tag: ts::Node<'t>, name: &str) -> Attr<'t> {
        let mut attrs = Vec::new();
        for child in named(tag) {
            match child.kind() {
                "cf_attribute" => attrs.push(child),
                "cf_tag_attributes" => attrs.extend(named(child).into_iter().filter(|c| c.kind() == "cf_attribute")),
                _ => {}
            }
        }
        for attr in attrs {
            let Some(name_node) = first_named(attr, &["cf_attribute_name"]) else { continue };
            let (a, b) = js_substring(si(name_node), ei(name_node));
            if !eq_ascii_ci(&self.text.units()[a..b], name) {
                continue;
            }
            return first_named(attr, &["quoted_cf_attribute_value", "cf_attribute_value"])
                .map_or(Attr::Null, Attr::Value);
        }
        Attr::Missing
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn bare_script_is_sniffed_past_spaces_bom_and_comments() {
        for (src, want) in [
            ("component {}", true),
            ("", true),
            ("  \t\r\n", true),
            ("<cfcomponent>", false),
            ("\u{FEFF}<cfset x = 1>", false),
            ("\u{FEFF}component{}", true),
            ("// a\n<cfif>", false),
            ("// a <b", true),
            ("/* <a> */ <cfif>", false),
            ("/* <a> */component", true),
            ("/* unclosed <a>", true),
            ("/*/ <x>", true),
            ("/**/<x>", false),
            ("\u{00A0}<x>", true),
            ("/ <x>", true),
        ] {
            assert_eq!(is_bare_script(&u(src)), want, "{src:?}");
        }
    }

    #[test]
    fn component_names_drop_a_cfml_extension() {
        for (path, want) in [
            ("models/UserService.cfc", "UserService"),
            ("a\\b\\Index.CFM", "Index"),
            ("x.Cfs", "x"),
            ("x.cfx", "x.cfx"),
            ("dir/.cfc", ""),
            ("cfc", "cfc"),
            ("a/b/", "a/b/"),
            ("x.cfc.bak", "x.cfc.bak"),
            ("ü.cfc", "ü"),
        ] {
            assert_eq!(component_name_from_path(path), want, "{path:?}");
        }
    }

    #[test]
    fn close_tags_are_found_case_ignored_and_bounded() {
        let t = u("a</cfscript>b</CFScript </cfscriptx </cfscrip");
        let closes = script_closes(&t);
        assert_eq!(closes, vec![1, 13, 24]);
        assert_eq!(index_of_close(&closes, 0, t.len()), Some(1));
        assert_eq!(index_of_close(&closes, 2, t.len()), Some(13));
        // The first close at or after `from` that does not end by `to` stops the search.
        assert_eq!(index_of_close(&closes, 2, 22), None);
        assert_eq!(index_of_close(&closes, 2, 23), Some(13));
        assert_eq!(index_of_close(&closes, 25, t.len()), None);
        // U+212A KELVIN SIGN and U+0130 lowercase to no `</cfscript`.
        assert!(script_closes(&u("</cfscr\u{0130}pt")).is_empty());
        assert!(eq_ascii_ci(&u("LoOp"), "loop"));
        assert!(!eq_ascii_ci(&u("loo"), "loop"));
    }

    #[test]
    fn the_expression_search_is_the_references() {
        let e = |row, text_column| TagExpr { start: 0, end: 1, row, column: 0, text_column, scope: 0 };
        let exprs = [e(0, 0), e(0, 5), e(2, 0), e(2, 4)];
        assert_eq!(tag_expression_at(&exprs, 0, 0), 0);
        assert_eq!(tag_expression_at(&exprs, 0, 4), 0);
        assert_eq!(tag_expression_at(&exprs, 0, 5), 1);
        assert_eq!(tag_expression_at(&exprs, 1, 0), 1);
        assert_eq!(tag_expression_at(&exprs, 2, 3), 2);
        assert_eq!(tag_expression_at(&exprs, 9, 9), 3);
        assert_eq!(tag_expression_at(&exprs, -1, 0), 0);
    }

    #[test]
    fn substring_takes_the_smaller_index_first() {
        assert_eq!(js_substring(3, 1), (1, 3));
        assert_eq!(js_substring(1, 3), (1, 3));
    }
}
