//! A result as values: what a document builds before it is written to the
//! five buffers, and what a part's walker wrote, read back.
//!
//! A walker writes rows straight into its tables (`buffers.rs`); a document
//! reads a part's rows back through [`read`] as values, moves them as the
//! reference's fold moves its objects, and writes them once with [`emit`].
//! No walker is changed for it.

use crate::buffers::{
    build_meta, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow, RefRow, StrRef, Tables, EDGE_ROW_SIZE, META_SIZE, NODE_ROW_SIZE,
    NONE, NONE_STR, REF_FLAG_FILE_PATH, REF_ROW_SIZE,
};

/// An end of an edge, or where a reference is from: a node of the same
/// result by its row, or a node id written out (decode reads either as the id).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum End {
    Row(u32),
    Id(String),
}

/// A node row as values. Strings that are absent are `None`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VNode {
    pub kind: u8,
    pub visibility: u8,
    pub flags: u16,
    pub start_line: u32,
    pub end_line: u32,
    pub start_column: u32,
    pub end_column: u32,
    pub name: String,
    pub qualified_name: String,
    pub id: String,
    pub docstring: Option<String>,
    pub signature: Option<String>,
    /// NUL-joined, as on the wire.
    pub decorators: Option<String>,
    pub type_parameters: Option<String>,
    pub return_type: Option<String>,
    pub extra_json: Option<String>,
}

/// An edge row as values; `line` and `column` are `NONE` when absent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VEdge {
    pub source: End,
    pub target: End,
    pub kind: u8,
    pub provenance: u8,
    pub line: u32,
    pub column: u32,
    pub metadata_json: Option<String>,
}

/// A reference row as values: `file_path` and `language` say which of the
/// two denormalized fields the reference carries (`buffers::REF_LANG_*`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VRef {
    pub from: End,
    pub kind: u8,
    pub line: u32,
    pub column: u32,
    pub name: String,
    /// NUL-joined, as on the wire.
    pub candidates: Option<String>,
    pub file_path: bool,
    pub language: u8,
}

/// A value of an error's field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JVal {
    Str(String),
    /// A number (an error's `line`, which the fold moves). No error a Svelte
    /// part can write has one; CFML's part errors do.
    #[allow(dead_code)]
    Num(u32),
}

/// An error as its fields, in the order the reference's object literal
/// writes them (`JSON.stringify` keeps that order, and the sweep compares it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VError {
    pub fields: Vec<(&'static str, JVal)>,
}

impl VError {
    /// `TreeSitterExtractor.extract`'s warning for a tree with an error that
    /// gave no symbol (`tree::no_symbols_warning`), key for key.
    pub fn no_symbols(file_path: &str) -> VError {
        VError {
            fields: vec![
                (
                    "message",
                    JVal::Str(format!(
                        "{file_path}: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph"
                    )),
                ),
                ("severity", JVal::Str("warning".to_string())),
                ("code", JVal::Str("parse_error".to_string())),
            ],
        }
    }

    /// The `line` field, when it has one.
    pub fn line_mut(&mut self) -> Option<&mut u32> {
        self.fields.iter_mut().find(|(k, _)| *k == "line").and_then(|(_, v)| match v {
            JVal::Num(n) => Some(n),
            JVal::Str(_) => None,
        })
    }
}

