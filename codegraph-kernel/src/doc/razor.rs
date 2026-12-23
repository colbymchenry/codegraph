//! A Razor view or a Blazor component: `src/extraction/razor-extractor.ts`,
//! line for line.
//!
//! One node, the component (no file node, no edge), and references only: the
//! directives' types (`@model`, `@inherits`, `@inject`, `@typeof(…)`), a
//! `.razor` file's `<Pascal>` tags and their generic type arguments, what
//! each `@code` / `@functions` / `@{` block's C# references (read as a part
//! wrapped in a class), and what each `<script>` references that its blocks do
//! not declare (read as a JavaScript or TypeScript part after the Razor in it
//! is blanked, `razor_script.rs`). Of a part only the references are kept: its
//! nodes, edges and errors are dropped, so a part's error defers nothing.
//!
//! Every pattern is ported by hand on UTF-16 code units, as the JavaScript
//! engine matches it; each comment says how the backtracking resolves. The
//! reference's brace matcher scans to the end of the text for a brace that
//! never closes, once for each: it counts its steps against the document's
//! work budget (`razor_script::Scan`) and defers past it (`scan-budget`).

use std::collections::HashSet;

use super::parts::{read_part_with, PartErrors};
use super::razor_script::{blank_razor_comments, blank_razor_in_script, Scan};
use super::sfc::{self, ScriptHost, ScriptLanguage, Tag};
use super::text::{is_ascii_letter, is_boundary, is_space, is_word, starts_with_ascii, trim, Occurrences, Text};
use super::values::{End, Result as Values, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, ref_language_code, BoolFlags, FLAG_IS_EXPORTED, REF_LANG_FILE};
use crate::ids;

const DOUBLE_QUOTE: u16 = b'"' as u16;
const SINGLE_QUOTE: u16 = b'\'' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const NEWLINE: u16 = b'\n' as u16;
const OPEN_BRACE: u16 = b'{' as u16;
const CLOSE_BRACE: u16 = b'}' as u16;
const LESS: u16 = b'<' as u16;
const GREATER: u16 = b'>' as u16;
const EQUALS: u16 = b'=' as u16;
const CLOSE_PAREN: u16 = b')' as u16;

/// `BLAZOR_BUILTIN_COMPONENTS`: the framework's own components, never a reference.
const BLAZOR_BUILTIN_COMPONENTS: [&str; 36] = [
    "Router", "Found", "NotFound", "RouteView", "AuthorizeRouteView", "LayoutView", "CascadingValue",
    "CascadingAuthenticationState", "AuthorizeView", "Authorized", "NotAuthorized", "Authorizing", "EditForm",
    "DataAnnotationsValidator", "ValidationSummary", "ValidationMessage", "InputText", "InputNumber", "InputCheckbox",
    "InputSelect", "InputDate", "InputTextArea", "InputRadio", "InputRadioGroup", "InputFile", "PageTitle",
    "HeadContent", "HeadOutlet", "Virtualize", "DynamicComponent", "ErrorBoundary", "SectionContent",
    "SectionOutlet", "FocusOnNavigate", "NavLink", "Microsoft",
];

/// `[A-Za-z_]`.
fn is_name_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// `[A-Z]`.
fn is_upper(c: u16) -> bool {
    (0x41..=0x5A).contains(&c)
}

/// `[A-Za-z0-9_]`, `\w`.
fn is_tag_unit(c: u16) -> bool {
    is_word(c)
}

/// `lastSegment(s)`: after the last `.`.
fn last_segment(s: &[u16]) -> &[u16] {
    match s.iter().rposition(|&c| c == b'.' as u16) {
        Some(k) => &s[k + 1..],
        None => s,
    }
}

/// `/^[A-Z][A-Za-z0-9_]*$/.test(seg)`.
fn is_type_name(seg: &[u16]) -> bool {
    seg.first().is_some_and(|&c| is_upper(c)) && seg[1..].iter().all(|&c| is_word(c))
}

