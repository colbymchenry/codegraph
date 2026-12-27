//! A node of the index as resolution reads it, and the packed list it crosses
//! the boundary in (`src/resolution/kernel-route.ts`, `encodeNodes`, is the
//! other half and must match byte for byte).
//!
//! A list is one buffer: a 16-byte header, one 128-byte row per node, then the
//! string arena (UTF-8). The first 96 bytes of a row are the extraction node
//! row of `buffers.rs`, field for field; the rest carries what a node of
//! another file needs:
//!
//! ```text
//! header (16 bytes)
//!   0   u32  RNODE_VERSION
//!   4   u32  node count
//!   8   u32  handle: the route's id for the array the list was read from
//!   12  u32  arena offset (16 + count * 128)
//! row (128 bytes)
//!   0..96    the node row of buffers.rs (kind, visibility, the four boolean
//!            flags, lines and columns, name, qualifiedName, id, docstring,
//!            signature, decorators, typeParameters, returnType, extraJson;
//!            byte 92 is unused). Visibility 5 is `null` (the database's NULL,
//!            which `rowToNode` keeps).
//!   96  str  filePath
//!   104 str  language
//!   112 f64  updatedAt
//!   120 u8   flags: bit 0 the node holds what the kernel cannot read exactly
//!            (a string with a lone surrogate, a number that is not a row's
//!            integer, a kind outside NODE_KINDS, a `null` where a string
//!            goes): the call that reads it is answered by the reference;
//!            bit 1 `decorators` is `[]`; bit 2 `typeParameters` is `[]`;
//!            bit 3 `updatedAt` is absent
//!   121 [7]  pad
//! ```
//!
//! A string is (offset, length) into the arena, offset `NONE` for absent.
//! A list of strings is NUL-joined; `[]` is told apart from absent by the flags.

use crate::buffers::{NODE_KINDS, NONE};
use std::rc::Rc;

pub const RNODE_VERSION: u32 = 1;
pub const RNODE_HEADER: usize = 16;
pub const RNODE_ROW: usize = 128;

pub const RFLAG_UNREADABLE: u8 = 1;
pub const RFLAG_DECORATORS_EMPTY: u8 = 2;
pub const RFLAG_TYPE_PARAMETERS_EMPTY: u8 = 4;
pub const RFLAG_NO_UPDATED_AT: u8 = 8;

/// `undefined`, a value, or `null` (the database's NULL `rowToNode` passes through).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Visibility {
    Absent,
    Public,
    Private,
    Protected,
    Internal,
    Null,
}

impl Visibility {
    pub fn code(self) -> u8 {
        match self {
            Visibility::Absent => 0,
            Visibility::Public => 1,
            Visibility::Private => 2,
            Visibility::Protected => 3,
            Visibility::Internal => 4,
            Visibility::Null => 5,
        }
    }
    pub fn from_code(c: u8) -> Option<Visibility> {
        Some(match c {
            0 => Visibility::Absent,
            1 => Visibility::Public,
            2 => Visibility::Private,
            3 => Visibility::Protected,
            4 => Visibility::Internal,
            5 => Visibility::Null,
            _ => return None,
        })
    }
}

/// Where a node came from on the TypeScript side: the route's handle of the
/// array it was read from and its index there, so a node handed back
/// (`rememberNode`) is the very object the reference would hand back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Origin {
    pub handle: u32,
    pub index: u32,
}

/// `Node` (src/types.ts). Optional fields are `None` where the object has no
/// value (`undefined`).
#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub id: String,
    pub kind: &'static str,
    pub name: String,
    pub qualified_name: String,
    pub file_path: String,
    pub language: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start_column: u32,
    pub end_column: u32,
    pub docstring: Option<String>,
    pub signature: Option<String>,
    pub visibility: Visibility,
    pub is_exported: Option<bool>,
    pub is_async: Option<bool>,
    pub is_static: Option<bool>,
    pub is_abstract: Option<bool>,
    pub decorators: Option<Vec<String>>,
    pub type_parameters: Option<Vec<String>>,
    pub return_type: Option<String>,
    pub updated_at: Option<f64>,
    /// JSON of the node's other own properties (`objectMembers`), if any.
    pub extra_json: Option<String>,
    pub origin: Origin,
}

