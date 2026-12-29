import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

const depth = 7200;
const nested = (expression: string) => '('.repeat(depth) + expression + ')'.repeat(depth);

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['dart', 'typescript']);
});

beforeEach(() => vi.stubEnv('CODEGRAPH_KERNEL', '0'));
afterEach(() => vi.unstubAllEnvs());

function expectValidTree(language: 'dart' | 'typescript', source: string): void {
  const tree = getParser(language)?.parse(source);
  try {
    expect(tree?.rootNode.hasError).toBe(false);
  } finally {
    tree?.delete();
  }
}

it('extracts Dart functions after a deeply nested annotation', () => {
  const source = [
    'class Tag { const Tag(int value); }',
    `@Tag(${nested('1')})`,
    'int before() => 1;',
    'int after() => before();',
  ].join('\n');
  expectValidTree('dart', source);

  const result = extractFromSource('nested.dart', source);
  expect(result.errors).toEqual([]);
  const functions = result.nodes.filter((node) => node.kind === 'function');
  expect(functions.map((node) => node.name)).toEqual(['before', 'after']);
  expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
    fromNodeId: functions[1]?.id,
    referenceKind: 'calls',
    referenceName: 'before',
  }));
});

it('keeps calls in order and attributed to their own scope in a deeply nested TypeScript expression', () => {
  const source = [
    'function before() { return 1; }',
    `${nested('consume(before())')};`,
    'function after() { return before(); }',
  ].join('\n');
  expectValidTree('typescript', source);

  const result = extractFromSource('nested.ts', source);
  expect(result.errors).toEqual([]);
  const functions = result.nodes.filter((node) => node.kind === 'function');
  expect(functions.map((node) => node.name)).toEqual(['before', 'after']);
  expect(result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
    .map((ref) => [ref.fromNodeId, ref.referenceName])).toEqual([
    ['file:nested.ts', 'consume'],
    ['file:nested.ts', 'before'],
    [functions[1]?.id, 'before'],
  ]);
});
