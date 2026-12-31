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
    name: 'an inner heredoc opened in an outer body interpolation',
    lines: [
      '  doc = <<OUTER',
      'before #{render(<<\'INNER\')} after',
      'OUTER',
      'def hidden_inner; ignored(); end',
      'INNER',
      'def hidden_outer; ignored(); end',
      'OUTER',
    ],
    // The first OUTER is literal text in INNER.
    terminators: [
      { word: 'INNER', row: 6 },
      { word: 'OUTER', row: 8 },
    ],
    trailingContent: ' after',
  },
  {
    name: 'two inner heredocs queued in one interpolation with an outer sibling',
    lines: [
      '  doc = [<<OUTER, <<SIBLING]',
      'before #{render(<<\'FIRST\', <<\'SECOND\')} after',
      'SECOND',
      'FIRST',
      'def hidden_second; ignored(); end',
      'SECOND',
      'def hidden_outer; ignored(); end',
      'OUTER',
      'def hidden_sibling; ignored(); end',
      'SIBLING',
    ],
    terminators: [
      { word: 'FIRST', row: 5 },
      { word: 'SECOND', row: 7 },
      { word: 'OUTER', row: 9 },
      { word: 'SIBLING', row: 11 },
    ],
    trailingContent: ' after',
  },
  {
    name: 'a nested opener followed by a line continuation',
    lines: [
      '  doc = <<OUTER',
      '#{render(<<INNER)} trailing\\',
      'first inner line',
      'INNER',
      'continued outer',
      'OUTER',
    ],
    terminators: [
      { word: 'INNER', row: 5 },
      { word: 'OUTER', row: 7 },
    ],
    bodyStartRows: [2, 3],
  },
  {
    name: 'a nested opener inside a multiline string in an interpolation',
    lines: [
      '  doc = <<OUTER',
      '#{render("a regular string #{decorate(<<INNER)}',
      'first inner line',
      'INNER',
      'more string")} trailing',
      'OUTER',
    ],
    terminators: [
      { word: 'INNER', row: 5 },
      { word: 'OUTER', row: 7 },
    ],
    bodyStartRows: [2, 3],
  },
  {
    name: 'a continued outer literal with a decoy terminator and opener',
    lines: [
      '  doc = <<A',
      '#{render(<<B)}\\',
      'text',
      'B',
      'A',
      'bogus = <<NEVER',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 8 },
    ],
    calls: ['render', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a continued outer literal with a decoy terminator and call',
    lines: [
      '  doc = <<A',
      '#{render(<<B)}\\',
      'text',
      'B',
      'A',
      'phantom()',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 8 },
    ],
    calls: ['render', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a continued interpolation after an operator',
    continuedExpressionRow: 5,
    lines: [
      '  doc = <<A',
      '#{render(<<B) + \\',
      'phantom()',
      'B',
      'real()}',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 7 },
    ],
    calls: ['render', 'real', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a continued interpolation after a comma',
    continuedExpressionRow: 5,
    lines: [
      '  doc = <<A',
      '#{render(<<B, \\',
      'phantom()',
      'B',
      'real())}',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 7 },
    ],
    calls: ['render', 'real', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a bare carriage return within an interpolation',
    lines: [
      '  doc = <<A',
      '#{render(<<B,\rreal())}',
      'phantom()',
      'B',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 6 },
    ],
    calls: ['render', 'real', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'an escaped backslash at the end of the opener line',
    lines: [
      '  doc = <<A',
      '#{render(<<B)}\\\\',
      'text',
      'B',
      'A',
      'real()',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 6 },
    ],
    calls: ['render', 'real', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a binary shift after a continued interpolation',
    continuedExpressionRow: 5,
    lines: [
      '  doc = <<A',
      '#{render(<<B) \\',
      'ghost()',
      'B',
      '  <<see_shift()}',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 7 },
    ],
    calls: ['render', 'see_shift', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a rescue modifier after a continued interpolation',
    continuedExpressionRow: 5,
    lines: [
      '  doc = <<A',
      '#{render(<<B) \\',
      'ghost()',
      'B',
      '  rescue recover()}',
      'ghost()',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 8 },
    ],
    calls: ['render', 'recover', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a rescue modifier after two children with a pending outer sibling',
    continuedExpressionRow: 7,
    lines: [
      '  doc = [<<A, <<D]',
      '#{render(<<B, <<C) \\',
      'A',
      'B',
      'D',
      'C',
      '  rescue recover()} #{visible()}',
      'ghost()',
      'A',
      'ghost()',
      'D',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'C', row: 7 },
      { word: 'A', row: 10 },
      { word: 'D', row: 12 },
    ],
    calls: ['render', 'recover', 'visible', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'a shift in an interpolation without a continued newline',
    lines: [
      '  doc = <<A',
      '#{render(<<B) <<see_shift()}',
      'ghost()',
      'B',
      'A',
    ],
    terminators: [
      { word: 'B', row: 5 },
      { word: 'A', row: 6 },
    ],
    calls: ['render', 'see_shift', 'consume', 'prepare', 'finish'],
  },
  {
    name: 'two top-level heredocs opened on one line',
    lines: [
      '  doc = [<<FIRST, <<\'SECOND\']',
      'before #{render("nested #{decorate()}")} after',
      'SECOND',
      'FIRST',
      'def hidden_second; ignored(); end',
      'SECOND',
    ],
    terminators: [
      { word: 'FIRST', row: 5 },
      { word: 'SECOND', row: 7 },
    ],
  },
  {
    name: 'a heredoc opened in an ordinary string interpolation',
    lines: [
      '  doc = "before #{render(<<TEXT)} after"',
      'body #{decorate()}',
      'TEXT',
    ],
    terminators: [{ word: 'TEXT', row: 4 }],
  },
];

