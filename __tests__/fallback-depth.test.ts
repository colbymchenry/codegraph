import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { indexParseBudgetMs, parseWithinBudget } from '../src/extraction/parse-budget';

describe('deep expressions in the fallback extractor', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'kotlin']);
  });

  beforeEach(() => vi.stubEnv('CODEGRAPH_KERNEL', '0'));
  afterEach(() => vi.unstubAllEnvs());

  function assertCompleteParse(language: 'typescript' | 'kotlin', source: string): void {
    // Check the grammar accepts the complete source independently of extraction.
    const tree = parseWithinBudget(getParser(language)!, source, indexParseBudgetMs(source.length));
    try {
      expect(tree?.rootNode.hasError).toBe(false);
      expect(tree?.rootNode.endIndex).toBe(source.length);
    } finally {
      tree?.delete();
    }
  }

  function assertExtraction(filePath: string, language: 'typescript' | 'kotlin', source: string, column: number): void {
    assertCompleteParse(language, source);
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

  it.each([
    { prefix: 'fun wrapper() =', suffix: '', owner: 'wrapper' },
    { prefix: 'class Host : Parent(', suffix: ') {}', owner: 'Host' },
  ])('reads Kotlin objects nested in constructor arguments in $owner', ({ prefix, suffix, owner }) => {
    for (const depth of [2, 1_000]) {
      const source = [
        prefix,
        'object : Base(first(),',
        'object : Base(\n'.repeat(depth - 2) + 'object : Base(seed()) {',
        '  fun inside() = innermost()',
        '}',
        ') {}'.repeat(depth - 2) + ', last()) {',
        '  fun outside() = outermost()',
        '}' + suffix,
        'fun after() = done()',
        '',
      ].join('\n');
      assertCompleteParse('kotlin', source);
      const result = extractFromSource('depth.kt', source, 'kotlin');
      expect(result.errors).toEqual([]);

      const nodes = new Map(result.nodes.map((node) => [node.id, node]));
      const refs = result.unresolvedReferences.map((ref) => [
        nodes.get(ref.fromNodeId)?.name, ref.referenceKind, ref.referenceName, ref.line,
      ]);
      // Constructor arguments belong to the surrounding declaration. Each
      // class follows its arguments and owns the methods written in its body.
      const expected = [];
      if (owner === 'Host') expected.push(['Host', 'extends', 'Parent', 1]);
      expected.push([owner, 'calls', 'first', 2], [owner, 'calls', 'seed', depth + 1]);
      for (let line = depth + 1; line >= 2; line--) {
        if (line === 2) expected.push([owner, 'calls', 'last', depth + 4]);
        expected.push([owner, 'instantiates', 'Base', line], [`<Base$anon@${line}>`, 'extends', 'Base', line]);
        if (line === depth + 1) expected.push(['inside', 'calls', 'innermost', depth + 2]);
      }
      expected.push(['outside', 'calls', 'outermost', depth + 5], ['after', 'calls', 'done', depth + 7]);
      expect(refs).toEqual(expected);
      expect(result.nodes.filter((n) => n.kind === 'method').map((n) => n.qualifiedName)).toEqual([
        `${owner}::<Base$anon@${depth + 1}>::inside`,
        `${owner}::<Base$anon@2>::outside`,
      ]);
    }
  });
});
