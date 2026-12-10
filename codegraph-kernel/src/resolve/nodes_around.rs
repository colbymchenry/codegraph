//! `src/resolution/nodes-around.ts`: the nodes of a file that can hold a line,
//! and those of a name, of an owner and of a name in any case, at a cost that
//! does not grow with the file (a question costs the same in a file of forty
//! thousand nodes as in one of forty).
//!
//! The reference keeps each index in a `WeakMap` keyed by the very array the
//! context handed out (`BLOCKS`, `BY_NAME`, `UNDER`, `BY_LOWER_NAME`): built the
//! first time a lookup is asked of the array, gone when the array goes. Here
//! the index lives inside the list's own value ([`NodeList`]'s `indexes`):
//! built once per list, the first time it is asked, and dropped with the list
//! (a list the context handed out is an answer the session keeps for its epoch,
//! `js_context.rs`; one a port made lives as long as the port holds it). Two
//! lists never share an index, whatever their contents or handles. The bytes an
//! index takes count against the thread's `ANSWER_BUDGET` while it lives
//! (`js_context::index_grew`).
//!
//! Every answer keeps the list's own order (the file's: later code breaks ties
//! by it). An answer is a [`Picked`]: the very list (where the reference
//! returns `nodes` itself), a run of a table inside the list's index (where it
//! returns the array a `Map` or a block holds), or indexes of its own (where it
//! filters).
//!
//! Quirks kept (the reference is the definition of correct):
//! - `nodesAroundLineIn` and `nodesNamedIn` answer the whole list below
//!   `FEW_NODES` (a superset: the caller filters); `nodesUnder` and
//!   `nodesNamedLower` filter below it.
//! - A list one of whose nodes ends before it starts has no block index
//!   (`BLOCKS` holds `null`): every line answers the whole list. A node whose
//!   start line is not a number at or above zero does the same in the
//!   reference; the kernel cannot hold such a node (the list is unreadable and
//!   the call defers), so that half of the test is never false here.
//! - A line that is negative or NaN answers the whole list (`!(line >= 0)`);
//!   a fractional line is read by its block (`Math.floor(line / 64)`); a line
//!   past every block, Infinity included, answers nothing.
//! - `nodesUnder` reads every `::` of a qualified name, overlapping ones too
//!   (`a:::b` is under `a` and under `a:`), as `indexOf('::', at + 1)` finds them.
//! - `nodesNamedLower` folds the nodes' names with JavaScript's `toLowerCase`
//!   (all of Unicode, Final_Sigma included) and never the name asked: a caller
//!   that asks with capitals finds nothing.

use super::context::Context;
use super::node::{Node, NodeList, Nodes};
use crate::jsunicode::Tables;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

/// Lines to a block. A block's nodes are those around it and those that start or end in it.
pub const BLOCK_LINES: u32 = 64;

/// Below this many nodes a pass over all of them is as quick.
pub const FEW_NODES: usize = 64;

/// Index entries grouped by key, each group in the order its entries came:
/// a key's run of `flat` (compressed rows, one allocation for the whole table).
pub(crate) struct Groups<K: std::hash::Hash + Eq> {
    spans: HashMap<K, (u32, u32)>,
    flat: Vec<u32>,
}

impl<K: std::hash::Hash + Eq> Groups<K> {
    /// The groups of `(key, entry)` pairs, every group in the pairs' order.
    pub(crate) fn build<Q, I>(pairs: I) -> Groups<K>
    where
        I: Iterator<Item = (Q, u32)>,
        Q: AsKey<K>,
    {
        // First pass: a group number for each key, and each pair's.
        let mut ids: HashMap<K, u32> = HashMap::new();
        let mut counts: Vec<u32> = Vec::new();
        let mut tagged: Vec<(u32, u32)> = Vec::new();
        for (q, entry) in pairs {
            let id = match q.find_in(&ids) {
                Some(id) => id,
                None => {
                    let id = counts.len() as u32;
                    ids.insert(q.into_key(), id);
                    counts.push(0);
                    id
                }
            };
            counts[id as usize] += 1;
            tagged.push((id, entry));
        }
        // Second pass: each group's run, filled in the pairs' order.
        let mut starts = Vec::with_capacity(counts.len());
        let mut at = 0u32;
        for c in &counts {
            starts.push(at);
            at += c;
        }
        let mut cursor = starts.clone();
        let mut flat = vec![0u32; tagged.len()];
        for (id, entry) in tagged {
            let c = &mut cursor[id as usize];
            flat[*c as usize] = entry;
            *c += 1;
        }
        let spans = ids.into_iter().map(|(k, id)| (k, (starts[id as usize], starts[id as usize] + counts[id as usize]))).collect();
        Groups { spans, flat }
    }

    pub(crate) fn span<Q: ?Sized>(&self, key: &Q) -> Option<(u32, u32)>
    where
        K: std::borrow::Borrow<Q>,
        Q: std::hash::Hash + Eq,
    {
        self.spans.get(key).copied()
    }

    pub(crate) fn run(&self, span: (u32, u32)) -> &[u32] {
        &self.flat[span.0 as usize..span.1 as usize]
    }

    pub(crate) fn len(&self) -> usize {
        self.spans.len()
    }