const HEAD = ['class Report', '  def build'];
const TAIL = [
  '    consume(doc)',
  '  end',
  '  def after_heredoc',
  '    prepare()',
  '    finish()',
  '  end',
  'end',
  '',
];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

function parse(source: string) {
  const parser = getParser('ruby');
  if (!parser) throw new Error('Ruby grammar was not loaded');
  const tree = parseWithinBudget(parser, source);
  if (!tree) throw new Error('Ruby parse timed out');
  return tree;
}

/** Use the same node, position, field and flag format as the kernel's debugTree. */
function wasmDump(source: string): string {
  const tree = parse(source);
  const cursor = tree.walk();
  const lines = [tree.rootNode.hasError ? 'E' : 'C'];
  function appendNode(depth: number): void {
    const node = cursor.currentNode;
    const start = cursor.startPosition;
    const end = cursor.endPosition;
    lines.push(
      `${depth} ${cursor.currentFieldId || 0} ${cursor.nodeTypeId} ${start.row}:${start.column}-${end.row}:${end.column} ` +
        `${cursor.nodeIsNamed ? 'n' : '-'}${cursor.nodeIsMissing ? 'm' : '-'}${node.isError ? 'e' : '-'}${node.hasError ? 'h' : '-'}${node.isExtra ? 'x' : '-'}`
    );
    if (cursor.gotoFirstChild()) {
      do {
        appendNode(depth + 1);
      } while (cursor.gotoNextSibling());
      cursor.gotoParent();
    }
  }
  try {
    appendNode(0);
    return lines.join('\n') + '\n';
  } finally {
    cursor.delete();
    tree.delete();
  }
}

function graphRows(result: ExtractionResult) {
  return {
    nodes: result.nodes.map(({ updatedAt: _updatedAt, ...node }) => node),
    edges: result.edges,
    references: result.unresolvedReferences,
    errors: result.errors,
  };
}

describe.each([
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
])('Ruby heredocs ($name)', ({ eol }) => {
  it.each(CASES)('$name', ({ lines, terminators, trailingContent, bodyStartRows, continuedExpressionRow, calls: expectedCalls }) => {
    const source = [...HEAD, ...lines, ...TAIL].join(eol);
    const tree = parse(source);

    try {
      expect.soft(tree.rootNode.hasError).toBe(false);
      expect.soft(
        tree.rootNode.descendantsOfType('heredoc_end').map((end) => ({
          word: end.text,
          row: end.startPosition.row,
        }))
      ).toEqual(terminators.map(({ word, row }) => ({
        word: row === continuedExpressionRow ? word + eol : word,
        row,
      })));
      if (trailingContent) {
        expect.soft(
          tree.rootNode.descendantsOfType('heredoc_content').map((content) => content.text)
        ).toContain(trailingContent);
      }
      if (bodyStartRows) {
        expect.soft(
          tree.rootNode.descendantsOfType('heredoc_body').map((body) => body.startPosition.row)
        ).toEqual(bodyStartRows);
      }
    } finally {
      tree.delete();
    }

    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const result = extractFromSource(FILE, source, 'ruby');
    expect(result.errors).toEqual([]);
    const methods = result.nodes.filter((node) => node.kind === 'method');
    expect.soft(methods.map((node) => node.name)).toEqual(['build', 'after_heredoc']);
    if (expectedCalls) {
      expect.soft(
        result.unresolvedReferences
          .filter((ref) => ref.referenceKind === 'calls')
          .map((ref) => ref.referenceName)
      ).toEqual(expectedCalls);
    }
    const after = methods.find((node) => node.name === 'after_heredoc');
    const calls = result.unresolvedReferences.filter(
      (ref) => ref.referenceKind === 'calls' && ref.fromNodeId === after?.id
    );
    expect(calls.map((ref) => ref.referenceName)).toEqual(['prepare', 'finish']);
  });

  describe.skipIf(!kernelBuilt)('native parity', () => {
    it.each(CASES)('$name', ({ lines }) => {
      const source = [...HEAD, ...lines, ...TAIL].join(eol);
      const kernel = getKernel();
      if (!kernel?.debugTree) throw new Error('Native Ruby tree inspection unavailable');
      const referenceTree = wasmDump(source);
      expect(kernel.debugTree('ruby', source, 'utf8')).toBe(referenceTree);
      expect(kernel.debugTree('ruby', source, 'utf16')).toBe(referenceTree);

      vi.stubEnv('CODEGRAPH_KERNEL', undefined);
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
      const native = tryKernelExtract(FILE, source, 'ruby');
      if (!native) throw new Error('Native Ruby extraction did not produce a result');
      vi.stubEnv('CODEGRAPH_KERNEL', '0');
      expect(graphRows(native)).toEqual(graphRows(extractFromSource(FILE, source, 'ruby')));
    });
  });
});
