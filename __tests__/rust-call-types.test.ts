/**
 * Which function a Rust call reaches follows from the types of the values
 * where it is written (src/resolution/rust): the receiver's declared type, what
 * a closure is handed, what a builder's links return, the trait a bound or an
 * associated type names. A call that goes to another crate's function links
 * nothing, even where the project has one function of that name, and a guess by
 * name alone, where a receiver's type is not to be found, says that it is one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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

const manifest = (name: string, deps = ''): string => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${deps}`;

async function index(files: string | Record<string, string>): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-call-types-'));
  const all = typeof files === 'string' ? { 'Cargo.toml': manifest('app'), 'src/lib.rs': files } : files;
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return (cg = await CodeGraph.init(root, { index: true }));
}

/** What a function calls: `Type::method` or `function` of each target, with `?` after a doubtful one. */
function calls(graph: CodeGraph, from: string): string[] {
  const out = new Set<string>();
  for (const node of graph.getNodesByName(from)) {
    for (const edge of graph.getOutgoingEdges(node.id)) {
      if (edge.kind !== 'calls') continue;
      const target = graph.getNode(edge.target)!;
      const confidence = (edge.metadata?.confidence as number | undefined) ?? 1;
      out.add(target.qualifiedName + (confidence < 0.6 ? '?' : ''));
    }
  }
  return [...out].sort();
}

describe('a Rust call that leaves the project', () => {
  it('is no free function where it is a method call, and no method where it is a bare one', async () => {
    const graph = await index(`
pub struct Conf;
impl Conf { pub fn load(&self) -> u8 { 1 } }
pub fn parse(s: &str) -> u8 { s.len() as u8 }
fn dotted(s: &str) -> u8 { s.parse().unwrap() }
fn bare() { load(); }
fn both(c: &Conf) { parse("a"); c.load(); }
`);
    expect(calls(graph, 'dotted')).toEqual([]);
    expect(calls(graph, 'bare')).toEqual([]);
    expect(calls(graph, 'both')).toEqual(['Conf::load', 'parse']);
  });

  it('is no project method where the value is std\'s, however it got there', async () => {
    const graph = await index(`
use std::collections::HashMap;
pub struct Table;
impl Table {
    pub fn insert(&mut self, k: u8) {}
    pub fn entry(&self) {}
    pub fn trim(&self) {}
    pub fn finish(&self) {}
}
struct Held { names: HashMap<String, Vec<String>> }
impl Held {
    fn field(&mut self) { self.names.insert(String::new(), Vec::new()); }
    fn inner(&mut self) { for (name, list) in &self.names { name.trim(); list.iter().map(|l| l.trim()).count(); } }
    fn local() { let mut all = HashMap::new(); all.insert(1, 2); let t = format!("{}", 1); t.trim(); }
}
fn mine(t: &mut Table) { t.insert(1); t.trim(); }
`);
    for (const fn of ['field', 'inner', 'local']) expect(calls(graph, fn), fn).toEqual([]);
    expect(calls(graph, 'mine')).toEqual(['Table::insert', 'Table::trim']);
  });

  it('is no project method where the value is another crate\'s, unless a project trait adds it', async () => {
    const graph = await index({
      'Cargo.toml': manifest('app', 'remote = "1"\n'),
      'src/lib.rs': `
use remote::Client;
pub struct Mine;
impl Mine { pub fn send(&self) {} pub fn body(&self) {} }
pub trait Loud { fn shout(&self); }
impl Loud for Client { fn shout(&self) {} }
fn outside(c: &Client) { c.send(); }
fn chained(c: &Client) { c.get("x").body(); }
fn added(c: &Client) { c.shout(); }
`,
    });
    expect(calls(graph, 'outside')).toEqual([]);
    expect(calls(graph, 'chained').filter((c) => !c.endsWith('?'))).toEqual([]);
    expect(calls(graph, 'added')).toEqual(['Client::shout']);
  });

  it('is a guess, and says so, where nothing tells the type of the value', async () => {
    const graph = await index(`
pub struct Gauge;
impl Gauge { pub fn read_level(&self) -> u8 { 1 } }
fn unknown() { let g = made_by_a_macro!(); g.read_level(); }
fn known(g: &Gauge) { g.read_level(); }
`);
    expect(calls(graph, 'unknown')).toEqual(['Gauge::read_level?']);
    expect(calls(graph, 'known')).toEqual(['Gauge::read_level']);
  });

  it('is no conversion of the project\'s where std has the one for the value', async () => {
    const graph = await index(`
pub struct Level;
impl From<Level> for usize { fn from(l: Level) -> usize { 1 } }
fn of_a_flag(on: bool) -> usize { usize::from(on) }
fn of_a_level(l: Level) -> usize { usize::from(l) }
`);
    expect(calls(graph, 'of_a_flag')).toEqual([]);
    expect(calls(graph, 'of_a_level')).toEqual(['from']);
  });
});

