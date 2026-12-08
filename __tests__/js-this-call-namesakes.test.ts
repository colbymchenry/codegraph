/**
 * A `this.m()` call is resolved from the caller's own class, so its cost must
 * not grow with how many other classes in the project declare `m` (#3631).
 *
 * Every class here declares `init` and calls it through `this`: before the
 * fix each call went through every `init` in the project, so N classes cost
 * N * N. The edges must stay exactly what they were: each call reaches its own
 * class's `init`, and every shape the shortcut does not cover (an inherited
 * member, a caller that is no method, an owner that is no type, overloads)
 * still resolves the way the full search resolves it.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

async function index(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-this-namesakes-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** Every call to a node named `name`: `caller -> target (file:line) confidence`. */
function callsTo(graph: CodeGraph, name: string): string[] {
  const out: string[] = [];
  for (const kind of ['method', 'function', 'class', 'property', 'variable', 'constant'] as const) {
    for (const t of graph.getNodesByKind(kind)) {
      if (t.name !== name) continue;
      for (const e of graph.getIncomingEdges(t.id)) {
        if (e.kind !== 'calls') continue;
        const from = graph.getNode(e.source)!;
        out.push(`${from.qualifiedName} -> ${t.qualifiedName} (${t.filePath}:${t.startLine}) ${e.metadata?.confidence}`);
      }
    }
  }
  return out.sort();
}

describe('a this.m() call among many namesakes (#3631)', () => {
  it('reaches its own class in time that grows with the input, not its square', async () => {
    const timed = async (count: number): Promise<{ graph: CodeGraph; took: number }> => {
      let src = '';
      for (let i = 0; i < count; i++) src += `class C${i} { init() { return ${i}; } run() { return this.init(); } }\n`;
      const started = Date.now();
      const graph = await index({ 'big.js': src });
      return { graph, took: Date.now() - started };
    };
    const n = 6000;
    const small = await timed(n / 4);
    const { graph, took } = await timed(n);
    const edges = callsTo(graph, 'init');
    expect(edges).toHaveLength(n);
    for (let i = 0; i < n; i += 997) {
      expect(edges).toContain(`C${i}::run -> C${i}::init (big.js:${i + 1}) 0.9`);
    }
    expect(edges.every((e) => /^C(\d+)::run -> C\1::init /.test(e))).toBe(true);
    // Four times the classes: about 4x the time when each call costs the same,
    // and about 10x before the fix (16x for the resolution alone), on any machine.
    expect(took / small.took).toBeLessThan(6);
  }, 120_000);

  it('resolves every shape the shortcut leaves to the full search as before', async () => {
    const graph = await index({
      'a.ts':
        'export class Base { init() { return 0; } }\n' +
        'export class Sub extends Base { run() { return this.init(); } }\n' +
        'export class Own extends Base { init() { return 1; } run() { return this.init(); } }\n' +
        'export class Over { init(x: string): void; init(x: number): void; init(x: any) { return x; } run() { return this.init(1); } }\n' +
        'export class Arrow { init() { return 2; } run() { const f = () => this.init(); return f(); } }\n' +
        'export class Field { init() { return 3; } value = this.init(); }\n' +
        'export class init { init() { return 4; } run() { return this.init(); } }\n' +
        'export class Nest { init() { return 5; } run() { return class Inner { go() { return this.init(); } }; } }\n' +
        'export const api = { init() { return 6; }, run() { return this.init(); } };\n',
      'b.ts':
        'export class Own { init() { return 7; } run() { return this.init(); } }\n' +
        'export class Prop { init = () => 8; run() { return this.init(); } }\n' +
        'export function free() { return self.init(); }\n',
      'c.js':
        'export class Js { init() { return 9; } run() { return this.init(); } }\n' +
        'export class JsSub extends Js { run() { return this.init(); } }\n',
    });
    expect(callsTo(graph, 'init')).toEqual(KEPT_SHAPES);
  }, 60_000);

  it('leaves a call written on super to the full search, even after a this.m on its line', async () => {
    const graph = await index({
      'a.ts':
        'export class Other { m() { return 0; } }\n' +
        'export class Decoy { m() { return 5; } }\n' +
        'export class Mk extends Other {\n' +
        '  m() { return 1; }\n' +
        '  make() { return class extends Other { run() { return this.m && super\n' +
        '      .m(); } }; }\n' +
        '  make2() { return class extends Other { run() { return super.m(); } }; }\n' +
        '  make3() { return class extends Other { run() { return super\n' +
        '      .m(); } }; }\n' +
        '  plain() { return this.m && super\n' +
        '      .m(); }\n' +
        '}\n',
    });
    expect(callsTo(graph, 'm')).toEqual(SUPER_SHAPES);
  }, 60_000);
});

/** What upstream `f580bd44` (before the fix) links for the second test's project. */
const KEPT_SHAPES: string[] = [
  'Arrow::run::f -> Arrow::init (a.ts:5) 0.9',
  'Base::init -> Own::init (a.ts:3) undefined',
  'Field::value -> Field::init (a.ts:6) 0.9',
  'Js::run -> Js::init (c.js:1) 0.9',
  'JsSub::run -> Js::init (c.js:1) 0.9',
  'Nest::run::Inner::go -> Nest::init (a.ts:8) 0.4',
  'Over::run -> Over::init (a.ts:4) 0.4',
  'Own::run -> Own::init (a.ts:3) 0.9',
  'Own::run -> Own::init (b.ts:1) 0.9',
  'Prop::run -> Prop::init (b.ts:2) 0.9',
  'Sub::run -> Base::init (a.ts:1) 0.9',
  'api::run -> api::init (a.ts:9) 0.85',
  'init::run -> init::init (a.ts:7) 0.4',
];

/** What upstream `f580bd44` (before the fix) links for the super-call project. */
const SUPER_SHAPES: string[] = [
  'Mk::make -> Mk::m (a.ts:4) 0.4',
  'Mk::make2 -> Mk::m (a.ts:4) 0.4',
  'Mk::make3 -> Mk::m (a.ts:4) 0.4',
  'Mk::plain -> Other::m (a.ts:1) 0.9',
  'Other::m -> Mk::m (a.ts:4) undefined',
];
