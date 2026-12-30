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
    const result = parsed && extractFromSource('arrow-depth.ts', source, 'typescript');
    process.stdout.write(JSON.stringify({ parsed, result }));
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
`;

function extractWithSmallStack(source: string): ExtractionResult {
  const output = execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--stack_size=192', '-e', extractInChild], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
    input: source,
    env: { ...process.env, CODEGRAPH_KERNEL: '0' },
  });
  const { parsed, result }: { parsed: boolean; result: ExtractionResult } = JSON.parse(output);
  expect(parsed).toBe(true);
  expect(result.errors).toEqual([]);
  return result;
}

function callsIn(result: ExtractionResult) {
  const nameById = new Map(result.nodes.map((node) => [node.id, node.name]));
  return result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
    .map((ref) => [nameById.get(ref.fromNodeId), ref.referenceName, ref.line, ref.column]);
}

describe('nested variable-bound arrows in the TypeScript fallback extractor', () => {
  it('preserves the deepest calls, then resumes each enclosing scope in source order', () => {
    const depth = 180;
    const names = Array.from({ length: depth }, (_, i) => `nested${i}`);
    const lines = [
      'function top(){',
      ...names.map((name) => `const ${name}=()=>{`),
      '  leaf()',
      '};',
      '  parentTail()',
      ...names.slice(1).map(() => '};'),
      'const sibling = () => beside();',
      '  tail()',
      '}',
      'function after(){outside()}',
      '',
    ];
    const result = extractWithSmallStack(lines.join('\n'));
    expect(callsIn(result)).toEqual([
      [names.at(-1), 'leaf', depth + 2, 2],
      [names.at(-2), 'parentTail', depth + 4, 2],
      ['sibling', 'beside', 2 * depth + 4, 22],
      ['top', 'tail', 2 * depth + 5, 2],
      ['after', 'outside', 2 * depth + 7, 17],
    ]);

    const functions = result.nodes.filter((node) => node.kind === 'function');
    expect(functions.map((node) => node.name)).toEqual(['top', ...names, 'sibling', 'after']);
    expect(functions[depth]!.qualifiedName).toBe(['top', ...names].join('::'));
    expect(functions[depth + 1]!.qualifiedName).toBe('top::sibling');
    expect(functions.slice(1, -2).map((node) => [
      node.startLine, node.startColumn, node.endLine, node.endColumn,
    ])).toEqual(names.map((name, i) => [
      i + 2, `const ${name}=`.length, i === depth - 1 ? depth + 3 : 2 * depth + 3 - i, 1,
    ]));

    const nameById = new Map(result.nodes.map((node) => [node.id, node.name]));
    const contains = result.edges.filter((edge) => edge.kind === 'contains');
    expect(contains.map((edge) => [nameById.get(edge.source), nameById.get(edge.target)])).toEqual([
      ['arrow-depth.ts', 'top'],
      ...names.map((name, i) => [names[i - 1] ?? 'top', name]),
      ['top', 'sibling'],
      ['arrow-depth.ts', 'after'],
    ]);
  });

  it('preserves shallow arrow, anonymous callback, and React handler ownership', () => {
    const result = extractWithSmallStack([
      'function top() {',
      '  const bound = () => { boundCall(); };',
      '  run(() => { anonymousCall(); });',
      '  const handler = useCallback(() => hookCall(), []);',
      '  tail();',
      '}',
      '',
    ].join('\n'));
    expect(result.nodes.filter((node) => node.kind === 'function').map((node) => node.qualifiedName))
      .toEqual(['top', 'top::bound', 'top::handler']);
    expect(callsIn(result)).toEqual([
      ['bound', 'boundCall', 2, 24],
      ['top', 'run', 3, 2],
      ['top', 'anonymousCall', 3, 14],
      ['top', 'useCallback', 4, 18],
      ['handler', 'hookCall', 4, 36],
      ['top', 'tail', 5, 2],
    ]);
  });
});