    /// The bytes the table holds, its keys' own included.
    pub(crate) fn bytes(&self, key_bytes: impl Fn(&K) -> usize) -> usize {
        64 + self.spans.capacity() * (std::mem::size_of::<(K, (u32, u32))>() + 1)
            + self.spans.keys().map(key_bytes).sum::<usize>()
            + self.flat.capacity() * 4
    }
}

/// A key a group can be found by without making one (`&str` for a `Box<str>` table).
pub(crate) trait AsKey<K> {
    fn find_in(&self, ids: &HashMap<K, u32>) -> Option<u32>;
    fn into_key(self) -> K;
}

impl AsKey<Box<str>> for &str {
    fn find_in(&self, ids: &HashMap<Box<str>, u32>) -> Option<u32> {
        ids.get(*self).copied()
    }
    fn into_key(self) -> Box<str> {
        self.into()
    }
}

impl AsKey<Box<str>> for String {
    fn find_in(&self, ids: &HashMap<Box<str>, u32>) -> Option<u32> {
        ids.get(self.as_str()).copied()
    }
    fn into_key(self) -> Box<str> {
        self.into_boxed_str()
    }
}

impl AsKey<u32> for u32 {
    fn find_in(&self, ids: &HashMap<u32, u32>) -> Option<u32> {
        ids.get(self).copied()
    }
    fn into_key(self) -> u32 {
        self
    }
}

/// The nodes that reach each block of lines: a dense table where the blocks
/// are about as many as the entries, a map where a few nodes sit far apart (a
/// line of four billion is one block, not sixty million empty ones: the
/// reference's array is sparse there too). The two answer alike.
pub(crate) enum Blocks {
    /// `starts[b]..starts[b + 1]` of `flat` for block `b < starts.len() - 1`.
    Dense { starts: Vec<u32>, flat: Vec<u32> },
    Sparse(Groups<u32>),
}

impl Blocks {
    /// The run of block `b` (`Math.floor(line / 64)`, a whole number at or
    /// above zero, or Infinity): `None` for a block no node reaches, which
    /// the reference answers with `NONE`, as it does a hole of its array.
    fn span(&self, b: f64) -> Option<(u32, u32)> {
        match self {
            Blocks::Dense { starts, .. } => {
                if b < (starts.len() - 1) as f64 {
                    let b = b as usize;
                    let (s, e) = (starts[b], starts[b + 1]);
                    (s < e).then_some((s, e))
                } else {
                    None
                }
            }
            Blocks::Sparse(g) => {
                if b <= u32::MAX as f64 {
                    g.span(&(b as u32))
                } else {
                    None
                }
            }
        }
    }

    fn flat(&self) -> &[u32] {
        match self {
            Blocks::Dense { flat, .. } => flat,
            Blocks::Sparse(g) => &g.flat,
        }
    }

    fn bytes(&self) -> usize {
        match self {
            Blocks::Dense { starts, flat } => 64 + starts.capacity() * 4 + flat.capacity() * 4,
            Blocks::Sparse(g) => g.bytes(|_| 0),
        }
    }
}

/// `blocksOf`: the nodes that reach each block of lines, or `None` when one
/// of them has no lines to go by (it ends before it starts): a caller then
/// reads them all.
fn blocks_of(nodes: &[Rc<Node>]) -> Option<Blocks> {
    // One pass over the nodes for the blocks each reaches: each node is an
    // allocation of its own, and the passes after this one read a compact array.
    let mut spans: Vec<(u32, u32)> = Vec::with_capacity(nodes.len());
    let mut entries: u64 = 0;
    let mut last_block: u32 = 0;
    for n in nodes {
        // `!(n.startLine >= 0)` cannot hold: a line the kernel reads is a u32.
        if n.end_line < n.start_line {
            return None;
        }
        let (first, last) = (n.start_line / BLOCK_LINES, n.end_line / BLOCK_LINES);
        entries += (last - first) as u64 + 1;
        last_block = last_block.max(last);
        spans.push((first, last));
    }
    let blocks = last_block as u64 + 1;
    if nodes.is_empty() || blocks <= 2 * entries + 1024 {
        let width = if nodes.is_empty() { 0 } else { blocks as usize };
        let mut starts = vec![0u32; width + 1];
        for &(first, last) in &spans {
            for b in first..=last {
                starts[b as usize + 1] += 1;
            }
        }
        for b in 1..starts.len() {
            starts[b] += starts[b - 1];
        }
        let mut cursor = starts.clone();
        let mut flat = vec![0u32; entries as usize];
        for (i, &(first, last)) in spans.iter().enumerate() {
            for b in first..=last {
                let c = &mut cursor[b as usize];
                flat[*c as usize] = i as u32;
                *c += 1;
            }
        }
        Some(Blocks::Dense { starts, flat })
    } else {
        Some(Blocks::Sparse(Groups::build(spans.iter().enumerate().flat_map(|(i, &(first, last))| (first..=last).map(move |b| (b, i as u32))))))
    }
}

