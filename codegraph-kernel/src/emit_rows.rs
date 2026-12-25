mod has_edge;
mod node_index;

pub(crate) use has_edge::has_edge;
pub(crate) use node_index::node_index;

pub(super) fn word(row: &[u8], offset: usize) -> usize {
    let bytes = row[offset..offset + size_of::<u32>()].try_into().unwrap();
    usize::try_from(u32::from_le_bytes(bytes)).unwrap()
}
