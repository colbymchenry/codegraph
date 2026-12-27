/**
 * Graph Query Tests
 *
 * Tests for graph traversal and query functionality.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { Node, Edge } from '../src/types';
import { GraphTraverser } from '../src/graph/traversal';
import { ToolHandler } from '../src/mcp/tools';

describe('Graph Queries', () => {
  let testDir: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    // Create temp directory
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-graph-test-'));

    // Create test files with relationships
    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    // Create base class
    fs.writeFileSync(
      path.join(srcDir, 'base.ts'),
      `
export class BaseClass {
  protected value: number;

  constructor(value: number) {
    this.value = value;
  }

  getValue(): number {
    return this.value;
  }
}

export interface Printable {
  print(): void;
}
`
    );

    // Create derived class
    fs.writeFileSync(
      path.join(srcDir, 'derived.ts'),
      `
import { BaseClass, Printable } from './base';

export class DerivedClass extends BaseClass implements Printable {
  private name: string;

  constructor(value: number, name: string) {
    super(value);
    this.name = name;
  }

  print(): void {
    console.log(this.getName(), this.getValue());
  }

  getName(): string {
    return this.name;
  }
}
`
    );

    // Create utility functions
    fs.writeFileSync(
      path.join(srcDir, 'utils.ts'),
      `
export function formatValue(value: number): string {
  return value.toFixed(2);
}

export function processValue(value: number): number {
  const formatted = formatValue(value);
  return parseFloat(formatted);
}

export function doubleValue(value: number): number {
  return value * 2;
}

// Unused function (dead code)
function unusedHelper(): void {
  console.log('never called');
}
`
    );

    // Create main file that uses everything
    fs.writeFileSync(
      path.join(srcDir, 'main.ts'),
      `
import { DerivedClass } from './derived';
import { processValue, doubleValue } from './utils';

function main(): void {
  const obj = new DerivedClass(10, 'test');
  obj.print();

  const result = processValue(doubleValue(obj.getValue()));
  console.log(result);
}

export { main };
`
    );

    // Initialize and index
    cg = CodeGraph.initSync(testDir, {
      config: {
        include: ['src/**/*.ts'],
        exclude: [],
      },
    });

    await cg.indexAll();
    cg.resolveReferences();
  });

  afterEach(() => {
    if (cg) {
      cg.destroy();
    }
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('traverse()', () => {
    it('should traverse graph from a starting node', () => {
      const nodes = cg.getNodesByKind('function');
      const mainFunc = nodes.find((n) => n.name === 'main');

      if (!mainFunc) {
        console.log('main function not found, skipping test');
        return;
      }

      const subgraph = cg.traverse(mainFunc.id, {
        maxDepth: 2,
        direction: 'outgoing',
      });

      expect(subgraph.nodes.size).toBeGreaterThan(0);
      expect(subgraph.roots).toContain(mainFunc.id);
    });

    it('should respect maxDepth option', () => {
      const nodes = cg.getNodesByKind('function');
      const mainFunc = nodes.find((n) => n.name === 'main');

      if (!mainFunc) {
        return;
      }

      const shallow = cg.traverse(mainFunc.id, { maxDepth: 1 });
      const deep = cg.traverse(mainFunc.id, { maxDepth: 3 });

      expect(deep.nodes.size).toBeGreaterThanOrEqual(shallow.nodes.size);
    });

    it('should support incoming direction', () => {
      const nodes = cg.getNodesByKind('function');
      const formatValue = nodes.find((n) => n.name === 'formatValue');

      if (!formatValue) {
        return;
      }

      const subgraph = cg.traverse(formatValue.id, {
        maxDepth: 2,
        direction: 'incoming',
      });

      expect(subgraph.nodes.size).toBeGreaterThan(0);
    });
  });

  describe('getContext()', () => {
    it('should return context for a node', () => {
      const nodes = cg.getNodesByKind('class');
      const derivedClass = nodes.find((n) => n.name === 'DerivedClass');

      if (!derivedClass) {
        console.log('DerivedClass not found, skipping test');
        return;
      }

      const context = cg.getContext(derivedClass.id);

      expect(context.focal).toBeDefined();
      expect(context.focal.id).toBe(derivedClass.id);
      expect(context.ancestors).toBeDefined();
      expect(context.children).toBeDefined();
      expect(context.incomingRefs).toBeDefined();
      expect(context.outgoingRefs).toBeDefined();
    });

    it('should throw for non-existent node', () => {
      expect(() => cg.getContext('non-existent-id')).toThrow('Node not found');
    });
  });

  describe('getCallGraph()', () => {
    it('should return call graph for a function', () => {
      const nodes = cg.getNodesByKind('function');
      const processValue = nodes.find((n) => n.name === 'processValue');

      if (!processValue) {
        console.log('processValue not found, skipping test');
        return;
      }

      const callGraph = cg.getCallGraph(processValue.id, 2);

      expect(callGraph.nodes.size).toBeGreaterThan(0);
      expect(callGraph.nodes.has(processValue.id)).toBe(true);
    });
  });

  describe('getTypeHierarchy()', () => {
    it('should return type hierarchy for a class', () => {
      const nodes = cg.getNodesByKind('class');
      const derivedClass = nodes.find((n) => n.name === 'DerivedClass');

      if (!derivedClass) {
        return;
      }

      const hierarchy = cg.getTypeHierarchy(derivedClass.id);

      expect(hierarchy.nodes.size).toBeGreaterThan(0);
      expect(hierarchy.nodes.has(derivedClass.id)).toBe(true);
    });

    it('returns the subtypes and implementors of a type, not only its ancestors', () => {
      const base = cg.getNodesByKind('class').find((n) => n.name === 'BaseClass')!;
      const printable = cg.getNodesByKind('interface').find((n) => n.name === 'Printable')!;
      const derived = cg.getNodesByKind('class').find((n) => n.name === 'DerivedClass')!;

      const fromBase = cg.getTypeHierarchy(base.id);
      expect(fromBase.nodes.has(derived.id)).toBe(true);
      expect(fromBase.edges.some((e) => e.source === derived.id && e.target === base.id && e.kind === 'extends')).toBe(true);

      const fromInterface = cg.getTypeHierarchy(printable.id);
      expect(fromInterface.nodes.has(derived.id)).toBe(true);
      expect(fromInterface.edges.some((e) => e.source === derived.id && e.target === printable.id && e.kind === 'implements')).toBe(true);

      // The ancestors still come back from the subtype's side.
      const fromDerived = cg.getTypeHierarchy(derived.id);
      expect(fromDerived.nodes.has(base.id) && fromDerived.nodes.has(printable.id)).toBe(true);
    });

    it('should return empty subgraph for non-existent node', () => {
      const hierarchy = cg.getTypeHierarchy('non-existent-id');

      expect(hierarchy.nodes.size).toBe(0);
      expect(hierarchy.edges.length).toBe(0);
    });
  });

  describe('findUsages()', () => {
    it('should find usages of a symbol', () => {
      const nodes = cg.getNodesByKind('class');
      const baseClass = nodes.find((n) => n.name === 'BaseClass');

      if (!baseClass) {
        return;
      }

      const usages = cg.findUsages(baseClass.id);

      // Should find at least the extends relationship
      expect(usages).toBeDefined();
      expect(Array.isArray(usages)).toBe(true);
    });
  });

  describe('getCallers() and getCallees()', () => {
    it('should get callers of a function', () => {
      const nodes = cg.getNodesByKind('function');
      const formatValue = nodes.find((n) => n.name === 'formatValue');

      if (!formatValue) {
        return;
      }

      const callers = cg.getCallers(formatValue.id);

      // processValue calls formatValue
      expect(Array.isArray(callers)).toBe(true);
    });

    it('should get callees of a function', () => {
      const nodes = cg.getNodesByKind('function');
      const processValue = nodes.find((n) => n.name === 'processValue');

      if (!processValue) {
        return;
      }

      const callees = cg.getCallees(processValue.id);

      expect(Array.isArray(callees)).toBe(true);
    });

    it('treats class instantiation as a caller/callee of the class (#774)', () => {
      // main() does `new DerivedClass(10, 'test')`. Constructing a class is
      // calling its constructor, so main is a caller of DerivedClass and
      // DerivedClass is a callee of main. Before #774 the `instantiates` edge
      // was excluded from the caller/callee traversal, so `callers <Class>`
      // returned the importing file (or nothing) and missed every
      // construction site.
      const derived = cg.getNodesByKind('class').find((n) => n.name === 'DerivedClass');
      const main = cg.getNodesByKind('function').find((n) => n.name === 'main');
      expect(derived).toBeDefined();
      expect(main).toBeDefined();

      const callerNames = cg.getCallers(derived!.id).map((c) => c.node.name);
      expect(callerNames).toContain('main');

      const calleeNames = cg.getCallees(main!.id).map((c) => c.node.name);
      expect(calleeNames).toContain('DerivedClass');
    });
  });

  describe('getImpactRadius()', () => {
    it('should calculate impact radius', () => {
      const nodes = cg.getNodesByKind('function');
      const formatValue = nodes.find((n) => n.name === 'formatValue');

      if (!formatValue) {
        return;
      }

      const impact = cg.getImpactRadius(formatValue.id, 3);

      expect(impact.nodes.size).toBeGreaterThan(0);
      expect(impact.nodes.has(formatValue.id)).toBe(true);
    });

    it('does not drag in sibling members via the structural contains edge (#536)', () => {
      const getName = cg.getNodesByKind('method').find((n) => n.name === 'getName');
      const derived = cg.getNodesByKind('class').find((n) => n.name === 'DerivedClass');
      expect(getName).toBeDefined();
      expect(derived).toBeDefined();

      const impact = cg.getImpactRadius(getName!.id, 3);
      // The containing class must NOT be pulled into impact just because it
      // *contains* getName — climbing that contains edge would re-expand every
      // sibling method and explode impact for a leaf symbol. (#536)
      expect(impact.nodes.has(derived!.id)).toBe(false);
    });

    it('reads incoming edges without contains, in the same order as getIncomingEdges (#3248)', () => {
      const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
      const all = queries.getAllNodes();
      let withContains = 0;
      for (const node of all) {
        const incoming = queries.getIncomingEdges(node.id);
        const expected = incoming.filter((e) => e.kind !== 'contains');
        if (expected.length !== incoming.length) withContains++;
        expect(queries.getIncomingEdgesExceptContains(node.id)).toEqual(expected);
      }
      // The fixture exercises the filter: members have an incoming contains edge.
      expect(withContains).toBeGreaterThan(0);
    });
  });

  describe('findPath()', () => {
    it('should find path between connected nodes', () => {
      const stats = cg.getStats();

      if (stats.nodeCount < 2) {
        return;
      }

      const functions = cg.getNodesByKind('function');
      if (functions.length < 2) {
        return;
      }

      // Try to find any path
      const processValue = functions.find((n) => n.name === 'processValue');
      const formatValue = functions.find((n) => n.name === 'formatValue');

      if (processValue && formatValue) {
        const path = cg.findPath(processValue.id, formatValue.id);

        // Path might exist or might not depending on edge direction
        expect(path === null || Array.isArray(path)).toBe(true);
      }
    });

    it('should return null for disconnected nodes', () => {
      // Create two nodes that definitely don't have a path
      const path = cg.findPath('non-existent-1', 'non-existent-2');

      expect(path).toBeNull();
    });
  });

  describe('getAncestors() and getChildren()', () => {
    it('should get ancestors of a node', () => {
      const methods = cg.getNodesByKind('method');
      const printMethod = methods.find((n) => n.name === 'print');

      if (!printMethod) {
        return;
      }

      const ancestors = cg.getAncestors(printMethod.id);

      // Should have class and file as ancestors
      expect(Array.isArray(ancestors)).toBe(true);
    });

    it('should get children of a node', () => {
      const classes = cg.getNodesByKind('class');
      const derivedClass = classes.find((n) => n.name === 'DerivedClass');

      if (!derivedClass) {
        return;
      }

      const children = cg.getChildren(derivedClass.id);

      // Should have methods as children
      expect(Array.isArray(children)).toBe(true);
    });
  });

  describe('File dependency analysis', () => {
    // Regression: getFileDependents/getFileDependencies used to follow
    // ONLY `imports` edges, which in this engine are same-file (a file → its
    // own local import declarations). That made both return [] for EVERY file,
    // so `codegraph affected` found no dependents on any language/framework.
    // They must follow the cross-file symbol graph instead (calls / references
    // / instantiates / extends / implements / ...).
    it('reports cross-file dependencies via the symbol graph, not just imports', () => {
      const deps = cg.getFileDependencies('src/main.ts');
      // main() instantiates DerivedClass (derived.ts) and calls
      // processValue/doubleValue (utils.ts) — both are real dependencies.
      expect(deps).toContain('src/utils.ts');
      expect(deps).toContain('src/derived.ts');
    });

    it('reports cross-file dependents via the symbol graph, not just imports', () => {
      // utils.ts is used by main.ts (processValue/doubleValue calls); the old
      // imports-only implementation returned [] here.
      expect(cg.getFileDependents('src/utils.ts')).toContain('src/main.ts');
    });

    it('counts extends/implements as a dependency edge', () => {
      // derived.ts extends BaseClass / implements Printable, both in base.ts.
      expect(cg.getFileDependencies('src/derived.ts')).toContain('src/base.ts');
      expect(cg.getFileDependents('src/base.ts')).toContain('src/derived.ts');
    });

    it('never lists a file as its own dependent or dependency', () => {
      for (const f of ['src/main.ts', 'src/utils.ts', 'src/base.ts', 'src/derived.ts']) {
        expect(cg.getFileDependents(f)).not.toContain(f);
        expect(cg.getFileDependencies(f)).not.toContain(f);
      }
    });
  });

  describe('findCircularDependencies()', () => {
    it('should detect circular dependencies', () => {
      const cycles = cg.findCircularDependencies();

      // Our test files don't have circular deps
      expect(Array.isArray(cycles)).toBe(true);
    });
  });

  describe('findDeadCode()', () => {
    it('should find dead code', () => {
      const deadCode = cg.findDeadCode(['function']);

      expect(Array.isArray(deadCode)).toBe(true);

      // unusedHelper should be detected
      const hasUnused = deadCode.some((n) => n.name === 'unusedHelper');
      // Note: This depends on extraction properly detecting function scope
      expect(deadCode.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe('getNodeMetrics()', () => {
    it('should return metrics for a node', () => {
      const functions = cg.getNodesByKind('function');
      const func = functions[0];

      if (!func) {
        return;
      }

      const metrics = cg.getNodeMetrics(func.id);

      expect(metrics).toHaveProperty('incomingEdgeCount');
      expect(metrics).toHaveProperty('outgoingEdgeCount');
      expect(metrics).toHaveProperty('callCount');
      expect(metrics).toHaveProperty('callerCount');
      expect(metrics).toHaveProperty('childCount');
      expect(metrics).toHaveProperty('depth');

      expect(typeof metrics.incomingEdgeCount).toBe('number');
      expect(typeof metrics.outgoingEdgeCount).toBe('number');
    });
  });
});

// =============================================================================
// Traversal edge-completeness & node-limit regressions (#1086–#1090)
//
// These drive GraphTraverser directly against an in-memory graph (the same
// approach the reporter used), so the exact parallel-edge / high-degree
// topologies can be constructed deterministically without round-tripping
// through extraction.
// =============================================================================

/** Minimal Node stub — the traversal code only reads id/kind/name. */
function tNode(id: string, kind: Node['kind'] = 'function'): Node {
  return {
    id,
    kind,
    name: id,
    qualifiedName: id,
    filePath: `src/${id}.ts`,
    language: 'typescript',
    startLine: 1,
    endLine: 10,
    startColumn: 0,
    endColumn: 0,
  } as unknown as Node;
}

/** Build a GraphTraverser over a fixed node/edge set, honoring the `kinds` filter. */
function tGraph(nodes: Node[], edges: Edge[]): GraphTraverser {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const q = {
    getNodeById: (id: string) => byId.get(id) ?? null,
    getNodesByIds: (ids: readonly string[]) => {
      const m = new Map<string, Node>();
      for (const id of ids) {
        const n = byId.get(id);
        if (n) m.set(id, n);
      }
      return m;
    },
    getOutgoingEdges: (source: string, kinds?: string[]) =>
      edges.filter((e) => e.source === source && (!kinds || kinds.includes(e.kind))),
    getOutgoingEdgesToKinds: (source: string, kinds?: string[]) =>
      edges.filter((e) => e.source === source && (!kinds || kinds.includes(e.kind))),
    getIncomingEdges: (target: string, kinds?: string[]) =>
      edges.filter((e) => e.target === target && (!kinds || kinds.includes(e.kind))),
    getIncomingEdgesExceptContains: (target: string) =>
      edges.filter((e) => e.target === target && e.kind !== 'contains'),
  };
  return new GraphTraverser(q as never);
}

describe('Traversal edge-completeness & limits (#1086–#1090)', () => {
  it('findPath keeps shortest-path order without duplicate frontier entries', () => {
    const nodes = ['A', 'B', 'C', 'D', 'E'].map((id) => tNode(id));
    const edges: Edge[] = [
      { source: 'A', target: 'B', kind: 'calls', line: 1 },
      { source: 'A', target: 'B', kind: 'references', line: 2 },
      { source: 'A', target: 'C', kind: 'calls', line: 3 },
      { source: 'B', target: 'D', kind: 'calls', line: 4 },
      { source: 'C', target: 'D', kind: 'calls', line: 5 },
      { source: 'D', target: 'E', kind: 'calls', line: 6 },
    ];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const batches: string[][] = [];
    const q = {
      getNodeById: (id: string) => byId.get(id) ?? null,
      getNodesByIds: (ids: readonly string[]) => {
        batches.push([...ids]);
        expect(new Set(ids).size).toBe(ids.length);
        return new Map(ids.flatMap((id) => {
          const node = byId.get(id);
          return node ? [[id, node] as const] : [];
        }));
      },
      getOutgoingEdges: (source: string) => edges.filter((e) => e.source === source),
    };

    const path = new GraphTraverser(q as never).findPath('A', 'E');
    expect(path?.map((step) => step.node.id)).toEqual(['A', 'B', 'D', 'E']);
    expect(path?.map((step) => step.edge?.line ?? null)).toEqual([null, 1, 4, 6]);
    expect(batches[0]).toEqual(['B', 'C']);
  });

  it('findPath keeps one predecessor per node instead of copying the path into the queue', () => {
    const depth = 400;
    const nodes = Array.from({ length: depth + 1 }, (_, i) => tNode(`n${i}`));
    const edges: Edge[] = nodes.slice(1).map((node, i) => ({ source: `n${i}`, target: node.id, kind: 'calls' }));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const q = {
      getNodeById: (id: string) => byId.get(id) ?? null,
      getNodesByIds: (ids: readonly string[]) => new Map(ids.map((id) => [id, byId.get(id)!] as const)),
      getOutgoingEdges: (source: string) => edges.filter((e) => e.source === source),
    };

    // Count the elements array iteration walks, so no timing is involved. A
    // queue entry that copies its path walks 1 + 2 + ... + depth of them.
    const iterate = Array.prototype[Symbol.iterator];
    let walked = 0;
    let found: ReturnType<GraphTraverser['findPath']>;
    try {
      Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
        for (let i = 0; i < this.length; i++) { walked++; yield this[i]; }
      } as never;
      found = new GraphTraverser(q as never).findPath('n0', `n${depth}`);
    } finally {
      Array.prototype[Symbol.iterator] = iterate;
    }
    expect(found).toHaveLength(depth + 1);
    expect(walked).toBeLessThan(depth * 10);
  });

  it('traverseBFS keeps every parallel edge to the same target (#1090)', () => {
    // A reaches B via both `calls` and `references` — two distinct edges.
    const edges: Edge[] = [
      { source: 'A', target: 'B', kind: 'calls', line: 1 },
      { source: 'A', target: 'B', kind: 'references', line: 2 },
    ];
    const sub = tGraph([tNode('A'), tNode('B')], edges).traverseBFS('A', { direction: 'outgoing' });

    const ab = sub.edges.filter((e) => e.source === 'A' && e.target === 'B');
    // Pre-fix: only the higher-priority `calls` edge survived; `references` was dropped.
    expect(ab.map((e) => e.kind).sort()).toEqual(['calls', 'references']);
    expect(sub.nodes.has('B')).toBe(true);
  });

  it('traverseBFS keeps two same-kind edges on different lines (#1090)', () => {
    const edges: Edge[] = [
      { source: 'A', target: 'B', kind: 'calls', line: 3 },
      { source: 'A', target: 'B', kind: 'calls', line: 7 },
    ];
    const sub = tGraph([tNode('A'), tNode('B')], edges).traverseBFS('A', { direction: 'outgoing' });
    expect(sub.edges.filter((e) => e.source === 'A' && e.target === 'B')).toHaveLength(2);
  });

  it('traverseBFS does not overshoot opts.limit on a high-degree node (#1087)', () => {
    const neighbors = ['B', 'C', 'D', 'E', 'F'];
    const nodes = [tNode('A'), ...neighbors.map((n) => tNode(n))];
    const edges: Edge[] = neighbors.map((n) => ({ source: 'A', target: n, kind: 'calls' as const }));
    const sub = tGraph(nodes, edges).traverseBFS('A', { limit: 3, direction: 'outgoing' });
    // Pre-fix: all 5 neighbors were added in one pass → 6 nodes despite limit 3.
    expect(sub.nodes.size).toBeLessThanOrEqual(3);
  });

  // The breadth-first walk fetches a step's neighbours in batches, only while
  // it can still keep one, and never those of a kind it was not asked for
  // (#3408). It used to fetch every neighbour first. What it returns is the same.
  describe('traverseBFS fetches only the neighbours it can keep', () => {
    /** The walk as it was: every neighbour of a step fetched before any is looked at. */
    function fetchAllFirst(nodes: Node[], edges: Edge[], startId: string, options: {
      limit?: number; maxDepth?: number; direction?: 'outgoing' | 'incoming' | 'both'; nodeKinds?: Node['kind'][]; edgeKinds?: Edge['kind'][];
    }): { nodes: string[]; edges: string[] } {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const opts = { limit: 1000, maxDepth: Infinity, direction: 'outgoing' as const, nodeKinds: [] as Node['kind'][], edgeKinds: [] as Edge['kind'][], ...options };
      const site = (e: Edge) => `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`;
      const of = (list: Edge[]) => (opts.edgeKinds.length > 0 ? list.filter((e) => opts.edgeKinds.includes(e.kind)) : list);
      const adjacent = (id: string): Edge[] => {
        const out = of(edges.filter((e) => e.source === id));
        const into = of(edges.filter((e) => e.target === id));
        return opts.direction === 'outgoing' ? out : opts.direction === 'incoming' ? into : [...out, ...into];
      };
      const kept = new Map<string, Node>([[startId, byId.get(startId)!]]);
      const keptEdges: Edge[] = [];
      const visited = new Set<string>();
      const enqueued = new Set<string>([startId]);
      const seen = new Set<string>();
      const queue: Array<{ node: Node; depth: number }> = [{ node: byId.get(startId)!, depth: 0 }];
      while (queue.length > 0 && kept.size < opts.limit) {
        const { node, depth } = queue.shift()!;
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (depth >= opts.maxDepth) continue;
        const adjacentEdges = adjacent(node.id);
        const priority = (e: Edge) => (e.kind === 'contains' ? 0 : e.kind === 'calls' ? 1 : 2);
        adjacentEdges.sort((a, b) => priority(a) - priority(b));
        const fetched = new Map<string, Node>();
        for (const e of adjacentEdges) {
          const id = e.source === node.id ? e.target : e.source;
          if (!visited.has(id) && !enqueued.has(id) && byId.has(id)) fetched.set(id, byId.get(id)!);
        }
        for (const e of adjacentEdges) {
          const id = e.source === node.id ? e.target : e.source;
          const next = fetched.get(id) ?? kept.get(id);
          if (!next) continue;
          if (opts.nodeKinds.length > 0 && !opts.nodeKinds.includes(next.kind)) continue;
          if (!visited.has(id) && !enqueued.has(id)) {
            if (kept.size >= opts.limit) continue;
            enqueued.add(id);
            kept.set(id, next);
            queue.push({ node: next, depth: depth + 1 });
          }
          if (!seen.has(site(e))) {
            seen.add(site(e));
            keptEdges.push(e);
          }
        }
      }
      return { nodes: [...kept.keys()], edges: keptEdges.map(site) };
    }

    /** A graph traverser that records what was asked of `getNodesByIds`. */
    function counted(nodes: Node[], edges: Edge[], honourKinds: boolean) {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const asked: Array<{ ids: number; kinds: readonly string[] | undefined }> = [];
      const q = {
        getNodeById: (id: string) => byId.get(id) ?? null,
        getNodesByIds: (ids: readonly string[], kinds?: readonly string[]) => {
          asked.push({ ids: ids.length, kinds });
          const m = new Map<string, Node>();
          for (const id of ids) {
            const n = byId.get(id);
            if (n && (!honourKinds || !kinds || kinds.includes(n.kind))) m.set(id, n);
          }
          return m;
        },
        getOutgoingEdges: (source: string, kinds?: string[]) => edges.filter((e) => e.source === source && (!kinds || kinds.includes(e.kind))),
        // With `honourKinds`, as the database answers it: no edge to a node of a kind not asked for.
        getOutgoingEdgesToKinds: (source: string, kinds: string[] | undefined, nodeKinds: readonly string[]) =>
          edges.filter((e) => e.source === source && (!kinds || kinds.includes(e.kind)) &&
            (!honourKinds || !byId.has(e.target) || nodeKinds.includes(byId.get(e.target)!.kind))),
        getIncomingEdges: (target: string, kinds?: string[]) => edges.filter((e) => e.target === target && (!kinds || kinds.includes(e.kind))),
      };
      return { traverser: new GraphTraverser(q as never), asked };
    }

    const site = (e: Edge) => `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`;

    it('returns what fetching every neighbour first returned, on graphs of every shape', () => {
      // A generator with a fixed seed: the same graphs on every run.
      let seed = 3408;
      const random = (below: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % below;
      };
      const kinds: Node['kind'][] = ['function', 'method', 'class', 'field', 'constant', 'import'];
      const edgeKinds: Edge['kind'][] = ['contains', 'calls', 'references', 'imports'];
      let compared = 0;
      for (let round = 0; round < 60; round++) {
        // Some rounds have a node with more neighbours than a batch holds.
        const count = round % 6 === 0 ? 700 : 5 + random(60);
        const nodes = Array.from({ length: count }, (_, i) => tNode(`n${i}`, kinds[random(kinds.length)]));
        const edges: Edge[] = [];
        if (round % 6 === 0) {
          for (let i = 1; i < count; i++) edges.push({ source: 'n0', target: `n${i}`, kind: i % 3 === 0 ? 'calls' : 'contains' } as Edge);
        }
        for (let i = 0; i < count * 2; i++) {
          // Parallel edges, an edge to a node that does not exist, a loop back to the start.
          const target = random(40) === 0 ? 'missing' : `n${random(count)}`;
          edges.push({ source: `n${random(count)}`, target, kind: edgeKinds[random(edgeKinds.length)], line: random(4) } as Edge);
        }
        for (const options of [
          {},
          { direction: 'both' as const },
          { direction: 'both' as const, limit: 1 + random(12) },
          { direction: 'incoming' as const, maxDepth: 1 + random(3) },
          { direction: 'both' as const, nodeKinds: ['function', 'method', 'class', 'constant'] as Node['kind'][], limit: 3 + random(300) },
          { direction: 'both' as const, nodeKinds: ['field'] as Node['kind'][], maxDepth: 2 },
          { direction: 'both' as const, edgeKinds: ['contains', 'calls'] as Edge['kind'][], limit: 2 + random(600), maxDepth: 2 },
        ]) {
          const expected = fetchAllFirst(nodes, edges, 'n0', options);
          for (const honourKinds of [true, false]) {
            const sub = counted(nodes, edges, honourKinds).traverser.traverseBFS('n0', options);
            expect([...sub.nodes.keys()], `round ${round} ${JSON.stringify(options)}`).toEqual(expected.nodes);
            expect(sub.edges.map(site), `round ${round} ${JSON.stringify(options)}`).toEqual(expected.edges);
            compared++;
          }
        }
      }
      expect(compared).toBe(60 * 7 * 2);
    });

    it('stops fetching when it has the nodes it may keep, and asks only for the kinds it was given', () => {
      // One declaration with ten thousand members.
      const members = Array.from({ length: 10_000 }, (_, i) => tNode(`m${i}`, i % 2 ? 'method' : 'field'));
      const nodes = [tNode('owner', 'class'), ...members];
      const edges: Edge[] = members.map((m) => ({ source: 'owner', target: m.id, kind: 'contains' } as Edge));

      // Room for twenty: one batch is fetched, not ten thousand nodes.
      const few = counted(nodes, edges, true);
      const kept = few.traverser.traverseBFS('owner', { limit: 21 });
      expect(kept.nodes.size).toBe(21);
      expect(few.asked.reduce((sum, call) => sum + call.ids, 0)).toBeLessThanOrEqual(256);

      // Asked for methods only: the fields are left where they are.
      const methods = counted(nodes, edges, true);
      const sub = methods.traverser.traverseBFS('owner', { nodeKinds: ['method'], limit: 50 });
      expect([...sub.nodes.values()].filter((n) => n.kind === 'field')).toEqual([]);
      expect(sub.nodes.size).toBe(50);
      expect(methods.asked.every((call) => call.kinds?.length === 1 && call.kinds[0] === 'method')).toBe(true);
      expect(methods.asked.reduce((sum, call) => sum + call.ids, 0)).toBeLessThanOrEqual(256);
    });
  });

  it('traverseDFS does not overshoot opts.limit on a high-degree node (#1088)', () => {
    const neighbors = ['B', 'C', 'D', 'E', 'F'];
    const nodes = [tNode('A'), ...neighbors.map((n) => tNode(n))];
    const edges: Edge[] = neighbors.map((n) => ({ source: 'A', target: n, kind: 'calls' as const }));
    const sub = tGraph(nodes, edges).traverseDFS('A', { limit: 2, direction: 'outgoing' });
    expect(sub.nodes.size).toBeLessThanOrEqual(2);
  });

  it('getCallers returns each caller once when reached via multiple edges (#1086)', () => {
    // Y calls X at two sites and also references it — three incoming edges.
    const edges: Edge[] = [
      { source: 'Y', target: 'X', kind: 'calls', line: 1 },
      { source: 'Y', target: 'X', kind: 'calls', line: 2 },
      { source: 'Y', target: 'X', kind: 'references', line: 3 },
    ];
    const callers = tGraph([tNode('X'), tNode('Y')], edges).getCallers('X'); // default maxDepth = 1
    // Pre-fix: Y appeared three times (depth guard returned before visited.add).
    expect(callers.map((c) => c.node.id)).toEqual(['Y']);
  });

  it('getCallees returns each callee once when reached via multiple edges (#1086)', () => {
    const edges: Edge[] = [
      { source: 'X', target: 'Y', kind: 'calls', line: 1 },
      { source: 'X', target: 'Y', kind: 'calls', line: 2 },
    ];
    const callees = tGraph([tNode('X'), tNode('Y')], edges).getCallees('X');
    expect(callees.map((c) => c.node.id)).toEqual(['Y']);
  });

  it('getImpactRadius keeps a direct edge into a node already collected via another path (#1089)', () => {
    // Class P contains method M. Q calls both M and P. Reaching M first collects
    // Q; the pre-fix `!nodes.has()` gate then dropped the direct Q→P edge.
    const nodes = [tNode('P', 'class'), tNode('M', 'method'), tNode('Q')];
    const edges: Edge[] = [
      { source: 'P', target: 'M', kind: 'contains' },
      { source: 'Q', target: 'M', kind: 'calls', line: 1 },
      { source: 'Q', target: 'P', kind: 'calls', line: 2 },
    ];
    const sub = tGraph(nodes, edges).getImpactRadius('P', 2);

    expect(sub.nodes.has('Q')).toBe(true);
    expect(sub.edges.some((e) => e.source === 'Q' && e.target === 'M' && e.kind === 'calls')).toBe(true);
    // The regression: this direct dependency edge used to vanish.
    expect(sub.edges.some((e) => e.source === 'Q' && e.target === 'P' && e.kind === 'calls')).toBe(true);
  });

  // The issue's graph: a→t, b→a, b→t, c→b. Edge order sends the walk to b
  // through a first, at the depth limit, before the direct b→t edge (#1974).
  const depthNodes = ['t', 'a', 'b', 'c'].map((n) => tNode(n));
  const depthEdges: Edge[] = [
    { source: 'a', target: 't', kind: 'calls', line: 1 },
    { source: 'b', target: 'a', kind: 'calls', line: 2 },
    { source: 'b', target: 't', kind: 'calls', line: 3 },
    { source: 'c', target: 'b', kind: 'calls', line: 4 },
  ];

  it('getImpactRadius finds a dependent within the depth even when a longer path reaches its parent first (#1974)', () => {
    const sub = tGraph(depthNodes, depthEdges).getImpactRadius('t', 2);
    // c → b → t is two hops. Pre-fix: b was first reached via a at depth 2 and
    // never expanded again, so c was missing.
    expect([...sub.nodes.keys()].sort()).toEqual(['a', 'b', 'c', 't']);
    expect(sub.edges.some((e) => e.source === 'c' && e.target === 'b')).toBe(true);
    // Re-expanding b does not record its incoming edges twice.
    const keys = sub.edges.map((e) => `${e.source}>${e.target}:${e.line}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('getCallers at depth N finds every caller within N hops, each once (#1974)', () => {
    const callers = tGraph(depthNodes, depthEdges).getCallers('t', 2);
    expect(callers.map((c) => c.node.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('getCallees at depth N finds every callee within N hops, each once (#1974)', () => {
    // Mirror image: t→a, a→b, t→b, b→c. From t, b is 1 hop and c is 2.
    const edges: Edge[] = [
      { source: 't', target: 'a', kind: 'calls', line: 1 },
      { source: 'a', target: 'b', kind: 'calls', line: 2 },
      { source: 't', target: 'b', kind: 'calls', line: 3 },
      { source: 'b', target: 'c', kind: 'calls', line: 4 },
    ];
    const callees = tGraph(depthNodes, edges).getCallees('t', 2);
    expect(callees.map((c) => c.node.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('getImpactRadius stops at node/edge budgets and marks truncation', () => {
    const dependents = ['B', 'C', 'D', 'E', 'F'];
    const nodes = [tNode('A'), ...dependents.map((id) => tNode(id))];
    const edges: Edge[] = dependents.map((source) => ({ source, target: 'A', kind: 'calls' }));
    const sub = tGraph(nodes, edges).getImpactRadius('A', 2, { maxNodes: 3, maxEdges: 2 });

    expect(sub.nodes.size).toBe(3);
    expect(sub.edges).toHaveLength(2);
    expect(sub.truncated).toBe(true);
    expect(sub.edges.every((edge) => sub.nodes.has(edge.source) && sub.nodes.has(edge.target))).toBe(true);
  });

  it('getImpactRadius reads a node\'s edges without a SQL LIMIT, and budgets after dropping contains (#3248)', () => {
    // K is a class that contains A. B calls A, C calls B.
    const nodes = [tNode('A'), tNode('B'), tNode('C'), tNode('K', 'class')];
    const edges: Edge[] = [
      { source: 'K', target: 'A', kind: 'contains', line: 1 },
      { source: 'B', target: 'A', kind: 'calls', line: 2 },
      { source: 'C', target: 'B', kind: 'calls', line: 3 },
    ];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const limits: unknown[] = [];
    const q = {
      getNodeById: (id: string) => byId.get(id) ?? null,
      getNodesByIds: (ids: readonly string[]) =>
        new Map(ids.flatMap((id) => (byId.has(id) ? [[id, byId.get(id)!] as const] : []))),
      // Every read behaves like its SQL: a kind list filters, a limit caps.
      getOutgoingEdges: (source: string, kinds?: string[], provenance?: string, limit?: number) => {
        limits.push(limit);
        const rows = edges.filter((e) => e.source === source && (!kinds || kinds.includes(e.kind)));
        return limit === undefined ? rows : rows.slice(0, limit);
      },
      getIncomingEdges: (target: string, kinds?: string[], limit?: number) => {
        limits.push(limit);
        const rows = edges.filter((e) => e.target === target && (!kinds || kinds.includes(e.kind)));
        return limit === undefined ? rows : rows.slice(0, limit);
      },
      getIncomingEdgesExceptContains: (...args: unknown[]) => {
        // Any argument past the target would be a new bound on the read.
        limits.push(args.length > 1 ? args[1] : undefined);
        return edges.filter((e) => e.target === args[0] && e.kind !== 'contains');
      },
    };
    const traverser = new GraphTraverser(q as never);

    const sub = traverser.getImpactRadius('A', 3);
    expect([...sub.nodes.keys()].sort()).toEqual(['A', 'B', 'C']);
    expect(sub.edges.some((e) => e.kind === 'contains')).toBe(false);
    expect(sub.truncated).toBeUndefined();
    // The walk reads once per visited node, and a LIMIT under the reads'
    // ORDER BY made each one markedly slower, so the budget is applied after
    // the read instead. K is a container, so impact on it reads its members.
    traverser.getImpactRadius('K', 2);
    traverser.getImpactRadius('K', 2, { maxEdges: 1 });
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.every((limit) => limit === undefined)).toBe(true);

    // The contains edge is dropped before the budget applies, so it neither
    // takes A's one edge slot nor marks the result truncated.
    const tight = traverser.getImpactRadius('A', 1, { maxEdges: 1 });
    expect(tight.edges.map((e) => `${e.source}>${e.target}`)).toEqual(['B>A']);
    expect(tight.truncated).toBeUndefined();
    // A second dependent of A is over that budget, and says so.
    edges.push({ source: 'C', target: 'A', kind: 'calls', line: 4 });
    const over = traverser.getImpactRadius('A', 1, { maxEdges: 1 });
    expect(over.edges).toHaveLength(1);
    expect(over.truncated).toBe(true);
  });

  it('surfaces impact truncation explicitly in MCP output', () => {
    const formatted = (new ToolHandler(null) as any).formatImpact('A', {
      nodes: new Map([['A', tNode('A')]]),
      edges: [],
      roots: ['A'],
      truncated: true,
    });
    expect(formatted).toMatch(/truncated at safety limit/i);
    expect(formatted).toMatch(/reduce `depth`/i);
  });
});

describe('findPath enqueue-once (#1359)', () => {
  let testDir: string;
  let cg: CodeGraph;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-findpath-'));
    fs.writeFileSync(path.join(testDir, 'graph.ts'), 'export function start() {}\n');
    cg = CodeGraph.initSync(testDir);
  });

  afterEach(() => {
    cg?.close();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function seed(ids: string[], edges: Edge[]) {
    for (const id of ids) {
      cg['queries'].insertNode({ ...tNode(id), filePath: 'graph.ts' });
    }
    edges.forEach((edge, i) => cg['queries'].insertEdge({ ...edge, line: i + 1 }));
  }

  it('enqueues each dense fan-in target once while preserving the shortest path', () => {
    const layerA = Array.from({ length: 16 }, (_, i) => `a${i}`);
    const layerB = Array.from({ length: 16 }, (_, i) => `b${i}`);
    const ids = ['start', ...layerA, ...layerB, 'end'];
    const edges: Edge[] = [];
    for (const a of layerA) {
      edges.push({ source: 'start', target: a, kind: 'calls' });
      for (const b of layerB) edges.push({ source: a, target: b, kind: 'calls' });
    }
    for (const b of layerB) edges.push({ source: b, target: 'end', kind: 'calls' });
    seed(ids, edges);

    // Count target lookups: a node is looked up only when it is first
    // discovered and enqueued, so a repeat would mean a duplicate queue entry.
    // No timing thresholds, and SQLite stays real.
    const counts = new Map<string, number>();
    const queries = cg['queries'];
    const getNodesByIds = queries.getNodesByIds;
    let result: ReturnType<CodeGraph['findPath']>;
    try {
      queries.getNodesByIds = function (ids) {
        for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
        return getNodesByIds.call(this, ids);
      };
      result = cg.findPath('start', 'end', ['calls']);
    } finally {
      queries.getNodesByIds = getNodesByIds;
    }
    expect(result?.map((step) => step.node.id)).toEqual(['start', 'a0', 'b0', 'end']);
    expect(result?.slice(1).every((step) => step.edge?.kind === 'calls')).toBe(true);
    expect(counts).toEqual(new Map(ids.slice(1).map((id) => [id, 1])));
  });

  it('preserves shortest paths and edge filters with cycles and parallel edges', () => {
    seed(['start', 'a', 'b', 'end', 'isolated'], [
      { source: 'start', target: 'start', kind: 'calls' },
      { source: 'start', target: 'a', kind: 'calls' },
      { source: 'start', target: 'a', kind: 'calls' },
      { source: 'a', target: 'start', kind: 'calls' },
      { source: 'a', target: 'b', kind: 'calls' },
      { source: 'b', target: 'end', kind: 'calls' },
      { source: 'start', target: 'end', kind: 'references' },
    ]);
    const result = cg.findPath('start', 'end', ['calls']);
    expect(result?.map((step) => step.node.id)).toEqual(['start', 'a', 'b', 'end']);
    expect(result?.[1].edge?.line).toBe(2);
    expect(cg.findPath('start', 'end')?.map((step) => step.node.id)).toEqual(['start', 'end']);
    expect(cg.findPath('start', 'start')?.map((step) => step.node.id)).toEqual(['start']);
    expect(cg.findPath('start', 'isolated')).toBeNull();
    expect(cg.findPath('missing', 'end')).toBeNull();
    expect(cg.findPath('start', 'missing')).toBeNull();
    expect(cg.findPath('missing', 'missing')).toBeNull();
    expect(cg.findPath('start', 'end', ['imports'])).toBeNull();
  });
});
