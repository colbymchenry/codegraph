import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import type { ExtractionResult } from '../src/types';

const DIST = path.resolve(__dirname, '../dist');
const extractInChild = `
const { readFileSync } = require('node:fs');
const path = require('node:path');
const dist = process.argv[1];
const { extractFromSource } = require(path.join(dist, 'extraction'));
const { getParser, initGrammars, loadGrammarsForLanguages } = require(path.join(dist, 'extraction/grammars'));
const { indexParseBudgetMs, parseWithinBudget } = require(path.join(dist, 'extraction/parse-budget'));

(async () => {
  const source = readFileSync(0, 'utf8');
  await initGrammars();
  await loadGrammarsForLanguages(['typescript']);

  const tree = parseWithinBudget(getParser('typescript'), source, indexParseBudgetMs(source.length));
  const parse = tree && { hasError: tree.rootNode.hasError, endIndex: tree.rootNode.endIndex };
  tree?.delete();

  const result = extractFromSource('parameter-depth.ts', source, 'typescript');
  process.stdout.write(JSON.stringify({ parse, result }));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

function extract(source: string): ExtractionResult {
  // A cold process with a smaller stack makes this regression deterministic in CI.
  const child = spawnSync(process.execPath, [
    ...WASM_RUNTIME_FLAGS, '--stack-size=256', '-e', extractInChild, DIST,
  ], {
    encoding: 'utf8',
    input: source,
    env: { ...process.env, CODEGRAPH_KERNEL: '0' },
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  const { parse, result } = JSON.parse(child.stdout) as {
    parse: { hasError: boolean; endIndex: number } | null;
    result: ExtractionResult;
  };
  expect(parse).toEqual({ hasError: false, endIndex: source.length });
  expect(result.errors).toEqual([]);
  return result;
}

describe('deep TypeScript parameter defaults in the fallback extractor', () => {
  it.each([2, 320])('visits %i nested default functions, then their bodies and the next declaration', (depth) => {
    const names = Array.from({ length: depth }, (_, index) => `nested${index}`);
    const source = 'function top(x=' + names.map((name) => `function ${name}(x=`).join('') +
      'leaf()' + names.map(() => '){body()}').join('') + '){tail()} function after(){outside()}';

    const result = extract(source);

    const scopes = ['top', ...names];
    const functions = result.nodes.filter((node) => node.kind === 'function');
    expect(functions.map((node) => node.name)).toEqual([...scopes, 'after']);
    expect(functions.map((node) => node.qualifiedName)).toEqual([
      ...scopes.map((_, index) => scopes.slice(0, index + 1).join('::')),
      'after',
    ]);

    const symbols = new Map(result.nodes.map((node) => [node.id, node.name]));
    const containments = result.edges.filter((edge) => edge.kind === 'contains');
    expect(containments.map((edge) => [symbols.get(edge.source), symbols.get(edge.target)])).toEqual([
      ['parameter-depth.ts', 'top'],
      ...names.map((name, index) => [scopes[index], name]),
      ['parameter-depth.ts', 'after'],
    ]);

    const reversed = [...names].reverse();
    const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    expect(calls.map((ref) => [symbols.get(ref.fromNodeId), ref.referenceName])).toEqual([
      [reversed[0], 'leaf'],
      ...reversed.map((name) => [name, 'body']),
      ['top', 'tail'],
      ['after', 'outside'],
    ]);
    expect(calls.map((ref) => [ref.line, ref.column])).toEqual(
      Array.from(source.matchAll(/\b(?:leaf|body|tail|outside)\(\)/g), (call) => [1, call.index]),
    );
  });

  it('preserves ordered type references and computed defaults across sibling scopes', () => {
    const source = [
      'function outer(',
      '  plain: Own,',
      '  ready = initial<Start>(),',
      '  { [key<Key>()]: destructured = function first(value: Arg = call<First>()): Ret {',
      '    innerBody();',
      '    return value as Cast;',
      '  } }: Pattern = getPattern<PatternArg>(),',
      '  other = function second(value: Sibling = call<SiblingVal>()) { secondBody(); },',
      '  last: Last = final<End>(),',
      '): OuterRet { outerBody(); }',
      'function after(x: Control = control<ControlArg>()) { outside(); }',
      '',
    ].join('\n');
    const result = extract(source);
    expect(result.nodes.filter((node) => node.kind === 'function').map((node) => node.qualifiedName)).toEqual([
      'outer', 'outer::first', 'outer::second', 'after',
    ]);
    const names = new Map(result.nodes.map((node) => [node.id, node.name]));
    expect(result.unresolvedReferences.map((ref) => [
      names.get(ref.fromNodeId), ref.referenceKind, ref.referenceName, ref.line, ref.column,
    ])).toEqual([
      ['outer', 'references', 'Own', 2, 9],
      ['outer', 'references', 'Start', 3, 18],
      ['outer', 'references', 'Key', 4, 9],
      ['outer', 'references', 'Arg', 4, 55],
      ['outer', 'references', 'First', 4, 66],
      ['outer', 'references', 'Ret', 4, 77],
      ['outer', 'references', 'Cast', 6, 20],
      ['outer', 'references', 'Pattern', 7, 7],
      ['outer', 'references', 'PatternArg', 7, 28],
      ['outer', 'references', 'Sibling', 8, 33],
      ['outer', 'references', 'SiblingVal', 8, 48],
      ['outer', 'references', 'Last', 9, 8],
      ['outer', 'references', 'End', 9, 21],
      ['outer', 'references', 'OuterRet', 10, 3],
      ['outer', 'references', 'OuterRet', 10, 3],
      ['outer', 'calls', 'initial', 3, 10],
      ['outer', 'calls', 'key', 4, 5],
      ['first', 'references', 'Arg', 4, 55],
      ['first', 'references', 'First', 4, 66],
      ['first', 'references', 'Ret', 4, 77],
      ['first', 'references', 'Ret', 4, 77],
      ['first', 'calls', 'call', 4, 61],
      ['first', 'calls', 'innerBody', 5, 4],
      ['outer', 'calls', 'getPattern', 7, 17],
      ['second', 'references', 'Sibling', 8, 33],
      ['second', 'references', 'SiblingVal', 8, 48],
      ['second', 'calls', 'call', 8, 43],
      ['second', 'calls', 'secondBody', 8, 65],
      ['outer', 'calls', 'final', 9, 15],
      ['outer', 'calls', 'outerBody', 10, 14],
      ['after', 'references', 'Control', 11, 18],
      ['after', 'references', 'ControlArg', 11, 36],
      ['after', 'calls', 'control', 11, 28],
      ['after', 'calls', 'outside', 11, 53],
    ]);
  });
});
