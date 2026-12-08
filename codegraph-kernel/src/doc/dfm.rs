//! A Delphi form (`.dfm`, `.fmx`): `src/extraction/dfm-extractor.ts`, line
//! for line. A form is kind `dfm` in a `pascal` file: the TypeScript side
//! decides the kind by the path (`documentKindOf`), and a form never reaches
//! the Pascal walker.
//!
//! The reference splits the text on `\n` (a CRLF line keeps its `\r`, which
//! every `\s` below takes and every `line.length` counts) and reads each line
//! with five patterns, in this order: the skip of a multi-line property, its
//! two starts, a component's opening line, an event binding, and `end`. Every
//! pattern is matched here by hand on the line's UTF-16 code units, with
//! JavaScript's `\s` (`text::is_space`, U+FEFF in, U+0085 out) and its ASCII
//! `\w`; each says how the JavaScript engine's backtracking resolves. Every
//! test reads its line once from a start or once from its end, so the form is
//! read in time linear in its size, as the reference reads it.

use super::text::{is_space, is_word, starts_with_ascii, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, NONE, REF_LANG_NONE};
use crate::ids;

/// The first offset at or after `from` that is not JavaScript's `\s`.
fn skip_spaces(line: &[u16], from: usize) -> usize {
    let mut i = from;
    while i < line.len() && is_space(line[i]) {
        i += 1;
    }
    i
}

/// The end of the run of `\w` (ASCII) that starts at `from`.
fn word_end(line: &[u16], from: usize) -> usize {
    let mut i = from;
    while i < line.len() && is_word(line[i]) {
        i += 1;
    }
    i
}

fn ascii(units: &[u16]) -> String {
    // A run of `\w` is ASCII.
    units.iter().map(|&u| u as u8 as char).collect()
}

/// `/^\s*(object|inherited|inline)\s+(\w+)\s*:\s*(\w+)/` (no `$`: the rest of
/// the line is not read), the ranges of the name and the type.
///
/// Nothing backtracks to another reading: the leading `\s*` must give way to a
/// keyword's letter, so it takes every space; at most one keyword matches at
/// a place (they part by their first three letters); `\s+` must give way to a
/// `\w`, so it takes every space; the name gives a unit back only to a `\s` or
/// a `:`, which a `\w` is not, so it is the whole run; and the type, with
/// nothing after it, is the whole run too.
fn object_line(line: &[u16]) -> Option<((usize, usize), (usize, usize))> {
    let i = skip_spaces(line, 0);
    let keyword = [&b"object"[..], b"inherited", b"inline"].into_iter().find(|k| starts_with_ascii(line, i, k))?;
    let after = i + keyword.len();
    let name = skip_spaces(line, after);
    if name == after {
        return None;
    }
    let name_end = word_end(line, name);
    if name_end == name {
        return None;
    }
    let colon = skip_spaces(line, name_end);
    if line.get(colon) != Some(&u16::from(b':')) {
        return None;
    }
    let ty = skip_spaces(line, colon + 1);
    let ty_end = word_end(line, ty);
    if ty_end == ty {
        return None;
    }
    Some(((name, name_end), (ty, ty_end)))
}

/// `/^\s*(On\w+)\s*=\s*(\w+)\s*$/` (`$` is the line's end: no `m` flag, and
/// the line holds no `\n`), the range of the method's name.
///
/// The event's `\w+` gives a unit back only to a `\s` or a `=`, the method's
/// only to a `\s` or the end, and neither is a `\w`: each is its whole run.
fn event_line(line: &[u16]) -> Option<(usize, usize)> {
    let i = skip_spaces(line, 0);
    if !starts_with_ascii(line, i, b"On") {
        return None;
    }
    let event_end = word_end(line, i + 2);
    if event_end == i + 2 {
        return None;
    }
    let equals = skip_spaces(line, event_end);
    if line.get(equals) != Some(&u16::from(b'=')) {
        return None;
    }
    let method = skip_spaces(line, equals + 1);
    let method_end = word_end(line, method);
    if method_end == method || skip_spaces(line, method_end) != line.len() {
        return None;
    }
    Some((method, method_end))
}

