/**
 * Rattle follows Rust's rules (src/rattle/rules.ts): the same program written
 * as Rust and as Rattle gives the same links. What only Rattle has, its crates
 * in Rattle.json or BUILD.bazel, its contracts and the functions it shares with
 * Rust through `extern` blocks, is tested on its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import CodeGraph from '../src/index';
import { specTokens, withoutContracts } from '../src/rattle/spec-text';

const roots: string[] = [];
const open: CodeGraph[] = [];
afterEach(() => {
  for (const cg of open.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function index(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rattle-'));
  roots.push(root);
  write(root, files);
  const cg = CodeGraph.initSync(root);
  open.push(cg);
  await cg.indexAll();
  return cg;
}

/** Every link of a kind as `from -> to`, each end as `file:name`. */
function links(cg: CodeGraph, kind: string): string[] {
  const out = new Set<string>();
  for (const file of cg.getFiles()) {
    for (const node of cg.getNodesInFile(file.path)) {
      for (const edge of cg.getOutgoingEdges(node.id)) {
        const to = edge.kind === kind ? cg.getNode(edge.target) : null;
        if (to) out.add(`${node.filePath}:${node.qualifiedName} -> ${to.filePath}:${to.qualifiedName}`);
      }
    }
  }
  return [...out].sort();
}

const SHOP: Record<string, string> = {
  'src/main.rs': `mod stock;
mod price;
use crate::price::{Price, round as rounded};
use crate::stock::Shelf;

fn twice(n: u64) -> u64 { n * 2 }

fn main() {
    let shelf = Shelf::new();
    let price = shelf.first();
    price.with_tax();
    shelf.count();
    rounded(3);
    let all: Vec<u64> = vec![1].into_iter().map(twice).collect();
    stock::restock();
}
`,
  'src/stock.rs': `use super::price::Price;

pub trait Count { fn count(&self) -> u64; }

pub struct Shelf { price: Price }

impl Shelf {
    pub fn new() -> Self { Shelf { price: Price::free() } }
    pub fn first(&self) -> &Price { self.price.with_tax(); &self.price }
}

impl Count for Shelf { fn count(&self) -> u64 { round(1) } }

fn round(n: u64) -> u64 { n }
pub fn restock() {}
`,
  'src/price.rs': `pub struct Price(u64);

impl Price {
    pub fn free() -> Price { Price(0) }
    pub fn with_tax(&self) -> u64 { round(self.0) }
}

pub fn round(n: u64) -> u64 { n }
`,
};
const asRattle = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([file, text]) => [file.replace(/\.rs$/, '.rt'), text]));

