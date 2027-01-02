/**
 * The function each call in a Rust body reaches, by the types of the values in
 * it (src/resolution/rust/infer.ts, types.ts), before anything of it is a link:
 * which one, whether that is sure, and whether it is known to be none of the
 * project's.
 */
import { describe, expect, it } from 'vitest';
import { Inference } from '../src/resolution/rust/infer';
import { RustProject } from '../src/resolution/rust/project';
import { parseRustBody } from '../src/resolution/rust/syntax';
import { RustTypes } from '../src/resolution/rust/types';
import type { ResolutionContext } from '../src/resolution/types';

/**
 * The calls of the function `name`, by where they start and a chain's from its
 * first link on: `Type::fn` of the project, ` ?` behind one that is not sure, `name: none` for one
 * that leaves the project or can't be told from another, `name: not told`.
 */
function calls(src: string, name = 'it'): string[] {
  const files: Record<string, string> = { 'Cargo.toml': '[package]\nname = "app"\n\n[dependencies]\nother = "1"\n', 'src/lib.rs': src };
  const project = new RustProject({ readFile: (p: string) => files[p] ?? null, getAllFiles: () => Object.keys(files) } as unknown as ResolutionContext);
  const file = project.files.get('src/lib.rs')!;
  const body = file.bodies.find((b) => b.fn?.n.name === name)!;
  const inference = new Inference(new RustTypes(project), body, file.blocks, src);
  inference.run(parseRustBody(src, [body.from, body.to])!);
  return [...inference.calls].sort(([a], [b]) => a - b).flatMap(([, at]) => at).filter((c) => !c.ctor).map(({ name: called, fn, sure }) => {
    if (fn === undefined) return `${called}: not told`;
    if (fn === null || fn.std) return `${called}: none`;
    const owner = fn.owner?.e === 'trait' ? fn.owner.n.name : fn.owner ? src.slice(fn.owner.n.at).match(/^impl(?:<[^>]*>)?\s*(?:[\w<>]+ for )?(\w+)/)![1] : '';
    return `${owner ? `${owner}::` : ''}${fn.n.name}${sure ? '' : ' ?'}`;
  });
}

const TYPES = `
pub struct Item { size: Size }
#[derive(Clone)]
pub struct Size;
pub struct Store { items: Vec<Item> }
impl Item { pub fn size(&self) -> Size { Size } pub fn len(&self) -> usize { 1 } }
impl Size { pub fn grow(self) -> Size { self } pub fn len(&self) -> usize { 2 } }
impl Store { pub fn new() -> Self { todo!() } pub fn first(&self) -> Option<&Item> { self.items.first() } }
`;

describe('the function a Rust call reaches', () => {
  it('by a local, a field, a chain and what a function returns', () => {
    expect(calls(`${TYPES}fn it(item: &Item) { let size = item.size(); size.len(); item.size.len(); item.size().grow().len(); }`))
      .toEqual(['Item::size', 'Size::len', 'Size::len', 'Item::size', 'Size::grow', 'Size::len']);
  });

  it('by what std does with a value: an iterator, a closure, `?`', () => {
    const got = calls(`${TYPES}fn it(store: &Store) -> Option<usize> { for i in &store.items { i.len(); } let all: usize = store.items.iter().map(|i| i.size()).map(|s| s.len()).sum(); Some(store.first()?.len() + all) }`);
    expect(got.filter((c) => !c.endsWith(': none'))).toEqual(['Item::len', 'Item::size', 'Size::len', 'Store::first', 'Item::len']);
  });

  it('by the impl of a trait, and by the trait where only a bound is known', () => {
    const traits = `
pub trait Shape { fn area(&self) -> u32; fn twice(&self) -> u32 { self.area() * 2 } }
pub struct Round; pub struct Square;
impl Shape for Round { fn area(&self) -> u32 { 3 } }
impl Shape for Square { fn area(&self) -> u32 { 4 } }
`;
    expect(calls(`${traits}fn it(r: Round, s: &Square) { r.area(); s.area(); s.twice(); }`)).toEqual(['Round::area', 'Square::area', 'Shape::twice']);
    expect(calls(`${traits}fn it<S: Shape>(s: S, d: &dyn Shape) { s.area(); d.area(); }`)).toEqual(['Shape::area', 'Shape::area']);
  });

  it('is none of the project\'s on another crate\'s value, or on a local', () => {
    expect(calls(`${TYPES}use other::Thing;\nfn it(t: Thing, len: fn() -> u8) { t.len(); len(); }`)).toEqual(['len: none', 'len: none']);
  });

  it('is not told where the value\'s type is not', () => {
    expect(calls(`${TYPES}fn it() { missing!().len(); }`)).toEqual(['len: not told']);
  });

  it('is no more than likely where another crate\'s type may have a function of its own for the value', () => {
    const src = `
use other::Tree;
pub struct A;
impl From<A> for Tree { fn from(_: A) -> Tree { todo!() } }
`;
    expect(calls(`${src}fn it(a: A) { Tree::from(a); }`)).toEqual(['Tree::from']);
    expect(calls(`${src}fn it() { Tree::from(missing!()); }`)).toEqual(['Tree::from ?']);
    expect(calls(`${src}fn it() { Tree::from("x"); }`)).toEqual(['from: none']);
  });

  it('is none where nothing tells two impls apart', () => {
    const src = `
pub struct Code(u32);
pub struct A; pub struct B;
impl From<A> for Code { fn from(_: A) -> Code { Code(1) } }
impl From<B> for Code { fn from(_: B) -> Code { Code(2) } }
`;
    expect(calls(`${src}fn it(b: B) { Code::from(b); }`)).toEqual(['Code::from']);
    expect(calls(`${src}fn it() { Code::from(missing!()); }`)).toEqual(['from: none']);
  });
});
