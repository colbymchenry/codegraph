use super::word;
use crate::buffers::{
    node_kind_index, EmitOut, NODE_KIND_OFFSET, NODE_NAME_OFFSET, NODE_ROW_SIZE, STR_REF_LEN_OFFSET,
};

pub(crate) fn node_index(out: &EmitOut, kind: &str, name: &str) -> Option<usize> {
    let code = node_kind_index(kind)?;
    out.nodes.chunks_exact(NODE_ROW_SIZE).position(|row| {
        let start = word(row, NODE_NAME_OFFSET);
        row[NODE_KIND_OFFSET] == code
            && out.arena.get(start..start + word(row, NODE_NAME_OFFSET + STR_REF_LEN_OFFSET)) == Some(name.as_bytes())
    })
}
