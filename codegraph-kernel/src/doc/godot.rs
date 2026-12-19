//! A Godot text resource (`.tscn` scene, `.tres` resource, `project.godot`):
//! `src/extraction/godot-resource-extractor.ts`, line for line.
//!
//! The text is read as the reference reads it: line ends normalized (`\r\n`
//! and a lone `\r` become `\n`), then one pass over the lines. A line inside
//! a multi-line `"` string is a value, never a section. A section header
//! (`[node name="a" parent="."]`) opens a node, an external resource, a
//! sub-resource, the resource, the resource header or a connection; a
//! `script = ExtResource(…)` line sets what runs on the section's owner. A
//! last pass over the whole text references every quoted `res://` path.
//!
//! Each pattern is ported by hand, with a comment saying how the JavaScript
//! engine resolves it; `\s` and `trim()` are JavaScript's whitespace, `\w`
//! is ASCII. Columns are UTF-16 code units of the normalized line, as the
//! reference's `indexOf` counts them. The reference finds a reference's line
//! by counting the newlines before its offset and the line's start by summing
//! the lines before it, for every path (the square of the text); the port
//! keeps the line starts once.
//!
//! A column the reference would store as `-1` (`indexOf` finding nothing:
//! a connection whose line holds no `to=` while the scene has a node for its
//! `to`) cannot be written in a row, whose absent column is that same value:
//! such a document defers (`negative-column`) and the TypeScript extractor
//! reads it. No reference column can be `-1` (each names text of its line),
//! but the same check stands behind them.

use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, NONE, REF_LANG_FILE};
use crate::ids;
use crate::textutil::{is_js_space, js_trim, utf16_len};
use std::collections::{HashMap, HashSet};

/// The deferral of a row whose column would be `-1`.
pub const NEGATIVE_COLUMN_DEFER: &str = "defer: negative-column: a row's column would be -1 (indexOf found nothing)";

/// The heuristic provenance (`buffers::PROVENANCES` index).
const HEURISTIC: u8 = 3;

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `source.replace(/\r\n?/g, '\n')`.
fn normalize_line_ends(source: &str) -> String {
    if !source.contains('\r') {
        return source.to_string();
    }
    let mut out = String::with_capacity(source.len());
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

/// `stringOpenAfter`: whether a `"` string is still open after `line`. A
/// backslash steps over the character after it.
fn string_open_after(line: &str, mut open: bool) -> bool {
    if !open && line.starts_with(';') {
        return false; // a project.godot comment
    }
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            chars.next();
        } else if c == '"' {
            open = !open;
        }
    }
    open
}

/// `SECTION_HEADER = /^\[([A-Za-z_]\w*)((?:\s+\w+=.*)?)\]\s*$/`: the type and
/// the attribute text. The optional group is tried first: a run of spaces, a
/// run of word characters and `=` (each run maximal, as nothing else can
/// follow it), then `.*` backs off from the end of the line to the last `]`
/// that only spaces follow; `.*` crosses no line terminator. Without the
/// group, `]` and spaces must follow the type.
fn section_header(line: &str) -> Option<(&str, &str)> {
    let rest = line.strip_prefix('[')?;
    let first = rest.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let type_end = rest.find(|c: char| !is_word(c)).unwrap_or(rest.len());
    let (kind, after) = rest.split_at(type_end);
    let closes = |s: &str| s.strip_prefix(']').is_some_and(|t| t.chars().all(is_js_space));
    if let Some(attrs_len) = attribute_group(after) {
        return Some((kind, &after[..attrs_len]));
    }
    closes(after).then_some((kind, ""))
}

/// The optional group of `section_header` matched at the start of `s`: its
/// length in bytes, or None when it cannot match there.
fn attribute_group(s: &str) -> Option<usize> {
    let ws = s.find(|c: char| !is_js_space(c)).unwrap_or(s.len());
    if ws == 0 {
        return None;
    }
    let word = s[ws..].find(|c: char| !is_word(c)).map_or(s.len(), |i| ws + i);
    if word == ws || !s[word..].starts_with('=') {
        return None;
    }
    let tail_at = word + 1;
    let tail = &s[tail_at..];
    // `.*` stops at the first line terminator; `]` then must end the line but for spaces.
    let reach = tail.find(is_line_terminator).unwrap_or(tail.len());
    let mut best = None;
    for (i, c) in tail.char_indices() {
        if i >= reach {
            break;
        }
        if c == ']' && tail[i + 1..].chars().all(is_js_space) {
            best = Some(i);
        }
    }
    best.map(|i| tail_at + i)
}

