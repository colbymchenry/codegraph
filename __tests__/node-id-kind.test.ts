/**
 * A walk makes no edge to the kinds it does not keep.
 *
 * Asked to keep only some kinds of node, the breadth-first walk is handed, for
 * a node with many edges, only those to targets of these kinds
 * (QueryBuilder.getOutgoingEdgesToKinds), told by the target node's own kind.
 * A settings object with ten thousand documented fields, or a generated model
 * with as many properties, cost 50 ms to walk out of, all of it reading
 * members the walk then dropped (#3408).
 *
 * Pinned here: the walk returns what it returned when it read every edge, on a
 * real index with declarations wider than the bound, also where a node's id
 * begins with no kind's name.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { getKernel, resetKernelForTests } from '../src/extraction/kernel';
import { GraphTraverser } from '../src/graph/traversal';
import { NODE_KINDS, type Edge, type Node, type NodeKind, type TraversalOptions } from '../src/types';

const kernelBuilt = fs.existsSync(path.join(__dirname, '../codegraph-kernel/prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

describe.each(['native', 'wasm'].filter((backend) => backend === 'wasm' || kernelBuilt))('node kinds and the walk (%s)', (backend) => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_KERNEL', backend === 'wasm' ? '0' : '1');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'all');
    resetKernelForTests();
    if (backend === 'native') expect(getKernel()).not.toBeNull();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-node-id-'));
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    resetKernelForTests();
  });

  const everyNode = (g: CodeGraph): Node[] => NODE_KINDS.flatMap((kind) => g.getNodesByKind(kind));

  it('a walk out of a declaration wider than the bound returns what reading every edge returned', async () => {
    const members = 700;
    const lines = (count: number, unit: (i: number) => string) => Array.from({ length: count }, (_, i) => unit(i)).join('\n');
    const files: Record<string, string> = {
      // Documented fields: a kind the walk below is not asked for.
      'settings.ts': `export const SETTINGS = {\n${lines(members, (i) => `  /** Setting ${i}. */\n  setting${i}: ${i},`)}\n};\nexport function readSettings() { return SETTINGS; }\n`,
      // Properties and methods mixed, and calls between the methods.
      'model.ts': `export class Model {\n${lines(members, (i) => (i % 2 ? `  field${i} = ${i};` : `  method${i}() { return ${i ? `this.method${i - 2 < 0 ? 0 : i - 2}()` : 'readSettings()'}; }`))}\n}\nimport { readSettings } from './settings';\nexport function build() { return new Model(); }\n`,
      // An enumeration, and a file of many functions that call one.
      'kinds.ts': `export enum Kind {\n${lines(members, (i) => `  K${i} = ${i},`)}\n}\n`,
      'callers.ts': `import { build } from './model';\n${lines(members, (i) => `export function caller${i}() { return build(); }`)}\n`,
    };
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
    cg = await CodeGraph.init(dir, { index: true });
    const g = cg;

    // The same queries, with the one that skips edges answering as the plain one does.
    const queries = (g as unknown as { queries: Record<string, unknown> }).queries;
    const readingEveryEdge = new GraphTraverser(new Proxy(queries, {
      get(target, property, receiver) {
        if (property === 'getOutgoingEdgesToKinds') {
          return (id: string, kinds: unknown) => (target.getOutgoingEdges as (id: string, kinds: unknown) => Edge[]).call(target, id, kinds);
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as never);

    const one = (name: string): Node => {
      const found = everyNode(g).filter((n) => n.name === name);
      expect(found, name).toHaveLength(1);
      return found[0]!;
    };
    const shown = (sub: { nodes: Map<string, Node>; edges: Edge[] }) => ({
      nodes: [...sub.nodes.keys()],
      edges: sub.edges.map((e) => `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`),
    });
    const declarations: NodeKind[] = ['file', 'class', 'function', 'method', 'constant', 'variable', 'enum', 'interface'];
    const optionSets: TraversalOptions[] = [
      { direction: 'both', nodeKinds: declarations, limit: 20, maxDepth: 1 },
      { direction: 'both', nodeKinds: declarations, limit: 2000, maxDepth: 2 },
      { direction: 'outgoing', nodeKinds: ['method'], limit: 50 },
      { direction: 'outgoing', nodeKinds: ['property', 'field', 'enum_member'], limit: 5000, maxDepth: 1 },
      { direction: 'both', nodeKinds: declarations, edgeKinds: ['contains', 'calls'], limit: 400, maxDepth: 3 },
      { direction: 'both', limit: 300, maxDepth: 2 },
    ];
    let compared = 0;
    for (const start of ['SETTINGS', 'setting350', 'Model', 'method100', 'field101', 'Kind', 'K5', 'build', 'caller7', 'readSettings']) {
      for (const options of optionSets) {
        const label = `${start} ${JSON.stringify(options)}`;
        const got = shown(g.traverse(one(start).id, options));
        expect(got, label).toEqual(shown(readingEveryEdge.traverseBFS(one(start).id, options)));
        if (options.nodeKinds) {
          for (const id of got.nodes.slice(1)) expect(options.nodeKinds, label).toContain(g.getNode(id)!.kind);
        }
        compared++;
      }
    }
    expect(compared).toBe(60);
    // The wide declarations are what the bound is for: each has more members than it.
    for (const owner of ['SETTINGS', 'Model', 'Kind']) {
      expect(g.getOutgoingEdges(one(owner).id).length, owner).toBeGreaterThan(256);
    }
    // Past the bound, the edges to kinds not asked for are not returned.
    const toKinds = (name: string, kinds: NodeKind[]): Edge[] =>
      (queries.getOutgoingEdgesToKinds as (id: string, edgeKinds: undefined, nodeKinds: NodeKind[]) => Edge[]).call(queries, one(name).id, undefined, kinds);
    expect(toKinds('SETTINGS', declarations)).toEqual([]);
    expect(toKinds('SETTINGS', ['field'])).toHaveLength(members);
    const toMethods = toKinds('Model', ['method']);
    expect(toMethods).toHaveLength(members / 2);
    expect(new Set(toMethods.map((e) => g.getNode(e.target)!.kind))).toEqual(new Set(['method']));
    // Under it, a node's edges are read as they always were, whatever they lead to.
    expect(toKinds('build', ['field'])).toEqual(g.getOutgoingEdges(one('build').id));
    expect(g.getOutgoingEdges(one('build').id).length).toBeGreaterThan(0);

    // And the walk out of the settings object keeps none of its fields.
    const fromSettings = g.traverse(one('SETTINGS').id, optionSets[0]);
    expect([...fromSettings.nodes.values()].filter((n) => n.kind === 'field')).toEqual([]);
    expect(fromSettings.nodes.has(one('readSettings').id)).toBe(true);
  });

  it('a walk reads the edges to what a bridge made, whose ids begin with no kind\'s name', async () => {
    // An Expo module of 300 functions, and one function that calls them all.
    // The bridge gives each function a node with an id of its own
    // (`expo-module:<file>:<module>:<name>:<line>`), kind `method`. A walk that
    // told a target's kind by its id went to none of them: the release sweep
    // found it, in a question that named one of them and was answered without
    // the class that holds it.
    const count = 300;
    fs.mkdirSync(path.join(dir, 'ios'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"big","dependencies":{"expo":"^51.0.0","expo-modules-core":"^1.12.0"}}\n');
    fs.writeFileSync(path.join(dir, 'ios', 'BigModule.swift'),
      `import ExpoModulesCore\n\npublic class BigModule: Module {\n  public func definition() -> ModuleDefinition {\n    Name("Big")\n${Array.from({ length: count }, (_, i) => `    AsyncFunction("fn${i}") { (x: Int) -> Int in\n      return x\n    }\n`).join('')}  }\n}\n`);
    fs.writeFileSync(path.join(dir, 'src', 'use.ts'),
      `import { requireNativeModule } from 'expo-modules-core';\n\nconst Big = requireNativeModule('Big');\n\nexport function use() {\n${Array.from({ length: count }, (_, i) => `  Big.fn${i}(1);\n`).join('')}}\n`);
    cg = await CodeGraph.init(dir, { index: true });
    const g = cg;
    const nodes = everyNode(g);
    const bridged = nodes.filter((n) => !n.id.startsWith(`${n.kind}:`));
    expect(bridged.length).toBeGreaterThanOrEqual(count);
    expect(new Set(bridged.map((n) => n.kind))).toEqual(new Set(['method']));

    const use = nodes.filter((n) => n.name === 'use' && n.kind === 'function');
    expect(use).toHaveLength(1);
    expect(g.getOutgoingEdges(use[0]!.id).length).toBeGreaterThan(256);
    const queries = (g as unknown as { queries: Record<string, unknown> }).queries;
    const toKinds = (kinds: NodeKind[]): Edge[] =>
      (queries.getOutgoingEdgesToKinds as (id: string, edgeKinds: undefined, nodeKinds: NodeKind[]) => Edge[]).call(queries, use[0]!.id, undefined, kinds);
    // Asked for methods, every call to a bridged method is read; so is it when asked for what explore keeps.
    expect(toKinds(['method']).filter((e) => e.kind === 'calls')).toHaveLength(count);
    const kept: NodeKind[] = ['function', 'method', 'class', 'interface', 'type_alias', 'struct', 'trait', 'component', 'route', 'variable', 'constant', 'enum', 'module', 'namespace'];
    expect(toKinds(kept)).toEqual(g.getOutgoingEdges(use[0]!.id));
    // Asked only for kinds it has no edge to, nothing: a bridged node is told by
    // its kind, whatever its id begins with.
    expect(toKinds(['field', 'property'])).toEqual([]);

    // And the walk itself: what it returned when it read every edge.
    const readingEveryEdge = new GraphTraverser(new Proxy(queries, {
      get(target, property, receiver) {
        if (property === 'getOutgoingEdgesToKinds') {
          return (id: string, kinds: unknown) => (target.getOutgoingEdges as (id: string, kinds: unknown) => Edge[]).call(target, id, kinds);
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as never);
    const shown = (sub: { nodes: Map<string, Node>; edges: Edge[] }) => ({
      nodes: [...sub.nodes.keys()],
      edges: sub.edges.map((e) => `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`),
    });
    for (const options of [
      { direction: 'both', nodeKinds: kept, limit: 100, maxDepth: 3 },
      { direction: 'outgoing', nodeKinds: ['method'], limit: 1000, maxDepth: 1 },
      { direction: 'both', nodeKinds: kept, limit: 25, maxDepth: 1 },
    ] as TraversalOptions[]) {
      const got = shown(g.traverse(use[0]!.id, options));
      expect(got, JSON.stringify(options)).toEqual(shown(readingEveryEdge.traverseBFS(use[0]!.id, options)));
      expect(got.nodes.filter((id) => id.startsWith('expo-module:')).length, JSON.stringify(options)).toBeGreaterThan(20);
    }
  });
});
