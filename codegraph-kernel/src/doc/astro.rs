//! An Astro component: `src/extraction/astro-extractor.ts`, line for line.
//!
//! The file node and the component, the frontmatter (`---` fenced) and the
//! JavaScript `<script>` elements the markup scanner finds, each read as a
//! TypeScript part whatever its tag says and folded into the component as a
//! per-instance block, then the calls in the template's `{…}` expressions
//! (complete groups and one group left open at the end of a line) and the
//! `<Pascal>` tags. Astro has no rune filter.
//!
//! The quirks kept, as the reference has them:
//! - the frontmatter is the extractor's own (`extractFrontmatter`), read
//!   apart from the scanner's `astroFrontmatterEnd`: both trim each
//!   `split('\n')` line and take the first non-blank one as the fence, so
//!   they agree on whether there is one;
//! - the open group is looked for on the line with its complete groups
//!   removed, and its calls are given columns from the ORIGINAL line's last
//!   `{`, which need not be the `{` that opened it;
//! - the keywords skipped are `if`, `await` and `function`, and a template
//!   call `{$fn()}` names `fn` (the `\b` before `$` fails), as in Svelte.

use super::fold::{fold_script_result, Fold};
use super::parts::read_part;
use super::sfc::{self, Host, Tag};
use super::svelte::template_calls;
use super::text::{trim, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, BoolFlags, FLAG_IS_EXPORTED, NONE, REF_LANG_FILE};
use crate::ids;

const OPEN_BRACE: u16 = b'{' as u16;
const CLOSE_BRACE: u16 = b'}' as u16;
const SLASH: u16 = b'/' as u16;
const LESS: u16 = b'<' as u16;
const DOLLAR: u16 = b'$' as u16;

/// Astro's built-in components (`ASTRO_BUILTIN_COMPONENTS`): no references.
const BUILTIN_COMPONENTS: [&str; 3] = ["Fragment", "Code", "Debug"];

/// `extractFrontmatter`: the line (0-indexed) of the opening fence, the first
/// non-blank line of `split('\n')` when it trims to `---`, and of the next
/// line after it that trims to `---`; `None` when either is missing.
fn frontmatter_fences(text: &Text) -> Option<(usize, usize)> {
    let u = text.units();
    let mut lines = text.lines().enumerate();
    let mut open = None;
    for (i, (a, b)) in lines.by_ref() {
        let t = trim(&u[a..b]);
        if t.is_empty() {
            continue;
        }
        if is_fence(t) {
            open = Some(i);
        }
        break;
    }
    let open = open?;
    for (i, (a, b)) in lines {
        if is_fence(trim(&u[a..b])) {
            return Some((open, i));
        }
    }
    None
}

/// A trimmed line that is `---`.
fn is_fence(t: &[u16]) -> bool {
    t.len() == 3 && t.iter().all(|&c| c == b'-' as u16)
}