/// `parseAttributes`: every `name=value` the global pattern
/// `/([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|(ExtResource\([^)]*\))|([^\s]+))/g`
/// finds, a later one of a name winning. A match is tried at each position in
/// turn: a name (its word run maximal, so `=` must follow it whole), then the
/// first alternative that matches: a closed `"…"` or `'…'` (the value inside),
/// a closed `ExtResource(…)` (the whole call), or a run of non-spaces (an
/// unclosed quote included). With none, the next position is tried, which may
/// be inside the name.
fn parse_attributes(text: &str) -> HashMap<&str, &str> {
    let mut attrs = HashMap::new();
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match attribute_at(text, i) {
            Some((name, value, end)) => {
                attrs.insert(name, value);
                i = end;
            }
            None => {
                i += text[i..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }
    attrs
}

/// One match of `parse_attributes`' pattern at byte `i`: name, value, end.
fn attribute_at(text: &str, i: usize) -> Option<(&str, &str, usize)> {
    let s = &text[i..];
    let first = s.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let name_len = s.find(|c: char| !is_word(c)).unwrap_or(s.len());
    if !s[name_len..].starts_with('=') {
        return None;
    }
    let name = &s[..name_len];
    let v_at = name_len + 1;
    let v = &s[v_at..];
    for q in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(q) {
            if let Some(close) = inner.find(q) {
                return Some((name, &inner[..close], i + v_at + 1 + close + 1));
            }
        }
    }
    if v.starts_with("ExtResource(") {
        if let Some(close) = v.find(')') {
            return Some((name, &v[..close + 1], i + v_at + close + 1));
        }
    }
    let run = v.find(is_js_space).unwrap_or(v.len());
    if run == 0 {
        return None;
    }
    Some((name, &v[..run], i + v_at + run))
}

/// `extResourceId`: the id in `ExtResource("1_abc")`, or Godot 3's
/// `ExtResource( 1 )`, on the trimmed value. `/^ExtResource\(\s*"?([^")\s]+)"?\s*\)/`
/// has one way to match: spaces, an optional quote, the id (a maximal run of
/// anything but a quote, `)` or a space), an optional quote, spaces, `)`.
fn ext_resource_id(value: &str) -> Option<&str> {
    let s = js_trim(value).strip_prefix("ExtResource(")?;
    let s = s.trim_start_matches(is_js_space);
    let s = s.strip_prefix('"').unwrap_or(s);
    let id_len = s.find(|c: char| c == '"' || c == ')' || is_js_space(c)).unwrap_or(s.len());
    if id_len == 0 {
        return None;
    }
    let (id, rest) = s.split_at(id_len);
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let rest = rest.trim_start_matches(is_js_space);
    rest.starts_with(')').then_some(id)
}

/// `/^\s*script\s*=\s*(.*)$/.exec(line)?.[1]`: the value, which `.*` must
/// carry to the end of the line without a line terminator (the spaces before
/// it may hold one).
fn script_value(line: &str) -> Option<&str> {
    let s = line.trim_start_matches(is_js_space).strip_prefix("script")?;
    let s = s.trim_start_matches(is_js_space).strip_prefix('=')?;
    let value = s.trim_start_matches(is_js_space);
    (!value.contains(is_line_terminator)).then_some(value)
}

/// `normalizeScenePath`.
fn normalize_scene_path(p: &str) -> &str {
    if p.is_empty() || p == "." {
        return ".";
    }
    p.strip_prefix("./").unwrap_or(p)
}

/// `line.indexOf(needle)` in UTF-16 units, -1 when absent.
fn index_of(line: &str, needle: &str) -> i64 {
    match line.find(needle) {
        Some(b) => utf16_len(&line[..b]) as i64,
        None => -1,
    }
}

/// The file node (`createFileNode`): no isExported, the last line's length as its end column.
fn file_node(file_path: &str, line_count: usize, last_line: &str) -> VNode {
    let name = file_path.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    VNode {
        kind: node_kind_index("file").expect("file"),
        visibility: 0,
        flags: 0,
        start_line: 1,
        end_line: line_count as u32,
        start_column: 0,
        end_column: utf16_len(last_line) as u32,
        name: name.to_string(),
        qualified_name: file_path.to_string(),
        id: ids::file_node_id(file_path),
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    }
}

struct Reader<'a> {
    file_path: &'a str,
    out: Values,
    reference_keys: HashSet<(u32, u8, String)>,
    ext_resources: HashMap<String, String>,
    nodes_by_scene_path: HashMap<String, u32>,
    root: Option<u32>,
    /// A column of `-1` was met (see the module doc).
    negative_column: bool,
    contains: u8,
    references: u8,
}

