/**
 * How sure a Rust call's link is, and when there is none (src/resolution/rust):
 * - 0.95 where the types say which function it is;
 * - 0.7 where they lead to one function but something on the way isn't known,
 *   such as a bound by another crate's trait;
 * - 0.5 for a method found by its name alone; another rule's guess keeps what
 *   that rule gave it;
 * - none where several functions could be meant and nothing says which, where a
 *   macro has a syntax of its own, and where the function is another crate's.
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

/** The links of each function that stands on one line of `lib`, as `Type::method confidence`, by its name. */
async function links(lib: string): Promise<(from: string) => string[]> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-certainty-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nparcel = "1"\n');
  fs.writeFileSync(path.join(root, 'src/lib.rs'), lib);
  const graph = (cg = await CodeGraph.init(root, { index: true }));
  return (from) => {
    const node = graph.getNodesInFile('src/lib.rs').find((n) => n.name === from)!;
    return [...new Set(graph.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls' || e.metadata?.fnRef)
      .map((e) => `${graph.getNode(e.target)!.qualifiedName} ${String(e.metadata?.confidence)}`))].sort();
  };
}

const SHAPES = `
use parcel::{Encode, Tree};
pub struct Left;
pub struct Right;
pub trait Paint { fn paint(&self) -> u8; fn tint(&self) {} fn both() -> u8 { 1 } fn make() -> u8; }
pub trait Print { fn paint(&self) -> u8; fn print(&self) {} fn both() -> u8 { 2 } }
impl Left { pub fn new() -> Left { Left } pub fn own(&self) {} }
impl Paint for Left { fn paint(&self) -> u8 { 1 } fn make() -> u8 { 1 } }
impl Paint for Right { fn paint(&self) -> u8 { 2 } fn make() -> u8 { 2 } }
`;

describe('a call that the types lead to one function', () => {
  it('is linked at 0.95, by a method, a path, a name or a trait\'s bound', async () => {
    const of = await links(`${SHAPES}
pub fn helper() {}
fn by_method(l: &Left) { l.own(); }
fn by_path() { Left::new(); }
fn by_name() { helper(); }
fn by_impl(l: &Left) { l.paint(); }
fn by_default(l: &Left) { l.tint(); }
fn by_bound<T: Paint>(t: &T) { t.paint(); T::make(); }
fn by_dyn(t: &dyn Paint) { t.tint(); }
fn by_trait_path() { Left::make(); <Right as Paint>::make(); }
fn by_value(all: Vec<Left>) { all.iter().for_each(Left::own); }
`);
    expect(of('by_method')).toEqual(['Left::own 0.95']);
    expect(of('by_path')).toEqual(['Left::new 0.95']);
    expect(of('by_name')).toEqual(['helper 0.95']);
    expect(of('by_impl')).toEqual(['Left::paint 0.95']);
    expect(of('by_default')).toEqual(['Paint::tint 0.95']);
    expect(of('by_bound')).toEqual(['Paint::make 0.95', 'Paint::paint 0.95']);
    expect(of('by_dyn')).toEqual(['Paint::tint 0.95']);
    expect(of('by_trait_path')).toEqual(['Left::make 0.95', 'Right::make 0.95']);
    expect(of('by_value')).toEqual(['Left::own 0.95']);
  });
});