/// The indexes of one node list, built the first time each is asked, and
/// dropped with the list. `bytes`: what they hold, counted against the
/// thread's budget while the list lives.
#[derive(Default)]
pub struct NodeIndexes {
    blocks: OnceCell<Option<Blocks>>,
    by_name: OnceCell<Groups<Box<str>>>,
    under: OnceCell<Groups<Box<str>>>,
    by_lower_name: OnceCell<LowerIndex>,
    /// synth-utils' `ENCLOSING_FN` and `ENCLOSING_VALUE`: the answer for each
    /// line asked (by `line_key`), the node's index or none.
    pub(crate) enclosing_fn: RefCell<HashMap<u64, Option<u32>>>,
    pub(crate) enclosing_value: RefCell<HashMap<u64, Option<u32>>>,
    pub(crate) bytes: Cell<usize>,
    /// How many indexes were built (test support: an index is never built twice for one list).
    pub(crate) builds: Cell<u32>,
}

impl NodeIndexes {
    /// Count `bytes` more for this list, against the thread's budget.
    pub(crate) fn grew(&self, bytes: usize) {
        self.bytes.set(self.bytes.get() + bytes);
        super::js_context::index_grew(bytes);
    }
}

/// The lower-name index: the tables the names were folded with, and the
/// groups, or None when a name could not be folded exactly with them.
struct LowerIndex {
    tables: Option<&'static Tables>,
    groups: Option<Groups<Box<str>>>,
}

/// Which table of the list's index a [`Picked`] run is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Table {
    Blocks,
    Names,
    Under,
    Lower,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Which {
    /// The very list (`return nodes`).
    All,
    /// A run of a table of the list's index (`blocks[b]`, `byName.get(name)`…).
    Run(Table, u32, u32),
    /// `NONE`.
    Empty,
    /// Indexes into the list, in its order (`nodes.filter(…)`).
    Own(Vec<u32>),
}

/// What a lookup answers: some of a list's nodes, in the list's order.
#[derive(Clone)]
pub struct Picked {
    list: Nodes,
    which: Which,
}

impl Picked {
    fn new(list: &Nodes, which: Which) -> Picked {
        Picked { list: list.clone(), which }
    }

    /// The list the nodes are from.
    pub fn list(&self) -> &Nodes {
        &self.list
    }

    /// Whether the answer is the very list it was asked of (the reference
    /// returns `nodes` itself: below `FEW_NODES`, no line, no name, no block index).
    pub fn is_whole_list(&self) -> bool {
        self.which == Which::All
    }

    /// The indexes into the list, in order; `None` for the whole list.
    pub fn indexes(&self) -> Option<&[u32]> {
        Some(match &self.which {
            Which::All => return None,
            Which::Empty => &[],
            Which::Own(v) => v,
            Which::Run(t, s, e) => {
                let ix = self.list.ix();
                let flat: &[u32] = match t {
                    Table::Blocks => ix.blocks.get().and_then(Option::as_ref).expect("a block table").flat(),
                    Table::Names => &ix.by_name.get().expect("a name table").flat,
                    Table::Under => &ix.under.get().expect("an owner table").flat,
                    Table::Lower => &ix.by_lower_name.get().and_then(|l| l.groups.as_ref()).expect("a lower-name table").flat,
                };
                &flat[*s as usize..*e as usize]
            }
        })
    }

    pub fn len(&self) -> usize {
        self.indexes().map_or(self.list.len(), <[u32]>::len)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The nodes, in the list's order.
    pub fn iter(&self) -> PickedIter<'_> {
        match self.indexes() {
            None => PickedIter::All(self.list.iter()),
            Some(ix) => PickedIter::Some(&self.list, ix.iter()),
        }
    }

    /// The nodes' places in the list, in order.
    pub fn positions(&self) -> Positions<'_> {
        match self.indexes() {
            None => Positions::All(0..self.list.len() as u32),
            Some(ix) => Positions::Some(ix.iter()),
        }
    }

    /// The `i`th node of the answer.
    pub fn get(&self, i: usize) -> Option<&Rc<Node>> {
        match self.indexes() {
            None => self.list.get(i),
            Some(ix) => ix.get(i).map(|&k| &self.list[k as usize]),
        }
    }
}

pub enum PickedIter<'a> {
    All(std::slice::Iter<'a, Rc<Node>>),
    Some(&'a NodeList, std::slice::Iter<'a, u32>),
}

impl<'a> Iterator for PickedIter<'a> {
    type Item = &'a Rc<Node>;
    fn next(&mut self) -> Option<&'a Rc<Node>> {
        match self {
            PickedIter::All(it) => it.next(),
            PickedIter::Some(list, it) => it.next().map(|&k| &list[k as usize]),
        }
    }
}

pub enum Positions<'a> {
    All(std::ops::Range<u32>),
    Some(std::slice::Iter<'a, u32>),
}

impl Iterator for Positions<'_> {
    type Item = u32;
    fn next(&mut self) -> Option<u32> {
        match self {
            Positions::All(r) => r.next(),
            Positions::Some(it) => it.next().copied(),
        }
    }
}

fn blocks(list: &NodeList) -> Option<&Blocks> {
    let ix = list.ix();
    if ix.blocks.get().is_none() {
        let b = blocks_of(list);
        let bytes = b.as_ref().map_or(16, Blocks::bytes);
        let _ = ix.blocks.set(b);
        ix.builds.set(ix.builds.get() + 1);
        ix.grew(bytes);
    }
    ix.blocks.get().unwrap().as_ref()
}