impl Node {
    /// A node with only what most tests need; the rest absent.
    pub fn new(id: &str, kind: &'static str, name: &str, qualified_name: &str, file_path: &str, language: &str) -> Node {
        Node {
            id: id.to_string(),
            kind,
            name: name.to_string(),
            qualified_name: qualified_name.to_string(),
            file_path: file_path.to_string(),
            language: language.to_string(),
            start_line: 1,
            end_line: 1,
            start_column: 0,
            end_column: 0,
            docstring: None,
            signature: None,
            visibility: Visibility::Absent,
            is_exported: None,
            is_async: None,
            is_static: None,
            is_abstract: None,
            decorators: None,
            type_parameters: None,
            return_type: None,
            updated_at: Some(0.0),
            extra_json: None,
            origin: Origin::default(),
        }
    }
}

/// A list of nodes as the context hands it out (`Node[]`), with the indexes
/// the lookups of `nodes_around.rs` and `synth_utils.rs` build on it the first
/// time each is asked. The reference keeps those in `WeakMap`s keyed by the
/// array's identity; here they live inside the list's own value and go with
/// it: a list is never changed once made (the reference writes to no list a
/// context handed out: docs/design/kernel-resolution.md), so its indexes never
/// go stale, and two lists never share one.
pub struct NodeList {
    nodes: Vec<Rc<Node>>,
    /// Made the first time a lookup is asked of the list: most lists (a name's
    /// nodes, a node's supertypes) are never asked one, and keep a word for it.
    indexes: std::cell::OnceCell<Box<super::nodes_around::NodeIndexes>>,
}

impl NodeList {
    pub fn new(nodes: Vec<Rc<Node>>) -> NodeList {
        NodeList { nodes, indexes: std::cell::OnceCell::new() }
    }

    /// The list's indexes (made empty on first use).
    pub(crate) fn ix(&self) -> &super::nodes_around::NodeIndexes {
        self.indexes.get_or_init(Default::default)
    }

    /// The bytes the list's indexes hold now (counted against the thread's budget while it lives).
    pub fn index_bytes(&self) -> usize {
        self.indexes.get().map_or(0, |ix| ix.bytes.get())
    }
}

impl std::ops::Deref for NodeList {
    type Target = [Rc<Node>];
    fn deref(&self) -> &[Rc<Node>] {
        &self.nodes
    }
}

impl From<Vec<Rc<Node>>> for NodeList {
    fn from(nodes: Vec<Rc<Node>>) -> NodeList {
        NodeList::new(nodes)
    }
}

impl FromIterator<Rc<Node>> for NodeList {
    fn from_iter<I: IntoIterator<Item = Rc<Node>>>(it: I) -> NodeList {
        NodeList::new(it.into_iter().collect())
    }
}

impl PartialEq for NodeList {
    fn eq(&self, other: &NodeList) -> bool {
        self.nodes == other.nodes
    }
}

impl std::fmt::Debug for NodeList {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.nodes.iter()).finish()
    }
}

impl Drop for NodeList {
    fn drop(&mut self) {
        if let Some(ix) = self.indexes.get() {
            super::js_context::index_freed(ix.bytes.get());
        }
    }
}

pub type Nodes = Rc<NodeList>;

/// The kind's `&'static str` in NODE_KINDS.
pub fn static_kind(kind: &str) -> Option<&'static str> {
    NODE_KINDS.iter().copied().find(|k| *k == kind)
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

fn str_at(b: &[u8], row: usize, arena: usize, at: usize) -> Result<Option<String>, String> {
    let off = u32_at(b, row + at);
    let len = u32_at(b, row + at + 4) as usize;
    if off == NONE {
        return Ok(None);
    }
    let start = arena + off as usize;
    let bytes = b.get(start..start + len).ok_or("a node string past the arena")?;
    String::from_utf8(bytes.to_vec()).map(Some).map_err(|_| "a node string that is not UTF-8".to_string())
}

fn list_at(b: &[u8], row: usize, arena: usize, at: usize, empty: bool) -> Result<Option<Vec<String>>, String> {
    if empty {
        return Ok(Some(Vec::new()));
    }
    Ok(str_at(b, row, arena, at)?.map(|s| s.split('\0').map(str::to_string).collect()))
}

fn flag_pair(flags: u16, pair: u16) -> Option<bool> {
    if flags & (1 << (pair * 2)) == 0 {
        None
    } else {
        Some(flags & (1 << (pair * 2 + 1)) != 0)
    }
}