describe('Rattle resolves by the rules of Rust', () => {
  it('gives a program the calls and references it has as Rust', async () => {
    const rust = await index({ 'Cargo.toml': '[package]\nname = "shop"\n', ...SHOP });
    const rattle = await index({ 'Rattle.json': '{"crates": {"shop": {"path": "."}}}', ...asRattle(SHOP) });
    const calls = links(rust, 'calls').map((l) => l.replace(/\.rs:/g, '.rt:'));
    expect(calls).toContain('src/main.rt:main -> src/price.rt:round');
    expect(calls).toContain('src/main.rt:main -> src/stock.rt:Shelf::count');
    expect(calls).toContain('src/stock.rt:Shelf::count -> src/stock.rt:round');
    expect(links(rattle, 'calls')).toEqual(calls);
    for (const reference of links(rust, 'references')) expect(links(rattle, 'references')).toContain(reference.replace(/\.rs:/g, '.rt:'));
  });

  it('reads the crates of Rattle.json and their dependencies', async () => {
    const files = {
      'Rattle.json': '{"crates": {"money": {"path": "money"}, "till": {"path": "till", "deps": ["money"]}}}',
      'money/src/lib.rt': 'pub mod coin;\npub fn total() -> u64 { 1 }\n',
      'money/src/coin.rt': 'pub fn total() -> u64 { 2 }\n',
      'till/src/main.rt': 'use money::coin;\nfn main() { money::total(); coin::total(); }\n',
    };
    expect(links(await index(files), 'calls')).toEqual([
      'till/src/main.rt:main -> money/src/coin.rt:total',
      'till/src/main.rt:main -> money/src/lib.rt:total',
    ]);
  });

  it('reads the crates of BUILD.bazel', async () => {
    const files = {
      'MODULE.bazel': '',
      'money/BUILD.bazel': 'rattle_library(name = "money", root = "src/all.rt", srcs = glob(["**/*.rt"]))\n',
      'money/src/all.rt': 'pub fn total() -> u64 { 1 }\n',
      'till/BUILD.bazel': 'rattle_binary(\n    name = "till",\n    deps = ["//money"],\n)\n',
      'till/src/main.rt': 'fn total() {}\nfn main() { money::total(); }\n',
    };
    expect(links(await index(files), 'calls')).toEqual(['till/src/main.rt:main -> money/src/all.rt:total']);
  });

  it('links calls again after a sync that renames a crate', async () => {
    const cg = await index({
      'Rattle.json': '{"crates": {"money": {"path": "money"}, "till": {"path": "till", "deps": ["money"]}}}',
      'money/src/lib.rt': 'pub fn total() -> u64 { 1 }\n',
      'till/src/main.rt': 'fn main() { cash::total(); }\n',
    });
    expect(links(cg, 'calls')).toEqual([]);
    write(roots[0]!, { 'Rattle.json': '{"crates": {"cash": {"path": "money"}, "till": {"path": "till", "deps": ["cash"]}}}' });
    await cg.sync();
    expect(links(cg, 'calls')).toEqual(['till/src/main.rt:main -> money/src/lib.rt:total']);
  });

  it('keeps the Rust of a repository and its Rattle apart', async () => {
    const cg = await index({
      'Cargo.toml': '[package]\nname = "host"\n',
      'src/main.rs': 'mod work;\nfn main() { work::start(); helper(); }\n',
      'src/work.rs': 'pub fn start() {}\n',
      'rules/src/lib.rt': 'mod work;\nfn helper() { work::start(); }\n',
      'rules/src/work.rt': 'pub fn start() {}\n',
    });
    expect(links(cg, 'calls')).toEqual([
      'rules/src/lib.rt:helper -> rules/src/work.rt:start',
      'src/main.rs:main -> src/work.rs:start',
    ]);
  });
});

describe('the text of contracts', () => {
  it('reads the words of AnTT', () => {
    const text = 'get_elem? «data» a-b b\'x\' "s\\"}" {- a {- } -} b -} { x.y } -- }';
    expect([...specTokens(text)].map((t) => t.text)).toEqual(['get_elem?', 'data', 'a-b', "b'x'", '"s\\"}"', '{', 'x', '.', 'y', '}']);
  });

  it('is blank to Rust\'s rules, and nothing else is', () => {
    const source = `fn larger(x: u32, y: u32) -> u32
    requires { x ≡ "}" }
    ensures* bigger { -- }
      result ≡ max x y }
{
    let always = Spec { spec: 1 }; // requires { a }
    match always { Spec { spec } => "ghost { }" };
    prove! { trivial };
    x
}
ghost limit: { ℕ } = { 3 };
`;
    const blank = withoutContracts(source);
    expect(blank).toHaveLength(source.length);
    expect(blank.split('\n').map((l) => l.replace(/^ +;$/, ';').trimEnd())).toEqual([
      'fn larger(x: u32, y: u32) -> u32', '', '', '', '{',
      '    let always = Spec { spec: 1 }; // requires { a }',
      '    match always { Spec { spec } => "ghost { }" };',
      ';',
      '    x', '}', ';', '',
    ]);
  });

  it('takes time in proportion to the file', () => {
    const one = 'fn f(x: u32) -> u32 requires { x < 3 } ensures { result ≡ g x } { x }\nghost a: { ℕ };\n';
    const time = (n: number): number => {
      const text = one.repeat(n);
      const start = performance.now();
      withoutContracts(text);
      return performance.now() - start;
    };
    time(2000);
    expect(time(20000)).toBeLessThan(Math.max(200, time(2000) * 40));
    expect(withoutContracts('fn f() requires { '.repeat(5000)).length).toBeGreaterThan(0);
  });
});
