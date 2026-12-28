//! A Vue single-file component: `src/extraction/vue-extractor.ts`, line for
//! line.
//!
//! The file node and the component; every `<script>` element of
//! `SFC_SCRIPT_ELEMENT` over the raw text (no markup scan: a `<script` in a
//! string or in the template counts, and no `type` test: a JSON-LD block is
//! read as script), each read as a part (TypeScript, TSX or JavaScript),
//! an Options API block's members named as methods (`vue_options.rs`) before
//! it is folded, `<script setup>` folded per instance; then the component
//! tags of the template's lines and the calls of its root `<template>`
//! (`vue_template.rs`), a bare call to one of the component's own methods
//! made a `calls` edge.

use std::collections::HashMap;

use super::fold::{fold_script_result, Fold};
use super::parts::read_part;
use super::sfc::{self, ScriptHost, Tag};
use super::text::{is_boundary, Occurrences, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use super::vue_options::options_members;
use super::vue_template::{template_calls, Budget};
use crate::buffers::{edge_kind_index, node_kind_index, BoolFlags, FLAG_IS_EXPORTED, NONE, REF_LANG_FILE};
use crate::ids;

/// Vue's built-in components, skipped after the kebab-to-Pascal conversion.
const VUE_BUILTIN_COMPONENTS: [&str; 7] = ["Transition", "TransitionGroup", "KeepAlive", "Suspense", "Teleport", "Component", "Slot"];

/// `kebabToPascal`: each part between hyphens with its first unit upper-cased
/// (the parts are ASCII: the tag pattern's), an empty part dropped.
fn kebab_to_pascal(name: &str) -> String {
    name.split('-')
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(c) => c.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect()
}

/// `/\bsetup\b/.test(attrs)`.
fn is_setup(u: &[u16]) -> bool {
    let occ = Occurrences::of(u, b"setup");
    let mut from = 0;
    while let Some(at) = occ.next(from) {
        from = at + 1;
        if is_boundary(u, at) && is_boundary(u, at + 5) {
            return true;
        }
    }
    false
}

/// A script block: its body, the lines before it, and how it runs.
struct ScriptBlock {
    content: (usize, usize),
    start_line: usize,
    is_setup: bool,
    language: &'static str,
}

/// `[A-Za-z0-9_-]`.
fn is_tag_unit(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x2D)
}

