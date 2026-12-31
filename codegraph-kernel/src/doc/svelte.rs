//! A Svelte component: `src/extraction/svelte-extractor.ts`, line for line.
//!
//! The file node and the component, the `<script>` elements the markup
//! scanner finds (each read as a part and folded into the component), the
//! calls in the template's `{…}` expressions, the `<Pascal>` tags, and the
//! rune filter over every reference.

use super::fold::{fold_script_result, Fold};
use super::parts::read_part;
use super::sfc::{self, Host, ScriptHost, ScriptLanguage, Tag};
use super::text::{is_boundary, is_space, starts_with_ascii, Occurrences, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, BoolFlags, FLAG_IS_EXPORTED, NONE, REF_LANG_FILE};
use crate::ids;

/// Svelte 5 rune names: compiler builtins, not real functions.
const SVELTE_RUNES: [&str; 8] = ["$props", "$state", "$derived", "$effect", "$bindable", "$inspect", "$host", "$snippet"];

fn is_rune(name: &str) -> bool {
    SVELTE_RUNES.contains(&name)
}

/// A script block: its body, the lines before it, and how it runs.
struct ScriptBlock {
    content: (usize, usize),
    start_line: usize,
    is_module: bool,
    is_type_script: bool,
}

/// `/context\s*=\s*["']module["']|(?:^|\s)module(?=[\s=]|$)/.test(attrs)`.
fn is_module_script(u: &[u16]) -> bool {
    let n = u.len();
    let quote = |c: u16| c == b'"' as u16 || c == b'\'' as u16;
    let contexts = Occurrences::of(u, b"context");
    let mut from = 0;
    while let Some(at) = contexts.next(from) {
        from = at + 1;
        let mut j = at + 7;
        while j < n && is_space(u[j]) {
            j += 1;
        }
        if u.get(j) != Some(&(b'=' as u16)) {
            continue;
        }
        j += 1;
        while j < n && is_space(u[j]) {
            j += 1;
        }
        if u.get(j).is_some_and(|&c| quote(c)) && starts_with_ascii(u, j + 1, b"module") && u.get(j + 7).is_some_and(|&c| quote(c)) {
            return true;
        }
    }
    let modules = Occurrences::of(u, b"module");
    let mut from = 0;
    while let Some(at) = modules.next(from) {
        from = at + 1;
        let before = at == 0 || is_space(u[at - 1]);
        let after = match u.get(at + 6) {
            None => true,
            Some(&c) => is_space(c) || c == b'=' as u16,
        };
        if before && after {
            return true;
        }
    }
    false
}

/// `[\w$.]`: what a callee is made of.
fn is_callee_unit(c: u16) -> bool {
    super::text::is_word(c) || c == b'$' as u16 || c == b'.' as u16
}

/// `[a-zA-Z_$]`: what a callee starts with.
fn is_callee_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// `[a-zA-Z0-9_$]`: what a component's tag name is made of.
fn is_tag_unit(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// The calls of one template expression: `/\b([a-zA-Z_$][\w$.]*)\s*\(/g`
/// over `expr`, as `(index, callee)`.
///
/// From a start, `[\w$.]*` takes the whole run of such units and gives back
/// nothing (a unit of the run is neither `\s` nor `(`), so every start in one
/// run reaches the same end and the same verdict on `\s*\(` after it: each run
/// is read once. The first start in the run that has `\b` before it and is a
/// letter, `_` or `$` is the match (a `$` after a space has no `\b`: `$state(`
/// reads as `state`, as the reference reads it).
pub(super) fn template_calls(expr: &[u16]) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let len = expr.len();
    let mut k = 0;
    while k < len {
        if !is_callee_unit(expr[k]) {
            k += 1;
            continue;
        }
        let mut r = k;
        while r < len && is_callee_unit(expr[r]) {
            r += 1;
        }
        let mut w = r;
        while w < len && is_space(expr[w]) {
            w += 1;
        }
        if w < len && expr[w] == b'(' as u16 {
            if let Some(s) = (k..r).find(|&s| is_callee_start(expr[s]) && is_boundary(expr, s)) {
                out.push((s, String::from_utf16_lossy(&expr[s..r])));
                k = w + 1;
                continue;
            }
        }
        k = r;
    }
    out
}