/** The files of the functions a function calls. */
function files(graph: CodeGraph, from: string): string[] {
  return graph.getNodesByName(from).flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.filePath).sort();
}

// Each of the two types has a method of every name called here, so that only
// the value's type can tell which is meant.
const TWO = `
#[derive(Clone)]
pub struct Left;
#[derive(Clone)]
pub struct Right;
impl Left { pub fn new() -> Self { Left } pub fn with(self, n: u8) -> Self { self } pub fn run(&self) -> u8 { 1 } pub fn other(&self) -> Right { Right } }
impl Right { pub fn new() -> Self { Right } pub fn with(self, n: u8) -> Self { self } pub fn run(&self) -> u8 { 2 } pub fn other(&self) -> Left { Left } }
`;

describe('the value a Rust method is called on', () => {
  it('is followed through locals, patterns, closures and the links of a chain', async () => {
    const graph = await index(`${TWO}
fn built() { let l = Left::new().with(1).with(2); l.run(); }
fn turned(l: Left) { l.other().run(); }
fn option(o: Option<Right>) { if let Some(r) = o { r.run(); } }
fn result(o: Result<Left, Right>) { match o { Ok(a) => { a.other(); } Err(b) => { b.run(); } } }
fn closure(all: &[Right]) { all.iter().filter(|r| r.run() > 1).map(|r| r.other()).for_each(|l| { l.with(1); }); }
fn question(o: Option<Left>) -> Option<u8> { let l = o.clone()?; Some(l.run()) }
fn tuple(p: (Left, Right)) { let (_, r) = p; r.run(); }
fn block() { let r = { let l = Left::new(); l.other() }; r.run(); }
async fn make() -> Right { Right }
async fn awaited() { make().await.run(); }
`);
    expect(calls(graph, 'built')).toEqual(['Left::new', 'Left::run', 'Left::with']);
    expect(calls(graph, 'turned')).toEqual(['Left::other', 'Right::run']);
    expect(calls(graph, 'option')).toEqual(['Right::run']);
    expect(calls(graph, 'result')).toEqual(['Left::other', 'Right::run']);
    expect(calls(graph, 'closure')).toEqual(['Left::with', 'Right::other', 'Right::run']);
    expect(calls(graph, 'question')).toEqual(['Left::run']);
    expect(calls(graph, 'tuple')).toEqual(['Right::run']);
    expect(calls(graph, 'block')).toEqual(['Left::new', 'Left::other', 'Right::run']);
    expect(calls(graph, 'awaited')).toEqual(['Right::run', 'make']);
  });

  it('is followed through fields, aliases, generics and smart pointers', async () => {
    const graph = await index(`${TWO}
use std::sync::{Arc, Mutex};
type Shared<T> = Arc<Mutex<T>>;
struct Pair<A, B> { a: A, b: B }
impl<A, B> Pair<A, B> { fn second(&self) -> &B { &self.b } fn map<C>(self, f: impl Fn(A) -> C) -> Pair<C, B> { Pair { a: f(self.a), b: self.b } } }
struct State { held: Shared<Right>, pair: Pair<Left, Right> }
fn locked(s: &State) { s.held.lock().unwrap().run(); }
fn field(s: &State) { s.pair.a.run(); }
fn generic(s: &State) { s.pair.second().run(); }
fn mapped(p: Pair<Left, Left>) { p.map(|l| l.other()).a.run(); }
`);
    expect(calls(graph, 'locked')).toEqual(['Right::run']);
    expect(calls(graph, 'field')).toEqual(['Left::run']);
    expect(calls(graph, 'generic')).toEqual(['Pair::second', 'Right::run']);
    expect(calls(graph, 'mapped')).toEqual(['Left::other', 'Pair::map', 'Right::run']);
  });

  it('is followed through the project\'s own expression macros', async () => {
    const graph = await index(`${TWO}
macro_rules! tri { ($e:expr) => { match $e { Ok(v) => v, Err(_) => return 0 } }; }
fn get() -> Result<Right, ()> { Ok(Right) }
fn through() -> u8 { let r = tri!(get()); r.run() }
`);
    expect(calls(graph, 'through')).toEqual(['Right::run', 'get']);
  });
});

