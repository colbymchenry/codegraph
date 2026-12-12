/**
 * The resolution route is never slower than the TypeScript path on a large file.
 *
 * A file whose functions each declare a local and call a method on it, or whose
 * methods take a generic-typed parameter and call its methods, crosses the
 * kernel's seam gates and import route for most of its references. The kernel's
 * answer cache is held to a budget per thread; a run whose own working set is
 * larger than that budget used to drop every kept answer for the next run, which
 * asked the host again for the whole file on every reference. The index then
 * grew with the square of the file, and a 2.4 MB Go file took minutes where the
 * TypeScript path takes seconds.
 *
 * Each language here indexes one generated file of about 2.4 MB twice with the
 * route off and up to twice with it on (the route on is measured again only when
 * its first run is not already over the bound, so a regression costs one run),
 * and the least time of each is judged: the route on must take less than 1.5
 * times the route off plus 2 seconds. The two graphs must be the same: the same
 * node, edge and pending-reference counts, and the same number of calls into the
 * method each unit calls.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

// Each language indexes the file twice with the route off, and up to twice with it on.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });

const LARGE = Math.round(2.4 * 1024 * 1024);

interface Shape {
  /** The file's name, and the name of the method each unit calls once (the calls are counted into it). */
  file: string;
  calledMethod: string;
  /** Extra files the index needs beside the source file. */
  extra?: Record<string, string>;
  head: string;
  unit: (i: number) => string;
  tail: string;
}

const SHAPES: Record<string, Shape> = {
  go: {
    file: 'big.go',
    calledMethod: 'Add',
    extra: { 'go.mod': 'module example.com/big\n\ngo 1.22\n' },
    head: 'package big\n\ntype T struct{}\n\nfunc (t *T) Add(x any) {}\nfunc (t *T) Done() {}\nfunc (t *T) Run(name string, f func(t *T)) {}\nfunc newB(p *T) *T { return p }\n\n',
    unit: (i) => `func F${i}(p *T) {\n\tb := newB(p)\n\tb.Add(p)\n\tb.Done()\n}\n\n`,
    tail: '',
  },
  java: {
    file: 'Big.java',
    calledMethod: 'add',
    head: 'import java.util.List;\n\nclass Helper {\n  void add(Object x) {}\n  void done() {}\n  static Helper make() { return new Helper(); }\n}\n\npublic class Big {\n',
    unit: (i) => `  <T> void f${i}(List<T> p, T q) {\n    Helper h = Helper.make();\n    h.add(p);\n    h.done();\n  }\n\n`,
    tail: '}\n',
  },
  typescript: {
    file: 'big.ts',
    calledMethod: 'add',
    head: 'class Helper {\n  add(x: unknown): void {}\n  done(): void {}\n}\n\nfunction make(): Helper {\n  return new Helper();\n}\n\n',
    unit: (i) => `export function f${i}<T>(p: T[]): void {\n  const h: Helper = make();\n  h.add(p);\n  h.done();\n}\n\n`,
    tail: '',
  },
};

interface Run {
  ms: number;
  nodes: number;
  edges: number;
  pending: number;
  calls: number;
  units: number;
}

/** One large file of `shape`, written into a fresh directory. */
function writeProject(shape: Shape): { dir: string; units: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-route-large-'));
  const parts = [shape.head];
  let length = shape.head.length + shape.tail.length;
  let units = 0;
  for (let i = 0; length < LARGE; i++) {
    const part = shape.unit(i);
    parts.push(part);
    length += part.length;
    units++;
  }
  parts.push(shape.tail);
  fs.writeFileSync(path.join(dir, shape.file), parts.join(''));
  for (const [name, text] of Object.entries(shape.extra ?? {})) fs.writeFileSync(path.join(dir, name), text);
  return { dir, units };
}

/** Indexes the project with the route `mode` (`on`: the route on, `CODEGRAPH_KERNEL_RESOLVE=1`; `off`: the TypeScript path). The route is opt-in, so `on` is set, not left unset. */
async function indexed(shape: Shape, mode: 'on' | 'off'): Promise<Run> {
  const saved = { resolve: process.env.CODEGRAPH_KERNEL_RESOLVE, kernel: process.env.CODEGRAPH_KERNEL };
  process.env.CODEGRAPH_KERNEL_RESOLVE = mode === 'off' ? '0' : '1';
  if (mode === 'on') delete process.env.CODEGRAPH_KERNEL;
  const { dir, units } = writeProject(shape);
  try {
    const started = performance.now();
    const graph = await CodeGraph.init(dir, { index: true });
    const ms = performance.now() - started;
    try {
      const stats = graph.getStats();
      const calls = graph
        .getNodesByKind('method')
        .filter((n) => n.name === shape.calledMethod)
        .reduce((sum, m) => sum + graph.getIncomingEdges(m.id).filter((e) => e.kind === 'calls').length, 0);
      return { ms, nodes: stats.nodeCount, edges: stats.edgeCount, pending: graph.getPendingReferenceCount(), calls, units };
    } finally {
      graph.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ['CODEGRAPH_KERNEL_RESOLVE', saved.resolve],
      ['CODEGRAPH_KERNEL', saved.kernel],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const least = (runs: Run[]): Run => runs.reduce((a, b) => (b.ms < a.ms ? b : a));

describe('the resolution route on a 2.4 MB file costs no more than the TypeScript path', () => {
  for (const [language, shape] of Object.entries(SHAPES)) {
    it(`${language}: the route on is under 1.5 times the route off plus 2 seconds, with the same graph`, async () => {
      const off = [await indexed(shape, 'off'), await indexed(shape, 'off')];
      const offBest = least(off);
      const bound = 1.5 * offBest.ms + 2000;

      const on: Run[] = [await indexed(shape, 'on')];
      // A second route-on run only when the first is under the bound: it can only lower the least.
      if (on[0].ms < bound) on.push(await indexed(shape, 'on'));
      const onBest = least(on);

      const report = `${language} (${off[0].units} units, ${(LARGE / 1048576).toFixed(1)} MB): route off ${(offBest.ms / 1000).toFixed(2)} s, route on ${(onBest.ms / 1000).toFixed(2)} s over ${on.length} run(s), bound ${(bound / 1000).toFixed(2)} s`;
      console.log(report);

      expect.soft(onBest.ms, report).toBeLessThan(bound);
      expect.soft(onBest.nodes, `${language}: node count`).toBe(off[0].nodes);
      expect.soft(onBest.edges, `${language}: edge count`).toBe(off[0].edges);
      expect.soft(onBest.pending, `${language}: pending reference count`).toBe(off[0].pending);
      expect.soft(onBest.calls, `${language}: calls into ${shape.calledMethod}`).toBe(off[0].calls);
      expect(off[0].calls, `${language}: the route off reaches the method`).toBeGreaterThan(0);
    });
  }
});