fn groups<'l>(list: &'l NodeList, cell: impl Fn(&NodeIndexes) -> &OnceCell<Groups<Box<str>>>, build: impl FnOnce(&NodeList) -> Groups<Box<str>>) -> &'l Groups<Box<str>> {
    let ix = list.ix();
    let c = cell(ix);
    if c.get().is_none() {
        let g = build(list);
        let bytes = g.bytes(|k| k.len());
        let _ = c.set(g);
        ix.builds.set(ix.builds.get() + 1);
        ix.grew(bytes);
    }
    cell(list.ix()).get().unwrap()
}

/// `nodesAroundLine(context, filePath, line)`: every node of `filePath` whose
/// lines reach the block `line` is in, in the order `getNodesInFile` gives
/// them. A superset of the nodes that hold `line`: a caller filters these
/// exactly as it filtered all of the file's nodes.
pub fn nodes_around_line(context: &dyn Context, file_path: &str, line: f64) -> Picked {
    nodes_around_line_in(&context.get_nodes_in_file(file_path), line)
}

/// `nodesAroundLineIn(nodes, line)`: nodesAroundLine for a list already in hand.
pub fn nodes_around_line_in(nodes: &Nodes, line: f64) -> Picked {
    // `nodes.length < FEW_NODES || !(line >= 0)`: NaN fails `line >= 0.0` too.
    if nodes.len() < FEW_NODES || !(line >= 0.0) {
        return Picked::new(nodes, Which::All);
    }
    let Some(blocks) = blocks(nodes) else {
        return Picked::new(nodes, Which::All);
    };
    // `blocks[Math.floor(line / BLOCK_LINES)] ?? NONE`.
    match blocks.span((line / BLOCK_LINES as f64).floor()) {
        Some((s, e)) => Picked::new(nodes, Which::Run(Table::Blocks, s, e)),
        None => Picked::new(nodes, Which::Empty),
    }
}

/// `nodesNamed(context, filePath, name)`: the nodes of `filePath` named
/// `name`, in the file's order; the whole list below `FEW_NODES` or for no
/// name (`typeof name !== 'string'`: `None`).
pub fn nodes_named(context: &dyn Context, file_path: &str, name: Option<&str>) -> Picked {
    nodes_named_in(&context.get_nodes_in_file(file_path), name)
}

/// `nodesNamedIn(nodes, name)`.
pub fn nodes_named_in(nodes: &Nodes, name: Option<&str>) -> Picked {
    let Some(name) = name else {
        return Picked::new(nodes, Which::All);
    };
    if nodes.len() < FEW_NODES {
        return Picked::new(nodes, Which::All);
    }
    let by_name = groups(nodes, |ix| &ix.by_name, |list| Groups::build(list.iter().enumerate().map(|(i, n)| (n.name.as_str(), i as u32))));
    match by_name.span(name) {
        Some((s, e)) => Picked::new(nodes, Which::Run(Table::Names, s, e)),
        None => Picked::new(nodes, Which::Empty),
    }
}

/// `nodesUnder(context, filePath, qualifiedName)`: the nodes whose qualified
/// name starts with `qualifiedName::`, in the file's order.
pub fn nodes_under(context: &dyn Context, file_path: &str, qualified_name: &str) -> Picked {
    nodes_under_in(&context.get_nodes_in_file(file_path), qualified_name)
}

/// Each owner a qualified name spells: what stands before each of its `::`,
/// overlapping ones too (`indexOf('::', at + 1)`). `::` is two ASCII units,
/// so a byte offset of the UTF-8 text cuts it where the unit offset does.
fn owners(qualified_name: &str) -> impl Iterator<Item = &str> {
    let b = qualified_name.as_bytes();
    (0..b.len().saturating_sub(1)).filter(move |&at| b[at] == b':' && b[at + 1] == b':').map(move |at| &qualified_name[..at])
}

/// nodesUnder for a list already in hand (the reference's body, on `nodes`).
pub fn nodes_under_in(nodes: &Nodes, qualified_name: &str) -> Picked {
    if nodes.len() < FEW_NODES {
        // `nodes.filter((n) => n.qualifiedName.startsWith(`${qualifiedName}::`))`.
        let own = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.qualified_name.strip_prefix(qualified_name).is_some_and(|rest| rest.starts_with("::")))
            .map(|(i, _)| i as u32)
            .collect();
        return Picked::new(nodes, Which::Own(own));
    }
    let under = groups(nodes, |ix| &ix.under, |list| Groups::build(list.iter().enumerate().flat_map(|(i, n)| owners(&n.qualified_name).map(move |o| (o, i as u32)))));
    match under.span(qualified_name) {
        Some((s, e)) => Picked::new(nodes, Which::Run(Table::Under, s, e)),
        None => Picked::new(nodes, Which::Empty),
    }
}

/// `nodesNamedLower(context, filePath, lowerName)`: the nodes whose name,
/// lowercased, is `lowerName`, in the file's order. `None`: not exact (a name
/// of the file is outside ASCII and the kernel holds no case table for the
/// running Node's Unicode version); a port defers the call to the reference.
pub fn nodes_named_lower(context: &dyn Context, file_path: &str, lower_name: &str) -> Option<Picked> {
    nodes_named_lower_in(&context.get_nodes_in_file(file_path), lower_name)
}