impl<'a> Reader<'a> {
    /// `createNode`: an id from the plain hash (no column suffix), one line long.
    fn create_node(&mut self, kind: &str, name: &str, qualified_name: String, line: u32, end_column: u32, signature: String) -> u32 {
        let row = self.out.nodes.len() as u32;
        self.out.nodes.push(VNode {
            kind: node_kind_index(kind).expect("node kind"),
            visibility: 0,
            flags: 0,
            start_line: line,
            end_line: line,
            start_column: 0,
            end_column,
            name: name.to_string(),
            qualified_name,
            id: ids::node_id(self.file_path, kind, name, line),
            docstring: None,
            signature: Some(signature),
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        });
        row
    }

    fn add_contains(&mut self, source: u32, target: u32) {
        self.out.edges.push(VEdge {
            source: End::Row(source),
            target: End::Row(target),
            kind: self.contains,
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: None,
        });
    }

    /// `addReference`: once per source, kind and name; with the file's path and language.
    fn add_reference(&mut self, from: u32, name: &str, kind: u8, line: u32, column: i64) {
        // The key is the source's id; rows and ids are one to one here.
        if !self.reference_keys.insert((from, kind, name.to_string())) {
            return;
        }
        if column < 0 {
            self.negative_column = true;
        }
        self.out.refs.push(VRef {
            from: End::Row(from),
            kind,
            line,
            column: column as u32,
            name: name.to_string(),
            candidates: None,
            file_path: true,
            language: REF_LANG_FILE,
        });
    }

    /// `resolveSceneNode`.
    fn resolve_scene_node(&self, scene_path: &str) -> Option<u32> {
        let normalized = normalize_scene_path(scene_path);
        if normalized == "." {
            return self.root;
        }
        if let Some(&row) = self.nodes_by_scene_path.get(normalized) {
            return Some(row);
        }
        let root = self.root?;
        let key = format!("{}/{normalized}", self.out.nodes[root as usize].name);
        self.nodes_by_scene_path.get(&key).copied()
    }

    /// `scenePathForNode`.
    fn scene_path_for_node(&self, name: &str, parent: Option<&str>) -> String {
        let Some(parent) = parent.filter(|p| !p.is_empty()) else { return name.to_string() };
        let parent_path = normalize_scene_path(parent);
        if parent_path == "." {
            return match self.root {
                Some(root) => format!("{}/{name}", self.out.nodes[root as usize].name),
                None => name.to_string(),
            };
        }
        format!("{parent_path}/{name}")
    }
}

