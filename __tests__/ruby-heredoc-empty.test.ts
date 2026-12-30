import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';
import type { ExtractionResult } from '../src/types';

const FILE = 'lib/empty.rb';
const kernelBuilt = existsSync(process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
));

// Ripper closes each of these on line 5. Plain << requires an exact match,
// while <<- and <<~ also accept indentation before the empty marker.
const markers = [
  ["<<''", '  ', ''],
  ['<<""', 'line', ''],
  ['<<``', 'line', ''],
  ["<<-''", 'line', '  '],
  ['<<~""', '  line', '\t'],
  ['<<DOC', '', 'DOC'],
  ["<<' '", '', ' '],
] as const;

const cases = [
  ...markers.map(([opener, line, closer]) => ({
    name: opener,
    lines: [`text = ${opener}`, line, 'def hidden; end', closer],
    endLines: [5],
    interpolations: 0,
  })),
  {
    name: 'a line ending immediately after an interpolation',
    lines: ['text = <<""', '#{foo()}', 'def hidden; end', ''],
    endLines: [5],
    interpolations: 1,
  },
  {
    name: 'a literal interpolation in a single-quoted body',
    lines: ["text = <<''", '#{foo()}', 'def hidden; end', ''],
    endLines: [5],
    interpolations: 0,
  },
  {
    name: 'an empty marker inside an interpolation',
    lines: ['text = <<OUT', '#{wrap(<<"")}', 'def hidden; end', '', 'def also_hidden; end', 'OUT'],
    endLines: [5, 7],
    interpolations: 1,
  },
  {
    name: 'a second heredoc queued behind an empty marker',
    lines: ['text = [<<"", <<END]', 'def hidden; end', '', 'def also_hidden; end', 'END'],
    endLines: [4, 6],
    interpolations: 0,
  },
  {
    name: 'an empty marker as a parenthesized argument',
    lines: ['foo(<<"")', 'def hidden; end', ''],
    endLines: [4],
    interpolations: 0,
  },
  { name: 'a left shift', lines: ['text = 1 << 2'], endLines: [], interpolations: 0 },
];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

function expectMethods(source: string, expected: string[]) {
  function check(result: ExtractionResult) {
    const methods = result.nodes.filter((n) => n.kind === 'method' || n.kind === 'function');
    expect(methods.map((n) => n.name)).toEqual(expected);
    expect(result.errors).toEqual([]);
  }

  vi.stubEnv('CODEGRAPH_KERNEL', '0');
  check(extractFromSource(FILE, source, 'ruby'));
  if (kernelBuilt) {
    vi.stubEnv('CODEGRAPH_KERNEL', undefined);
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
    const native = tryKernelExtract(FILE, source, 'ruby');
    if (!native) throw new Error('Native Ruby extraction did not produce a result');
    check(native);
  }
}

describe.each([
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
])('Ruby heredocs with an empty quoted marker ($name)', ({ eol }) => {
  it.each(cases)('$name', ({ lines, endLines, interpolations }) => {
    const source = ['def real; end', ...lines, 'def later; end', ''].join(eol);
    const parser = getParser('ruby');
    if (!parser) throw new Error('Ruby grammar was not loaded');
    const tree = parseWithinBudget(parser, source);
    if (!tree) throw new Error('Ruby parse timed out');
    try {
      expect.soft(tree.rootNode.hasError).toBe(false);
      expect.soft(tree.rootNode.descendantsOfType('heredoc_end').map((end) => end.startPosition.row + 1))
        .toEqual(endLines);
      expect.soft(tree.rootNode.descendantsOfType('interpolation')).toHaveLength(interpolations);
    } finally {
      tree.delete();
    }
    expectMethods(source, ['real', 'later']);
  });

  // Ruby distinguishes local variables from bare method calls using the
  // surrounding scope. Preserve appends even when the string touches <<.
  it.each(['out <<""', 'out<<""', 'out << ""', "out <<''"])('keeps %s as an append', (append) => {
    const source = [
      'def real; end', 'out = +""', append, 'def middle; end', '', 'def later; end', '',
    ].join(eol);
    expectMethods(source, ['real', 'middle', 'later']);
  });

  it('keeps an append to a parameter inside another call', () => {
    const source = ['def write(out)', '  consume(out <<"")', 'end', 'def later; end', ''].join(eol);
    expectMethods(source, ['write', 'later']);
  });

  it('keeps an oversized Unicode marker opaque across a blank line', () => {
    // The saved state for an oversized marker must remain distinct from an empty word.
    const marker = 'Ω'.repeat(510);
    const source = ['def real; end', `text = <<'${marker}'`, '', 'def hidden; end', marker, ''].join(eol);
    expectMethods(source, ['real']);
  });
});
