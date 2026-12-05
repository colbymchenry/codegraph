/** Ruby self-calls must keep their own targets as same-named classes grow (#3641). */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { CodeGraph } from '../src';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function indexClasses(count: number): Promise<number> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-namesakes-'));
  roots.push(root);
  const ruby = Array.from({ length: count }, (_, i) =>
    `class C${i}\n  def init; ${i}; end\n  def run; self.init; end\nend\n`).join('');
  fs.writeFileSync(path.join(root, 'many.rb'), ruby);
  const start = performance.now();
  const graph = await CodeGraph.init(root, { index: true });
  const elapsed = performance.now() - start;
  try {
    const nodes = graph.getNodesInFile('many.rb');
    const edges = graph.getOutgoingEdgesFrom(nodes.map((n) => n.id)).filter((e) => e.kind === 'calls');
    expect(edges).toHaveLength(count);
    for (const index of [0, Math.floor(count / 2), count - 1]) {
      const caller = nodes.find((n) => n.qualifiedName === `C${index}::run`);
      const target = nodes.find((n) => n.qualifiedName === `C${index}::init`);
      expect(edges.some((edge) => edge.source === caller?.id && edge.target === target?.id)).toBe(true);
    }
  } finally {
    graph.close();
  }
  return elapsed;
}

it('indexes self-calls without a quadratic scan and keeps each call on its own class', async () => {
  await indexClasses(30); // warm engine and parser before measuring
  const small = await indexClasses(500);
  const first = await indexClasses(2000);
  const large = Math.min(first, await indexClasses(2000));
  expect(large / small).toBeLessThan(6.5);
}, 60_000);

it('refreshes same-named candidates when a class method is removed and restored', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-sync-'));
  roots.push(root);
  const other = Array.from({ length: 80 }, (_, i) => `class C${i + 1}\n  def init; ${i}; end\nend\n`).join('');
  const definitions = path.join(root, 'definitions.rb');
  const write = (method: string) => fs.writeFileSync(definitions, `class C0\n  def ${method}; 0; end\nend\n${other}`);
  write('init');
  fs.writeFileSync(path.join(root, 'caller.rb'), 'class C0\n  def run; self.init; end\nend\n');
  const graph = await CodeGraph.init(root, { index: true });
  const targets = (): string[] => {
    const callers = graph.getNodesInFile('caller.rb').filter((n) => n.qualifiedName === 'C0::run');
    return graph.getOutgoingEdgesFrom(callers.map((n) => n.id)).filter((e) => e.kind === 'calls')
      .map((e) => graph.getNode(e.target)!.qualifiedName);
  };
  try {
    expect(targets()).toEqual(['C0::init']);
    write('other');
    expect((await graph.sync()).filesModified).toBe(1);
    expect(targets()).toEqual([]);
    write('init');
    expect((await graph.sync()).filesModified).toBe(1);
    expect(targets()).toEqual(['C0::init']);
  } finally {
    graph.close();
  }
}, 60_000);
