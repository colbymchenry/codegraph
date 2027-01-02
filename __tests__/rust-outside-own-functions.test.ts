/**
 * A type of std or another crate has functions and impls of its own, beside the
 * ones a project adds by a trait:
 * - `Bytes::from("x")` is the bytes crate's impl, not the project's `impl
 *   From<Reason> for Bytes`, and where the argument's type can't be told the
 *   project's is a guess;
 * - a type's own method comes before a trait's of the same name, so `fn len(&self)
 *   -> usize { self.len() }` in an impl for `Vec` is no call to itself.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

async function index(lib: string): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-outside-own-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nparcel = "1"\nother = "1"\n');
  fs.writeFileSync(path.join(root, 'src/lib.rs'), lib);
  return (cg = await CodeGraph.init(root, { index: true }));
}

/** What the function on a line that ends with `// NAME` calls or passes on: `name@line`, with `?` after one that isn't sure. */
function calls(graph: CodeGraph, lib: string, mark: string): string[] {
  const line = lib.split('\n').findIndex((l) => l.trimEnd().endsWith(`// ${mark}`)) + 1;
  const node = graph.getNodesInFile('src/lib.rs').find((n) => (n.kind === 'function' || n.kind === 'method') && n.startLine === line)!;
  return [...new Set(graph.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls' || e.metadata?.fnRef).map((e) => {
    const target = graph.getNode(e.target)!;
    return `${target.name}@${lib.split('\n')[target.startLine - 1]!.split('// ')[1]}${((e.metadata?.confidence as number | undefined) ?? 1) < 0.8 ? '?' : ''}`;
  }))].sort();
}

describe('a trait\'s associated function on a type from outside the project', () => {
  const lib = `
use parcel::{Bytes, Crate};
pub struct Reason(u8);
pub struct Plain;
impl From<Reason> for Bytes {
    fn from(r: Reason) -> Self { Bytes::new() } // impl
}
impl TryFrom<Plain> for Crate {
    type Error = ();
    fn try_from(p: Plain) -> Result<Self, ()> { Err(()) } // try
}
fn text() -> Bytes { Bytes::from("x") } // text
fn list() -> Bytes { Bytes::from(vec![1u8, 2]) } // list
fn owned(s: String) -> Bytes { Bytes::from(s) } // owned
fn known(r: Reason) -> Bytes { Bytes::from(r) } // known
fn made() -> Bytes { let r = Reason(3); Bytes::from(r) } // made
fn unknown(c: &Crate) -> Bytes { Bytes::from(c.reason()) } // unknown
fn passed(all: Vec<Reason>) -> Vec<Bytes> { all.into_iter().map(Bytes::from).collect() } // passed
fn texts(all: Vec<String>) -> Vec<Bytes> { all.into_iter().map(Bytes::from).collect() } // texts
fn wrong(s: &str) { Crate::try_from(s); } // wrong
fn right(p: Plain) { Crate::try_from(p); } // right
`;

  it('is the project\'s impl only where the argument is for it', async () => {
    const graph = await index(lib);
    for (const fn of ['text', 'list', 'owned', 'wrong', 'texts']) expect(calls(graph, lib, fn), fn).toEqual([]);
    for (const fn of ['known', 'made', 'passed']) expect(calls(graph, lib, fn), fn).toEqual(['from@impl']);
    expect(calls(graph, lib, 'right')).toEqual(['try_from@try']);
  });

  it('is a guess where the argument\'s type can\'t be told', async () => {
    const graph = await index(lib);
    expect(calls(graph, lib, 'unknown')).toEqual(['from@impl?']);
  });
});