describe('a call that the types lead to one function, but for something they don\'t say', () => {
  it('is linked at 0.7', async () => {
    const of = await links(`${SHAPES}
pub struct Wrap<T>(pub T);
pub trait Show { fn show(&self) -> u8; fn plain() -> u8; }
impl<T: Encode> Show for Wrap<T> { fn show(&self) -> u8 { 1 } fn plain() -> u8 { 1 } }
impl<T: Encode> Wrap<T> { pub fn sent(&self) {} }
pub trait Run { fn run(&self); }
pub struct Job<F>(pub F);
impl<F: Paint> Run for Job<F> { fn run(&self) {} }
pub trait Loud { fn shout(&self); }
impl<T: Encode> Loud for T { fn shout(&self) {} }
impl From<Left> for Tree { fn from(l: Left) -> Tree { todo!() } }
pub trait Glance { fn glance(&self); }
impl Glance for Tree { fn glance(&self) {} }
pub struct Pair<T>(pub T);
impl<T: Show> Run for Pair<T> { fn run(&self) {} }
impl parcel::Convert<Left> for Tree { fn convert(l: Left) -> Tree { todo!() } }
mod hidden { pub trait Quiet { fn hush(&self); }
impl Quiet for super::Left { fn hush(&self) {} } }
fn outside_bound() { Wrap(Left).show(); }
fn bound_of_a_bound() { Pair(Wrap(Left)).run(); }
fn outside_trait() { Tree::convert(made!()); }
fn guarded(g: parcel::Guard<Left>) { g.own(); }
fn trait_not_seen(l: &Left) { l.hush(); }
fn no_known_self() { Paint::paint(made!()); }
fn outside_bound_on_std() { Wrap(1u8).show(); }
fn outside_bound_path() { Wrap::<Left>::plain(); }
fn project_bound_on_closure() { Job(|| 1).run(); }
fn project_bound_met() { Job(Left).run(); }
fn made_outside() { parcel::tree().glance(); }
fn handed() { Tree::from(parcel::any()); }
fn handed_ours(l: Left) { Tree::from(l); }
fn handed_later() { let f = |l| Tree::from(l); }
`);
    expect(of('outside_bound')).toEqual(['Wrap::show 0.7']);
    expect(of('outside_bound_on_std')).toEqual(['Wrap::show 0.7']);
    expect(of('outside_bound_path')).toEqual(['Wrap::plain 0.7']);
    expect(of('project_bound_on_closure')).toEqual(['Job::run 0.7']);
    expect(of('project_bound_met')).toEqual(['Job::run 0.95']);
    expect(of('bound_of_a_bound')).toEqual(['Pair::run 0.7']);
    expect(of('outside_trait')).toEqual(['Tree::convert 0.7']);
    expect(of('guarded')).toEqual(['Left::own 0.7']);
    expect(of('trait_not_seen')).toEqual(['Left::hush 0.7']);
    expect(of('no_known_self')).toEqual(['Paint::paint 0.7']);
    expect(of('made_outside')).toEqual(['Tree::glance 0.7']);
    expect(of('handed')).toEqual(['Tree::from 0.7']);
    expect(of('handed_later')).toEqual(['Tree::from 0.7']);
    expect(of('handed_ours')).toEqual(['Tree::from 0.95']);
  });
});

describe('a call found by its name alone', () => {
  it('is linked at 0.5 where it is a method\'s, and as its rule says where it is another', async () => {
    const of = await links(`${SHAPES}
pub enum Shape { Round(u8), Flat }
fn guessed() { let l = made!(); l.own(); }
fn variant() { let s = Shape::Round(1); }
`);
    expect(of('guessed')).toEqual(['Left::own 0.5']);
    const variant = of('variant');
    expect(variant).toHaveLength(1);
    expect(Number(variant[0]!.split(' ')[1])).toBeGreaterThan(0.8);
  });
});

describe('a call that may be to several functions', () => {
  it('links none of several impls that nothing tells apart', async () => {
    const of = await links(`${SHAPES}
pub trait Take<T> { fn take_in(&self, t: T) -> u8; fn form(t: T) -> u8; }
impl Take<Left> for Right { fn take_in(&self, t: Left) -> u8 { 1 } fn form(t: Left) -> u8 { 1 } }
impl Take<Right> for Right { fn take_in(&self, t: Right) -> u8 { 2 } fn form(t: Right) -> u8 { 2 } }
fn untold(r: &Right) { r.take_in(made!()); }
impl Take<Left> for Left { fn take_in(&self, t: Left) -> u8 { 3 } fn form(t: Left) -> u8 { 3 } }
fn untold_of_one(l: &Left) { l.take_in(made!()); }
fn untold_path() { Right::form(made!()); }
fn told(r: &Right) { r.take_in(Left); Right::form(Left); }
impl From<parcel::Id> for Right { fn from(i: parcel::Id) -> Right { Right } }
impl From<parcel::Name> for Right { fn from(n: parcel::Name) -> Right { Right } }
fn from_one_crate() { Right::from(parcel::any()); }
impl From<parcel::read::Fault> for Right { fn from(f: parcel::read::Fault) -> Right { Right } }
impl From<parcel::write::Fault> for Right { fn from(f: parcel::write::Fault) -> Right { Right } }
fn of_its_path(f: parcel::write::Fault) { Right::from(f); }
mod quiet { pub trait Quiet { fn hush(&self); }
impl Quiet for super::Left { fn hush(&self) {} } }
mod still { pub trait Still { fn hush(&self); }
impl Still for super::Left { fn hush(&self) {} } }
fn two_not_seen(l: &Left) { l.hush(); }
`);
    expect(of('untold')).toEqual([]);
    expect(of('untold_path')).toEqual([]);
    expect(of('untold_of_one')).toEqual(['Left::take_in 0.95']);
    expect(of('from_one_crate')).toEqual([]);
    expect(of('of_its_path')).toEqual(['Right::from 0.95']);
    expect(of('two_not_seen')).toEqual([]);
    expect(of('told')).toHaveLength(2);
    expect(of('told').every((l) => l.endsWith(' 0.95'))).toBe(true);
  });

  it('links none of two bounds that both have it', async () => {
    const of = await links(`${SHAPES}
fn two<T: Paint + Print>(t: &T) { t.paint(); t.tint(); t.print(); }
fn two_paths<T: Paint + Print>() { T::both(); T::make(); }
fn said<T: Paint + Print>(t: &T) { Paint::paint(t); <T as Print>::both(); }
pub trait Reads { fn turn(self: std::pin::Pin<&mut Self>); fn read(self: std::pin::Pin<&mut Self>); }
pub trait Writes { fn turn(self: std::pin::Pin<&mut Self>); }
fn pinned<T: Reads + Writes>(t: std::pin::Pin<&mut T>) { t.turn(); t.read(); }
`);
    expect(of('two')).toEqual(['Paint::tint 0.95', 'Print::print 0.95']);
    expect(of('two_paths')).toEqual(['Paint::make 0.95']);
    expect(of('said')).toEqual(['Paint::paint 0.95', 'Print::both 0.95']);
    expect(of('pinned')).toEqual(['Reads::read 0.95']);
  });
});

