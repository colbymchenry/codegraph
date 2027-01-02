import { existsSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';

const kernelBuilt = existsSync(
  process.env.CODEGRAPH_KERNEL_PATH ||
    join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const readers = process.env.CODEGRAPH_KERNEL !== '0' && kernelBuilt ? ['native', 'wasm'] : ['wasm'];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

describe.each(readers)('Swift tuple positions in methods (%s)', (reader) => {
  it.each([
    ['pair().0(seed())', ['pair']],
    ['actions /* ghost() 🦊 */ .1(seed())', []],
    ['actions /* note */ . /* c */ 0(seed())', []],
    ['many.10(seed())', []],
    ['((actions.1 /* note */))(seed())', []],
    ['(pair().0)(seed())', ['pair']],
    ['pair().first(seed())', ['first', 'pair']],
    ['item /* comment */ .step2(seed())', ['item.step2']],
    ['pair().0(seed()).step2(seed())', ['step2', 'pair']],
  ] as const)('keeps only named calls in %s', (expression, names) => {
    const line = '    ' + expression;
    const source = ['struct Client {', '  func run() {', line, '  }', '}', ''].join('\n');
    const tree = getParser('swift')!.parse(source)!;
    try {
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
    } finally {
      tree.delete();
    }

    if (reader === 'wasm') vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const result = reader === 'wasm'
      ? extractFromSource('main.swift', source, 'swift')
      : tryKernelExtract('main.swift', source, 'swift');
    expect(result).not.toBeNull();
    expect(result!.errors).toEqual([]);
    const owner = result!.nodes.find((node) => node.kind === 'method' && node.name === 'run');
    expect(owner).toBeDefined();
    const calls = result!.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    expect(calls.map((ref) => [ref.fromNodeId, ref.referenceName, ref.line, ref.column])).toEqual([
      ...names.map((name) => [owner!.id, name, 3, line.indexOf(name === 'pair' ? 'pair()' : expression)]),
      ...Array.from(line.matchAll(/seed\(\)/g), (match) => [owner!.id, 'seed', 3, match.index]),
    ]);
  });
});