describe('a method that a type from outside the project has itself', () => {
  it('comes before the one a trait of the project\'s gives it', async () => {
    const lib = `
use std::collections::VecDeque;
use parcel::{Bits, Timer};
pub trait Store { fn len(&self) -> usize; fn shrink_to(&mut self, n: usize); fn half(&self) -> usize; fn rotate_left(&mut self, n: usize); fn pow(self, n: u32) -> Self; fn clear(&mut self); fn is_set(&self, at: usize) -> bool; fn reset(&mut self, n: u8); }
impl<T> Store for Vec<T> {
    fn len(&self) -> usize { self.len() } // vec_len
    fn shrink_to(&mut self, n: usize) { self.shrink_to(n + 1) } // vec_shrink
    fn half(&self) -> usize { self.len() / 2 } // vec_half
}
impl Store for String {
    fn len(&self) -> usize { self.len() } // string_len
}
impl<T> Store for VecDeque<T> {
    fn rotate_left(&mut self, n: usize) { self.rotate_left(n) } // deque_rotate
}
impl Store for u32 {
    fn pow(self, n: u32) -> u32 { self.pow(n) } // int_pow
}
impl Store for Bits {
    fn clear(&mut self) { self.clear(); } // bits_clear
    fn is_set(&self, at: usize) -> bool { self.is_set(at) } // bits_set
}
impl Store for Timer {
    fn reset(&mut self, n: u8) { Self::reset(self, n.into()) } // timer_reset
}
fn outside(v: &Vec<u8>, s: String, b: &Bits, n: u32) { v.len(); s.len(); b.is_set(1); n.pow(2); } // outside
fn added(v: Vec<u8>) { v.half(); } // added
`;
    const graph = await index(lib);
    for (const fn of ['vec_len', 'vec_shrink', 'vec_half', 'string_len', 'deque_rotate', 'int_pow', 'bits_clear', 'bits_set', 'timer_reset', 'outside']) {
      expect(calls(graph, lib, fn), fn).toEqual([]);
    }
    expect(calls(graph, lib, 'added')).toEqual(['half@vec_half']);
  });

  it('is not one it lacks: a trait\'s method that calls itself keeps the call', async () => {
    const lib = `
use parcel::Tree;
pub struct Item { kids: Vec<Item> }
pub trait Walk { fn walk(&self) -> usize; fn drain_all(&mut self); fn depth(&self, n: usize) -> usize; fn first(&self) -> Option<u8>; }
impl Walk for Vec<Item> {
    fn walk(&self) -> usize { self.iter().map(|i| i.kids.walk()).sum() } // walk
    fn drain_all(&mut self) { if self.pop().is_some() { self.drain_all(); } } // drain_all
    fn depth(&self, n: usize) -> usize { if n == 0 { 0 } else { self.depth(n - 1) } } // depth
    fn first(&self) -> Option<u8> { None } // first
}
impl Walk for Tree {
    fn depth(&self, n: usize) -> usize { if n == 0 { 0 } else { self.depth(n - 1) } } // tree_depth
    fn drain_all(&mut self) { if self.pop() { self.drain_all(); } } // tree_drain
}
impl Walk for Item {
    fn walk(&self) -> usize { self.walk() } // item_walk
}
fn by_trait(v: Vec<Item>) { v.first(); } // by_trait
`;
    const graph = await index(lib);
    for (const fn of ['walk', 'drain_all', 'depth']) expect(calls(graph, lib, fn), fn).toEqual([`${fn}@${fn}`]);
    expect(calls(graph, lib, 'item_walk')).toEqual(['walk@item_walk']);
    // Another crate's type may have one: the link says that it isn't sure.
    expect(calls(graph, lib, 'tree_depth')).toEqual(['depth@tree_depth?']);
    expect(calls(graph, lib, 'tree_drain')).toEqual(['drain_all@tree_drain?']);
    // The slice's comes after what a trait gives the `Vec`.
    expect(calls(graph, lib, 'by_trait')).toEqual(['first@first']);
  });
});