/// `typeNames(expr)`: `expr.split(/[<>,\s]+/)`, each piece trimmed and cut to
/// its last segment, kept when it is a capitalised name. The split's empty
/// pieces (at an end) fail the test, so splitting on each unit is the same.
fn type_names(expr: &[u16]) -> Vec<String> {
    let sep = |c: u16| c == LESS || c == GREATER || c == b',' as u16 || is_space(c);
    expr.split(|&c| sep(c))
        .map(|raw| last_segment(trim(raw)))
        .filter(|seg| is_type_name(seg))
        .map(String::from_utf16_lossy)
        .collect()
}

/// `\s*` from `i`: the first unit after JavaScript's spaces.
fn skip_spaces(u: &[u16], mut i: usize) -> usize {
    while i < u.len() && is_space(u[i]) {
        i += 1;
    }
    i
}

/// `[A-Za-z_][\w.]*` at `i`: where it ends, or `None`.
fn dotted_name_end(u: &[u16], i: usize) -> Option<usize> {
    if !u.get(i).is_some_and(|&c| is_name_start(c)) {
        return None;
    }
    let mut k = i + 1;
    while k < u.len() && (is_word(u[k]) || u[k] == b'.' as u16) {
        k += 1;
    }
    Some(k)
}

/// `(?:\s*<[^>]+>)?` after a name ending at `at`: where the group ends when
/// it takes part. `[^>]+` runs to the first `>`, so the group has one way to
/// match: spaces, `<`, at least one unit, the first `>` after it.
fn generic_suffix_end(u: &[u16], at: usize) -> Option<usize> {
    let lt = skip_spaces(u, at);
    if u.get(lt) != Some(&LESS) {
        return None;
    }
    let gt = lt + 1 + u[lt + 1..].iter().position(|&c| c == GREATER)?;
    (gt > lt + 1).then_some(gt + 1)
}

/// The capture of `^\s*@<keyword>\s+([A-Za-z_][\w.]*(?:\s*<[^>]+>)?)` on a
/// line, for `@model`/`@inherits` (`need_name: false`) and for `@inject`,
/// whose capture must be followed by `\s+[A-Za-z_]` (`need_name: true`).
///
/// The leading spaces and the spaces after the keyword are greedy and give
/// nothing back (`@` and a name's first letter are no space), and the name
/// gives nothing back either (a shorter name is followed by a name unit, which
/// neither the group nor `\s+` takes). So the capture is the name with the
/// generic group, or, when the group does not match or (for `@inject`) the
/// tail does not follow it, the name alone, which then must be followed by the
/// tail itself.
fn directive_capture(line: &[u16], keywords: &[&[u8]], need_name: bool) -> Option<(usize, usize)> {
    let at = skip_spaces(line, 0);
    if line.get(at) != Some(&(b'@' as u16)) {
        return None;
    }
    let keyword = keywords.iter().find(|k| starts_with_ascii(line, at + 1, k))?;
    let after = at + 1 + keyword.len();
    let start = skip_spaces(line, after);
    if start == after {
        return None;
    }
    let name_end = dotted_name_end(line, start)?;
    let tail = |end: usize| -> bool {
        let k = skip_spaces(line, end);
        k > end && line.get(k).is_some_and(|&c| is_name_start(c))
    };
    if let Some(end) = generic_suffix_end(line, name_end) {
        if !need_name || tail(end) {
            return Some((start, end));
        }
    }
    if !need_name || tail(name_end) {
        return Some((start, name_end));
    }
    None
}

/// The `@typeof(X)` of a line: `/@typeof\(\s*([A-Za-z_][\w.]*)\s*\)/g`, as
/// `(index, capture)`. Nothing backtracks (a shorter name is followed by a
/// name unit, which is neither `\s` nor `)`), and no match holds an `@` past
/// its first unit, so each `@typeof(` of the line is tried.
fn typeof_matches(line: &[u16]) -> Vec<(usize, (usize, usize))> {
    let mut out = Vec::new();
    let occ = Occurrences::of(line, b"@typeof(");
    let mut from = 0;
    while let Some(at) = occ.next(from) {
        from = at + 1;
        let start = skip_spaces(line, at + 8);
        let Some(end) = dotted_name_end(line, start) else { continue };
        let close = skip_spaces(line, end);
        if line.get(close) == Some(&CLOSE_PAREN) {
            out.push((at, (start, end)));
            from = close + 1;
        }
    }
    out
}