/// nodesNamedLower for a list already in hand, with the running Node's tables.
pub fn nodes_named_lower_in(nodes: &Nodes, lower_name: &str) -> Option<Picked> {
    nodes_named_lower_in_with(crate::jsunicode::runtime(), nodes, lower_name)
}

/// Every name of the list folded as `toLowerCase()` folds it with `tables`
/// (ASCII needs none), or None when one of them cannot be folded exactly.
/// Never Rust's own `to_lowercase`: its tables follow the Rust release's Unicode.
fn lower_names(nodes: &[Rc<Node>], tables: Option<&'static Tables>) -> Option<Vec<String>> {
    let mut out = Vec::with_capacity(nodes.len());
    for n in nodes {
        if n.name.is_ascii() {
            out.push(n.name.to_ascii_lowercase());
            continue;
        }
        let units: Vec<u16> = n.name.encode_utf16().collect();
        let folded = crate::jsstring::to_lower_case_with(tables, &units)?;
        out.push(String::from_utf16(&folded).expect("a well-formed name stays well-formed"));
    }
    Some(out)
}

fn same_tables(a: Option<&'static Tables>, b: Option<&'static Tables>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => std::ptr::eq(a, b),
        _ => false,
    }
}

/// nodesNamedLower with the case tables given (`jsunicode::tables_for`):
/// `None` when a name of the list is outside ASCII and `tables` is `None`.
/// The list's index remembers the tables it was folded with; a list asked
/// with other tables (a test asking for a version, never the route: a process
/// has one) is answered by a pass and keeps nothing.
pub fn nodes_named_lower_in_with(tables: Option<&'static Tables>, nodes: &Nodes, lower_name: &str) -> Option<Picked> {
    let pass = |folded: Vec<String>| Picked::new(nodes, Which::Own(folded.iter().enumerate().filter(|(_, f)| *f == lower_name).map(|(i, _)| i as u32).collect()));
    if nodes.len() < FEW_NODES {
        return Some(pass(lower_names(nodes, tables)?));
    }
    let ix = nodes.ix();
    if ix.by_lower_name.get().is_none() {
        let groups = lower_names(nodes, tables).map(|folded| Groups::build(folded.into_iter().enumerate().map(|(i, f)| (f, i as u32))));
        let bytes = groups.as_ref().map_or(16, |g| g.bytes(|k| k.len()));
        let _ = ix.by_lower_name.set(LowerIndex { tables, groups });
        ix.builds.set(ix.builds.get() + 1);
        ix.grew(bytes);
    }
    let index = ix.by_lower_name.get().unwrap();
    if !same_tables(index.tables, tables) {
        return Some(pass(lower_names(nodes, tables)?));
    }
    // A name the tables could not fold: no index, and no exact answer.
    let by_lower = index.groups.as_ref()?;
    Some(match by_lower.span(lower_name) {
        Some((s, e)) => Picked::new(nodes, Which::Run(Table::Lower, s, e)),
        None => Picked::new(nodes, Which::Empty),
    })
}

// ---------------------------------------------------------------------------
// Test support

/// One answer as the proof writes it: `L` for the very list, else the
/// indexes, comma-joined (empty for none).
pub(crate) fn picked_text(p: &Picked) -> String {
    match p.indexes() {
        None => "L".into(),
        Some(ix) => ix.iter().map(u32::to_string).collect::<Vec<_>>().join(","),
    }
}

/// One query of a step on `list`, its answer as the proof writes it.
pub(crate) fn node_query(list: &Nodes, step: &str, q: &str) -> Result<String, String> {
    let at = |found: Option<u32>| found.map_or_else(|| "null".to_string(), |i| i.to_string());
    Ok(match step {
        "nodesAroundLineIn" => picked_text(&nodes_around_line_in(list, number_arg(q)?)),
        "nodesNamedIn" => picked_text(&nodes_named_in(list, name_arg(q)?.as_deref())),
        "nodesUnder" => picked_text(&nodes_under_in(list, &name_arg(q)?.ok_or("no name")?)),
        "nodesNamedLower" => nodes_named_lower_in(list, &name_arg(q)?.ok_or("no name")?).map_or_else(|| "!".to_string(), |p| picked_text(&p)),
        "enclosingFn" => at(super::synth_utils::enclosing_fn_at(list, number_arg(q)?)),
        "enclosingValue" => at(super::synth_utils::enclosing_value_at(list, number_arg(q)?)),
        "isObjectDataMember" => {
            list.iter().enumerate().filter(|(_, n)| super::object_members::is_object_data_member(n)).map(|(i, _)| i.to_string()).collect::<Vec<_>>().join(",")
        }
        // `nodesNamedLower@<version>`: with that Unicode version's case tables (none held: not exact).
        other => match other.strip_prefix("nodesNamedLower@") {
            Some(version) => nodes_named_lower_in_with(crate::jsunicode::tables_for(version), list, &name_arg(q)?.ok_or("no name")?)
                .map_or_else(|| "!".to_string(), |p| picked_text(&p)),
            None => return Err(format!("no step {other}")),
        },
    })
}

