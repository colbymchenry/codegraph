import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { changedSince, selectTests } from '../src/graph/test-selection';
import type { Node } from '../src/types';

const symbol = (id: string, filePath: string, name: string, startLine: number, endLine: number): Node => ({
  id, filePath, name, qualifiedName: name, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0,
  language: filePath.endsWith('.scala') ? 'scala' : 'csharp', kind: 'function',
});

test('Git ranges include tracked and non-ignored untracked changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-test-selection-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    writeFileSync(join(root, 'a [1].cs'), 'old\nleave\n');
    writeFileSync(join(root, 'removed.cs'), 'old\n');
    writeFileSync(join(root, '.gitignore'), 'ignored.cs\n');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture');
    writeFileSync(join(root, 'a [1].cs'), 'new\nleave\n');
    git('add', 'a [1].cs');
    writeFileSync(join(root, 'a [1].cs'), 'new\nleave\nlast\n');
    rmSync(join(root, 'removed.cs'));
    writeFileSync(join(root, 'ignored.cs'), 'ignored\n');
    writeFileSync(join(root, 'untracked.cs'), 'new file\n');
    const result = changedSince(root, 'HEAD', path => readFileSync(join(root, path), 'utf8'));
    assert.deepEqual(result.changes, [
      { path: 'a [1].cs', status: 'M', ranges: [{ start: 1, count: 1 }, { start: 3, count: 1 }] },
      { path: 'removed.cs', status: 'D', ranges: [] },
      { path: 'untracked.cs', status: '?', ranges: [{ start: 1, count: 1 }] },
    ]);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test('reports Scala test case and assertion through a transitive call path and drops stale source', () => {
  const app = symbol('a', 'Flow.scala', 'buildFlow', 1, 3);
  const mid = symbol('b', 'Helper.scala', 'helper', 1, 3);
  const suite = symbol('c', 'tests/Suite.scala', 'Suite', 1, 9);
  const local: Node = { ...suite, id: 'value', name: 'out', startLine: 3, endLine: 3, kind: 'field' };
  const sources: Record<string, string> = {
    'Flow.scala': 'def buildFlow = {\n make()\n}',
    'Helper.scala': 'def helper = {\n buildFlow()\n}',
    'tests/Suite.scala': 'class Suite {\n  test("normalizes CDC") {\n    val out = helper()\n    assertEquals(out, 1)\n  }\n  test("direct") {\n    assertEquals(buildFlow(), 1)\n  }\n}',
  };
  const callers = (node: Node, target: string, line: number) => [{ node, edges: [{ source: node.id, target, line, kind: 'calls' as const }] }];
  const graph = {
    getFiles: () => Object.keys(sources).map(path => ({ path })),
    getNodesInFile: () => [app],
    getCallSites: (id: string) => id === 'a' ? callers(mid, 'a', 2) : id === 'b' ? callers(local, 'b', 3) : [],
    getFileDependents: () => [],
  };
  const settings = { depth: 3, limit: 3, readSource: (path: string) => sources[path], isTest: (node: Node) => node.filePath === suite.filePath,
    isTestPath: (path: string) => path.startsWith('tests/'), isCurrent: () => true };
  const changes = [{ path: app.filePath, status: 'M', ranges: [{ start: 2, count: 1 }] }];
  const result = selectTests(graph, changes, settings);
  const candidate = result.candidates[0];
  assert.equal(candidate?.name, 'normalizes CDC');
  assert.equal(candidate?.reason, 'call-path');
  assert.deepEqual(candidate?.callPath?.map(hop => [hop.name, hop.callLine]), [['out', 3], ['helper', 2], ['buildFlow', undefined]]);
  assert.deepEqual(candidate?.assertions, [{ line: 4, text: 'assertEquals(out, 1)' }]);
  const stale = selectTests(graph, changes, { ...settings, isCurrent: (path: string) => path !== mid.filePath });
  assert.deepEqual(stale.candidates.map(item => [item.name, item.reason]), [['direct', 'source-match']]);
  assert.deepEqual(stale.unavailableSymbolEvidence, [mid.filePath]);
  const withDirectCall = selectTests({
    ...graph,
    getCallSites: (id: string) => id === 'a'
      ? [...callers(mid, 'a', 2), ...callers(suite, 'a', 7)]
      : graph.getCallSites(id),
  }, changes, settings);
  assert.deepEqual(withDirectCall.candidates.map(item => item.name), ['direct', 'normalizes CDC']);
  assert.deepEqual(withDirectCall.candidates[0]?.assertionMentions, [7]);
});

test('a directly changed registered case is reported even without a current graph', () => {
  const path = 'Tests/Program.cs';
  const source = '("commissions", TimedConstruction),\nvoid TimedConstruction()\n{\n    Equal(0, pending.Count);\n}\n';
  const graph = {
    getFiles: () => [], getNodesInFile: () => [], getCallSites: () => [], getFileDependents: () => [],
  };
  const result = selectTests(graph, [{ path, status: 'M', ranges: [{ start: 4, count: 1 }] }], {
    depth: 3, limit: 10, readSource: () => source, isTest: () => false,
    isTestPath: () => true, isCurrent: () => false,
  });
  assert.deepEqual(result.unavailableSymbolEvidence, [path]);
  assert.equal(result.candidates[0]?.name, 'TimedConstruction');
  assert.equal(result.candidates[0]?.reason, 'changed-test');
  assert.equal(result.candidates[0]?.assertions[0]?.line, 4);
});

test('a deletion within a surviving method keeps symbol-level selection', () => {
  const app = symbol('a', 'Flow.scala', 'buildFlow', 1, 5);
  const graph = {
    getFiles: () => [], getNodesInFile: () => [app], getCallSites: () => [], getFileDependents: () => [],
  };
  const settings = {
    depth: 3, limit: 10, readSource: () => 'def buildFlow = {\n first()\n second()\n third()\n}', isTest: () => false,
    isTestPath: () => false, isCurrent: () => true,
  };
  const result = selectTests(graph, [{ path: app.filePath, status: 'M', ranges: [{ start: 2, count: 0 }] }], settings);
  assert.deepEqual(result.changed[0]?.symbols.map(node => node.name), ['buildFlow']);
  const outside = selectTests(graph, [{ path: app.filePath, status: 'M', ranges: [{ start: 5, count: 0 }] }], settings);
  assert.deepEqual(outside.changed[0]?.symbols, []);
});

test('labels text evidence for unindexed registered C# cases and preserves file-only fallback', () => {
  const path = 'Domain/Construction.cs';
  const testPath = 'Tests/Program.cs';
  const fallback = 'Tests/Other.cs';
  const sources: Record<string, string> = {
    [path]: 'void CompleteConstruction() {\n Activate();\n}',
    [testPath]: '    ("Commissions on due tick", TimedConstruction),\nvoid TimedConstruction()\n{\n    Equal<Dictionary<int,long>?>(null, pending);\n}\n',
  };
  const graph = {
    getFiles: () => Object.keys(sources).map(path => ({ path })),
    getNodesInFile: () => [],
    getCallSites: () => [],
    getFileDependents: (file: string) => file === path ? [fallback] : [],
  };
  const result = selectTests(graph, [{ path, status: 'M', ranges: [{ start: 2, count: 1 }] }], {
    depth: 3, limit: 10, readSource: path => sources[path], isTest: () => false,
    isTestPath: path => path.startsWith('Tests/'), isCurrent: () => true,
  });
  assert.deepEqual(result.candidates.map(item => [item.name, item.reason]), [
    ['TimedConstruction', 'source-match'], [fallback, 'file-dependency'],
  ]);
  assert.equal(result.candidates[0]?.assertions[0]?.line, 4);
});