/// The generic type arguments of a tag's attributes:
/// `/\bT[A-Za-z]*\s*=\s*"([A-Za-z_][\w.]*)"/g` over `attrs` alone (its start is
/// a boundary before a `T`). Nothing backtracks: a shorter run of letters is
/// followed by a letter, which is neither `\s` nor `=`, and a shorter name by
/// a name unit, which is no `"`. A match is looked past.
fn type_arguments(attrs: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < attrs.len() {
        if attrs[i] != b'T' as u16 || !is_boundary(attrs, i) {
            i += 1;
            continue;
        }
        let mut k = i + 1;
        while k < attrs.len() && is_ascii_letter(attrs[k]) {
            k += 1;
        }
        k = skip_spaces(attrs, k);
        let matched = (|| {
            if attrs.get(k) != Some(&EQUALS) {
                return None;
            }
            let q = skip_spaces(attrs, k + 1);
            if attrs.get(q) != Some(&DOUBLE_QUOTE) {
                return None;
            }
            let end = dotted_name_end(attrs, q + 1)?;
            (attrs.get(end) == Some(&DOUBLE_QUOTE)).then_some((q + 1, end))
        })();
        match matched {
            Some((start, end)) => {
                out.push((start, end));
                i = end + 1;
            }
            None => i += 1,
        }
    }
    out
}