describe('the trait a Rust call goes through', () => {
  it('is the one a bound, an associated type or a trait object names', async () => {
    const graph = await index(`
pub trait Shape { type Unit: Measure; fn unit(&self) -> Self::Unit; fn area(&self) -> u8; }
pub trait Measure { fn size(&self) -> u8; }
pub struct Other;
impl Other { pub fn size(&self) -> u8 { 0 } pub fn area(&self) -> u8 { 0 } }
fn bound<S: Shape>(s: S) { s.area(); s.unit().size(); }
fn clause<S>(s: &S) where S: Shape { s.area(); }
fn object(s: &dyn Measure) { s.size(); }
fn opaque(s: impl Measure) { s.size(); }
`);
    expect(calls(graph, 'bound')).toEqual(['Measure::size', 'Shape::area', 'Shape::unit']);
    expect(calls(graph, 'clause')).toEqual(['Shape::area']);
    expect(calls(graph, 'object')).toEqual(['Measure::size']);
    expect(calls(graph, 'opaque')).toEqual(['Measure::size']);
  });

  it('is the impl that the value\'s type and the arguments fit', async () => {
    const graph = await index(`
pub trait Put<T> { fn put(&mut self, t: T); }
pub struct Bag;
impl Put<u8> for Bag { fn put(&mut self, t: u8) { self.small(); } }
impl Put<String> for Bag { fn put(&mut self, t: String) { self.large(); } }
impl Bag { fn small(&self) {} fn large(&self) {} }
fn text(b: &mut Bag) { b.put(String::new()); }
`);
    const text = graph.getNodesByName('text')[0]!;
    const lines = graph.getOutgoingEdges(text.id).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.startLine);
    expect(lines).toEqual([5]);
  });

  it('is the one a derive writes, with the traits it needs', async () => {
    const graph = await index({
      'Cargo.toml': '[workspace]\nmembers = ["app", "kit", "kit_derive"]\n',
      'kit_derive/Cargo.toml': manifest('kit_derive') + '\n[lib]\nproc-macro = true\n',
      'kit_derive/src/lib.rs': '#[proc_macro_derive(Tool)]\npub fn tool(i: TokenStream) -> TokenStream { i }\n',
      'kit/Cargo.toml': manifest('kit', 'kit_derive = { path = "../kit_derive" }\n'),
      'kit/src/lib.rs': 'mod tool;\npub use kit_derive::Tool;\npub use tool::*;\n',
      'kit/src/tool.rs': 'pub struct Command;\nimpl Command { pub fn launch(&self) {} }\npub trait Describe { fn command() -> Command; }\npub trait Tool: Describe { fn start() -> Self; }\n',
      'app/Cargo.toml': manifest('app', 'kit = { path = "../kit" }\n'),
      'app/src/lib.rs': 'use kit::{Describe, Tool};\n#[derive(Tool)]\nstruct Args;\nfn begin() { Args::start(); Args::command().launch(); }\n',
    });
    expect(calls(graph, 'begin')).toEqual(['Command::launch', 'Describe::command', 'Tool::start']);
  });
});