describe('a conversion the project has several of', () => {
  it('is the one for the crate that the value came from, as a guess', async () => {
    const lib = `
use std::sync::Arc;
use parcel::{Id, Repo};
pub struct Mine;
impl From<Id> for Mine {
    fn from(i: Id) -> Self { Mine } // id
}
impl From<other::Id> for Mine {
    fn from(i: other::Id) -> Self { Mine } // other
}
impl From<Arc<Id>> for Mine {
    fn from(i: Arc<Id>) -> Self { Mine } // arc
}
fn handed(r: &Repo) { r.each(|i| { Mine::from(*i); }); } // handed
fn built() { let i = parcel::Builder::new().id(3).finish(); Mine::from(i); } // built
fn from_other() { Mine::from(other::newest()); } // from_other
fn known(i: Arc<Id>) { Mine::from(i); } // known
fn untold() { Mine::from(made!()); } // untold
`;
    const graph = await index(lib);
    expect(calls(graph, lib, 'handed')).toEqual(['from@id?']);
    expect(calls(graph, lib, 'built')).toEqual(['from@id?']);
    expect(calls(graph, lib, 'from_other')).toEqual(['from@other?']);
    expect(calls(graph, lib, 'known')).toEqual(['from@arc']);
    expect(calls(graph, lib, 'untold')).toEqual([]);
  });

  it('is the one this kind of host has, where each has one', async () => {
    const lib = `
pub struct Handle;
pub trait Fd {} pub trait Sock {}
#[cfg(windows)]
impl<'a, S: Sock> From<&'a S> for Handle {
    fn from(s: &'a S) -> Self { Handle } // windows
}
#[cfg(unix)]
impl<'a, S: Fd> From<&'a S> for Handle {
    fn from(s: &'a S) -> Self { Handle } // unix
}
fn open(s: &parcel::Socket) { Handle::from(s); } // open
`;
    const graph = await index(lib);
    expect(calls(graph, lib, 'open').map((c) => c.replace('?', ''))).toEqual(['from@unix']);
  });
});

describe('a trait\'s method that takes `self` in an `Arc`', () => {
  it('is found on a trait object in one, with the trait not in scope', async () => {
    const lib = `
pub mod crypto { pub trait Config { fn start(self: std::sync::Arc<Self>, n: u8) -> u8; } } // crypto
pub mod other { pub trait Config { fn start(self: std::sync::Arc<Self>) -> u8; } } // other
pub struct Held { config: std::sync::Arc<dyn crypto::Config> }
impl Held {
    fn go(&self) -> u8 { self.config.clone().start(1) } // go
}
`;
    const graph = await index(lib);
    expect(calls(graph, lib, 'go')).toEqual(['start@crypto']);
  });
});

describe('a call whose target takes some looking for', () => {
  it('is a trait\'s where a function has the method, by an impl that a macro writes', async () => {
    const lib = `
pub trait Handler: Sized { fn wrapped(self) -> Held<Self>; } // handler
pub trait Reply {}
pub struct Held<H, L = ()>(H, L);
impl<H: Handler, L: other::Layer<H>> Handler for Held<H, L> where L::Service: other::Service, <L::Service as other::Service>::Reply: Reply {
    fn wrapped(self) -> Held<Self> { Held(self, ()) } // held
}
macro_rules! handlers { ($($t:ident),*) => { impl<F, $($t),*> Handler for F where F: Fn($($t),*) + other::Marker { fn wrapped(self) -> Held<F> { Held(self, ()) } } }; }
all_of!(handlers);
fn page() {}
fn route() { page.wrapped(); page.clone(); } // route
fn twice() { let h = page.wrapped(); h.wrapped(); } // twice
`;
    const graph = await index(lib);
    expect(calls(graph, lib, 'route')).toEqual(['wrapped@handler?']);
    expect(calls(graph, lib, 'twice')).toEqual(['wrapped@handler?', 'wrapped@held?']);
  });

  it('is found by a name that is a keyword elsewhere, and through a bound of another crate\'s on std\'s types', async () => {
    const lib = `
pub struct Reader;
impl Reader {
    fn r#async(n: u8) -> Reader { Reader } // async
}
pub struct With<P>(P);
pub trait Show { fn show(&self) -> u8; }
impl<P: other::Serialize> Show for With<P> {
    fn show(&self) -> u8 { 1 } // show
}
fn raw() { Reader::r#async(1); } // raw
fn shown() { let w = With([("a", 1)]); w.show(); } // shown
`;
    const graph = await index(lib);
    expect(calls(graph, lib, 'raw')).toEqual(['r#async@async']);
    expect(calls(graph, lib, 'shown').map((c) => c.replace('?', ''))).toEqual(['show@show']);
  });
});