/// `matchBrace(src, openIdx)`: the `}` that closes the `{` at `open`,
/// stepping over `"…"` and `'…'` (a backslash escapes the next unit; a line
/// end does not close one; a verbatim string is not known), `//` and `/* */`
/// comments. `None` (-1) when it never closes, which scans to the end: every
/// step counts against the budget.
fn match_brace(s: &[u16], open: usize, scan: &mut Scan) -> Option<usize> {
    let n = s.len();
    let mut depth: i64 = 0;
    let mut i = open;
    while i < n {
        if !scan.step() {
            return None;
        }
        let ch = s[i];
        if ch == DOUBLE_QUOTE || ch == SINGLE_QUOTE {
            i += 1;
            while i < n && s[i] != ch {
                if !scan.step() {
                    return None;
                }
                if s[i] == BACKSLASH {
                    i += 1;
                }
                i += 1;
            }
        } else if ch == SLASH && s.get(i + 1) == Some(&SLASH) {
            while i < n && s[i] != NEWLINE {
                if !scan.step() {
                    return None;
                }
                i += 1;
            }
        } else if ch == SLASH && s.get(i + 1) == Some(&STAR) {
            i += 2;
            while i < n && !(s[i] == STAR && s.get(i + 1) == Some(&SLASH)) {
                if !scan.step() {
                    return None;
                }
                i += 1;
            }
            i += 1;
        } else if ch == OPEN_BRACE {
            depth += 1;
        } else if ch == CLOSE_BRACE {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// A code block: its body (`[from, to)`) and the newlines before it.
pub struct CodeBlock {
    pub content: (usize, usize),
    pub line_offset: usize,
}

/// `extractCodeBlocks()`: `/@(?:code|functions)\b\s*\{|@\{/g` over the whole
/// text, each match's `{` closed by [`match_brace`]; the search goes on from
/// the closing `}`, or after the match when none closes it. The spaces before
/// the `{` are greedy and give nothing back. `Err` is the budget's deferral.
pub fn code_blocks(text: &Text, scan: &mut Scan) -> Result<Vec<CodeBlock>, String> {
    let s = text.units();
    let ats = Occurrences::of(s, b"@");
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(at) = ats.next(from) {
        let opening = [&b"code"[..], &b"functions"[..]]
            .iter()
            .find(|k| starts_with_ascii(s, at + 1, k) && is_boundary(s, at + 1 + k.len()))
            .and_then(|k| {
                let brace = skip_spaces(s, at + 1 + k.len());
                (s.get(brace) == Some(&OPEN_BRACE)).then_some(brace)
            })
            .or_else(|| (s.get(at + 1) == Some(&OPEN_BRACE)).then_some(at + 1));
        let Some(open) = opening else {
            from = at + 1;
            continue;
        };
        match match_brace(s, open, scan) {
            Some(close) => {
                out.push(CodeBlock { content: (open + 1, close), line_offset: text.newlines_before(open + 1) });
                from = close;
            }
            None => {
                scan.check()?;
                from = open + 1;
            }
        }
    }
    scan.check()?;
    Ok(out)
}

/// A script block read: its references, its declared names, its language and line offset.
struct ScriptPart {
    refs: Vec<VRef>,
    language: u8,
    line_offset: u32,
}

/// Read a Razor view or a Blazor component as the reference does. `Err` is
/// the document's deferral (a part's, or a scan's) or a kernel failure.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let u = text.units();
    let references = edge_kind_index("references").expect("references");
    let mut out = Values::default();
    let mut scan = Scan::new(u.len());

    // The component (`createComponentNode`): no file node.
    let file_name = file_path.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    let component_name = strip_view_extension(file_name);
    let last_line = text.lines().last().map_or(0, |(a, b)| b - a);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, true);
    out.nodes.push(VNode {
        kind: node_kind_index("component").expect("component"),
        visibility: 0,
        flags: flags.0,
        start_line: 1,
        end_line: text.line_count() as u32,
        start_column: 0,
        end_column: last_line as u32,
        name: component_name.to_string(),
        qualified_name: format!("{file_path}::{component_name}"),
        id: ids::node_id(file_path, "component", component_name, 1),
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    });
    let component = || End::Row(0);
    let push = |out: &mut Values, name: String, line: usize, column: usize| {
        out.refs.push(VRef {
            from: component(),
            kind: references,
            line: line as u32,
            column: column as u32,
            name,
            candidates: None,
            file_path: true,
            language: REF_LANG_FILE,
        });
    };

    // `extractDirectives`, line by line.
    for (idx, (from, to)) in text.lines().enumerate() {
        let line = &u[from..to];
        if let Some((a, b)) = directive_capture(line, &[b"model", b"inherits"], false) {
            for t in type_names(&line[a..b]) {
                push(&mut out, t, idx + 1, 0);
            }
        }
        if let Some((a, b)) = directive_capture(line, &[b"inject"], true) {
            for t in type_names(&line[a..b]) {
                push(&mut out, t, idx + 1, 0);
            }
        }
        for (at, (a, b)) in typeof_matches(line) {
            let seg = last_segment(&line[a..b]);
            if seg.first().is_some_and(|&c| is_upper(c)) {
                push(&mut out, String::from_utf16_lossy(seg), idx + 1, at);
            }
        }
    }

    // `extractComponentTags`, for a path whose lowercase ends in `.razor`.
    if ends_with_ignore_ascii_case(file_path, ".razor") {
        for (idx, (from, to)) in text.lines().enumerate() {
            let line = &u[from..to];
            // `/<([A-Z][A-Za-z0-9_]*)\b([^>]*)>/g`: the name is greedy, so `\b`
            // holds after it; `[^>]*` runs to the first `>`. A tag with no `>`
            // after it fails, and so does every later one on the line.
            let mut i = 0;
            while i + 1 < line.len() {
                if line[i] != LESS || !is_upper(line[i + 1]) {
                    i += 1;
                    continue;
                }
                let mut name_end = i + 2;
                while name_end < line.len() && is_tag_unit(line[name_end]) {
                    name_end += 1;
                }
                let Some(gt) = line[name_end..].iter().position(|&c| c == GREATER).map(|k| name_end + k) else { break };
                let tag_at = i;
                i = gt + 1;
                let name = String::from_utf16_lossy(&line[tag_at + 1..name_end]);
                if BLAZOR_BUILTIN_COMPONENTS.contains(&name.as_str()) {
                    continue;
                }
                push(&mut out, name, idx + 1, tag_at + 1);
                for (a, b) in type_arguments(&line[name_end..gt]) {
                    let seg = last_segment(&line[name_end + a..name_end + b]);
                    if seg.first().is_some_and(|&c| is_upper(c)) {
                        push(&mut out, String::from_utf16_lossy(seg), idx + 1, 0);
                    }
                }
            }
        }
    }

    // `processCodeBlocks`: each block's C#, wrapped in a class, read as a part.
    for block in code_blocks(&text, &mut scan)? {
        let content = &u[block.content.0..block.content.1];
        if trim(content).is_empty() {
            continue;
        }
        let wrapped = format!("class __RazorCode__ {{\n{}\n}}", String::from_utf16_lossy(content));
        let part = read_part_with(file_path, &wrapped, "csharp", PartErrors::Drop)?;
        for r in part.result.refs {
            out.refs.push(VRef {
                from: component(),
                line: r.line + block.line_offset as u32 - 1,
                file_path: true,
                language: REF_LANG_FILE,
                ..r
            });
        }
    }

    // `processScriptBlocks`: each `<script>` of the text with its `@* *@`
    // comments blanked, read as a part after its Razor is blanked; what any
    // block declares is no block's reference.
    let commented = blank_razor_comments(u);
    let scanned = commented.as_deref().unwrap_or(u);
    let file_kind = node_kind_index("file").expect("file");
    let import_kind = node_kind_index("import").expect("import");
    let mut own: HashSet<String> = HashSet::new();
    let mut parts: Vec<ScriptPart> = Vec::new();
    for m in sfc::element_matches(scanned, &[Tag::Script]) {
        let Some((a, b)) = m.content else { continue };
        let attrs = m.attrs.map_or(&[][..], |(x, y)| &scanned[x..y]);
        let content = &scanned[a..b];
        if trim(content).is_empty() || !sfc::is_javascript_block(attrs) {
            continue;
        }
        let language = match sfc::script_language(attrs, ScriptHost::Other) {
            ScriptLanguage::TypeScript => "typescript",
            _ => "javascript",
        };
        let blanked = blank_razor_in_script(content, &mut scan);
        scan.check()?;
        let script = String::from_utf16_lossy(blanked.as_deref().unwrap_or(content));
        let part = read_part_with(file_path, &script, language, PartErrors::Drop)?;
        for node in &part.result.nodes {
            if node.kind != file_kind && node.kind != import_kind {
                own.insert(node.name.clone());
            }
        }
        parts.push(ScriptPart {
            refs: part.result.refs,
            language: ref_language_code(language).expect("a language id"),
            line_offset: text.newlines_before(a) as u32,
        });
    }
    for part in parts {
        for r in part.refs {
            if own.contains(r.name.split('.').next().unwrap_or("")) {
                continue;
            }
            out.refs.push(VRef { from: component(), line: r.line + part.line_offset, file_path: true, language: part.language, ..r });
        }
    }
    Ok(out)
}

/// `filePath.toLowerCase().endsWith(suffix)` for an ASCII suffix: no
/// character outside ASCII lowercases to a unit of `.razor` (the two that
/// lowercase into ASCII give `k` and `i` with a combining dot), so the path's
/// last units must be the suffix's, ASCII case aside.
fn ends_with_ignore_ascii_case(path: &str, suffix: &str) -> bool {
    let (p, s) = (path.as_bytes(), suffix.as_bytes());
    p.len() >= s.len() && p[p.len() - s.len()..].eq_ignore_ascii_case(s)
}

/// `fileName.replace(/\.(razor|cshtml)$/i, '')`: without the `u` flag `/i`
/// folds no character outside ASCII to one inside.
fn strip_view_extension(name: &str) -> &str {
    for ext in [".razor", ".cshtml"] {
        if ends_with_ignore_ascii_case(name, ext) {
            return &name[..name.len() - ext.len()];
        }
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn capture(line: &str, keywords: &[&[u8]], need_name: bool) -> Option<String> {
        let l = u(line);
        directive_capture(&l, keywords, need_name).map(|(a, b)| String::from_utf16(&l[a..b]).unwrap())
    }

    #[test]
    fn type_names_split_generics_and_namespaces() {
        assert_eq!(type_names(&u("Bar<Foo, Baz>")), ["Bar", "Foo", "Baz"]);
        assert_eq!(type_names(&u("App.ViewModels.RegisterModel")), ["RegisterModel"]);
        assert_eq!(type_names(&u("List<int>")), ["List"]);
        assert_eq!(type_names(&u("Dictionary<string,  Ns.Item>")), ["Dictionary", "Item"]);
        assert!(type_names(&u("a.b<c>")).is_empty());
    }

    #[test]
    fn directives_capture_as_the_patterns_do() {
        let model: &[&[u8]] = &[b"model", b"inherits"];
        assert_eq!(capture("@model Foo.Bar", model, false).as_deref(), Some("Foo.Bar"));
        assert_eq!(capture(" \t@inherits Base <T1, T2> rest", model, false).as_deref(), Some("Base <T1, T2>"));
        assert_eq!(capture("@inherits Base<", model, false).as_deref(), Some("Base"));
        assert_eq!(capture("@inherits Base<>", model, false).as_deref(), Some("Base"));
        assert_eq!(capture("@modelFoo", model, false), None);
        assert_eq!(capture("x @model Foo", model, false), None);
        assert_eq!(capture("@model 1Foo", model, false), None);
        let inject: &[&[u8]] = &[b"inject"];
        assert_eq!(capture("@inject IFoo<Bar> svc", inject, true).as_deref(), Some("IFoo<Bar>"));
        assert_eq!(capture("@inject IFoo svc", inject, true).as_deref(), Some("IFoo"));
        assert_eq!(capture("@inject IFoo", inject, true), None);
        assert_eq!(capture("@inject IFoo <x", inject, true), None);
        assert_eq!(capture("@inject IFoo<A> <b", inject, true), None);
        assert_eq!(capture("@inject IFoo<A>x", inject, true), None);
        // The group matches and the name follows nothing, so the name alone is tried.
        assert_eq!(capture("@inject IFoo <A>", inject, true), None);
        assert_eq!(capture("@inject IFoo\u{FEFF}svc", inject, true).as_deref(), Some("IFoo"));
    }

    #[test]
    fn typeof_matches_each_call_of_the_line() {
        let l = u("x @typeof( A.B ) @typeof(c) @typeof(D @typeof(E)");
        let got: Vec<(usize, String)> =
            typeof_matches(&l).into_iter().map(|(at, (a, b))| (at, String::from_utf16(&l[a..b]).unwrap())).collect();
        assert_eq!(got, [(2, "A.B".to_string()), (17, "c".to_string()), (38, "E".to_string())]);
    }

    #[test]
    fn type_arguments_need_a_boundary_before_the_t() {
        let a = u(r#" TItem="A.B" TValue = "C" xT="D" T="E" TKey="1" TX="F"#);
        let got: Vec<String> = type_arguments(&a).into_iter().map(|(x, y)| String::from_utf16(&a[x..y]).unwrap()).collect();
        assert_eq!(got, ["A.B", "C", "E"]);
        assert_eq!(type_arguments(&u(r#"T="Z""#)).len(), 1);
    }

    #[test]
    fn match_brace_steps_over_strings_and_comments() {
        let s = u("{ \"}\" '}' // }\n /* } */ { \"\\\"}\" } }");
        let mut scan = Scan::new(s.len());
        assert_eq!(match_brace(&s, 0, &mut scan), Some(s.len() - 1));
        let unclosed = u("{ \"never closed }");
        assert_eq!(match_brace(&unclosed, 0, &mut Scan::new(unclosed.len())), None);
        // A `/*` that never closes runs one past the end.
        let comment = u("{ /* }");
        assert_eq!(match_brace(&comment, 0, &mut Scan::new(comment.len())), None);
    }

    #[test]
    fn code_blocks_resume_after_their_closing_brace() {
        let t = Text::new("@code { a }\n@{ b }\n@functions{c}@codex {d}@{ @{ e } }\n@{ open");
        let mut scan = Scan::new(t.units().len());
        let got: Vec<(String, usize)> = code_blocks(&t, &mut scan)
            .unwrap()
            .into_iter()
            .map(|b| (t.string(b.content.0, b.content.1), b.line_offset))
            .collect();
        assert_eq!(
            got,
            [
                (" a ".to_string(), 0),
                (" b ".to_string(), 1),
                ("c".to_string(), 2),
                (" @{ e } ".to_string(), 2),
            ]
        );
    }

    #[test]
    fn code_blocks_defer_past_the_budget() {
        // Each unclosed `@{` rescans to the end: quadratic, so past the budget.
        let text = "@{ ".repeat(200_000);
        let t = Text::new(&text);
        let mut scan = Scan::new(t.units().len());
        let err = code_blocks(&t, &mut scan).err().expect("deferred");
        assert!(err.starts_with("defer: scan-budget:"), "{err}");
        // A few of them read.
        let t = Text::new(&"@{ ".repeat(200));
        assert!(code_blocks(&t, &mut Scan::new(t.units().len())).unwrap().is_empty());
    }

    #[test]
    fn view_names_and_the_razor_suffix() {
        assert_eq!(strip_view_extension("Index.RAZOR"), "Index");
        assert_eq!(strip_view_extension("Index.cshtml.razor"), "Index.cshtml");
        assert_eq!(strip_view_extension("Index.razorx"), "Index.razorx");
        assert_eq!(strip_view_extension(".cshtml"), "");
        assert!(ends_with_ignore_ascii_case("a/B.RaZoR", ".razor"));
        assert!(!ends_with_ignore_ascii_case("a/B.cshtml", ".razor"));
        assert!(!ends_with_ignore_ascii_case("zor", ".razor"));
    }

    #[test]
    fn a_component_reads_its_directives_tags_and_code() {
        let source = "@page \"/\"\n@model App.IndexModel\n@inject ILogger<Index> Logger\n<Grid TItem=\"Shop.Item\" />\n<Router><Found>x</Found></Router>\n@code {\n    private Foo foo = new Foo();\n}\n";
        let out = extract("Pages/Index.razor", source).unwrap();
        assert_eq!(out.nodes.len(), 1);
        let node = &out.nodes[0];
        assert_eq!((node.name.as_str(), node.qualified_name.as_str()), ("Index", "Pages/Index.razor::Index"));
        assert_eq!((node.end_line, node.end_column), (9, 0));
        assert!(out.edges.is_empty() && out.errors.is_empty());
        let refs: Vec<(String, u32, u32)> = out.refs.iter().map(|r| (r.name.clone(), r.line, r.column)).collect();
        assert_eq!(
            &refs[..6],
            [
                ("IndexModel".to_string(), 2, 0),
                ("ILogger".to_string(), 3, 0),
                ("Index".to_string(), 3, 0),
                // The directives' lines are read for tags too: `<Index>` is one.
                ("Index".to_string(), 3, 16),
                ("Grid".to_string(), 4, 1),
                ("Item".to_string(), 4, 0),
            ]
        );
        assert!(refs[6..].iter().any(|(name, line, _)| name == "Foo" && *line == 7), "{refs:?}");
        assert!(out.refs.iter().all(|r| r.from == End::Row(0) && r.file_path && r.language == REF_LANG_FILE));
        // A `.cshtml` view reads no tag.
        let view = extract("Views/Index.cshtml", source).unwrap();
        assert!(view.refs.iter().all(|r| r.name != "Grid"));
    }

    #[test]
    fn a_script_keeps_what_its_blocks_do_not_declare() {
        let source = "<p>@Model.Name</p>\n<script>\n  function save() { api.post(); }\n  save(); helper(@Model.Id);\n</script>\n<script type=\"text/html\"><b>x()</b></script>\n<script lang=\"ts\">\n  other();\n</script>\n";
        let out = extract("Views/Edit.cshtml", source).unwrap();
        let refs: Vec<(String, u32, u8)> = out.refs.iter().map(|r| (r.name.clone(), r.line, r.language)).collect();
        assert!(refs.iter().all(|(name, _, _)| name != "save"), "{refs:?}");
        let js = ref_language_code("javascript").unwrap();
        let ts = ref_language_code("typescript").unwrap();
        assert!(refs.contains(&("helper".to_string(), 4, js)), "{refs:?}");
        assert!(refs.contains(&("other".to_string(), 8, ts)), "{refs:?}");
        assert!(refs.iter().all(|(name, _, _)| name != "x"), "{refs:?}");
    }
}
