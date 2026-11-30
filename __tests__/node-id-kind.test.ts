/**
 * A node's id begins with its kind, and a walk reads only the edges it can
 * keep by that.
 *
 * `generateNodeId` makes every id as `kind:hash`, in both extractors, and no
 * node's kind is changed after its id is made. The breadth-first walk leans on
 * it: asked to keep only some kinds of node, it reads the edges of a node with
 * many of them by the stretches of the edge index their targets' ids fall in
 * (QueryBuilder.getOutgoingEdgesToKinds), and never the rest. A settings
 * object with ten thousand documented fields, or a generated model with as
 * many properties, cost 50 ms to walk out of, all of it reading members the
 * walk then dropped (#3408).
 *
 * Two things are pinned here. The rule itself, on every fixture in every
 * language both extractors read, since an extractor that made a node of one
 * kind under another kind's id would have its edges skipped without a sign.
 * And that the walk returns what it returned when it read every edge, on a
 * real index with declarations wider than the bound.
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

describe.each(['native', 'wasm'].filter((backend) => backend === 'wasm' || kernelBuilt))('node ids and the walk (%s)', (backend) => {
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

  it('every node\'s id begins with its kind, in every language the fixtures hold', async () => {
    fs.cpSync(path.join(__dirname, 'fixtures'), path.join(dir, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixtures","private":true}\n');
    cg = await CodeGraph.init(dir, { index: true });
    const nodes = everyNode(cg);
    expect(nodes.length).toBeGreaterThan(5000);
    expect(new Set(nodes.map((n) => n.language)).size).toBeGreaterThanOrEqual(15);
    expect(nodes.filter((n) => !n.id.startsWith(`${n.kind}:`)).map((n) => `${n.language} ${n.kind} ${n.id}`)).toEqual([]);
    // No kind is the beginning of another followed by a colon, so a stretch of ids is one kind's.
    for (const kind of NODE_KINDS) expect(kind).toMatch(/^[a-z_]+$/);
  });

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
    // Past the bound, the edges to kinds not asked for are not read at all.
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

    // And the walk out of the settings object keeps none of its fields, having read none.
    const fromSettings = g.traverse(one('SETTINGS').id, optionSets[0]);
    expect([...fromSettings.nodes.values()].filter((n) => n.kind === 'field')).toEqual([]);
    expect(fromSettings.nodes.has(one('readSettings').id)).toBe(true);
  });
});
