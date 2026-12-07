import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { buildMap, resetMapCache } from '../src/ui-server/api/map';
import type { Edge, Node } from '../src/types';

const FIRST = 'SERVICE_WATCH_RANK is unset';
const SECOND = 'ANOTHER_FLAG is set';
const THIRD = 'REFERENCE_FLAG is set';
const FOURTH = 'CONSTRUCTOR_FLAG is enabled';
const LOW = 'LOW_CONFIDENCE_ONLY';
let root: string;
let cg: CodeGraph;

function file(id: string): string {
  return `src/${id}/${id}.ts`;
}

function addEdge(source: string, target: string, kind: Edge['kind'], line: number, metadata?: Edge['metadata']): void {
  cg['queries'].insertEdge({ source, target, kind, line, metadata });
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-map-conditions-'));
  cg = CodeGraph.initSync(root);
  const queries = cg['queries'];
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']) {
    queries.upsertFile({ path: file(id), contentHash: id, language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: 1 });
    const node: Node = {
      id, kind: 'function', name: id, qualifiedName: id, filePath: file(id), language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 1,
    };
    queries.insertNode(node);
  }

  addEdge('a', 'b', 'calls', 1, { condition: FIRST });
  addEdge('a', 'b', 'calls', 2, { condition: SECOND });
  addEdge('a', 'b', 'calls', 3, { condition: FIRST });
  addEdge('a', 'b', 'calls', 4);
  addEdge('a', 'b', 'references', 5, { condition: THIRD });
  addEdge('a', 'b', 'calls', 6, { condition: LOW, confidence: 0.1 });
  addEdge('a', 'b', 'instantiates', 11, { condition: FOURTH });
  addEdge('a', 'c', 'calls', 7, { condition: FIRST });
  addEdge('a', 'c', 'calls', 8, { condition: SECOND });
  addEdge('a', 'c', 'calls', 9, { confidence: 0.1 });
  addEdge('a', 'h', 'calls', 10);

  addEdge('d', 'e', 'imports', 1, { condition: FIRST });
  addEdge('d', 'e', 'imports', 2, { condition: SECOND });
  addEdge('e', 'd', 'imports', 1);
  addEdge('f', 'g', 'imports', 1, { condition: FIRST });
  addEdge('f', 'g', 'imports', 2, { condition: SECOND });
  addEdge('f', 'g', 'imports', 3, { condition: { invalid: true } });
  addEdge('f', 'g', 'imports', 4, { condition: '' });
  addEdge('g', 'f', 'imports', 1);
  addEdge('i', 'j', 'imports', 1);
  addEdge('j', 'i', 'imports', 1);
  addEdge('j', 'k', 'imports', 1, { condition: FIRST });
  addEdge('k', 'i', 'imports', 1, { condition: SECOND });
});

afterAll(() => {
  cg?.close();
  resetMapCache();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('map conditional aggregation over SQLite', () => {
  it('keeps import pair conditions, mixed sites and unconditional pair compatibility', () => {
    const pairs = cg.getFileImportPairs();
    expect(pairs).toContainEqual({ source: file('d'), target: file('e'), conditions: [SECOND, FIRST], hasUnconditional: false });
    expect(pairs).toContainEqual({ source: file('f'), target: file('g'), conditions: [SECOND, FIRST], hasUnconditional: true });
    expect(pairs).toContainEqual({ source: file('e'), target: file('d') });
  });

  it('preserves conditions separately for every kind and symbol pair, excluding uncertain edges', () => {
    const assignments = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map((id) => ({ filePath: file(id), module: id }));
    const result = cg.getModuleAggregation(assignments, {
      kinds: ['calls', 'references', 'instantiates'], minConfidence: 0.6, topPairsPerLink: 4, pairKinds: ['calls', 'instantiates'],
    });
    expect(result.links.find((link) => link.source === 'a' && link.target === 'b' && link.kind === 'calls')).toMatchObject({
      count: 4, uncertain: 1, conditions: [SECOND, FIRST], hasUnconditional: true,
    });
    expect(result.links.find((link) => link.source === 'a' && link.target === 'c')).toMatchObject({
      count: 2, uncertain: 1, conditions: [SECOND, FIRST], hasUnconditional: false,
    });
    expect(result.pairs.find((pair) => pair.from === 'a' && pair.to === 'b')).toMatchObject({
      count: 5, conditions: [SECOND, FOURTH, FIRST], hasUnconditional: true,
    });
  });

  it('exposes complete link conditions and pair-specific conditions without inventing unconditional paths', () => {
    const map = buildMap(cg, root, new URLSearchParams({ root: 'src', depth: '1' }));
    const mixed = map.links.find((link) => link.source === 'src/a' && link.target === 'src/b')!;
    expect(mixed).toMatchObject({ count: 6, conditions: [SECOND, FOURTH, THIRD, FIRST], hasUnconditional: true });
    expect(mixed.topPairs).toContainEqual({ from: 'a', to: 'b', count: 5, declared: 0, conditions: [SECOND, FOURTH, FIRST], hasUnconditional: true });
    const conditional = map.links.find((link) => link.source === 'src/a' && link.target === 'src/c')!;
    expect(conditional).toMatchObject({ conditions: [SECOND, FIRST], hasUnconditional: false });
    expect(conditional.topPairs[0]).toMatchObject({ conditions: [SECOND, FIRST], hasUnconditional: false });
    const ordinary = map.links.find((link) => link.source === 'src/a' && link.target === 'src/h')!;
    expect(ordinary).not.toHaveProperty('conditions');
    expect(ordinary).not.toHaveProperty('hasUnconditional');
    expect(ordinary.topPairs[0]).not.toHaveProperty('conditions');
    expect(map.excluded.uncertainEdges).toBe(2);
  });

  it('labels potential import cycles without marking an unconditional cycle conditional', () => {
    const map = buildMap(cg, root, new URLSearchParams({ root: 'src', depth: '1' }));
    const potential = map.cycles.items.find((cycle) => cycle.files.includes(file('d')))!;
    expect(potential.files).toEqual([file('d'), file('e')]);
    expect(potential.conditions).toEqual([SECOND, FIRST]);
    const unconditional = map.cycles.items.find((cycle) => cycle.files.includes(file('f')))!;
    expect(unconditional.files).toEqual([file('f'), file('g')]);
    expect(unconditional).not.toHaveProperty('conditions');

    const unconditionalSubset = map.cycles.items.find((cycle) => cycle.files.length === 2 && cycle.files.includes(file('i')))!;
    expect(unconditionalSubset.files).toEqual([file('i'), file('j')]);
    expect(unconditionalSubset).not.toHaveProperty('conditions');
    const potentialSuperset = map.cycles.items.find((cycle) => cycle.files.length === 3 && cycle.files.includes(file('i')))!;
    expect(potentialSuperset.files).toEqual([file('i'), file('j'), file('k')]);
    expect(potentialSuperset.conditions).toEqual([SECOND, FIRST]);
  });

});