/// The steps this module answers, on a packed node list (`data`), with the
/// queries in `arg`, one per line: a number for a line (any number
/// JavaScript writes: `NaN`, `Infinity`, `-0`, a fraction), a JSON string for
/// a name, `null` for no name. The answers one per line: `L` for the very
/// list, else the places in it, comma-joined; `null` or a place for
/// `enclosingFn` / `enclosingValue`.
///
/// - `nodesAroundLineIn`, `nodesNamedIn`, `nodesUnder`, `nodesNamedLower`,
///   `enclosingFn`, `enclosingValue`: each query of `arg` that step (the
///   `_in` bodies on the list for the two the reference only has in their
///   context form: `getNodesInFile`'s list is the list).
/// - `nodeSteps`: lines of `<step>\t<query>`, every step on the same list in
///   turn (`isObjectDataMember` too, its query empty).
/// - `nodeIndexBuilds`: the same lines, then how many indexes they built on
///   the list and their bytes.
/// - `nodeLookupTimes`: `arg` the step, the passes and the queries, a line
///   each: the nanoseconds of the first query (the index built) and of the
///   passes over the queries after it, and the queries run.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let steps = ["nodesAroundLineIn", "nodesNamedIn", "nodesUnder", "nodesNamedLower", "nodeSteps", "nodeIndexBuilds", "nodeLookupTimes"];
    if !steps.contains(&name) {
        return None;
    }
    let run = || -> Result<String, String> {
        let list: Nodes = Rc::new(NodeList::new(super::node::decode_nodes(data)?));
        let lines = arg.split('\n').filter(|q| !q.is_empty());
        match name {
            "nodeSteps" | "nodeIndexBuilds" => {
                let mut out = Vec::new();
                for line in lines {
                    let (step, q) = line.split_once('\t').unwrap_or((line, ""));
                    out.push(node_query(&list, step, q)?);
                }
                if name == "nodeIndexBuilds" {
                    return Ok(format!("{} {}", list.ix().builds.get(), list.ix().bytes.get()));
                }
                Ok(out.join("\n"))
            }
            "nodeLookupTimes" => {
                let mut it = arg.split('\n');
                let step = it.next().ok_or("no step")?;
                let passes: usize = it.next().and_then(|p| p.parse().ok()).ok_or("no passes")?;
                // Read before the clock starts: a port holds its line or name already.
                let lines_step = matches!(step, "nodesAroundLineIn" | "enclosingFn" | "enclosingValue");
                let queries: Vec<TimedQuery> = it
                    .filter(|q| !q.is_empty())
                    .map(|q| Ok(if lines_step { TimedQuery::Line(number_arg(q)?) } else { TimedQuery::Name(name_arg(q)?) }))
                    .collect::<Result<_, String>>()?;
                let first = queries.first().ok_or("no query")?;
                let t0 = std::time::Instant::now();
                std::hint::black_box(time_query(&list, step, first)?);
                let built = t0.elapsed().as_nanos();
                let t1 = std::time::Instant::now();
                let mut count = 0usize;
                for _ in 0..passes {
                    for q in &queries {
                        std::hint::black_box(time_query(&list, step, q)?);
                        count += 1;
                    }
                }
                Ok(format!("{} {} {}", built, t1.elapsed().as_nanos(), count))
            }
            _ => Ok(lines.map(|q| node_query(&list, name, q)).collect::<Result<Vec<_>, String>>()?.join("\n")),
        }
    };
    Some(run())
}

enum TimedQuery {
    Line(f64),
    Name(Option<String>),
}

/// A query timed as a port asks it: the answer's length read, nothing written out.
fn time_query(list: &Nodes, step: &str, q: &TimedQuery) -> Result<usize, String> {
    let (line, name) = match q {
        TimedQuery::Line(l) => (*l, None),
        TimedQuery::Name(n) => (0.0, n.as_deref()),
    };
    Ok(match step {
        "nodesAroundLineIn" => nodes_around_line_in(list, line).len(),
        "nodesNamedIn" => nodes_named_in(list, name).len(),
        "nodesUnder" => nodes_under_in(list, name.unwrap_or_default()).len(),
        "nodesNamedLower" => nodes_named_lower_in(list, name.unwrap_or_default()).map_or(0, |p| p.len()),
        "enclosingFn" => super::synth_utils::enclosing_fn_at(list, line).map_or(0, |i| i as usize),
        "enclosingValue" => super::synth_utils::enclosing_value_at(list, line).map_or(0, |i| i as usize),
        other => return Err(format!("no step {other}")),
    })
}

/// A number as JavaScript's `String(number)` writes it (`NaN`, `Infinity`, `-0` read as such).
pub(crate) fn number_arg(q: &str) -> Result<f64, String> {
    match q.trim() {
        "NaN" => Ok(f64::NAN),
        "Infinity" => Ok(f64::INFINITY),
        "-Infinity" => Ok(f64::NEG_INFINITY),
        t => t.parse::<f64>().map_err(|_| format!("not a number: {t:?}")),
    }
}