/// `/^\s*end\s*$/`.
fn end_line(line: &[u16]) -> bool {
    let i = skip_spaces(line, 0);
    starts_with_ascii(line, i, b"end") && skip_spaces(line, i + 3) == line.len()
}

/// The last unit of the line that is not `\s`: `line.trimEnd()`'s last.
fn last_unspaced(line: &[u16]) -> Option<usize> {
    line.iter().rposition(|&u| !is_space(u))
}

/// `line.trimEnd().endsWith(close)` (JavaScript's `trimEnd` strips what `\s`
/// matches).
fn ends_with(line: &[u16], close: u8) -> bool {
    last_unspaced(line).is_some_and(|k| line[k] == u16::from(close))
}

/// `/=\s*\(\s*$/` (`open` `(`) and `/=\s*<\s*$/` (`open` `<`): `open` is the
/// line's last unit that is not `\s` (`\s*$` after it takes only spaces), and
/// the last unit before it that is not `\s` is `=` (`\s*` between them takes
/// only spaces). Wherever the engine starts, it matches exactly there.
fn opens_multi_line(line: &[u16], open: u8) -> bool {
    let Some(k) = last_unspaced(line) else { return false };
    line[k] == u16::from(open) && last_unspaced(&line[..k]).is_some_and(|e| line[e] == u16::from(b'='))
}