/// Read a Svelte component as the reference does. `Err` is the document's
/// deferral (a part's, or the markup scan's) or a kernel failure.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let u = text.units();
    let mut out = Values::default();
    let contains = edge_kind_index("contains").expect("contains");
    let calls = edge_kind_index("calls").expect("calls");
    let references = edge_kind_index("references").expect("references");

    // The file, holding the component the .svelte file is (`sfcFileNode`).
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

    // The component (`createComponentNode`).
    let file_name = file_path.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    let component_name = file_name.strip_suffix(".svelte").unwrap_or(file_name);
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

    // The script blocks (`extractScriptBlocks`).
    let elements = sfc::markup_elements(&text, Host::Svelte)?;
    let mut blocks = Vec::new();
    for element in &elements {
        let Some(content) = element.content else { continue };
        let attrs = &u[element.attrs.0..element.attrs.1];
        if element.tag != Tag::Script || !sfc::is_javascript_block(attrs) {
            continue;
        }
        blocks.push(ScriptBlock {
            content,
            start_line: text.newlines_before(content.0),
            is_module: is_module_script(attrs),
            is_type_script: sfc::script_language(attrs, ScriptHost::Other) == ScriptLanguage::TypeScript,
        });
    }

    // Each block read as a part and folded (`processScriptBlock`). The
    // reference's "parser not available" warning needs a grammar that did not
    // load: the TypeScript side routes a document only when both have.
    for block in &blocks {
        let language = if block.is_type_script { "typescript" } else { "javascript" };
        let part = read_part(file_path, &text.string(block.content.0, block.content.1), language)?;
        let fold = Fold { file_path, component_row, line_offset: block.start_line as u32, per_instance: !block.is_module };
        fold_script_result(part.result, &fold, &mut out);
    }

    // The lines `<script>` and `<style>` bodies cover, which the template scans skip.
    let ranges = sfc::element_line_ranges(&text, &elements);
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

    // Calls in template expressions (`extractTemplateCalls`):
    // `/\{([^}#/:@][^}]*)\}/g` over each line, `[^}]*` running to the line's
    // first `}` after the brace (a line with none ends the line's matches).
    let open = b'{' as u16;
    let close = b'}' as u16;
    for (idx, (from, to)) in text.lines().enumerate() {
        if covered[idx] {
            continue;
        }
        let line = &u[from..to];
        let mut i = 0;
        while i < line.len() {
            if line[i] != open {
                i += 1;
                continue;
            }
            match line.get(i + 1) {
                Some(&c) if !matches!(c, 0x7D | 0x23 | 0x2F | 0x3A | 0x40) => {}
                _ => {
                    i += 1;
                    continue;
                }
            }
            let Some(end) = (i + 2..line.len()).find(|&k| line[k] == close) else { break };
            for (k, callee) in template_calls(&line[i + 1..end]) {
                if is_rune(&callee) || matches!(callee.as_str(), "if" | "else" | "each" | "await") {
                    continue;
                }
                out.refs.push(VRef {
                    from: End::Row(component_row),
                    kind: calls,
                    line: idx as u32 + 1,
                    column: (i + k) as u32,
                    name: callee,
                    candidates: None,
                    file_path: true,
                    language: REF_LANG_FILE,
                });
            }
            i = end + 1;
        }
    }

    // Component usages (`extractTemplateComponents`): `/<([A-Z][a-zA-Z0-9_$]*)\b/g`,
    // whose name gives back its trailing `$`s to find the `\b`.
    let less = b'<' as u16;
    for (idx, (from, to)) in text.lines().enumerate() {
        if covered[idx] {
            continue;
        }
        let line = &u[from..to];
        let mut i = 0;
        while i < line.len() {
            if line[i] != less || !line.get(i + 1).is_some_and(|&c| (0x41..=0x5A).contains(&c)) {
                i += 1;
                continue;
            }
            let mut r = i + 2;
            while r < line.len() && is_tag_unit(line[r]) {
                r += 1;
            }
            while line[r - 1] == b'$' as u16 {
                r -= 1;
            }
            out.refs.push(VRef {
                from: End::Row(component_row),
                kind: references,
                line: idx as u32 + 1,
                column: (i + 1) as u32,
                name: String::from_utf16_lossy(&line[i + 1..r]),
                candidates: None,
                file_path: true,
                language: REF_LANG_FILE,
            });
            i = r;
        }
    }

    // Rune calls are no references.
    out.refs.retain(|r| !is_rune(&r.name));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn calls_in_an_expression_are_the_references() {
        let got = template_calls(&u("cn(a.b( x), $state(1), 1$s(), x .y(), f (z), 9a(), _g()"));
        let names: Vec<(usize, &str)> = got.iter().map(|(k, s)| (*k, s.as_str())).collect();
        assert_eq!(names, vec![(0, "cn"), (3, "a.b"), (13, "state"), (24, "$s"), (33, "y"), (38, "f"), (51, "_g")]);
    }

    #[test]
    fn module_scripts() {
        for (attrs, want) in [
            (" context=\"module\"", true),
            (" context = 'module\"", true),
            (" module", true),
            ("module", true),
            (" module=\"\"", true),
            (" modules", false),
            (" data-module", false),
            (" lang=\"ts\"", false),
        ] {
            assert_eq!(is_module_script(&u(attrs)), want, "{attrs:?}");
        }
    }
}