/// `[a-zA-Z0-9_$]`: what a component's tag name is made of.
fn is_tag_unit(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// The expressions of one template line, in the reference's order, as
/// `(offset, text)`: every complete group of `/\{([^}/][^}]*)\}/g`, then the
/// one group `/\{([^}/][^}]*)$/` finds on the line with those removed
/// (`line.replace(exprRegex, '')`), at the original line's `lastIndexOf('{')`.
///
/// A complete group: from a `{` whose next unit is neither `}` nor `/`,
/// `[^}]*` runs to the first `}` at least two units on and gives back
/// nothing (no unit it took is `}`); with no such `}` the group fails there,
/// and so does every later `{` of the line, so the line's matches end.
///
/// The open group, on the remaining units: `[^}]*$` must reach the end, so
/// its `{` stands after the last `}` left, and `[^}/]` asks a next unit that
/// is not `/`. The pattern takes the first `{` that holds both (leftmost).
fn template_expressions(line: &[u16]) -> Vec<(usize, Vec<u16>)> {
    let mut exprs = Vec::new();
    let mut rest: Vec<u16> = Vec::new();
    let mut kept_from = 0;
    let mut i = 0;
    while i < line.len() {
        if line[i] != OPEN_BRACE || !line.get(i + 1).is_some_and(|&c| c != CLOSE_BRACE && c != SLASH) {
            i += 1;
            continue;
        }
        let Some(end) = (i + 2..line.len()).find(|&k| line[k] == CLOSE_BRACE) else { break };
        exprs.push((i, line[i + 1..end].to_vec()));
        rest.extend_from_slice(&line[kept_from..i]);
        kept_from = end + 1;
        i = end + 1;
    }
    rest.extend_from_slice(&line[kept_from..]);
    let after_close = rest.iter().rposition(|&c| c == CLOSE_BRACE).map_or(0, |k| k + 1);
    let open = (after_close..rest.len()).find(|&p| rest[p] == OPEN_BRACE && rest.get(p + 1).is_some_and(|&c| c != SLASH));
    if let Some(p) = open {
        // The stripped line has a `{`, so the line has one.
        let offset = line.iter().rposition(|&c| c == OPEN_BRACE).expect("a `{` the stripped line kept");
        exprs.push((offset, rest[p + 1..].to_vec()));
    }
    exprs
}

/// Read an Astro component as the reference does. `Err` is the document's
/// deferral (a part's, or the markup scan's) or a kernel failure.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let u = text.units();
    let mut out = Values::default();
    let contains = edge_kind_index("contains").expect("contains");
    let calls = edge_kind_index("calls").expect("calls");
    let references = edge_kind_index("references").expect("references");

    // The file, holding the component the .astro file is (`sfcFileNode`).
    let mut file_flags = BoolFlags::default();
    file_flags.set(FLAG_IS_EXPORTED, false);
    let line_count = text.line_count() as u32;
    out.nodes.push(VNode {
        kind: node_kind_index("file").expect("file"),
        visibility: 0,
        flags: file_flags.0,
        start_line: 1,
        end_line: line_count,
        start_column: 0,
        end_column: 0,
        name: crate::jspath::basename_utf8(file_path).to_string(),
        qualified_name: file_path.to_string(),
        id: ids::file_node_id(file_path),
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    });

    // The component (`createComponentNode`): the last segment of the path by
    // `/[/\\]/`, or the whole path when that is empty, less `/\.astro$/`.
    let file_name = file_path.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    let component_name = file_name.strip_suffix(".astro").unwrap_or(file_name);
    let component_id = ids::node_id(file_path, "component", component_name, 1);
    let last_line = text.lines().last().map_or(0, |(a, b)| b - a);
    let mut component_flags = BoolFlags::default();
    component_flags.set(FLAG_IS_EXPORTED, true);
    out.nodes.push(VNode {
        kind: node_kind_index("component").expect("component"),
        visibility: 0,
        flags: component_flags.0,
        start_line: 1,
        end_line: line_count,
        start_column: 0,
        end_column: last_line as u32,
        name: component_name.to_string(),
        qualified_name: format!("{file_path}::{component_name}"),
        id: component_id,
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    });
    let component_row = 1u32;
    out.edges.push(VEdge {
        source: End::Row(0),
        target: End::Row(component_row),
        kind: contains,
        provenance: 0,
        line: NONE,
        column: NONE,
        metadata_json: None,
    });

    // The frontmatter (`extractFrontmatter`): the lines between the fences,
    // joined with `\n`, its first line the one after the opening fence.
    let fences = frontmatter_fences(&text);
    let mut parts: Vec<(String, usize)> = Vec::new();
    if let Some((open, close)) = fences {
        let starts: Vec<(usize, usize)> = text.lines().skip(open + 1).take(close - open - 1).collect();
        let content = match (starts.first(), starts.last()) {
            (Some(&(a, _)), Some(&(_, b))) => text.string(a, b),
            _ => String::new(),
        };
        parts.push((content, open + 1));
    }

    // The script blocks (`extractScriptBlocks`): every `<script>` element with
    // a body whose type is JavaScript, read as TypeScript (no `lang` test).
    let elements = sfc::markup_elements(&text, Host::Astro)?;
    for element in &elements {
        let Some(content) = element.content else { continue };
        if element.tag != Tag::Script || !sfc::is_javascript_block(&u[element.attrs.0..element.attrs.1]) {
            continue;
        }
        parts.push((text.string(content.0, content.1), text.newlines_before(content.0)));
    }

    // Each block read as a part and folded (`processScriptContent`), the
    // frontmatter first, every one per instance. The reference's "parser not
    // available" warning needs a grammar it does not know (`isLanguageSupported`
    // is true for TypeScript): it is never written.
    for (content, start_line) in &parts {
        let part = read_part(file_path, content, "typescript")?;
        let fold = Fold { file_path, component_row, line_offset: *start_line as u32, per_instance: true };
        fold_script_result(part.result, &fold, &mut out);
    }

    // The lines the template scans skip (`getCoveredRanges`): the frontmatter
    // from its opening fence through its closing fence, then the lines each
    // element with a body covers.
    let mut ranges = Vec::new();
    if let Some((open, close)) = fences {
        ranges.push((open, close));
    }
    ranges.extend(sfc::element_line_ranges(&text, &elements));
    let lines = text.line_count();
    let mut depth = vec![0i64; lines + 1];
    for &(start, end) in &ranges {
        depth[start.min(lines)] += 1;
        depth[(end + 1).min(lines)] -= 1;
    }
    let mut covered = vec![false; lines];
    let mut running = 0i64;
    for (line, flag) in covered.iter_mut().enumerate() {
        running += depth[line];
        *flag = running > 0;
    }

    // Calls in template expressions (`extractTemplateCalls`).
    for (idx, (from, to)) in text.lines().enumerate() {
        if covered[idx] {
            continue;
        }
        for (offset, expr) in template_expressions(&u[from..to]) {
            for (k, callee) in template_calls(&expr) {
                if matches!(callee.as_str(), "if" | "await" | "function") {
                    continue;
                }
                out.refs.push(VRef {
                    from: End::Row(component_row),
                    kind: calls,
                    line: idx as u32 + 1,
                    column: (offset + k) as u32,
                    name: callee,
                    candidates: None,
                    file_path: true,
                    language: REF_LANG_FILE,
                });
            }
        }
    }

    // Component usages (`extractTemplateComponents`): `/<([A-Z][a-zA-Z0-9_$]*)\b/g`,
    // whose name gives back its trailing `$`s to find the `\b`; a built-in
    // is skipped, and the next match is looked for after it.
    for (idx, (from, to)) in text.lines().enumerate() {
        if covered[idx] {
            continue;
        }
        let line = &u[from..to];
        let mut i = 0;
        while i < line.len() {
            if line[i] != LESS || !line.get(i + 1).is_some_and(|&c| (0x41..=0x5A).contains(&c)) {
                i += 1;
                continue;
            }
            let mut r = i + 2;
            while r < line.len() && is_tag_unit(line[r]) {
                r += 1;
            }
            while line[r - 1] == DOLLAR {
                r -= 1;
            }
            let name = String::from_utf16_lossy(&line[i + 1..r]);
            if !BUILTIN_COMPONENTS.contains(&name.as_str()) {
                out.refs.push(VRef {
                    from: End::Row(component_row),
                    kind: references,
                    line: idx as u32 + 1,
                    column: (i + 1) as u32,
                    name,
                    candidates: None,
                    file_path: true,
                    language: REF_LANG_FILE,
                });
            }
            i = r;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn exprs(line: &str) -> Vec<(usize, String)> {
        template_expressions(&u(line)).into_iter().map(|(k, e)| (k, String::from_utf16(&e).unwrap())).collect()
    }

    #[test]
    fn complete_groups_then_the_open_one() {
        assert_eq!(exprs("<p>{a()} {b.c(d)}</p>"), vec![(3, "a()".into()), (9, "b.c(d)".into())]);
        // A JSX comment and an empty group are no groups.
        assert_eq!(exprs("{/* c */} {} {x}"), vec![(13, "x".into())]);
        // The pervasive open line.
        assert_eq!(exprs("{posts.map((post) => ("), vec![(0, "posts.map((post) => (".into())]);
        // Complete groups first, then the open one, at the line's last `{`.
        assert_eq!(exprs("{a()} {b("), vec![(0, "a()".into()), (6, "b(".into())]);
        // A `{` inside the open group: its text runs from the FIRST open `{`,
        // its offset is the LAST `{` of the line.
        assert_eq!(exprs("{f(x, {y"), vec![(6, "f(x, {y".into())]);
        assert_eq!(exprs("{a {b"), vec![(3, "a {b".into())]);
        // A complete group takes a `{` in it and runs to the first `}`.
        assert_eq!(exprs("{a {b}"), vec![(0, "a {b".into())]);
        assert_eq!(exprs("{{b}c"), vec![(0, "{b".into())]);
        assert_eq!(exprs("x{ {b} c("), vec![(1, " {b".into())]);
        // A `}` left on the stripped line: the open `{` must come after it.
        assert_eq!(exprs("{/x} {g("), vec![(5, "g(".into())]);
        assert_eq!(exprs("} {/ {h("), vec![(5, "h(".into())]);
        assert_eq!(exprs("a} {g( {/"), vec![(7, "g( {/".into())]);
        // No complete group follows an open `{`: it would have been one.
        assert_eq!(exprs("{a(} {b( {c} d("), vec![(0, "a(".into()), (5, "b( {c".into())]);
        // The open group's text is cut from the stripped line.
        assert_eq!(exprs("{a()} x {b("), vec![(0, "a()".into()), (8, "b(".into())]);
        assert_eq!(exprs("x{/"), Vec::<(usize, String)>::new());
        assert_eq!(exprs("{"), Vec::<(usize, String)>::new());
        assert_eq!(exprs("{}{"), Vec::<(usize, String)>::new());
    }

    #[test]
    fn fences() {
        let f = |s: &str| frontmatter_fences(&Text::new(s));
        assert_eq!(f("---\nconst a = 1;\n---\n<p/>"), Some((0, 2)));
        assert_eq!(f("\n  --- \r\nx\r\n---\r\n"), Some((1, 3)));
        assert_eq!(f("---\n---"), Some((0, 1)));
        assert_eq!(f("---"), None);
        assert_eq!(f("---\nx"), None);
        assert_eq!(f("<p/>\n---\n---"), None);
        assert_eq!(f("--- x\n---"), None);
        assert_eq!(f("\u{FEFF}---\n---"), Some((0, 1)));
        assert_eq!(f("\u{2028}---\u{2028}\n---"), Some((0, 1)));
        assert_eq!(f(""), None);
    }
}