/// Read a Delphi form as the reference does. It never defers: every step is
/// a pass over a line, and nothing the reference does can throw.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let text = Text::new(source);
    let u = text.units();
    let mut out = Values::default();
    let component = node_kind_index("component").expect("component");
    let contains = edge_kind_index("contains").expect("contains");
    let references = edge_kind_index("references").expect("references");

    // The file node (`createFileNode`): its name is the last piece of
    // `filePath.split('/')`, or the path when that piece is empty; no
    // `isExported`.
    let last = file_path.rsplit('/').next().unwrap_or("");
    let last_line = text.lines().last().map_or(0, |(a, b)| b - a);
    out.nodes.push(VNode {
        kind: node_kind_index("file").expect("file"),
        visibility: 0,
        flags: 0,
        start_line: 1,
        end_line: text.line_count() as u32,
        start_column: 0,
        end_column: last_line as u32,
        name: if last.is_empty() { file_path.to_string() } else { last.to_string() },
        qualified_name: file_path.to_string(),
        id: ids::node_id(file_path, "file", file_path, 1),
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    });

    // The components and the event bindings (`parseComponents`). The stack
    // holds rows; the file's is never taken off it.
    let mut stack: Vec<u32> = vec![0];
    let mut multi_line: Option<u8> = None;
    for (idx, (from, to)) in text.lines().enumerate() {
        let line = &u[from..to];
        let line_num = idx as u32 + 1;
        let top = *stack.last().expect("the file stays on the stack");

        // Skip multi-line properties.
        if let Some(close) = multi_line {
            if ends_with(line, close) {
                multi_line = None;
            }
            continue;
        }
        if opens_multi_line(line, b'(') {
            multi_line = Some(b')');
            continue;
        }
        if opens_multi_line(line, b'<') {
            multi_line = Some(b'>');
            continue;
        }

        // A component's declaration.
        if let Some(((n0, n1), (t0, t1))) = object_line(line) {
            let name = ascii(&line[n0..n1]);
            let row = out.nodes.len() as u32;
            out.nodes.push(VNode {
                kind: component,
                visibility: 0,
                flags: 0,
                start_line: line_num,
                end_line: line_num,
                start_column: 0,
                end_column: line.len() as u32,
                id: ids::node_id(file_path, "component", &name, line_num),
                qualified_name: format!("{file_path}#{name}"),
                name,
                docstring: None,
                signature: Some(ascii(&line[t0..t1])),
                decorators: None,
                type_parameters: None,
                return_type: None,
                extra_json: None,
            });
            out.edges.push(VEdge {
                source: End::Row(top),
                target: End::Row(row),
                kind: contains,
                provenance: 0,
                line: NONE,
                column: NONE,
                metadata_json: None,
            });
            stack.push(row);
            continue;
        }

        // An event handler: no file path, no language.
        if let Some((m0, m1)) = event_line(line) {
            out.refs.push(VRef {
                from: End::Row(top),
                kind: references,
                line: line_num,
                column: 0,
                name: ascii(&line[m0..m1]),
                candidates: None,
                file_path: false,
                language: REF_LANG_NONE,
            });
            continue;
        }

        // A block's end closes the innermost component, never the file.
        if end_line(line) && stack.len() > 1 {
            let row = stack.pop().expect("a component") as usize;
            out.nodes[row].end_line = line_num;
            out.nodes[row].end_column = line.len() as u32;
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

    fn object(s: &str) -> Option<(String, String)> {
        let line = u(s);
        object_line(&line).map(|((a, b), (c, d))| (ascii(&line[a..b]), ascii(&line[c..d])))
    }

    fn event(s: &str) -> Option<String> {
        let line = u(s);
        event_line(&line).map(|(a, b)| ascii(&line[a..b]))
    }

    /// The component pattern, on the shapes a regex engine could read another way.
    #[test]
    fn object_lines() {
        let some = |n: &str, t: &str| Some((n.to_string(), t.to_string()));
        assert_eq!(object("object Form1: TForm1"), some("Form1", "TForm1"));
        assert_eq!(object("  inherited F : T [0]"), some("F", "T"));
        assert_eq!(object("\tinline Frame1:TFrame1\r"), some("Frame1", "TFrame1"));
        assert_eq!(object("\u{FEFF}object A: B"), some("A", "B"));
        assert_eq!(object("object\u{3000}A\u{2028}:\u{A0}B.C"), some("A", "B"));
        assert_eq!(object("object A: B\u{E9}x"), some("A", "B"));
        assert_eq!(object("object a1_: _9 trailing words"), some("a1_", "_9"));
        for s in [
            "\u{85}object A: B",
            "Object A: B",
            "objectA: B",
            "object A B",
            "object A:",
            "object A: \u{E9}",
            "object : B",
            "object\rA:B",
            "inheritedA: B",
            "inlin A: B",
            "object A.B: C",
            "x object A: B",
            "",
            "object",
        ] {
            let want = if s == "object\rA:B" { some("A", "B") } else { None };
            assert_eq!(object(s), want, "{s:?}");
        }
    }

    #[test]
    fn event_lines() {
        assert_eq!(event("OnClick = Button1Click"), Some("Button1Click".to_string()));
        assert_eq!(event("    OnClick=Go\r"), Some("Go".to_string()));
        assert_eq!(event("OnX = Y \u{FEFF}\u{2028}"), Some("Y".to_string()));
        assert_eq!(event("\u{3000}On_ = _"), Some("_".to_string()));
        for s in [
            "On = Go",
            "On= Go",
            "Onclick = Go x",
            "OnClick = Go.Here",
            "OnClick = 'Go'",
            "OnClick = Go\u{85}",
            "OnClick := Go",
            "onClick = Go",
            "OnClick = ",
            "OnClick",
            "x OnClick = Go",
            "",
        ] {
            assert_eq!(event(s), None, "{s:?}");
        }
    }

    #[test]
    fn end_lines() {
        for s in ["end", "  end  ", "end\r", "\u{FEFF}end\u{2028}", "\tend\t"] {
            assert!(end_line(&u(s)), "{s:?}");
        }
        for s in ["end>", "end;", "ends", "End", " en d", "", "end\u{85}", "x end"] {
            assert!(!end_line(&u(s)), "{s:?}");
        }
    }

    #[test]
    fn multi_line_starts_and_ends() {
        for (s, open, want) in [
            ("Strings = (", b'(', true),
            ("Strings=(\r", b'(', true),
            ("Strings = (  \t", b'(', true),
            ("a = = (", b'(', true),
            ("= (", b'(', true),
            ("=(", b'(', true),
            ("Strings = ( 'a'", b'(', false),
            ("Strings ( ", b'(', false),
            ("Strings = ((", b'(', false),
            ("(", b'(', false),
            ("", b'(', false),
            ("Strings = (\u{85}", b'(', false),
            ("Strings = (\u{FEFF}", b'(', true),
            ("Items = <", b'<', true),
            ("Items =<\r", b'<', true),
            ("Items = < item", b'<', false),
            ("Items = (", b'<', false),
            ("x = '='\t(", b'(', false),
        ] {
            assert_eq!(opens_multi_line(&u(s), open), want, "{s:?} {}", open as char);
        }
        assert!(ends_with(&u("  'b')"), b')'));
        assert!(ends_with(&u("end>\r"), b'>'));
        assert!(ends_with(&u(")\u{2028} "), b')'));
        assert!(!ends_with(&u(")\u{85}"), b')'));
        assert!(!ends_with(&u("   "), b')'));
        assert!(!ends_with(&u(""), b'>'));
    }

    /// A whole form: rows, ends and the stack, with CRLF line ends.
    #[test]
    fn a_form_reads_as_the_reference_reads_it() {
        let src = "object F: TF\r\n  OnCreate = Go\r\n  Lines.Strings = (\r\n    'object X: TX'\r\n    'end')\r\n  object B: TB\r\n    Items = <\r\n      item\r\n      end>\r\n  end\r\nend\r\nend\r\n";
        let r = extract("a/b/F.dfm", src).unwrap();
        let names: Vec<&str> = r.nodes.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["F.dfm", "F", "B"]);
        assert_eq!(r.nodes[0].id, ids::node_id("a/b/F.dfm", "file", "a/b/F.dfm", 1));
        assert_eq!((r.nodes[0].end_line, r.nodes[0].end_column), (13, 0));
        // F closes on line 11, B on 10, each at its line's length with the `\r`.
        assert_eq!((r.nodes[1].start_line, r.nodes[1].end_line, r.nodes[1].end_column), (1, 11, 4));
        assert_eq!((r.nodes[2].start_line, r.nodes[2].end_line, r.nodes[2].end_column), (6, 10, 6));
        assert_eq!(r.nodes[1].end_column, 4);
        assert_eq!(r.nodes[2].signature.as_deref(), Some("TB"));
        assert_eq!(r.nodes[1].qualified_name, "a/b/F.dfm#F");
        assert_eq!(r.edges.iter().map(|e| (e.source.clone(), e.target.clone())).collect::<Vec<_>>(), [(End::Row(0), End::Row(1)), (End::Row(1), End::Row(2))]);
        assert_eq!(r.refs.len(), 1);
        assert_eq!((r.refs[0].from.clone(), r.refs[0].name.as_str(), r.refs[0].line), (End::Row(1), "Go", 2));
        assert!(r.errors.is_empty());
    }

    #[test]
    fn the_file_node_is_named_by_slashes_only() {
        for (path, name) in [("a/b.dfm", "b.dfm"), ("a\\b.dfm", "a\\b.dfm"), ("dir/", "dir/"), ("", ""), ("x", "x"), ("/", "/")] {
            assert_eq!(extract(path, "").unwrap().nodes[0].name, name, "{path:?}");
        }
        // The last line's length is in UTF-16 units.
        let r = extract("f.fmx", "x\n\u{1F600}y").unwrap();
        assert_eq!((r.nodes[0].end_line, r.nodes[0].end_column), (2, 3));
    }
}