/// Read a Godot resource as the reference does. `Err` is the document's deferral.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let source = normalize_line_ends(source);
    let lines: Vec<&str> = source.split('\n').collect();
    let mut r = Reader {
        file_path,
        out: Values::default(),
        reference_keys: HashSet::new(),
        ext_resources: HashMap::new(),
        nodes_by_scene_path: HashMap::new(),
        root: None,
        negative_column: false,
        contains: edge_kind_index("contains").expect("contains"),
        references: edge_kind_index("references").expect("references"),
    };
    r.out.nodes.push(file_node(file_path, lines.len(), lines.last().copied().unwrap_or("")));
    let file = 0u32;
    let references = r.references;
    let calls = edge_kind_index("calls").expect("calls");

    let mut current_owner: Option<u32> = None;
    let mut in_string = false;
    for (i, line) in lines.iter().copied().enumerate() {
        let line_number = i as u32 + 1;
        let was_in_string = in_string;
        in_string = string_open_after(line, in_string);
        if was_in_string {
            continue;
        }
        let Some((kind, attr_text)) = section_header(line) else {
            if let Some(owner) = current_owner {
                // `extractSectionProperty`: `script = ExtResource(…)` names what runs on the owner.
                let path = script_value(line)
                    .filter(|v| !v.is_empty())
                    .and_then(ext_resource_id)
                    .and_then(|id| r.ext_resources.get(id).cloned());
                if let Some(path) = path {
                    r.out.nodes[owner as usize].return_type = Some(path.clone());
                    r.add_reference(owner, &path, references, line_number, index_of(line, "ExtResource"));
                }
            }
            continue;
        };
        let attrs = parse_attributes(attr_text);
        let end_column = utf16_len(line) as u32;
        match kind {
            "node" => {
                let name = attrs.get("name").copied().filter(|n| !n.is_empty()).unwrap_or("<unnamed_node>");
                let node_type = attrs.get("type").copied().filter(|t| !t.is_empty());
                let parent = attrs.get("parent").copied();
                let scene_path = r.scene_path_for_node(name, parent);
                let signature = match node_type {
                    Some(t) => format!("[node name=\"{name}\" type=\"{t}\"]"),
                    None => js_trim(line).to_string(),
                };
                let qualified = format!("{file_path}::node:{scene_path}");
                let node = r.create_node("component", name, qualified, line_number, end_column, signature);
                if parent.is_none() && r.root.is_none() {
                    r.root = Some(node);
                }
                r.nodes_by_scene_path.insert(scene_path, node);
                // `addNodeContainment`.
                match parent.filter(|p| !p.is_empty()) {
                    None => r.add_contains(file, node),
                    Some(p) => {
                        let owner = r.resolve_scene_node(p).unwrap_or(file);
                        r.add_contains(owner, node);
                    }
                }
                // `extractNodeInstanceReference`: an instanced scene runs on the node.
                let path = attrs
                    .get("instance")
                    .copied()
                    .filter(|v| !v.is_empty())
                    .and_then(ext_resource_id)
                    .and_then(|id| r.ext_resources.get(id).cloned());
                if let Some(path) = path {
                    r.out.nodes[node as usize].return_type = Some(path.clone());
                    r.add_reference(node, &path, references, line_number, index_of(line, "instance="));
                }
                current_owner = Some(node);
            }
            "ext_resource" => {
                let Some(path) = attrs.get("path").copied().filter(|p| !p.is_empty()) else {
                    // The reference's `continue`: the owner before stays the owner.
                    continue;
                };
                if let Some(id) = attrs.get("id").copied().filter(|id| !id.is_empty()) {
                    r.ext_resources.insert(id.to_string(), path.to_string());
                }
                let qualified = format!("{file_path}::ext_resource:{path}");
                let node = r.create_node("import", path, qualified, line_number, end_column, js_trim(line).to_string());
                r.add_contains(file, node);
                r.add_reference(file, path, references, line_number, index_of(line, path));
                current_owner = None;
            }
            "sub_resource" => {
                let line_id = format!("line:{line_number}");
                let id = attrs.get("id").copied().filter(|id| !id.is_empty()).unwrap_or(&line_id).to_string();
                let resource_type = attrs.get("type").copied().filter(|t| !t.is_empty()).unwrap_or("sub_resource");
                let signature = format!("[sub_resource type=\"{resource_type}\" id=\"{id}\"]");
                let qualified = format!("{file_path}::sub_resource:{id}");
                let node = r.create_node("component", &id, qualified, line_number, end_column, signature);
                r.add_contains(file, node);
                current_owner = Some(node);
            }
            "resource" => {
                let qualified = format!("{file_path}::resource");
                let node = r.create_node("component", "resource", qualified, line_number, end_column, js_trim(line).to_string());
                r.add_contains(file, node);
                current_owner = Some(node);
            }
            "gd_resource" => {
                if let Some(script_class) = attrs.get("script_class").copied().filter(|s| !s.is_empty()) {
                    r.add_reference(file, script_class, references, line_number, index_of(line, script_class));
                }
                current_owner = None;
            }
            "connection" => {
                // `extractConnection`.
                if let Some(method) = attrs.get("method").copied().filter(|m| !m.is_empty()) {
                    let from_node = r.resolve_scene_node(attrs.get("from").copied().filter(|f| !f.is_empty()).unwrap_or("."));
                    let to_node = r.resolve_scene_node(attrs.get("to").copied().filter(|t| !t.is_empty()).unwrap_or("."));
                    let owner = from_node.unwrap_or(file);
                    // The handler is a method of what runs on the `to` node, and of nothing else.
                    if let Some(script) = to_node.and_then(|t| r.out.nodes[t as usize].return_type.clone()).filter(|s| !s.is_empty()) {
                        let name = format!("{script}::{method}");
                        r.add_reference(owner, &name, calls, line_number, index_of(line, method));
                    }
                    if let Some(to) = to_node {
                        let column = index_of(line, "to=");
                        if column < 0 {
                            r.negative_column = true;
                        }
                        let mut metadata = String::from("{");
                        if let Some(signal) = attrs.get("signal") {
                            metadata.push_str("\"signal\":");
                            super::values::push_json_str(&mut metadata, signal);
                            metadata.push(',');
                        }
                        metadata.push_str("\"method\":");
                        super::values::push_json_str(&mut metadata, method);
                        metadata.push('}');
                        r.out.edges.push(VEdge {
                            source: End::Row(owner),
                            target: End::Row(to),
                            kind: references,
                            provenance: HEURISTIC,
                            line: line_number,
                            column: column as u32,
                            metadata_json: Some(metadata),
                        });
                    }
                }
                current_owner = None;
            }
            _ => current_owner = None,
        }
    }

    // `extractInlineResourcePaths`: `/["'](res:\/\/[^"']+)["']/g` over the
    // whole text: a quote, `res://`, a run of anything but a quote (line ends
    // included), the next quote of either kind. A failed try moves one
    // position on; a match resumes after its closing quote.
    let mut line_starts = vec![0usize];
    for (i, b) in source.bytes().enumerate() {
        if b == b'\n' {
            line_starts.push(i + 1);
        }
    }
    let bytes = source.as_bytes();
    // The column of the last match, kept so a long line with many paths is
    // counted once: (line, byte, units from the line's start).
    let mut last: Option<(usize, usize, usize)> = None;
    let mut at = 0usize;
    while at < bytes.len() {
        let c = bytes[at];
        if (c == b'"' || c == b'\'') && source[at + 1..].starts_with("res://") {
            let body_at = at + 1;
            let run_at = body_at + "res://".len();
            match source[run_at..].find(['"', '\'']) {
                // No quote after it: no later try can match either (each opens with one).
                None => break,
                Some(len) if len > 0 => {
                    let path = &source[body_at..run_at + len];
                    let line_index = line_starts.partition_point(|s| *s <= at) - 1;
                    let units = match last {
                        Some((l, b, u)) if l == line_index => u + utf16_len(&source[b..at]),
                        _ => utf16_len(&source[line_starts[line_index]..at]),
                    };
                    last = Some((line_index, at, units));
                    r.add_reference(file, path, references, line_index as u32 + 1, units as i64);
                    at = run_at + len + 1;
                    continue;
                }
                Some(_) => {}
            }
        }
        at += source[at..].chars().next().map_or(1, char::len_utf8);
    }
    if r.negative_column {
        return Err(NEGATIVE_COLUMN_DEFER.to_string());
    }
    Ok(r.out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_headers_as_the_pattern_matches_them() {
        assert_eq!(section_header("[node name=\"a\" parent=\".\"]"), Some(("node", " name=\"a\" parent=\".\"")));
        assert_eq!(section_header("[gd_scene load_steps=3 format=3]  "), Some(("gd_scene", " load_steps=3 format=3")));
        assert_eq!(section_header("[resource]"), Some(("resource", "")));
        assert_eq!(section_header("[a b=[1] c=2] "), Some(("a", " b=[1] c=2")));
        assert_eq!(section_header("[center]text[/center]"), None);
        assert_eq!(section_header("[true, false]"), None);
        assert_eq!(section_header("[1abc]"), None);
        assert_eq!(section_header("[node name=\"a\"] x"), None);
        assert_eq!(section_header("[node  ]"), None);
    }

    #[test]
    fn attributes_as_the_global_pattern_finds_them() {
        let a = parse_attributes(" name=\"Player\" type='Node2D' instance=ExtResource(\"1_x\") parent=. x=\"open");
        assert_eq!(a.get("name"), Some(&"Player"));
        assert_eq!(a.get("type"), Some(&"Node2D"));
        assert_eq!(a.get("instance"), Some(&"ExtResource(\"1_x\")"));
        assert_eq!(a.get("parent"), Some(&"."));
        assert_eq!(a.get("x"), Some(&"\"open"));
        let b = parse_attributes(" 9ab=1 a.b=2 c= 3");
        assert_eq!(b.get("ab"), Some(&"1"));
        assert_eq!(b.get("b"), Some(&"2"));
        assert_eq!(b.get("c"), None);
    }

    #[test]
    fn ext_resource_ids() {
        assert_eq!(ext_resource_id(" ExtResource(\"1_abc\") "), Some("1_abc"));
        assert_eq!(ext_resource_id("ExtResource( 1 )"), Some("1"));
        assert_eq!(ext_resource_id("ExtResource(\"a b\")"), None);
        assert_eq!(ext_resource_id("ExtResource()"), None);
        assert_eq!(ext_resource_id("SubResource(\"1\")"), None);
    }

    #[test]
    fn script_lines_and_strings() {
        assert_eq!(script_value("script = ExtResource(\"1\")"), Some("ExtResource(\"1\")"));
        assert_eq!(script_value("  script=x"), Some("x"));
        assert_eq!(script_value("scripts = x"), None);
        assert!(string_open_after("text = \"a", false));
        assert!(!string_open_after("text = \"a\\\"\"", false));
        assert!(!string_open_after("; \"", false));
        assert!(string_open_after("; \"", true) == false);
        assert_eq!(normalize_line_ends("a\r\nb\rc"), "a\nb\nc");
    }
}