describe('the function a Rust name means', () => {
  it('is what the innermost block brings in, and a local before that', async () => {
    const graph = await index({
      'Cargo.toml': manifest('app'),
      'src/jobs.rs': 'pub fn start() {}\npub fn stop() {}\n',
      'src/spare.rs': 'pub fn start() {}\n',
      'src/lib.rs': `
mod jobs;
mod spare;
use jobs::start;
fn outer() { start(); }
fn inner() { use crate::spare::start; start(); }
fn shadowed(stop: fn()) { stop(); }
fn held() { let go = jobs::stop; go(); }
`,
    });
    expect(files(graph, 'outer')).toEqual(['src/jobs.rs']);
    expect(files(graph, 'inner')).toEqual(['src/spare.rs']);
    expect(files(graph, 'shadowed')).toEqual([]);
    expect(files(graph, 'held')).toEqual(['src/jobs.rs']);
    // What the source writes down says so: the module map counts it.
    const inner = graph.getNodesByName('inner')[0]!;
    expect(graph.getOutgoingEdges(inner.id).filter((e) => e.kind === 'calls').map((e) => e.metadata?.resolvedBy)).toEqual(['import']);
  });

  it('is looked for in the crate the file belongs to', async () => {
    const graph = await index({
      'Cargo.toml': manifest('app'),
      'src/lib.rs': 'pub fn setup() {}\npub struct Plan;\nimpl Plan { pub fn check(&self) {} }\n',
      'benches/speed.rs': 'fn setup() {}\nfn measure() { setup(); app::setup(); }\n',
      'tests/whole.rs': 'use app::Plan;\nfn setup() {}\nfn covers(p: Plan) { setup(); p.check(); }\n',
      'examples/show.rs': 'fn main() { show_it(); }\nfn shown() { setup(); }\n',
    });
    expect(files(graph, 'measure')).toEqual(['benches/speed.rs', 'src/lib.rs']);
    expect(files(graph, 'covers')).toEqual(['src/lib.rs', 'tests/whole.rs']);
    expect(files(graph, 'shown')).toEqual([]);
  });

  it('ends in nothing where modules bring in one another', async () => {
    const graph = await index({
      'Cargo.toml': manifest('app'),
      'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\n',
      'src/a.rs': 'pub use crate::b::*;\npub use crate::c::*;\nfn in_a() { deep(); missing(); }\n',
      'src/b.rs': 'pub use crate::a::*;\npub use crate::c::*;\n',
      'src/c.rs': 'pub use crate::a::*;\npub use crate::b::*;\npub fn deep() {}\n',
    });
    expect(calls(graph, 'in_a')).toEqual(['deep']);
  });
});

describe('the calls in a Rust macro\'s arguments', () => {
  it('count where the macro takes code, and not where it has a syntax of its own or quotes', async () => {
    const graph = await index(`
macro_rules! ready { ($e:expr) => { match $e { Some(v) => v, None => return } }; }
pub struct Reader;
impl Reader { pub fn poll(&self) -> Option<u8> { None } pub fn field(&self) {} }
pub fn field() {}
fn code(r: &Reader) { let n = ready!(r.poll()); }
fn quoted() { let t = quote! { field() }; }
fn logged(r: &Reader) { debug!("at {:?}", r.poll()); }
`);
    expect(calls(graph, 'code')).toEqual(['Reader::poll']);
    expect(calls(graph, 'quoted')).toEqual([]);
    expect(calls(graph, 'logged')).toEqual(['Reader::poll']);
  });
});

describe('after an edit', () => {
  it('reads the types again', async () => {
    const graph = await index({
      'Cargo.toml': manifest('app'),
      'src/lib.rs': 'mod held;\npub struct Left;\npub struct Right;\nimpl Left { pub fn run(&self) {} }\nimpl Right { pub fn run(&self) {} }\n',
      'src/held.rs': 'use crate::{Left, Right};\npub struct Held { it: Left }\nimpl Held { fn go(&self) { self.it.run(); } }\n',
    });
    expect(calls(graph, 'go')).toEqual(['Left::run']);
    fs.writeFileSync(path.join(root, 'src/held.rs'), 'use crate::{Left, Right};\npub struct Held { it: Right }\nimpl Held { fn go(&self) { self.it.run(); } }\n');
    await graph.sync();
    expect(calls(graph, 'go')).toEqual(['Right::run']);
  });
});

