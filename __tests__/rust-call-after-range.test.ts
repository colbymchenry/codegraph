/**
 * The name after a range's two dots is no method: `0..count(x)` calls `count`.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root: string;
let cg: CodeGraph | undefined;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-range-')); });
afterEach(() => { cg?.close(); cg = undefined; fs.rmSync(root, { recursive: true, force: true }); });

it('links a call that ends a range, and no method call to a function of its name', async () => {
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "ranges"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(root, 'src/sizes.rs'), 'pub fn width(n: usize) -> usize { n }\n');
  fs.writeFileSync(path.join(root, 'src/lib.rs'), [
    'mod sizes;',
    'use sizes::width;',
    'fn count(n: usize) -> usize { n }',
    'pub fn open() { for _ in 0..count(3) {} }',
    'pub fn closed() { for _ in 1..=count(3) {} }',
    'pub fn imported() { for _ in 0..width(3) {} }',
    'pub fn method(v: std::vec::IntoIter<u8>) -> usize { v.count() }',
    '',
  ].join('\n'));
  cg = await CodeGraph.init(root, { index: true });
  const calls = (name: string) => cg!.getOutgoingEdges(cg!.getNodesByKind('function').find((n) => n.name === name)!.id)
    .filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName);
  expect(calls('open')).toEqual(['count']);
  expect(calls('closed')).toEqual(['count']);
  expect(calls('imported')).toEqual(['width']);
  expect(calls('method')).toEqual([]);
});
