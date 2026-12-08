import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { buildMap, resetMapCache } from '../src/ui-server/api/map';
import type { Edge, Node } from '../src/types';

let root: string;
let cg: CodeGraph;

function addNode(id: string, filePath: string): void {
  const node: Node = {
    id, name: id, qualifiedName: id, kind: 'function', filePath, language: 'typescript',
    startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 1,
  };
  cg['queries'].insertNode(node);
}

function addEdge(source: string, target: string, kind: Edge['kind'], line: number, metadata?: Edge['metadata']): void {
  cg['queries'].insertEdge({ source, target, kind, line, metadata });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-file-conditions-'));
  cg = CodeGraph.initSync(root);
  for (const id of ['a', 'b', 'c']) {
    const filePath = `src/${id}/${id}.ts`;
    cg['queries'].upsertFile({ path: filePath, contentHash: id, language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: 1 });
    addNode(id, filePath);
  }
});

afterEach(() => {
  cg?.close();
  resetMapCache();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('file and map condition aggregation', () => {
  it('deduplicates many repeated conditions across pairs and edge kinds', () => {
    addNode('a-extra', 'src/a/a.ts');
    addNode('b-extra', 'src/b/b.ts');
    const expected = Array.from({ length: 80 }, (_, index) => `FLAG_${String(index).padStart(3, '0')}`);
    for (const [index, condition] of expected.entries()) {
      addEdge('a', 'b', 'calls', 100 + index, { condition });
      addEdge('a-extra', 'b-extra', 'calls', 100 + index, { condition });
      addEdge('a', 'b', 'references', 100 + index, { condition });
    }
    const map = buildMap(cg, root, new URLSearchParams({ root: 'src', depth: '1' }));
    const link = map.links.find((item) => item.source === 'src/a' && item.target === 'src/b');
    expect(link?.conditions).toEqual(expected);
    expect(link?.hasUnconditional).toBe(false);
  });

  it('returns complete file relationships without losing mixed sites or NUL conditions', () => {
    addEdge('a', 'b', 'calls', 1, { condition: 'FIRST' });
    addEdge('a', 'b', 'references', 2, { condition: 'A\u0000B' });
    addEdge('a', 'b', 'calls', 3, { condition: { invalid: true } });
    addEdge('a', 'c', 'calls', 4, { condition: 'ONLY' });
    addEdge('a', 'c', 'calls', 5, { confidence: 0.1 });
    addEdge('a', 'c', 'contains', 6, { condition: 'IGNORED' });
    addEdge('a', 'a', 'calls', 7, { condition: 'SAME_FILE' });
    addEdge('b', 'a', 'calls', 8);

    addNode('win-backslash', 'src\\win\\entry.ts');
    addNode('win-slash', 'src/win/entry.ts');
    addEdge('a', 'win-backslash', 'calls', 9, { condition: 'WINDOWS' });
    addEdge('a', 'win-slash', 'references', 10);

    const outgoing = cg['queries'].getFileDependencySummaries('src/a/a.ts', 'outgoing');
    expect(outgoing).toContainEqual({ file: 'src/b/b.ts', conditions: ['A\u0000B', 'FIRST'], hasUnconditional: true });
    expect(outgoing).toContainEqual({ file: 'src/c/c.ts', conditions: ['ONLY'], hasUnconditional: true });
    expect(outgoing.filter((item) => item.file === 'src/win/entry.ts')).toEqual([
      { file: 'src/win/entry.ts', conditions: ['WINDOWS'], hasUnconditional: true },
    ]);
    expect(outgoing).toHaveLength(3);
    expect(cg['queries'].getFileDependencySummaries('src/b/b.ts', 'incoming')).toEqual([
      { file: 'src/a/a.ts', conditions: ['A\u0000B', 'FIRST'], hasUnconditional: true },
    ]);
    expect(cg['queries'].getFileDependencySummaries('src/a/a.ts', 'incoming')).toEqual([{ file: 'src/b/b.ts' }]);
  });
});