describe('a declaration that changes in another file', () => {
  const files = {
    'Cargo.toml': manifest('app'),
    'src/lib.rs': 'mod make;\nmod held;\nmod used;\npub struct Left;\npub struct Right;\nimpl Left { pub fn run(&self) {} }\nimpl Right { pub fn run(&self) {} }\n',
    'src/make.rs': 'use crate::{Left, Right};\npub struct Maker;\nimpl Maker { pub fn make(&self) -> Left { todo!() } }\npub type Kept = Left;\n',
    'src/held.rs': 'use crate::{Left, Right};\npub struct Held { pub it: Left }\n',
    'src/used.rs': `use crate::make::{Kept, Maker};
use crate::held::Held;
fn returned(m: &Maker) { m.make().run(); }
fn field(h: &Held) { h.it.run(); }
fn named(k: &Kept) { k.run(); }
`,
  };

  /** Every call of the graph, to compare with a fresh index's. */
  const all = (graph: CodeGraph): string[] => Object.keys(files).flatMap((f) => graph.getNodesInFile(f)).flatMap((n) => graph.getOutgoingEdges(n.id)
    .filter((e) => e.kind === 'calls').map((e) => `${n.qualifiedName} ${graph.getNode(e.target)!.qualifiedName} ${e.line} ${JSON.stringify(e.metadata)}`)).sort();

  it('moves the calls on its type, and gives what a fresh index gives', async () => {
    const graph = await index(files);
    for (const fn of ['returned', 'field', 'named']) expect(calls(graph, fn), fn).toContain('Left::run');
    const edit = async (file: string, from: string, to: string): Promise<void> => {
      const at = path.join(root, file);
      fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace(from, to));
      await graph.sync();
    };
    await edit('src/make.rs', '-> Left', '-> Right');
    expect(calls(graph, 'returned')).toEqual(['Maker::make', 'Right::run']);
    expect(calls(graph, 'named')).toEqual(['Left::run']);
    await edit('src/make.rs', 'Kept = Left', 'Kept = Right');
    expect(calls(graph, 'named')).toEqual(['Right::run']);
    await edit('src/held.rs', 'it: Left', 'it: Right');
    expect(calls(graph, 'field')).toEqual(['Right::run']);
    // To another crate's type and back: the link goes, and comes again.
    await edit('src/held.rs', 'it: Right', 'it: String');
    expect(calls(graph, 'field')).toEqual([]);
    await edit('src/held.rs', 'it: String', 'it: Left');
    expect(calls(graph, 'field')).toEqual(['Left::run']);
    const synced = all(graph);
    await graph.indexAll({ force: true } as never);
    expect(synced).toEqual(all(graph));
  });

  it('is told from an edit of what its functions do, and from one that only adds to them', async () => {
    const graph = await index(files);
    const { resolver } = graph as unknown as { resolver: { rustFilesWithOtherTypes(touched: string[]): string[] } };
    const changed = vi.spyOn(resolver, 'rustFilesWithOtherTypes');
    const edit = async (from: string, to: string): Promise<unknown> => {
      fs.writeFileSync(path.join(root, 'src/make.rs'), files['src/make.rs'].replace(from, to));
      await graph.sync();
      return changed.mock.results.at(-1)!.value;
    };
    // The first time there is nothing to compare with.
    expect(await edit('todo!()', 'loop {}')).toEqual(['src/make.rs']);
    expect(await edit('todo!()', 'panic!()')).toEqual([]);
    expect(await edit('pub type', '/// What is kept: "it".\n/* and\nmore */ pub type')).toEqual([]);
    expect(await edit('pub type', 'fn other() {}\npub struct More;\npub type')).toEqual([]);
    // One of those is taken away again.
    expect(await edit('impl Maker {', 'impl Maker { fn other(&self) {}')).toEqual(['src/make.rs']);
    expect(await edit('impl Maker {', 'impl Maker { fn other(&self) {} fn more(&self) {}')).toEqual([]);
    expect(await edit('-> Left', '-> Right')).toEqual(['src/make.rs']);
    expect(calls(graph, 'returned')).toEqual(['Maker::make', 'Right::run']);
    // The same declarations, one of them now of another type.
    expect(await edit('impl Maker {', 'impl Maker { fn other(&self) {} fn more(&self) {}')).toEqual(['src/make.rs']);
    expect(await edit('impl Maker {', 'impl Maker { fn other(&self) {} } impl Left { fn more(&self) {}')).toEqual(['src/make.rs']);
    // A file the first sync didn't touch has been read by then.
    fs.writeFileSync(path.join(root, 'src/lib.rs'), `${files['src/lib.rs']}fn other() {}\n`);
    await graph.sync();
    expect(changed.mock.results.at(-1)!.value).toEqual([]);
  });
});

describe('a large Rust file', () => {
  it('takes time in proportion to its size', async () => {
    const part = (i: number): string => `
pub struct T${i} { next: Option<Box<T${i + 1}>> }
impl T${i} { pub fn step(&self) -> Option<&T${i + 1}> { self.next.as_ref().map(|n| n.as_ref()) } pub fn go(&self) { if let Some(n) = self.step() { n.step(); } } }
impl From<T${i}> for u64 { fn from(t: T${i}) -> u64 { ${i} } }
fn use_${i}(t: T${i}) -> u64 { t.go(); u64::from(t) }
`;
    const text = (n: number): string => Array.from({ length: n }, (_, i) => part(i)).join('') + `pub struct T${n};\nimpl T${n} { pub fn step(&self) {} }\n`;
    const started = Date.now();
    const graph = await index(text(2500));
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(calls(graph, 'use_7')).toEqual(['T7::go', 'from']);
  }, 120_000);
});
