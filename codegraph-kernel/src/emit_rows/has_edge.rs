use super::word;
use crate::buffers::{
    edge_kind_index, EmitOut, EDGE_KIND_OFFSET, EDGE_ROW_SIZE, EDGE_SOURCE_OFFSET, EDGE_TARGET_OFFSET,
};

pub(crate) fn has_edge(out: &EmitOut, kind: &str, source: usize, target: usize) -> bool {
    let code = edge_kind_index(kind);
    out.edges.chunks_exact(EDGE_ROW_SIZE).any(|row| {
        Some(row[EDGE_KIND_OFFSET]) == code
            && word(row, EDGE_SOURCE_OFFSET) == source
            && word(row, EDGE_TARGET_OFFSET) == target
    })
}
