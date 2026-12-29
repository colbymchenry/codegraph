import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import type { ExtractionResult } from '../src/types';

const extractInChild = `
  const { readFileSync } = require('node:fs');
  const { extractFromSource } = require('./dist/extraction');
  const { getParser, initGrammars, loadGrammarsForLanguages } = require('./dist/extraction/grammars');
  const { indexParseBudgetMs, parseWithinBudget } = require('./dist/extraction/parse-budget');

  (async () => {
    const source = readFileSync(0, 'utf8');
    await initGrammars();
    await loadGrammarsForLanguages(['typescript']);
    const tree = parseWithinBudget(getParser('typescript'), source, indexParseBudgetMs(source.length));
    const parsed = tree && !tree.rootNode.hasError && tree.rootNode.endIndex === source.length;
    tree?.delete();
    const result = parsed && extractFromSource('named-depth.ts', source, 'typescript');
    process.stdout.write(JSON.stringify({ parsed, result }));
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
`;

describe('nested named functions in the TypeScript fallback extractor', () => {
  it.each([
    { depth: 1, exported: false },
    { depth: 3, exported: false },
    { depth: 300, exported: true },
  ])('preserves extraction order and scope at depth $depth', ({ depth, exported }) => {
    const names = Array.from({ length: depth }, (_, i) => `nested${i}`);
    const innerToOuter = [...names].reverse();
    const source = [
      'function before() { outsideBefore(); }',
      `${exported ? 'export ' : ''}function outer() {`,
      'outerBefore();',
      ...names.flatMap((name) => [`function ${name}(value = ${name}Default()) {`, `${name}Before();`]),
      'innermost();',
      ...innerToOuter.flatMap((name) => [`${name}After();`, '}']),
      'function sibling() { siblingCall(); }',
      'outerAfter();',
      '}',
      'function after() { outsideAfter(); }',
      '',
    ].join('\n');

    // A fixed, smaller stack reproduces a deeply nested walk with a short fixture.
    const output = execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--stack_size=192', '-e', extractInChild], {
      cwd: resolve(__dirname, '..'),
      encoding: 'utf8',
      input: source,
      env: { ...process.env, CODEGRAPH_KERNEL: '0' },
    });
    const { parsed, result }: { parsed: boolean; result: ExtractionResult } = JSON.parse(output);
    expect(parsed).toBe(true);
    expect(result.errors).toEqual([]);
    const functions = result.nodes.filter((node) => node.kind === 'function');
    expect(functions.map((node) => node.name)).toEqual(['before', 'outer', ...names, 'sibling', 'after']);
    expect(functions[depth + 1]!.qualifiedName).toBe(['outer', ...names].join('::'));
    expect(functions[depth + 2]!.qualifiedName).toBe('outer::sibling');
    expect(functions.map((node) => node.isExported)).toEqual([
      false, exported, ...names.map(() => exported), exported, false,
    ]);

    const nameById = new Map(result.nodes.map((node) => [node.id, node.name]));
    const contains = result.edges.filter((edge) => edge.kind === 'contains');
    expect(contains.map((edge) => [nameById.get(edge.source), nameById.get(edge.target)])).toEqual([
      ['named-depth.ts', 'before'],
      ['named-depth.ts', 'outer'],
      ...names.map((name, i) => [names[i - 1] ?? 'outer', name]),
      ['outer', 'sibling'],
      ['named-depth.ts', 'after'],
    ]);
    const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    expect(calls.map((ref) => [nameById.get(ref.fromNodeId), ref.referenceName])).toEqual([
      ['before', 'outsideBefore'],
      ['outer', 'outerBefore'],
      ...names.flatMap((name) => [[name, `${name}Default`], [name, `${name}Before`]]),
      [names.at(-1), 'innermost'],
      ...innerToOuter.map((name) => [name, `${name}After`]),
      ['sibling', 'siblingCall'],
      ['outer', 'outerAfter'],
      ['after', 'outsideAfter'],
    ]);
  });
});