describe('a call that is to no function of the project', () => {
  it('links nothing, whatever has its name', async () => {
    const of = await links(`${SHAPES}
use parcel::sent;
pub fn go() {}
pub mod post { pub fn sent() {} pub fn lone() {} }
pub trait Measure { fn len(&self) -> usize { 0 } fn into_chars(self) -> u8 where Self: Sized { 0 } fn measured(&self) {} }
impl<T> Measure for T {}
pub trait Peek { fn peek(&self); }
impl Peek for Tree { fn peek(&self) {} }
macro_rules! worded { ($t:ident) => { impl $t { pub fn worded(&self) {} } }; }
worded!(Left);
macro_rules! spin { ($n:ident) => { pub fn $n() {} }; }
spin!(spun);
pub mod top { pub fn spun() {} }
impl Right { pub fn worded(&self) {} }
fn local(go: fn()) { go(); }
fn held(all: Vec<fn()>) { let go = || 1; go(); all.iter().for_each(|go| go()); match all.pop() { Some(go) => go(), None => {} } }
fn bound_in_patterns(all: Vec<(fn(), u8)>) { for (go, n) in all { go(); } if let Some(go) = parcel::find() { go(); } }
fn std_method(s: &str, v: Vec<u8>, n: u8) { s.len(); v.len(); n.pow(2); String::into_chars(String::new()); }
fn of_outside(t: &Tree) { t.own(); t.tint(); Tree::new(); Tree::worded(t); }
fn of_another_crate() { sent(); parcel::lone(); parcel::post::lone(); }
fn with_a_name_of_std() { parcel::tree().peek(); }
fn no_such(r: &Right, n: u8) { r.own(); n.own(); }
fn no_bound<T>(t: &T) { t.own(); T::make(); }
fn outside_bound<T: Encode>(t: &T) { t.own(); T::new(); }
fn by_a_macro(all: Vec<Left>) { spun(); all.first().unwrap().worded(); }
fn added(v: Vec<u8>) { v.measured(); }
`);
    for (const from of ['local', 'held', 'bound_in_patterns', 'std_method', 'of_outside', 'of_another_crate', 'with_a_name_of_std', 'no_such', 'no_bound', 'outside_bound', 'by_a_macro']) {
      expect(of(from), from).toEqual([]);
    }
    expect(of('added')).toEqual(['Measure::measured 0.95']);
  });

  it('links nothing where a macro\'s own syntax only looks like a call', async () => {
    const of = await links(`${SHAPES}
pub fn go(n: u8) {}
fn in_body() { grammar! { start => go(1), Left::new() ; } }
fn in_plain_call() { debug!("{}", go(1)); }
`);
    expect(of('in_body')).toEqual([]);
    expect(of('in_plain_call')).toEqual(['go 0.95']);
  });
});
