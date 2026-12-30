import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';
import type { ExtractionResult } from '../src/types';

const FILE = 'lib/report.rb';
const KERNEL_PATH = process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
);
const kernelBuilt = existsSync(KERNEL_PATH);

const CASES = [
  {
    name: 'plain single-quoted marker with a space',
    opener: "<<' MARK'",
    nearMisses: ['MARK', '  MARK', ' MARK\t', ' MARK suffix'],
    closingLine: ' MARK',
    endText: ' MARK',
  },
  {
    name: 'plain double-quoted marker with two words',
    opener: '<<" TWO WORDS"',
    nearMisses: ['TWO WORDS', '  TWO WORDS', ' TWO WORDS '],
    closingLine: ' TWO WORDS',
    endText: ' TWO WORDS',
  },
  {
    name: 'plain single-quoted marker with a tab',
    opener: "<<'\tMARK'",
    nearMisses: ['MARK', ' MARK', '\t\tMARK'],
    closingLine: '\tMARK',
    endText: '\tMARK',
  },
  {
    name: 'plain double-quoted Unicode marker with spaces and a tab',
    opener: '<<" \t雪"',
    nearMisses: ['\t雪', '  \t雪', ' \t雪 '],
    closingLine: ' \t雪',
    endText: ' \t雪',
  },
  {
    name: 'plain marker with an indented near miss',
    opener: "<<'MARK'",
    nearMisses: [' MARK', '\tMARK'],
    closingLine: 'MARK',
    endText: 'MARK',
  },
  {
    name: 'indentable single-quoted marker',
    opener: "<<-'MARK'",
    nearMisses: ['  MARK '],
    closingLine: ' \tMARK',
    endText: 'MARK',
  },
  {
    name: 'squiggly double-quoted marker',
    opener: '<<~"MARK"',
    nearMisses: ['  MARK '],
    closingLine: ' \tMARK',
    endText: 'MARK',
  },
];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

function fixture(opener: string, nearMisses: string[], closingLine: string, eol: string) {
  const closingRow = 5 + nearMisses.length;
  const source = [
    'class Report',
    '  def before',
    `    doc = ${opener}`,
    '  body line',
    ...nearMisses,
    'def hidden; ignored(); end',
    closingLine,
    '    consume(doc)',
    '  end',
    '  def after_heredoc',
    '    finish()',
    '  end',
    'end',
    '',
  ].join(eol);
  return { closingRow, source };
}

function expectExtraction(result: ExtractionResult, closingRow: number) {
  expect(result.errors).toEqual([]);
  const methods = result.nodes.filter((node) => node.kind === 'method');
  expect.soft(methods.map(({ name, startLine, endLine }) => [name, startLine, endLine])).toEqual([
    ['before', 2, closingRow + 3],
    ['after_heredoc', closingRow + 4, closingRow + 6],
  ]);
  const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
  expect(calls.map((ref) => [
    ref.referenceName,
    ref.line,
    methods.find((method) => method.id === ref.fromNodeId)?.name,
  ])).toEqual([
    ['consume', closingRow + 2, 'before'],
    ['finish', closingRow + 5, 'after_heredoc'],
  ]);
}

describe.each([
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
])('Ruby heredoc markers ($name)', ({ eol }) => {
  it.each(CASES)('$name in WASM', ({ opener, nearMisses, closingLine, endText }) => {
    const { closingRow, source } = fixture(opener, nearMisses, closingLine, eol);
    const parser = getParser('ruby');
    if (!parser) throw new Error('Ruby grammar was not loaded');
    const tree = parseWithinBudget(parser, source);
    if (!tree) throw new Error('Ruby parse timed out');
    try {
      expect.soft(tree.rootNode.hasError).toBe(false);
      expect.soft(tree.rootNode.descendantsOfType('heredoc_end').map((end) => [
        end.text, end.startPosition.row,
      ])).toEqual([[endText, closingRow]]);
    } finally {
      tree.delete();
    }

    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    expectExtraction(extractFromSource(FILE, source, 'ruby'), closingRow);
  });

  describe.skipIf(!kernelBuilt)('native kernel', () => {
    it.each(CASES)('$name', ({ opener, nearMisses, closingLine }) => {
      const { closingRow, source } = fixture(opener, nearMisses, closingLine, eol);
      vi.stubEnv('CODEGRAPH_KERNEL', undefined);
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
      const kernel = getKernel();
      if (!kernel?.debugTree) throw new Error('Native Ruby tree inspection unavailable');
      expect(kernel.debugTree('ruby', source, 'utf8')?.[0]).toBe('C');
      expect(kernel.debugTree('ruby', source, 'utf16')?.[0]).toBe('C');
      const result = tryKernelExtract(FILE, source, 'ruby');
      if (!result) throw new Error('Native Ruby extraction did not produce a result');
      expectExtraction(result, closingRow);
    });
  });
});
