import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { indexParseBudgetMs, parseWithinBudget } from '../src/extraction/parse-budget';

describe('deep function bodies in the fallback extractor', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'kotlin']);
  });

  beforeEach(() => vi.stubEnv('CODEGRAPH_KERNEL', '0'));
  afterEach(() => vi.unstubAllEnvs());

  function assertExtraction(filePath: string, language: 'typescript' | 'kotlin', source: string, column: number): void {
    // Check the grammar accepts the complete source independently of extraction.
    const tree = parseWithinBudget(getParser(language)!, source, indexParseBudgetMs(source.length));
    try {
      expect(tree?.rootNode.hasError).toBe(false);
      expect(tree?.rootNode.endIndex).toBe(source.length);
    } finally {
      tree?.delete();
    }

    const result = extractFromSource(filePath, source, language);
    expect(result.errors).toEqual([]);
    const functions = result.nodes.filter((node) => node.kind === 'function');
    expect(functions.map((node) => [node.name, node.startLine])).toEqual([
      ['helper', 1],
      ['nested', 2],
      ['after', 5],
    ]);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'helper')).toEqual([
      expect.objectContaining({ fromNodeId: functions[1]!.id, referenceKind: 'calls', line: 3, column }),
      expect.objectContaining({ fromNodeId: functions[2]!.id, referenceKind: 'calls', line: 5 }),
    ]);
  }

  it.each([1_000, 2_000, 4_000])('reads a TypeScript call under %i parentheses', (depth) => {
    const source = [
      'function helper() { return 1; }',
      'function nested() {',
      `  return ${'('.repeat(depth)}helper()${')'.repeat(depth)};`,
      '}',
      'function after() { return helper(); }',
      '',
    ].join('\n');

    assertExtraction('depth.ts', 'typescript', source, 9 + depth);
  });

  it.each([
    { depth: 2_000, segment: '.next()', kind: 'method calls' },
    { depth: 20_000, segment: '.next', kind: 'member accesses' },
  ])('reads a Kotlin helper at the start of $depth chained $kind', ({ depth, segment }) => {
    const source = [
      'fun helper() = 1',
      'fun nested(): Int {',
      `  return helper()${segment.repeat(depth)}`,
      '}',
      'fun after() = helper()',
      '',
    ].join('\n');

    assertExtraction('depth.kt', 'kotlin', source, 9);
  });
});