/// The nodes of one packed list, in order. An error for a list the kernel
/// cannot read exactly (a node flagged unreadable, a malformed buffer): the
/// caller answers the call with the reference.
pub fn decode_nodes(b: &[u8]) -> Result<Vec<Rc<Node>>, String> {
    if b.len() < RNODE_HEADER || u32_at(b, 0) != RNODE_VERSION {
        return Err("not a node list of this version".into());
    }
    let count = u32_at(b, 4) as usize;
    let handle = u32_at(b, 8);
    let arena = u32_at(b, 12) as usize;
    if arena != RNODE_HEADER + count * RNODE_ROW || b.len() < arena {
        return Err("a node list of the wrong length".into());
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let row = RNODE_HEADER + i * RNODE_ROW;
        let rflags = b[row + 120];
        if rflags & RFLAG_UNREADABLE != 0 {
            return Err("a node the kernel cannot read exactly".into());
        }
        let kind = NODE_KINDS.get(b[row] as usize).copied().ok_or("a node kind outside NODE_KINDS")?;
        let visibility = Visibility::from_code(b[row + 1]).ok_or("a visibility outside the table")?;
        let flags = u16::from_le_bytes([b[row + 2], b[row + 3]]);
        let need = |s: Option<String>| s.ok_or_else(|| "a node without a required string".to_string());
        out.push(Rc::new(Node {
            kind,
            visibility,
            is_exported: flag_pair(flags, 0),
            is_async: flag_pair(flags, 1),
            is_static: flag_pair(flags, 2),
            is_abstract: flag_pair(flags, 3),
            start_line: u32_at(b, row + 4),
            end_line: u32_at(b, row + 8),
            start_column: u32_at(b, row + 12),
            end_column: u32_at(b, row + 16),
            name: need(str_at(b, row, arena, 20)?)?,
            qualified_name: need(str_at(b, row, arena, 28)?)?,
            id: need(str_at(b, row, arena, 36)?)?,
            docstring: str_at(b, row, arena, 44)?,
            signature: str_at(b, row, arena, 52)?,
            decorators: list_at(b, row, arena, 60, rflags & RFLAG_DECORATORS_EMPTY != 0)?,
            type_parameters: list_at(b, row, arena, 68, rflags & RFLAG_TYPE_PARAMETERS_EMPTY != 0)?,
            return_type: str_at(b, row, arena, 76)?,
            extra_json: str_at(b, row, arena, 84)?,
            file_path: need(str_at(b, row, arena, 96)?)?,
            language: need(str_at(b, row, arena, 104)?)?,
            updated_at: if rflags & RFLAG_NO_UPDATED_AT != 0 {
                None
            } else {
                let at = row + 112;
                Some(f64::from_le_bytes(b[at..at + 8].try_into().unwrap()))
            },
            origin: Origin { handle, index: i as u32 },
        }));
    }
    Ok(out)
}

