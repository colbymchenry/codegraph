/**
 * What counts as a circular import: the strongly connected components of the
 * file import graph, and nothing else the graph knows about two files.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { findFileCycles, findFileCycleGroups } from '../src/graph/file-cycles';
import { resetKernelForTests } from '../src/extraction/kernel';

const pairs = (...edges: string[]) =>
  edges.map((edge) => {
    const [source, target] = edge.split('>') as [string, string];
    return { source, target };
  });

describe('findFileCycles', () => {
  it('finds nothing in a graph with no loop, a diamond included', () => {
    expect(findFileCycles(pairs('a>b', 'a>c', 'b>d', 'c>d'))).toEqual([]);
    expect(findFileCycles([])).toEqual([]);
  });

  it('reports a knot once, with every file in it', () => {
    // a>b>a is a loop and so is a>c>b>a. A walk meets b first and has nothing
    // left to do at c>b, so it reported a>b and left c out.
    expect(findFileCycles(pairs('a>b', 'b>a', 'a>c', 'c>b'))).toEqual([['a', 'b', 'c']]);
    // Two loops through one file are one group, however many ways round there are.
    expect(findFileCycles(pairs('a>b', 'b>a', 'a>c', 'c>a'))).toEqual([['a', 'b', 'c']]);
  });

  it('keeps separate knots apart, smallest first, and leaves out the files between them', () => {
    expect(findFileCycles(pairs('p>q', 'q>r', 'r>p', 'q>x', 'x>a', 'a>b', 'b>a'))).toEqual([
      ['a', 'b'],
      ['p', 'q', 'r'],
    ]);
  });

  it('gives the same report for the pairs in any order', () => {
    const edges = pairs('a>b', 'b>c', 'c>a', 'd>e', 'e>d', 'c>d');
    expect(findFileCycles([...edges].reverse())).toEqual(findFileCycles(edges));
  });

  it('reports ordinary pairs as unconditional groups', () => {
    expect(findFileCycleGroups(pairs('a>b', 'b>a'))).toEqual([{ files: ['a', 'b'] }]);
  });

  it('reports different and incompatible conditions only as a possible union', () => {
    const edges = [
      { source: 'a', target: 'b', conditions: ['MODE is unset'], hasUnconditional: false },
      { source: 'b', target: 'a', conditions: ['MODE is set'], hasUnconditional: false },
      { source: 'b', target: 'c', conditions: ['OTHER is unset'], hasUnconditional: false },
    ];
    const expected = [{ files: ['a', 'b'], conditions: ['MODE is set', 'MODE is unset'] }];
    expect(findFileCycleGroups(edges)).toEqual(expected);
    expect(findFileCycleGroups([...edges].reverse())).toEqual(expected);
  });

  it('keeps mixed and parallel unconditional edges unconditional', () => {
    const conditional = { source: 'a', target: 'b', conditions: ['FEATURE is unset'], hasUnconditional: false };
    const expected = [{ files: ['a', 'b'] }];
    expect(findFileCycleGroups([
      { ...conditional, hasUnconditional: true },
      { source: 'b', target: 'a' },
    ])).toEqual(expected);
    expect(findFileCycleGroups([
      conditional,
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
    ])).toEqual(expected);
  });

  it('reports an unconditional SCC within a larger potential SCC', () => {
    expect(findFileCycleGroups([
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'b', target: 'c', conditions: ['FIRST is unset'], hasUnconditional: false },
      { source: 'c', target: 'a', conditions: ['SECOND is unset'], hasUnconditional: false },
    ])).toEqual([
      { files: ['a', 'b'] },
      { files: ['a', 'b', 'c'], conditions: ['FIRST is unset', 'SECOND is unset'] },
    ]);
  });

  it('caps and deterministically truncates condition labels', () => {
    const conditions = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, '0')}-${'x'.repeat(130)}`);
    const edges = conditions.map((condition) => ({
      source: 'a', target: 'b', conditions: [condition], hasUnconditional: false,
    }));
    edges.push({ source: 'b', target: 'a', conditions: ['return'], hasUnconditional: false });
    const groups = findFileCycleGroups(edges);
    expect(findFileCycleGroups([...edges].reverse())).toEqual(groups);
    expect(groups).toEqual([{
      files: ['a', 'b'],
      conditions: conditions.slice(0, 10).map((condition) => `${condition.slice(0, 119)}…`),
      conditionsTruncated: true,
    }]);
    expect(groups[0]?.conditions).toHaveLength(10);
    expect(groups[0]?.conditions?.every((condition) => condition.length <= 120)).toBe(true);
  });

  it('walks a chain deeper than the call stack', () => {
    const length = 200_000;
    const chain = Array.from({ length }, (_, i) => ({ source: `f${i}`, target: `f${i + 1}` }));
    chain.push({ source: `f${length}`, target: 'f0' });
    const cycles = findFileCycles(chain);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toHaveLength(length + 1);
  });
});

describe('findCircularDependencies', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    cg = await CodeGraph.init(dir, { index: true });
    return cg;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-file-cycles-'));
  });
  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports detailed potential import cycles and preserves the union API', async () => {
    const graph = await index({
      'a.ts': 'export function a() {}\n',
      'b.ts': 'export function b() {}\n',
    });
    const a = graph.getNodesInFile('a.ts').find((node) => node.name === 'a')!;
    const b = graph.getNodesInFile('b.ts').find((node) => node.name === 'b')!;
    graph['queries'].insertEdge({ source: a.id, target: b.id, kind: 'imports', line: 1, metadata: { condition: 'MODE is set' } });
    graph['queries'].insertEdge({ source: a.id, target: b.id, kind: 'imports', line: 2, metadata: { condition: 'MODE is unset' } });
    graph['queries'].insertEdge({ source: b.id, target: a.id, kind: 'imports', line: 1 });

    expect(graph.findCircularDependenciesDetailed()).toEqual([
      { files: ['a.ts', 'b.ts'], conditions: ['MODE is set', 'MODE is unset'] },
    ]);
    expect(graph.findCircularDependencies()).toEqual([['a.ts', 'b.ts']]);

    graph['queries'].insertEdge({ source: a.id, target: b.id, kind: 'imports', line: 3 });
    expect(graph.findCircularDependenciesDetailed()).toEqual([{ files: ['a.ts', 'b.ts'] }]);
    expect(graph.findCircularDependencies()).toEqual([['a.ts', 'b.ts']]);
  });

  for (const backend of ['wasm', 'native'] as const) {
    it.skipIf(backend === 'native' && !fs.existsSync(path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node')))(`reports conditions from real Python fallback imports in a cycle (${backend})`, async () => {
      const originalKernel = process.env.CODEGRAPH_KERNEL;
      const originalKernelLangs = process.env.CODEGRAPH_KERNEL_LANGS;
      if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else {
        delete process.env.CODEGRAPH_KERNEL;
        process.env.CODEGRAPH_KERNEL_LANGS = 'python';
      }
      resetKernelForTests();
      try {
        const base = 'hosts/ru01/usr/local/sbin';
        const loader = (target: string, variable: string) => [
          'import os, importlib.util',
          `spec = importlib.util.spec_from_file_location('${target}', os.environ.get('${variable}', '/usr/local/sbin/${target}.py'))`,
          `${target} = importlib.util.module_from_spec(spec); spec.loader.exec_module(${target})`,
          'def commit():',
          '    return 1',
          'def use():',
          `    return ${target}.commit()`,
          '',
        ].join('\n');
        const graph = await index({
          [`${base}/a.py`]: loader('b', 'B_PATH'),
          [`${base}/b.py`]: loader('a', 'A_PATH'),
        });
        expect(graph.getFileImportPairs()).toContainEqual({
          source: `${base}/a.py`,
          target: `${base}/b.py`,
          conditions: ['B_PATH is unset'],
          hasUnconditional: false,
        });
        expect(graph.findCircularDependenciesDetailed()).toEqual([{
          files: [`${base}/a.py`, `${base}/b.py`],
          conditions: ['A_PATH is unset', 'B_PATH is unset'],
        }]);
      } finally {
        if (originalKernel === undefined) delete process.env.CODEGRAPH_KERNEL;
        else process.env.CODEGRAPH_KERNEL = originalKernel;
        if (originalKernelLangs === undefined) delete process.env.CODEGRAPH_KERNEL_LANGS;
        else process.env.CODEGRAPH_KERNEL_LANGS = originalKernelLangs;
        resetKernelForTests();
      }
    });
  }

  it('finds a loop that runs through a barrel', async () => {
    const graph = await index({
      'src/index.ts': "export * from './a';\n",
      'src/a.ts': "import { helper } from './helper';\nexport function a() { return helper(); }\n",
      'src/helper.ts': "import { a } from './index';\nexport function helper() { return a; }\n",
    });
    expect(graph.findCircularDependencies()).toEqual([['src/a.ts', 'src/helper.ts', 'src/index.ts']]);
  });

  it('finds a loop in Python', async () => {
    const graph = await index({
      'a.py': 'from b import bb\n\ndef aa():\n    return bb()\n',
      'b.py': 'from a import aa\n\ndef bb():\n    return aa()\n',
    });
    expect(graph.findCircularDependencies()).toEqual([['a.py', 'b.py']]);
  });

  it('does not take an interface call reaching a test fake for an import', async () => {
    // Production code imports nothing from the test. The interface's call fans
    // out to every implementer, the fake included, so the file edge list holds
    // the loop src>test>src that no import makes.
    const graph = await index({
      'src/pool.ts': [
        'export interface Worker { post(task: string): void }',
        'export function run(worker: Worker) { worker.post("x"); }',
        '',
      ].join('\n'),
      'src/pool.test.ts': [
        "import { run, Worker } from './pool';",
        'class FakeWorker implements Worker { post(task: string): void { void task; } }',
        'export function check() { run(new FakeWorker()); }',
        '',
      ].join('\n'),
    });
    const edgeList = graph.getFileDependencyPairs();
    expect(edgeList).toContainEqual({ source: 'src/pool.ts', target: 'src/pool.test.ts' });
    expect(edgeList).toContainEqual({ source: 'src/pool.test.ts', target: 'src/pool.ts' });
    expect(graph.findCircularDependencies()).toEqual([]);
  });

  it('does not take two pages that link to each other for an import', async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'site', dependencies: { next: '15.0.0', react: '19.0.0' } }),
      'app/page.tsx': [
        "import Link from 'next/link';",
        'export default function Home() { return <Link href="/about">About</Link>; }',
        '',
      ].join('\n'),
      'app/about/page.tsx': [
        "import Link from 'next/link';",
        'export default function About() { return <Link href="/">Home</Link>; }',
        '',
      ].join('\n'),
    });
    const edgeList = graph.getFileDependencyPairs();
    expect(edgeList).toContainEqual({ source: 'app/page.tsx', target: 'app/about/page.tsx' });
    expect(edgeList).toContainEqual({ source: 'app/about/page.tsx', target: 'app/page.tsx' });
    expect(graph.findCircularDependencies()).toEqual([]);
  });

  it('does not take the files of one Go package calling each other for an import', async () => {
    const graph = await index({
      'go.mod': 'module example.com/m\n\ngo 1.21\n',
      'one.go': 'package m\n\nfunc One() { Two() }\n',
      'two.go': 'package m\n\nfunc Two() { One() }\n',
    });
    expect(graph.findCircularDependencies()).toEqual([]);
  });
});
