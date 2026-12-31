import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['c']);
});

afterEach(() => vi.unstubAllEnvs());

const source = [
  'first(void) { return 1; }',
  'second ( void ) { return first(); }',
  'static third(/* before */void/* after */) { return second(); }',
  'typedef int result_t;',
  'result_t fourth(void) { return third(); }',
].join('\n');

function checkFunctions(result: ReturnType<typeof extractFromSource>) {
  const functions = result.nodes.filter((node) => node.kind === 'function');
  expect.soft(functions.map((node) => [node.name, node.returnType])).toEqual([
    ['first', undefined],
    ['second', undefined],
    ['third', undefined],
    ['fourth', 'result_t'],
  ]);
  expect(result.unresolvedReferences.map((ref) => [ref.fromNodeId, ref.referenceKind, ref.referenceName])).toEqual([
    [functions[1]?.id, 'calls', 'first'],
    [functions[2]?.id, 'calls', 'second'],
    [functions[3]?.id, 'calls', 'third'],
  ]);
}

const macroSource = [
  '#define BUILDER(name) int name(void)',
  'BUILDER(thing) { return 0; }',
  // The extractor already recognizes this spelling as a macro invocation.
  'BUILDER(void) { return thing(); }',
].join('\n');

function checkMacroFunctions(result: ReturnType<typeof extractFromSource>) {
  const functions = result.nodes.filter((node) => node.kind === 'function');
  expect(functions.map((node) => [node.name, node.returnType])).toEqual([
    ['thing', 'BUILDER'],
    ['void', 'BUILDER'],
  ]);
  expect(result.unresolvedReferences.map((ref) => [ref.fromNodeId, ref.referenceKind, ref.referenceName])).toEqual([
    [functions[1]?.id, 'calls', 'thing'],
  ]);
}

function extractWithWasm(text: string) {
  vi.stubEnv('CODEGRAPH_KERNEL', '0');
  return extractFromSource('implicit.c', text, 'c');
}

it('keeps the names and calls of C functions with implicit int returns', () => {
  checkFunctions(extractWithWasm(source));
});

it('gives single-argument C macro recovery precedence in the wasm reader', () => {
  checkMacroFunctions(extractWithWasm(macroSource));
});

const native = join(__dirname, '..', 'codegraph-kernel', 'prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node');

const nativeTest = it.skipIf(process.env.CODEGRAPH_KERNEL === '0' || !existsSync(native));

nativeTest(
  'keeps implicit int function names and calls with the native C reader', () => {
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'all');
    checkFunctions(tryKernelExtract('implicit.c', source, 'c')!);
  }
);

nativeTest('gives single-argument C macro recovery precedence in the native reader', () => {
  vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'all');
  checkMacroFunctions(tryKernelExtract('implicit.c', macroSource, 'c')!);
});