/// The packed list of `nodes` under `handle`: what the route's encoder writes
/// for the same nodes. Test support, and the codec's own round trip.
pub fn encode_nodes(nodes: &[Node], handle: u32) -> Vec<u8> {
    let count = nodes.len();
    let arena_at = RNODE_HEADER + count * RNODE_ROW;
    let mut b = vec![0u8; arena_at];
    let mut arena: Vec<u8> = Vec::new();
    b[0..4].copy_from_slice(&RNODE_VERSION.to_le_bytes());
    b[4..8].copy_from_slice(&(count as u32).to_le_bytes());
    b[8..12].copy_from_slice(&handle.to_le_bytes());
    b[12..16].copy_from_slice(&(arena_at as u32).to_le_bytes());
    let mut put = |b: &mut Vec<u8>, at: usize, s: Option<&str>| {
        let (off, len) = match s {
            Some(s) => {
                let off = arena.len() as u32;
                arena.extend_from_slice(s.as_bytes());
                (off, s.len() as u32)
            }
            None => (NONE, 0),
        };
        b[at..at + 4].copy_from_slice(&off.to_le_bytes());
        b[at + 4..at + 8].copy_from_slice(&len.to_le_bytes());
    };
    for (i, n) in nodes.iter().enumerate() {
        let row = RNODE_HEADER + i * RNODE_ROW;
        b[row] = NODE_KINDS.iter().position(|k| *k == n.kind).unwrap_or(0) as u8;
        b[row + 1] = n.visibility.code();
        let mut flags = 0u16;
        for (pair, v) in [n.is_exported, n.is_async, n.is_static, n.is_abstract].into_iter().enumerate() {
            if let Some(v) = v {
                flags |= 1 << (pair * 2);
                if v {
                    flags |= 1 << (pair * 2 + 1);
                }
            }
        }
        b[row + 2..row + 4].copy_from_slice(&flags.to_le_bytes());
        b[row + 4..row + 8].copy_from_slice(&n.start_line.to_le_bytes());
        b[row + 8..row + 12].copy_from_slice(&n.end_line.to_le_bytes());
        b[row + 12..row + 16].copy_from_slice(&n.start_column.to_le_bytes());
        b[row + 16..row + 20].copy_from_slice(&n.end_column.to_le_bytes());
        put(&mut b, row + 20, Some(&n.name));
        put(&mut b, row + 28, Some(&n.qualified_name));
        put(&mut b, row + 36, Some(&n.id));
        put(&mut b, row + 44, n.docstring.as_deref());
        put(&mut b, row + 52, n.signature.as_deref());
        let mut rflags = 0u8;
        let decorators = n.decorators.as_ref().map(|d| d.join("\0"));
        if n.decorators.as_ref().is_some_and(|d| d.is_empty()) {
            rflags |= RFLAG_DECORATORS_EMPTY;
        }
        put(&mut b, row + 60, decorators.as_deref().filter(|_| rflags & RFLAG_DECORATORS_EMPTY == 0));
        let params = n.type_parameters.as_ref().map(|d| d.join("\0"));
        if n.type_parameters.as_ref().is_some_and(|d| d.is_empty()) {
            rflags |= RFLAG_TYPE_PARAMETERS_EMPTY;
        }
        put(&mut b, row + 68, params.as_deref().filter(|_| rflags & RFLAG_TYPE_PARAMETERS_EMPTY == 0));
        put(&mut b, row + 76, n.return_type.as_deref());
        put(&mut b, row + 84, n.extra_json.as_deref());
        put(&mut b, row + 96, Some(&n.file_path));
        put(&mut b, row + 104, Some(&n.language));
        match n.updated_at {
            Some(t) => b[row + 112..row + 120].copy_from_slice(&t.to_le_bytes()),
            None => rflags |= RFLAG_NO_UPDATED_AT,
        }
        b[row + 120] = rflags;
    }
    b.extend_from_slice(&arena);
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn full() -> Node {
        let mut n = Node::new("method:1", "method", "run", "A::run", "src/a.ts", "typescript");
        n.start_line = 3;
        n.end_line = 9;
        n.start_column = 2;
        n.end_column = 3;
        n.docstring = Some("Runs é".into());
        n.signature = Some("(x: number): void".into());
        n.visibility = Visibility::Null;
        n.is_exported = Some(true);
        n.is_static = Some(false);
        n.decorators = Some(vec!["a".into(), "".into()]);
        n.type_parameters = Some(vec![]);
        n.return_type = Some("void".into());
        n.updated_at = Some(1.5);
        n.extra_json = Some("{\"objectMembers\":{\"names\":\"a\",\"lines\":\"1\"}}".into());
        n
    }

    /// Every field survives the round trip, `[]` apart from absent and `null` apart from undefined.
    #[test]
    fn a_list_round_trips() {
        let a = full();
        let mut b = Node::new("file:x", "file", "x", "x", "x", "liquid");
        b.updated_at = None;
        b.decorators = Some(vec![]);
        let bytes = encode_nodes(&[a.clone(), b.clone()], 7);
        let back = decode_nodes(&bytes).unwrap();
        let mut a2 = a;
        a2.origin = Origin { handle: 7, index: 0 };
        let mut b2 = b;
        b2.origin = Origin { handle: 7, index: 1 };
        assert_eq!(*back[0], a2);
        assert_eq!(*back[1], b2);
        assert_eq!(decode_nodes(&encode_nodes(&[], 1)).unwrap().len(), 0);
    }

    /// An unreadable node, a wrong version or a short buffer is an error, never a guess.
    #[test]
    fn an_unreadable_list_is_refused() {
        let mut bytes = encode_nodes(&[full()], 1);
        bytes[RNODE_HEADER + 120] |= RFLAG_UNREADABLE;
        assert!(decode_nodes(&bytes).is_err());
        let mut bytes = encode_nodes(&[full()], 1);
        bytes[0] = 9;
        assert!(decode_nodes(&bytes).is_err());
        let bytes = encode_nodes(&[full()], 1);
        assert!(decode_nodes(&bytes[..40]).is_err());
        let mut bytes = encode_nodes(&[full()], 1);
        bytes[RNODE_HEADER] = 200;
        assert!(decode_nodes(&bytes).is_err());
    }
}
