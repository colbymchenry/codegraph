/**
 * A Python `self.m()` / `cls.m()` call is resolved from the caller's own
 * class, so its cost must not grow with how many other classes in the project
 * declare `m` (#3638, the Python side of #3631).
 *
 * Every class here declares `init` and calls it through `self`: before the
 * fix each call went through every `init` in the project, so N classes cost
 * N * N. The edges must stay exactly what they were: each call reaches its own
 * class's `init`, and every shape the shortcut does not cover (an inherited
 * member, a caller that is no method, `super()`, overload stubs) still
 * resolves the way the full search resolves it.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-self-namesakes-'));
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

describe('a Python self.m() call among many namesakes (#3638)', () => {
  it('reaches its own class in time that grows with the input, not its square', async () => {
    const timed = async (count: number): Promise<{ graph: CodeGraph; took: number }> => {
      let src = '';
      for (let i = 0; i < count; i++) src += `class C${i}:\n    def init(self):\n        return ${i}\n    def run(self):\n        return self.init()\n\n`;
      const started = Date.now();
      const graph = await index({ 'big.py': src });
      return { graph, took: Date.now() - started };
    };
    const n = 6000;
    const small = await timed(n / 4);
    const { graph, took } = await timed(n);
    const edges = callsTo(graph, 'init');
    expect(edges).toHaveLength(n);
    for (let i = 0; i < n; i += 997) {
      expect(edges).toContain(`C${i}::run -> C${i}::init (big.py:${i * 6 + 2}) 0.9`);
    }
    expect(edges.every((e) => /^C(\d+)::run -> C\1::init /.test(e))).toBe(true);
    // Four times the classes: about 4x the time when each call costs the same,
    // and over 10x before the fix, on any machine.
    expect(took / small.took).toBeLessThan(6);
  }, 180_000);

  it('resolves every shape the shortcut leaves to the full search as before', async () => {
    const graph = await index({
      'a.py': [
        'from typing import overload',
        '',
        'class Base:',
        '    def init(self):',
        '        return 0',
        '',
        'class Sub(Base):',
        '    def run(self):',
        '        return self.init()',
        '',
        'class Own(Base):',
        '    def init(self):',
        '        return 1',
        '    def run(self):',
        '        return self.init()',
        '    def sup(self):',
        '        return super().init()',
        '    def both(self):',
        '        return self.init() and super().init()',
        '',
        'class Over:',
        '    @overload',
        '    def init(self, x: int) -> int: ...',
        '    @overload',
        '    def init(self, x: str) -> str: ...',
        '    def init(self, x):',
        '        return x',
        '    def run(self):',
        '        return self.init(1)',
        '',
        'class Cls:',
        '    @classmethod',
        '    def init(cls):',
        '        return 2',
        '    @classmethod',
        '    def make(cls):',
        '        return cls.init()',
        '',
        'class Inner:',
        '    def init(self):',
        '        return 3',
        '    def run(self):',
        '        def f():',
        '            return self.init()',
        '        return f()',
        '',
        'class init:',
        '    def init(self):',
        '        return 4',
        '    def run(self):',
        '        return self.init()',
        '',
        'class Outer:',
        '    def init(self):',
        '        return 5',
        '    class Nested:',
        '        def go(self):',
        '            return self.init()',
        '',
        'class Attr:',
        '    init = staticmethod(lambda: 6)',
        '    def run(self):',
        '        return self.init()',
        '',
        'def init():',
        '    return 7',
        '',
        'def free():',
        '    return init()',
        '',
      ].join('\n'),
      'b.py': [
        'class Own:',
        '    def init(self):',
        '        return 8',
        '    def run(self):',
        '        return self.init()',
        '',
        'class Chained:',
        '    def __init__(self):',
        '        self.own = Own()',
        '    def run(self):',
        '        return self.own.init()',
        '',
      ].join('\n'),
    });
    expect(callsTo(graph, 'init')).toEqual(KEPT_SHAPES);
  }, 60_000);

  it('moves a call on a module-level overload stub to its own file\'s implementation, past namesakes elsewhere', async () => {
    const graph = await index({
      'a.py': [
        'from typing import overload',
        '',
        '@overload',
        'def f(x: int) -> int: ...',
        '@overload',
        'def f(x: str) -> str: ...',
        'def f(x):',
        '    return x',
        '',
        'def use():',
        '    return f(1)',
        '',
      ].join('\n'),
      'b.py': ['def f(x):', '    return 2', '', 'def g():', '    return f(2)', ''].join('\n'),
      'c.py': ['from typing import overload', '', '@overload', 'def f(x: int) -> int: ...', 'def f(x):', '    return 3', '', 'def h():', '    return f(1)', ''].join('\n'),
    });
    expect(callsTo(graph, 'f')).toEqual(MODULE_OVERLOAD_SHAPES);
  }, 60_000);
});

/** What upstream `f580bd44` (before the fix) links for the second test's project. */
const KEPT_SHAPES: string[] = [
  'Chained::run -> Own::init (b.py:2) 0.85',
  'Cls::make -> Cls::init (a.py:33) 0.9',
  'Inner::run::f -> Inner::init (a.py:40) 0.9',
  'Outer::Nested::go -> Outer::init (a.py:54) 0.4',
  'Over::run -> Over::init (a.py:26) 0.4',
  'Own::both -> Own::init (a.py:12) 0.9',
  'Own::run -> Own::init (a.py:12) 0.9',
  'Own::run -> Own::init (b.py:2) 0.9',
  'Sub::run -> Base::init (a.py:4) 0.9',
  'free -> init (a.py:65) 0.4',
  'init::run -> init::init (a.py:48) 0.4',
];

/** What upstream `f580bd44` (before the fix) links for the module-level overload project. */
const MODULE_OVERLOAD_SHAPES: string[] = [
  'g -> f (b.py:1) 0.9',
  'h -> f (c.py:5) 0.4',
  'use -> f (a.py:7) 0.4',
];
