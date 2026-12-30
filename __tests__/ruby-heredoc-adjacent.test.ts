import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';

const FILE = 'lib/report.rb';
const kernelBuilt = existsSync(process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
));

// Ruby treats the last # before { as the start of the next expression.
const CASES = [
  { name: 'one literal hash', body: ['#{f("text")}##{see_again()}'], calls: ['f', 'see_again'] },
  {
    name: 'one literal hash while a nested heredoc is pending',
    body: ['#{f(<<B)}##{see_again()}', 'text', 'B'],
    terminators: ['B', 'A'],
    calls: ['f', 'see_again'],
  },
  { name: 'several literal hashes', body: ['#{f("text")}####{see_again()}'], calls: ['f', 'see_again'] },
  { name: 'text before the hashes', body: ['#{f("text")} ordinary ##{see_again()}'], calls: ['f', 'see_again'] },
  { name: 'escaped second expression', body: ['#{f("text")}#\\#{see_again()}'], calls: ['f'] },
  { name: 'single-quoted heredoc', marker: "'A'", body: ['#{f("text")}##{see_again()}'], calls: [] },
  { name: 'no separator', body: ['#{f("text")}#{see_again()}'], calls: ['f', 'see_again'] },
];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

describe.each([
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
])('Ruby heredoc interpolations ($name)', ({ eol }) => {
  it.each(CASES)('$name', ({ marker = 'A', body, terminators = ['A'], calls }) => {
    const source = [
      'class Report', '  def build', `    doc = <<${marker}`, ...body, 'A',
      '    sentinel()', '  end', 'end', '',
    ].join(eol);
    const parser = getParser('ruby');
    if (!parser) throw new Error('Ruby grammar was not loaded');
    const tree = parseWithinBudget(parser, source);
    if (!tree) throw new Error('Ruby parse timed out');
    try {
      expect.soft(tree.rootNode.hasError).toBe(false);
      expect.soft(tree.rootNode.descendantsOfType('heredoc_end').map((node) => node.text))
        .toEqual(terminators);
      expect.soft(tree.rootNode.descendantsOfType('interpolation').map((node) => node.startPosition))
        .toEqual(calls.map((name) => ({ row: 3, column: body[0].indexOf(`#{${name}(`) })));
    } finally {
      tree.delete();
    }

    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const result = extractFromSource(FILE, source, 'ruby');
    expect(result.errors).toEqual([]);
    const method = result.nodes.find((node) => node.kind === 'method' && node.name === 'build');
    expect(method).toBeDefined();
    expect(result.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.fromNodeId, ref.referenceName]))
      .toEqual([...calls, 'sentinel'].map((name) => [method?.id, name]));

    if (kernelBuilt) {
      vi.stubEnv('CODEGRAPH_KERNEL', undefined);
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
      const native = tryKernelExtract(FILE, source, 'ruby');
      expect(native?.errors).toEqual([]);
      expect(native?.unresolvedReferences).toEqual(result.unresolvedReferences);
    }
  });
});
