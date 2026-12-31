//! `foldScriptResult` (src/extraction/sfc-script.ts), line for line: how a
//! part read from a component's script joins the component.
//!
//! The part's own file node is dropped (the document has one, the whole
//! file); what the part holds at its top level the component holds; a
//! per-instance part's top-level calls and references, a top-level value's
//! initializer's included, are the component's; its imports, and everything a
//! module-level part does, stay with the file.
//!
//! Every comparison the reference makes is of node ids, so the fold reads a
//! part's ends as ids. A node the document keeps is written by its row; an end
//! on a node it drops (the part's file node) is written as the id, which
//! decode reads as the same string.

use std::collections::HashSet;

use super::values::{End, Result as Values, VEdge};
use crate::buffers::{edge_kind_index, node_kind_index, FUNCTION_REF_CODE, REF_LANG_FILE};

/// `ScriptFold`: the document's path, the component's row, the lines before
/// the part, and whether the part runs once per component instance. Every
/// part's language becomes the document's (`fold.language`), which decode
/// writes on each node, and on each reference by `REF_LANG_FILE`.
pub struct Fold<'a> {
    pub file_path: &'a str,
    pub component_row: u32,
    pub line_offset: u32,
    pub per_instance: bool,
}

/// Fold `part` into `sink`, in the reference's order: each node (and the
/// `contains` edge from the component to one with no parent in the part),
/// then the edges, the references and the errors.
pub fn fold_script_result(part: Values, fold: &Fold, sink: &mut Values) {
    let block_file = format!("file:{}", fold.file_path);
    let contains = edge_kind_index("contains").expect("contains");
    let imports = edge_kind_index("imports").expect("imports");
    let file_kind = node_kind_index("file").expect("file");
    let constant = node_kind_index("constant").expect("constant");
    let variable = node_kind_index("variable").expect("variable");
    let instance_ref_kinds = [
        edge_kind_index("calls").expect("calls"),
        edge_kind_index("references").expect("references"),
        edge_kind_index("instantiates").expect("instantiates"),
        FUNCTION_REF_CODE,
    ];

    let id_of = |end: &End| -> String {
        match end {
            End::Row(r) => part.nodes[*r as usize].id.clone(),
            End::Id(id) => id.clone(),
        }
    };

    // What already has a parent inside the block.
    let mut parented: HashSet<String> = HashSet::new();
    for edge in &part.edges {
        if edge.kind == contains && id_of(&edge.source) != block_file {
            parented.insert(id_of(&edge.target));
        }
    }

    // A per-instance block's top-level values.
    let mut instance_values: HashSet<String> = HashSet::new();
    if fold.per_instance {
        for node in &part.nodes {
            if (node.kind == constant || node.kind == variable) && !parented.contains(&node.id) {
                instance_values.insert(node.id.clone());
            }
        }
    }
    let runs_as_component = |id: &str| id == block_file || instance_values.contains(id);

    // The part's rows that the document keeps, by their new rows.
    let mut row_of: Vec<Option<u32>> = vec![None; part.nodes.len()];
    let ends: Vec<String> = part.nodes.iter().map(|n| n.id.clone()).collect();
    for (i, mut node) in part.nodes.into_iter().enumerate() {
        if node.kind == file_kind {
            continue;
        }
        node.start_line += fold.line_offset;
        node.end_line += fold.line_offset;
        let row = sink.nodes.len() as u32;
        row_of[i] = Some(row);
        let parented_node = parented.contains(&node.id);
        sink.nodes.push(node);
        if !parented_node {
            sink.edges.push(VEdge {
                source: End::Row(fold.component_row),
                target: End::Row(row),
                kind: contains,
                provenance: 0,
                line: crate::buffers::NONE,
                column: crate::buffers::NONE,
                metadata_json: None,
            });
        }
    }
    // An end of the part as an end of the document.
    let moved = |end: End| -> End {
        match end {
            End::Row(r) => match row_of[r as usize] {
                Some(row) => End::Row(row),
                None => End::Id(ends[r as usize].clone()),
            },
            id => id,
        }
    };
    let end_id = |end: &End| -> String {
        match end {
            End::Row(r) => ends[*r as usize].clone(),
            End::Id(id) => id.clone(),
        }
    };

    for mut edge in part.edges {
        let source = end_id(&edge.source);
        if edge.kind == contains && source == block_file {
            continue;
        }
        // `if (edge.line)`: present and not 0.
        if edge.line != crate::buffers::NONE && edge.line != 0 {
            edge.line += fold.line_offset;
        }
        if fold.per_instance && runs_as_component(&source) && edge.kind != imports && edge.kind != contains {
            edge.source = End::Row(fold.component_row);
        } else {
            edge.source = moved(edge.source);
        }
        edge.target = moved(edge.target);
        sink.edges.push(edge);
    }

    for mut r in part.refs {
        r.line += fold.line_offset;
        r.file_path = true;
        r.language = REF_LANG_FILE;
        let from = end_id(&r.from);
        if fold.per_instance && runs_as_component(&from) && instance_ref_kinds.contains(&r.kind) {
            r.from = End::Row(fold.component_row);
        } else {
            r.from = moved(r.from);
        }
        sink.refs.push(r);
    }

    for mut error in part.errors {
        if let Some(line) = error.line_mut() {
            if *line != 0 {
                *line += fold.line_offset;
            }
        }
        sink.errors.push(error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::values::{JVal, VError, VNode, VRef};

    fn node(kind: &str, id: &str, line: u32) -> VNode {
        VNode {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags: 0,
            start_line: line,
            end_line: line,
            start_column: 0,
            end_column: 0,
            name: id.to_string(),
            qualified_name: id.to_string(),
            id: id.to_string(),
            docstring: None,
            signature: None,
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        }
    }

    fn edge(source: End, target: End, kind: &str, line: u32) -> VEdge {
        VEdge { source, target, kind: edge_kind_index(kind).unwrap(), provenance: 0, line, column: crate::buffers::NONE, metadata_json: None }
    }

    fn reference(from: End, kind: u8, line: u32) -> VRef {
        VRef { from, kind, line, column: 0, name: "x".into(), candidates: None, file_path: false, language: 0 }
    }

    /// The part's file node is dropped and what it held the component holds;
    /// a nested symbol keeps its parent; a per-instance part's top-level calls
    /// (a top-level constant's included) are the component's, its imports and
    /// what a value holds stay; lines move by the offset, a 0 or absent edge
    /// line and error line stay.
    #[test]
    fn a_part_joins_the_component() {
        let file = "file:c.svelte";
        let calls = edge_kind_index("calls").unwrap();
        let imports = edge_kind_index("imports").unwrap();
        let part = Values {
            nodes: vec![node("file", file, 1), node("function", "f", 2), node("method", "m", 3), node("constant", "k", 4), node("class", "C", 3)],
            edges: vec![
                edge(End::Row(0), End::Row(1), "contains", crate::buffers::NONE),
                edge(End::Row(4), End::Row(2), "contains", crate::buffers::NONE),
                edge(End::Row(0), End::Row(4), "contains", 0),
                edge(End::Id(file.into()), End::Id("g".into()), "calls", 5),
                edge(End::Row(3), End::Id("h".into()), "calls", 4),
                edge(End::Row(3), End::Row(1), "contains", 4),
                edge(End::Row(1), End::Id("i".into()), "calls", 0),
                edge(End::Row(0), End::Id("j".into()), "imports", 1),
            ],
            refs: vec![
                reference(End::Row(0), calls, 6),
                reference(End::Id(file.into()), imports, 1),
                reference(End::Row(3), FUNCTION_REF_CODE, 4),
                reference(End::Row(1), calls, 2),
            ],
            errors: vec![VError::no_symbols("c.svelte"), VError { fields: vec![("line", JVal::Num(2)), ("message", JVal::Str("m".into()))] }],
        };
        let mut sink = Values::default();
        sink.nodes.push(node("file", file, 1));
        sink.nodes.push(node("component", "comp", 1));
        fold_script_result(part, &Fold { file_path: "c.svelte", component_row: 1, line_offset: 10, per_instance: true }, &mut sink);

        let ids: Vec<&str> = sink.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, ["file:c.svelte", "comp", "f", "m", "k", "C"]);
        assert_eq!(sink.nodes[2].start_line, 12);
        let id_of = |e: &End| match e {
            End::Row(r) => sink.nodes[*r as usize].id.clone(),
            End::Id(id) => id.clone(),
        };
        let edges: Vec<(String, String, u8, u32)> = sink.edges.iter().map(|e| (id_of(&e.source), id_of(&e.target), e.kind, e.line)).collect();
        let contains = edge_kind_index("contains").unwrap();
        let none = crate::buffers::NONE;
        assert_eq!(
            edges,
            vec![
                // k and C have no parent in the part: the component holds
                // them (f is k's, m is C's).
                ("comp".into(), "k".into(), contains, none),
                ("comp".into(), "C".into(), contains, none),
                ("C".into(), "m".into(), contains, none),
                ("comp".into(), "g".into(), calls, 15),
                ("comp".into(), "h".into(), calls, 14),
                ("k".into(), "f".into(), contains, 14),
                ("f".into(), "i".into(), calls, 0),
                ("file:c.svelte".into(), "j".into(), imports, 11),
            ]
        );
        let refs: Vec<(String, u32, bool, u8)> = sink.refs.iter().map(|r| (id_of(&r.from), r.line, r.file_path, r.language)).collect();
        assert_eq!(
            refs,
            vec![
                ("comp".into(), 16, true, REF_LANG_FILE),
                ("file:c.svelte".into(), 11, true, REF_LANG_FILE),
                ("comp".into(), 14, true, REF_LANG_FILE),
                ("f".into(), 12, true, REF_LANG_FILE),
            ]
        );
        assert_eq!(sink.errors[0], VError::no_symbols("c.svelte"));
        assert_eq!(sink.errors[1].fields[0], ("line", JVal::Num(12)));
    }

    /// A module-level part keeps what it does on the file.
    #[test]
    fn a_module_part_stays_with_the_file() {
        let file = "file:c.svelte";
        let calls = edge_kind_index("calls").unwrap();
        let part = Values {
            nodes: vec![node("file", file, 1), node("constant", "k", 1)],
            edges: vec![edge(End::Row(0), End::Id("g".into()), "calls", 1)],
            refs: vec![reference(End::Row(1), calls, 1)],
            errors: vec![],
        };
        let mut sink = Values::default();
        sink.nodes.push(node("file", file, 1));
        sink.nodes.push(node("component", "comp", 1));
        fold_script_result(part, &Fold { file_path: "c.svelte", component_row: 1, line_offset: 0, per_instance: false }, &mut sink);
        assert_eq!(sink.edges[1].source, End::Id(file.into()));
        assert_eq!(sink.refs[0].from, End::Row(2));
    }
}