/// A JSON string, or `null` for none.
pub(crate) fn name_arg(q: &str) -> Result<Option<String>, String> {
    match super::json::parse(q)? {
        super::json::Json::Null => Ok(None),
        super::json::Json::Str(s) => Ok(Some(s)),
        _ => Err(format!("not a name: {q}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(i: usize, kind: &'static str, name: &str, qn: &str, start: u32, end: u32) -> Rc<Node> {
        let mut n = Node::new(&format!("n{i}"), kind, name, qn, "f.ts", "typescript");
        n.start_line = start;
        n.end_line = end;
        n.origin.index = i as u32;
        Rc::new(n)
    }

    fn list(nodes: Vec<Rc<Node>>) -> Nodes {
        Rc::new(NodeList::new(nodes))
    }

    /// What the reference's pass over all of the list finds: the nodes that hold `line`.
    fn holding(p: &Picked, line: f64) -> Vec<u32> {
        p.iter().filter(|n| (n.start_line as f64) <= line && (n.end_line as f64) >= line).map(|n| n.origin.index).collect()
    }

    #[test]
    fn a_line_is_looked_for_in_its_block() {
        let mut v = vec![node(0, "file", "f", "f", 0, 1000)];
        for i in 1..200 {
            v.push(node(i, "method", "m", "A::m", (i * 5) as u32, (i * 5 + 3) as u32));
        }
        let l = list(v);
        for line in [0.0, 1.0, 63.0, 64.0, 63.5, 127.0, 128.0, 999.0, 1000.0, 1001.0, 5000.0] {
            let all: Vec<u32> = l.iter().filter(|n| (n.start_line as f64) <= line && (n.end_line as f64) >= line).map(|n| n.origin.index).collect();
            assert_eq!(holding(&nodes_around_line_in(&l, line), line), all, "line {line}");
        }
        assert!(nodes_around_line_in(&l, 500.0).len() < 30);
        assert!(nodes_around_line_in(&l, -1.0).is_whole_list());
        assert!(nodes_around_line_in(&l, f64::NAN).is_whole_list());
        assert!(nodes_around_line_in(&l, f64::INFINITY).is_empty());
        assert!(nodes_around_line_in(&l, 1e300).is_empty());
        assert_eq!(l.ix().builds.get(), 1, "built once for every line asked");
    }

    #[test]
    fn a_node_that_ends_before_it_starts_leaves_no_block_index() {
        let mut v: Vec<Rc<Node>> = (0..100).map(|i| node(i, "method", "m", "m", i as u32, i as u32 + 1)).collect();
        v[50] = node(50, "method", "m", "m", 40, 12);
        let l = list(v);
        assert!(nodes_around_line_in(&l, 45.0).is_whole_list());
        // Below FEW_NODES nothing is built.
        let few = list((0..10).map(|i| node(i, "method", "m", "m", 1, 2)).collect());
        assert!(nodes_around_line_in(&few, 1.0).is_whole_list());
        assert_eq!(few.ix().builds.get(), 0);
    }

    #[test]
    fn far_apart_lines_take_a_map_and_answer_alike() {
        let mut v: Vec<Rc<Node>> = (0..70).map(|i| node(i, "method", "m", "m", i as u32, i as u32)).collect();
        v.push(node(70, "method", "far", "far", 4_000_000_000, 4_000_000_010));
        let l = list(v);
        let p = nodes_around_line_in(&l, 4_000_000_005.0);
        assert_eq!(p.indexes().unwrap(), &[70]);
        assert!(matches!(l.ix().blocks.get(), Some(Some(Blocks::Sparse(_)))));
        assert_eq!(nodes_around_line_in(&l, 3.0).indexes().unwrap(), (0..64).collect::<Vec<u32>>().as_slice(), "block 0");
        assert_eq!(holding(&nodes_around_line_in(&l, 3.0), 3.0), vec![3]);
        assert!(nodes_around_line_in(&l, 2_000_000_000.0).is_empty());
    }

    #[test]
    fn names_owners_and_lower_names_in_the_list_order() {
        let names = ["index", "Index", "INDEX", "show", "", "toString", "ΣΑΣ", "σας"];
        let owners = ["App", "App::Users", "a:", "", "App::User"];
        for count in [10usize, 63, 64, 300] {
            let v: Vec<Rc<Node>> = (0..count)
                .map(|i| {
                    let name = names[i % names.len()];
                    let owner = owners[(i / 3) % owners.len()];
                    let qn = if owner.is_empty() { name.to_string() } else { format!("{owner}::{name}") };
                    node(i, "method", name, &qn, i as u32, i as u32)
                })
                .collect();
            let l = list(v.clone());
            for name in names.iter().copied().chain(["nothing", "σας"]) {
                let want: Vec<u32> = v.iter().filter(|n| n.name == name).map(|n| n.origin.index).collect();
                let got: Vec<u32> = nodes_named_in(&l, Some(name)).iter().filter(|n| n.name == name).map(|n| n.origin.index).collect();
                assert_eq!(got, want, "{name} in {count}");
                let t = crate::jsunicode::tables_for("16.0");
                let lower = |s: &str| String::from_utf16(&crate::jsstring::to_lower_case_with(t, &s.encode_utf16().collect::<Vec<u16>>()).unwrap()).unwrap();
                let low = lower(name);
                let want: Vec<u32> = v.iter().filter(|n| lower(&n.name) == low).map(|n| n.origin.index).collect();
                let got = nodes_named_lower_in_with(t, &l, &low).unwrap();
                assert_eq!(got.iter().map(|n| n.origin.index).collect::<Vec<_>>(), want, "lower {low} in {count}");
                // With no table for the running version, a name outside ASCII makes the lookup not exact.
                assert!(nodes_named_lower_in_with(None, &l, &low).is_none(), "no table, {count}");
            }
            for owner in owners.iter().copied().chain(["App::", "a", "Nothing"]) {
                let want: Vec<u32> = v.iter().filter(|n| n.qualified_name.starts_with(&format!("{owner}::"))).map(|n| n.origin.index).collect();
                assert_eq!(nodes_under_in(&l, owner).iter().map(|n| n.origin.index).collect::<Vec<_>>(), want, "under {owner:?} in {count}");
            }
            assert!(nodes_named_in(&l, None).is_whole_list());
        }
    }

    /// U+A7CE lowercases to U+A7CF under Unicode 17.0 and to itself under 16.0;
    /// under a version the kernel holds no table for, a name outside ASCII is refused.
    #[test]
    fn a_name_outside_ascii_folds_by_the_version_or_is_refused() {
        for count in [10usize, 100] {
            let mut v: Vec<Rc<Node>> = (0..count).map(|i| node(i, "method", &format!("Name{i}"), "q", i as u32, i as u32)).collect();
            v.push(node(count, "method", "\u{A7CE}", "q", 0, 0));
            let l = list(v);
            let ask = |version: &str, q: &str| nodes_named_lower_in_with(crate::jsunicode::tables_for(version), &l, q).map(|p| p.indexes().unwrap().to_vec());
            assert_eq!(ask("17.0", "\u{A7CF}"), Some(vec![count as u32]), "{count}");
            assert_eq!(ask("16.0", "\u{A7CF}"), Some(vec![]), "{count}");
            assert_eq!(ask("16.0", "\u{A7CE}"), Some(vec![count as u32]), "{count}");
            assert_eq!(ask("15.1", "name3"), None, "an unheld version, {count}");
            assert_eq!(ask("17.0", "name3"), Some(vec![3]), "{count}");
            // An all-ASCII list needs no table.
            let ascii = list((0..count).map(|i| node(i, "method", &format!("Name{i}"), "q", i as u32, i as u32)).collect());
            assert_eq!(nodes_named_lower_in_with(None, &ascii, "name3").map(|p| p.indexes().unwrap().to_vec()), Some(vec![3]));
        }
    }

    #[test]
    fn overlapping_colons_spell_every_owner() {
        assert_eq!(owners("a:::b").collect::<Vec<_>>(), vec!["a", "a:"]);
        assert_eq!(owners("::x").collect::<Vec<_>>(), vec![""]);
        assert_eq!(owners("é::ü::z").collect::<Vec<_>>(), vec!["é", "é::ü"]);
        assert_eq!(owners(":").count(), 0);
    }

    /// Two lists never share an index, whatever their handles.
    #[test]
    fn each_list_has_its_own_index() {
        let a = list((0..100).map(|i| node(i, "method", "a", "a", i as u32, i as u32)).collect());
        let b = list((0..100).map(|i| node(i, "method", "b", "b", 200 + i as u32, 200 + i as u32)).collect());
        assert_eq!(nodes_named_in(&a, Some("a")).len(), 100);
        assert_eq!(nodes_named_in(&b, Some("a")).len(), 0);
        assert_eq!(holding(&nodes_around_line_in(&a, 5.0), 5.0), vec![5]);
        assert!(nodes_around_line_in(&b, 5.0).is_empty());
    }

    /// An index's bytes count while its list lives, and go with it.
    #[test]
    fn index_bytes_go_with_the_list() {
        let before = super::super::js_context::index_bytes();
        {
            let a = list((0..1000).map(|i| node(i, "method", &format!("n{i}"), &format!("A::n{i}"), i as u32, i as u32 + 3)).collect());
            nodes_around_line_in(&a, 10.0);
            nodes_named_in(&a, Some("n3"));
            nodes_under_in(&a, "A");
            nodes_named_lower_in(&a, "n3").unwrap();
            assert_eq!(a.ix().builds.get(), 4);
            assert!(a.ix().bytes.get() > 4 * 1000);
            assert_eq!(super::super::js_context::index_bytes(), before + a.ix().bytes.get());
        }
        assert_eq!(super::super::js_context::index_bytes(), before);
    }

    #[test]
    fn the_context_forms_read_get_nodes_in_file() {
        let mut c = super::super::data_context::DataContext::default();
        for i in 0..80 {
            let mut n = (*node(i, "method", if i % 2 == 0 { "even" } else { "Odd" }, &format!("K::{i}"), i as u32, i as u32)).clone();
            n.file_path = if i < 70 { "a.ts".into() } else { "b.ts".into() };
            c.nodes.push(Rc::new(n));
        }
        assert_eq!(nodes_named(&c, "a.ts", Some("even")).len(), 35);
        assert!(nodes_named(&c, "b.ts", Some("even")).is_whole_list());
        assert_eq!(nodes_named_lower(&c, "a.ts", "odd").unwrap().len(), 35);
        assert_eq!(nodes_under(&c, "a.ts", "K").len(), 70);
        assert_eq!(holding(&nodes_around_line(&c, "a.ts", 7.0), 7.0), vec![7]);
    }
}