/// Read a Vue component as the reference does. `Err` is the document's
/// deferral (a part's, or a scan's) or a kernel failure.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let u = text.units();
    let mut out = Values::default();
    let contains = edge_kind_index("contains").expect("contains");
    let calls = edge_kind_index("calls").expect("calls");
    let references = edge_kind_index("references").expect("references");
    let method = node_kind_index("method").expect("method");

    // The file, holding the component the .vue file is (`sfcFileNode`).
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

    // The component (`createComponentNode`): `filePath.split(/[/\\]/).pop() ||
    // filePath`, then `.replace(/\.vue$/, '')` (case-sensitive).
    let file_name = file_path.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    let component_name = file_name.strip_suffix(".vue").unwrap_or(file_name);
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

    // The script blocks (`extractScriptBlocks`): every match of
    // `SFC_SCRIPT_ELEMENT` with a body. Its attributes (`[^>]*?`) hold no
    // `>`, so the opening tag (`match[0]` to its first `>`) ends where the
    // body starts, and the body's line is the newlines before it.
    let mut blocks = Vec::new();
    for m in sfc::element_matches(u, &[Tag::Script]) {
        let Some(content) = m.content else { continue };
        let attrs: &[u16] = match m.attrs {
            Some((a, b)) => &u[a..b],
            None => &[],
        };
        blocks.push(ScriptBlock {
            content,
            start_line: text.newlines_before(content.0),
            is_setup: is_setup(attrs),
            language: sfc::script_language(attrs, ScriptHost::Vue).name(),
        });
    }

    // Each block read as a part (`processScriptBlock`). The reference's
    // "parser not available" warning needs a grammar `isLanguageSupported`
    // does not know: TypeScript, TSX and JavaScript all are.
    for block in &blocks {
        let content = &u[block.content.0..block.content.1];
        let mut part = read_part(file_path, &text.string(block.content.0, block.content.1), block.language)?;
        if !block.is_setup {
            add_options_members(file_path, component_name, content, block.start_line, &mut part.result, method)?;
        }
        let fold = Fold { file_path, component_row, line_offset: block.start_line as u32, per_instance: block.is_setup };
        fold_script_result(part.result, &fold, &mut out);
    }

    // Component usages (`extractTemplateComponents`), on every line that no
    // `<script>` or `<style>` element with a body covers (`sfcBlockLineRanges`
    // over the raw text).
    let ranges = sfc::block_line_ranges(&text);
    let lines = text.line_count();
    let mut depth = vec![0i64; lines + 1];
    for &(start, end) in &ranges {
        depth[start.min(lines)] += 1;
        depth[(end + 1).min(lines)] -= 1;
    }
    let mut running = 0i64;
    let less = b'<' as u16;
    let hyphen = b'-' as u16;
    for (idx, (from, to)) in text.lines().enumerate() {
        running += depth[idx];
        if running > 0 {
            continue;
        }
        // `/<([A-Za-z][A-Za-z0-9_-]*)\b/g`: the name's run gives back its
        // trailing hyphens to find `\b` (a unit after the run is never `\w`,
        // so a run ending in a letter, digit or `_` has its boundary there).
        let line = &u[from..to];
        let mut i = 0;
        while i < line.len() {
            if line[i] != less || !line.get(i + 1).is_some_and(|&c| super::text::is_ascii_letter(c)) {
                i += 1;
                continue;
            }
            let mut r = i + 2;
            while r < line.len() && is_tag_unit(line[r]) {
                r += 1;
            }
            while line[r - 1] == hyphen {
                r -= 1;
            }
            let raw = String::from_utf16_lossy(&line[i + 1..r]);
            let column = (i + 1) as u32;
            i = r;
            let name = if raw.as_bytes()[0].is_ascii_uppercase() {
                raw
            } else if raw.contains('-') {
                kebab_to_pascal(&raw)
            } else {
                continue; // lowercase, no hyphen: an HTML element
            };
            if VUE_BUILTIN_COMPONENTS.contains(&name.as_str()) {
                continue;
            }
            out.refs.push(VRef {
                from: End::Row(component_row),
                kind: references,
                line: idx as u32 + 1,
                column,
                name,
                candidates: None,
                file_path: true,
                language: REF_LANG_FILE,
            });
        }
    }

    // Calls written in the template (`extractTemplateCalls`).
    let template = template_calls(&text)?;
    if template.is_empty() {
        return Ok(out);
    }
    // The component's own methods by name, the last of a name winning.
    let own_prefix = format!("{component_name}::");
    let mut own_methods: HashMap<&str, u32> = HashMap::new();
    for (row, n) in out.nodes.iter().enumerate() {
        if n.kind == method && n.qualified_name.strip_prefix(own_prefix.as_str()) == Some(n.name.as_str()) {
            own_methods.insert(n.name.as_str(), row as u32);
        }
    }
    let newlines = Occurrences::of(u, b"\n");
    let mut new_edges = Vec::new();
    let mut new_refs = Vec::new();
    for (name, offset) in template {
        let line = newlines.count_before(offset);
        let line_start = if line == 0 { 0 } else { newlines.last_at_or_before(offset - 1).map_or(0, |p| p + 1) };
        let column = (offset - line_start) as u32;
        let own = if name.contains('.') { None } else { own_methods.get(name.as_str()).copied() };
        if let Some(target) = own {
            new_edges.push(VEdge {
                source: End::Row(component_row),
                target: End::Row(target),
                kind: calls,
                provenance: 0,
                line: line as u32 + 1,
                column,
                metadata_json: None,
            });
            continue;
        }
        new_refs.push(VRef {
            from: End::Row(component_row),
            kind: calls,
            line: line as u32 + 1,
            column,
            name,
            candidates: None,
            file_path: true,
            language: REF_LANG_FILE,
        });
    }
    out.edges.extend(new_edges);
    out.refs.extend(new_refs);
    Ok(out)
}