/// One result as values.
#[derive(Default, Debug)]
pub struct Result {
    pub nodes: Vec<VNode>,
    pub edges: Vec<VEdge>,
    pub refs: Vec<VRef>,
    pub errors: Vec<VError>,
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// The string of an (offset, len) slot of a row, `None` when absent.
fn str_at(arena: &[u8], row: &[u8], at: usize) -> Option<String> {
    let off = u32_at(row, at);
    if off == NONE {
        return None;
    }
    let len = u32_at(row, at + 4) as usize;
    let off = off as usize;
    // Every string was put whole from a `&str` (`Arena::put`).
    Some(String::from_utf8_lossy(&arena[off..off + len]).into_owned())
}

/// The rows of a walker's output as values, every field read. Ends by row
/// stay rows of this result; the errors JSON comes back as it was written.
pub fn read(out: &EmitOut) -> (Result, Option<String>) {
    let meta = &out.meta;
    debug_assert!(meta.len() >= META_SIZE);
    let node_count = u32_at(meta, 4) as usize;
    let edge_count = u32_at(meta, 8) as usize;
    let ref_count = u32_at(meta, 12) as usize;
    let arena = &out.arena;
    let mut r = Result { nodes: Vec::with_capacity(node_count), edges: Vec::with_capacity(edge_count), refs: Vec::with_capacity(ref_count), errors: Vec::new() };
    for i in 0..node_count {
        let row = &out.nodes[i * NODE_ROW_SIZE..(i + 1) * NODE_ROW_SIZE];
        r.nodes.push(VNode {
            kind: row[0],
            visibility: row[1],
            flags: u16::from_le_bytes([row[2], row[3]]),
            start_line: u32_at(row, 4),
            end_line: u32_at(row, 8),
            start_column: u32_at(row, 12),
            end_column: u32_at(row, 16),
            name: str_at(arena, row, 20).unwrap_or_default(),
            qualified_name: str_at(arena, row, 28).unwrap_or_default(),
            id: str_at(arena, row, 36).unwrap_or_default(),
            docstring: str_at(arena, row, 44),
            signature: str_at(arena, row, 52),
            decorators: str_at(arena, row, 60),
            type_parameters: str_at(arena, row, 68),
            return_type: str_at(arena, row, 76),
            extra_json: str_at(arena, row, 84),
        });
    }
    let end = |idx: u32, row: &[u8], at: usize| if idx == NONE { End::Id(str_at(arena, row, at).unwrap_or_default()) } else { End::Row(idx) };
    for i in 0..edge_count {
        let row = &out.edges[i * EDGE_ROW_SIZE..(i + 1) * EDGE_ROW_SIZE];
        r.edges.push(VEdge {
            source: end(u32_at(row, 0), row, 28),
            target: end(u32_at(row, 4), row, 36),
            kind: row[8],
            provenance: row[9],
            line: u32_at(row, 12),
            column: u32_at(row, 16),
            metadata_json: str_at(arena, row, 20),
        });
    }
    for i in 0..ref_count {
        let row = &out.refs[i * REF_ROW_SIZE..(i + 1) * REF_ROW_SIZE];
        r.refs.push(VRef {
            from: end(u32_at(row, 0), row, 32),
            kind: row[4],
            file_path: row[5] & REF_FLAG_FILE_PATH != 0,
            language: row[6],
            line: u32_at(row, 8),
            column: u32_at(row, 12),
            name: str_at(arena, row, 16).unwrap_or_default(),
            candidates: str_at(arena, row, 24),
        });
    }
    let errors_off = u32_at(meta, 20);
    let errors = (errors_off != NONE).then(|| {
        let len = u32_at(meta, 24) as usize;
        String::from_utf8_lossy(&arena[errors_off as usize..errors_off as usize + len]).into_owned()
    });
    (r, errors)
}

fn put_opt(arena: &mut Arena, s: &Option<String>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

/// JSON string, as `JSON.parse` reads it back.
pub fn push_json_str(json: &mut String, s: &str) {
    json.push('"');
    for c in s.chars() {
        match c {
            '"' => json.push_str("\\\""),
            '\\' => json.push_str("\\\\"),
            c if (c as u32) < 0x20 => json.push_str(&format!("\\u{:04x}", c as u32)),
            c => json.push(c),
        }
    }
    json.push('"');
}

/// The errors as the meta table's JSON array, `None` for none.
pub fn errors_json(errors: &[VError]) -> Option<String> {
    if errors.is_empty() {
        return None;
    }
    let mut json = String::from("[");
    for (i, e) in errors.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push('{');
        for (k, (key, value)) in e.fields.iter().enumerate() {
            if k > 0 {
                json.push(',');
            }
            push_json_str(&mut json, key);
            json.push(':');
            match value {
                JVal::Str(s) => push_json_str(&mut json, s),
                JVal::Num(n) => json.push_str(&n.to_string()),
            }
        }
        json.push('}');
    }
    json.push(']');
    Some(json)
}

/// Write a result to the five buffers, in its order.
pub fn emit(r: &Result, duration_ms: f64) -> EmitOut {
    let mut arena = Arena::default();
    let mut tables = Tables::default();
    for n in &r.nodes {
        let name = arena.put(&n.name);
        let qualified_name = arena.put(&n.qualified_name);
        let id = arena.put(&n.id);
        tables.push_node(&NodeRow {
            kind: n.kind,
            visibility: n.visibility,
            flags: BoolFlags(n.flags),
            start_line: n.start_line,
            end_line: n.end_line,
            start_column: n.start_column,
            end_column: n.end_column,
            name,
            qualified_name,
            id,
            docstring: put_opt(&mut arena, &n.docstring),
            signature: put_opt(&mut arena, &n.signature),
            decorators: put_opt(&mut arena, &n.decorators),
            type_parameters: put_opt(&mut arena, &n.type_parameters),
            return_type: put_opt(&mut arena, &n.return_type),
            extra_json: put_opt(&mut arena, &n.extra_json),
        });
    }
    let end = |e: &End, arena: &mut Arena| match e {
        End::Row(r) => (*r, NONE_STR),
        End::Id(id) => (NONE, arena.put(id)),
    };
    for e in &r.edges {
        let (source_idx, source_id_str) = end(&e.source, &mut arena);
        let (target_idx, target_id_str) = end(&e.target, &mut arena);
        let metadata_json = put_opt(&mut arena, &e.metadata_json);
        tables.push_edge(&EdgeRow {
            source_idx,
            target_idx,
            kind: e.kind,
            provenance: e.provenance,
            line: e.line,
            column: e.column,
            metadata_json,
            source_id_str,
            target_id_str,
        });
    }
    for rf in &r.refs {
        let (from_idx, from_id_str) = end(&rf.from, &mut arena);
        let reference_name = arena.put(&rf.name);
        let candidates = put_opt(&mut arena, &rf.candidates);
        tables.push_ref_full(
            &RefRow { from_idx, kind: rf.kind, line: rf.line, column: rf.column, reference_name, candidates, from_id_str },
            if rf.file_path { REF_FLAG_FILE_PATH } else { 0 },
            rf.language,
        );
    }
    let errors = match errors_json(&r.errors) {
        Some(json) => arena.put(&json),
        None => NONE_STR,
    };
    let meta = build_meta(&tables, arena.len(), errors, duration_ms);
    EmitOut { meta, nodes: tables.nodes, edges: tables.edges, refs: tables.refs, arena: arena.into_vec() }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a walker writes reads back field for field, and writes again to
    /// the same bytes.
    #[test]
    fn a_walkers_rows_read_back_and_write_again() {
        let src = "export class A { m(x: number) { return g(x); } }\n/** doc */\nexport const t = { a: 1, b() {} };\nrequire('./x');\n";
        let out = crate::tsjs::extract("src/a.ts", src, "typescript").expect("extracts");
        let (values, errors) = read(&out);
        assert!(errors.is_none());
        assert!(values.nodes.len() > 3 && !values.edges.is_empty() && !values.refs.is_empty());
        let again = emit(&values, 0.0);
        assert_eq!(again.nodes.len(), out.nodes.len());
        // Same rows: the arena is laid out again, so compare the values.
        let (values2, _) = read(&again);
        assert_eq!(values.nodes, values2.nodes);
        assert_eq!(values.edges, values2.edges);
        assert_eq!(values.refs, values2.refs);
    }

    #[test]
    fn errors_are_written_in_their_key_order() {
        let mut e = VError::no_symbols("a \"b\".svelte");
        assert!(e.line_mut().is_none());
        e.fields.push(("line", JVal::Num(3)));
        *e.line_mut().unwrap() += 2;
        let json = errors_json(&[e]).unwrap();
        assert!(json.starts_with("[{\"message\":\"a \\\"b\\\".svelte: parse produced no symbols"), "{json}");
        assert!(json.ends_with("\"severity\":\"warning\",\"code\":\"parse_error\",\"line\":5}]"), "{json}");
        assert!(errors_json(&[]).is_none());
    }
}