/// `addOptionsMembers`: a method node for each Options API member of the
/// block, and the references and edges the walker gave the file re-attributed
/// to the member of their line. Lines are the block's own here (the fold
/// moves them); the id's line is the file's.
fn add_options_members(file_path: &str, owner: &str, content: &[u16], block_start_line: usize, result: &mut Values, method: u8) -> Result<(), String> {
    let mut budget = Budget::for_len(content.len());
    let members = options_members(content, &mut budget)?;
    if members.is_empty() {
        return Ok(());
    }
    let newlines = Occurrences::of(content, b"\n");
    // `lineAt(block.content, offset)`: `slice(0, offset).split('\n').length`
    // for every offset the members give (each is within the text).
    let line_of = |offset: usize| 1 + newlines.count_before(offset) as u32;
    // `offset - block.content.lastIndexOf('\n', offset - 1) - 1`: every
    // offset is at least 1 (a member starts after the object's `{`).
    let col_at = |offset: usize| match newlines.last_at_or_before(offset - 1) {
        Some(p) => (offset - p - 1) as u32,
        None => offset as u32,
    };
    let first_created = result.nodes.len() as u32;
    let mut created: Vec<VNode> = Vec::with_capacity(members.len());
    for m in &members {
        let start_line = line_of(m.start);
        let end_line = line_of(m.end);
        created.push(VNode {
            kind: method,
            visibility: 0,
            flags: 0,
            start_line,
            end_line,
            start_column: col_at(m.start),
            end_column: col_at(m.end),
            name: m.name.clone(),
            qualified_name: format!("{owner}::{}", m.name),
            id: ids::node_id(file_path, "method", &format!("{owner}.{}", m.name), start_line + block_start_line as u32),
            docstring: None,
            signature: None,
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        });
    }
    // The member of each line: of those that cover it, the last in the order
    // (start line, then position) the reference writes them in. Each line is
    // given once, from the last of that order down.
    let max_line = created.iter().map(|n| n.end_line as usize).max().unwrap_or(0);
    let mut by_line: Vec<Option<u32>> = vec![None; max_line + 1];
    let mut next_free: Vec<usize> = (0..=max_line + 1).collect();
    fn find(next: &mut [usize], mut x: usize) -> usize {
        while next[x] != x {
            next[x] = next[next[x]];
            x = next[x];
        }
        x
    }
    let mut order: Vec<usize> = (0..created.len()).collect();
    order.sort_by_key(|&i| (created[i].start_line, i));
    for &i in order.iter().rev() {
        let n = &created[i];
        let mut line = find(&mut next_free, n.start_line as usize);
        while line <= n.end_line as usize {
            by_line[line] = Some(i as u32);
            next_free[line] = line + 1;
            line = find(&mut next_free, line + 1);
        }
    }
    let member_at = |line: u32| -> Option<u32> { by_line.get(line as usize).copied().flatten().map(|i| first_created + i) };

    // What the walker attributed to the file (or to nothing narrower).
    let file_kind = node_kind_index("file").expect("file");
    let file_id = result.nodes.iter().find(|n| n.kind == file_kind).map(|n| n.id.clone());
    let narrower: std::collections::HashSet<String> =
        if file_id.is_none() { result.nodes.iter().filter(|n| n.kind != file_kind).map(|n| n.id.clone()).collect() } else { Default::default() };
    let id_of = |end: &End, nodes: &[VNode]| -> String {
        match end {
            End::Row(r) => nodes[*r as usize].id.clone(),
            End::Id(id) => id.clone(),
        }
    };
    let is_file_level = |id: &str| match &file_id {
        Some(f) => id == f,
        None => !narrower.contains(id),
    };
    let contains = edge_kind_index("contains").expect("contains");
    for i in 0..result.refs.len() {
        let from = id_of(&result.refs[i].from, &result.nodes);
        if !is_file_level(&from) {
            continue;
        }
        if let Some(row) = member_at(result.refs[i].line) {
            result.refs[i].from = End::Row(row);
        }
    }
    for i in 0..result.edges.len() {
        let e = &result.edges[i];
        if e.kind == contains || e.line == NONE || e.line == 0 {
            continue;
        }
        let source = id_of(&e.source, &result.nodes);
        if !is_file_level(&source) {
            continue;
        }
        if let Some(row) = member_at(result.edges[i].line) {
            result.edges[i].source = End::Row(row);
        }
    }
    result.nodes.extend(created);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn kebab_names() {
        assert_eq!(kebab_to_pascal("my-comp"), "MyComp");
        assert_eq!(kebab_to_pascal("a--b"), "AB");
        assert_eq!(kebab_to_pascal("x-1y"), "X1y");
        assert_eq!(kebab_to_pascal("keep-alive"), "KeepAlive");
    }

    #[test]
    fn setup_words() {
        for (attrs, want) in [(" setup", true), (" setup lang=\"ts\"", true), (" data-setup", true), (" setups", false), (" $setup", true), (" _setup", false), ("setup", true)] {
            assert_eq!(is_setup(&u(attrs)), want, "{attrs:?}");
        }
    }

    #[test]
    fn a_component_reads() {
        let src = "<template>\n  <my-comp @click=\"save(1)\" />\n  <keep-alive><Foo :a=\"x.y()\"/></keep-alive>\n</template>\n<script>\nexport default {\n  methods: {\n    save(n) { api(n); },\n  },\n};\n</script>\n";
        let r = extract("src/Comp.vue", src).unwrap();
        let names: Vec<&str> = r.refs.iter().map(|r| r.name.as_str()).collect();
        assert!(names.contains(&"MyComp") && names.contains(&"Foo") && names.contains(&"x.y") && names.contains(&"api"), "{names:?}");
        assert!(!names.contains(&"KeepAlive") && !names.contains(&"save"));
        let save = r.nodes.iter().position(|n| n.name == "save").unwrap() as u32;
        assert!(r.edges.iter().any(|e| e.target == End::Row(save) && e.line == 2 && e.column == 19));
        let api = r.refs.iter().find(|r| r.name == "api").unwrap();
        assert_eq!(api.from, End::Row(save));
    }
}
