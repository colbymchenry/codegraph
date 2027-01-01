import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode, TreeCursor } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { rubyQuotedAppendInRootError } from '../src/extraction/languages/ruby';
import * as parseBudget from '../src/extraction/parse-budget';

const FILE = 'lib/writer.rb';
const testNative = process.env.CODEGRAPH_KERNEL !== '0' && existsSync(process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
));

const CASES = [
  {
    name: 'an append to a local assignment without a marker line',
    body: [
      '  def write',
      '    box = []',
      '    box <<"hi"',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 6], ['tail', 7, 7]],
    calls: [['save', 5, 4, 'write'], ['finish', 7, 12, 'tail']],
  },
  {
    name: 'an append to a parameter without a marker line',
    body: [
      '  def write(box)',
      "    box <<'hi'",
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 5], ['tail', 6, 6]],
    calls: [['save', 4, 4, 'write'], ['finish', 6, 12, 'tail']],
  },
  {
    name: 'an append with a trailing semicolon after a local assignment',
    body: [
      '  def write',
      '    box = []',
      "    box <<'hi';",
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 6], ['tail', 7, 7]],
    calls: [['save', 5, 4, 'write'], ['finish', 7, 12, 'tail']],
  },
  {
    name: 'an append with a trailing semicolon and comment after a local assignment',
    body: [
      '  def write',
      '    box = []',
      '    box <<"hi"; # keep this comment',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 6], ['tail', 7, 7]],
    calls: [['save', 5, 4, 'write'], ['finish', 7, 12, 'tail']],
  },
  {
    name: 'an append to a parameter with a trailing semicolon after a call',
    body: [
      '  def write(box)',
      '    prepare(box)',
      '    box <<"hi";',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 6], ['tail', 7, 7]],
    calls: [['prepare', 3, 4, 'write'], ['save', 5, 4, 'write'], ['finish', 7, 12, 'tail']],
  },
  {
    name: 'a real heredoc with a trailing semicolon and comment after a call',
    body: [
      '  def write',
      '    prepare()',
      "    box <<'DOC'; # keep this comment",
      '    hidden()',
      'DOC',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 8], ['tail', 9, 9]],
    calls: [['prepare', 3, 4, 'write'], ['box', 4, 4, 'write'], ['save', 7, 4, 'write'], ['finish', 9, 12, 'tail']],
  },
  {
    name: 'a receiver heredoc beside a same-name parameter',
    body: [
      '  def write(box)',
      '    self.box <<"DOC"',
      '    hidden()',
      'DOC',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 7], ['tail', 8, 8]],
    calls: [['box', 3, 4, 'write'], ['save', 6, 4, 'write'], ['finish', 8, 12, 'tail']],
  },
  {
    name: 'a bare command heredoc beside a same-name parameter in a different method',
    body: [
      '  def setup(box); prepare(box); end',
      '  def write',
      '    box <<"DOC"',
      '    hidden()',
      'DOC',
      '    save()',
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['setup', 2, 2], ['write', 3, 8], ['tail', 9, 9]],
    calls: [['prepare', 2, 18, 'setup'], ['box', 4, 4, 'write'], ['save', 7, 4, 'write'], ['finish', 9, 12, 'tail']],
  },
];

for (const [name, parameters, suffix] of [
  ['trailing comment', 'box', ' # keep this comment'],
  ['trailing semicolon', 'box', ';'],
  ['keyword parameter', 'box:', ''],
  ['defaulted keyword parameter', 'box: []', ''],
  ['rest parameter', '*box', ''],
  ['keyword rest parameter', '**box', ''],
  ['block parameter', '&box', ''],
  ['destructured parameter', '(other, (box, rest))', ''],
]) {
  CASES.push({
    name: `an append with a ${name}`,
    body: [
      `  def write(${parameters})`,
      `    box <<"hi"${suffix}`,
      '  end',
      '  def tail; finish(); end',
    ],
    methods: [['write', 2, 4], ['tail', 5, 5]],
    calls: [['finish', 5, 12, 'tail']],
  });
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetKernelForTests();
});

describe.each(['class', 'module'])('Ruby quoted append inside a %s', (owner) => {
  describe.each([
    { engine: 'WASM', native: false },
    { engine: 'native', native: true },
  ])('$engine', ({ native }) => {
    describe.each([
      { lineEndings: 'LF', eol: '\n' },
      { lineEndings: 'CRLF', eol: '\r\n' },
    ])('$lineEndings', ({ eol }) => {
      it.skipIf(native && !testNative).each(CASES)('$name', ({ body, methods, calls }) => {
        const source = [`${owner} Writer`, ...body, 'end', ''].join(eol);
        vi.stubEnv('CODEGRAPH_KERNEL', native ? undefined : '0');
        if (native) vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');

        const result = native ? tryKernelExtract(FILE, source, 'ruby') : extractFromSource(FILE, source, 'ruby');
        if (!result) throw new Error('Native Ruby extraction did not return a graph');
        const methodNodes = result.nodes.filter(({ kind }) => kind === 'method' || kind === 'function');
        const names = new Map(methodNodes.map(({ id, qualifiedName }) => [id, qualifiedName]));

        expect.soft(result.errors).toEqual([]);
        expect.soft(result.nodes.filter(({ name }) => name === 'Writer').map(({ kind, qualifiedName }) => [kind, qualifiedName]))
          .toEqual([[owner, 'Writer']]);
        expect.soft(methodNodes.map(({ qualifiedName, startLine, endLine }) => [qualifiedName, startLine, endLine]))
          .toEqual(methods.map(([name, startLine, endLine]) => [`Writer::${name}`, startLine, endLine]));
        expect(result.unresolvedReferences.filter(({ referenceKind }) => referenceKind === 'calls')
          .map(({ referenceName, line, column, fromNodeId }) => [referenceName, line, column, names.get(fromNodeId)]))
          .toEqual(calls.map(([name, line, column, method]) => [name, line, column, `Writer::${method}`]));
      });
    });
  });
});

describe('Ruby quoted append recovery from a root error', () => {
  const extract = (lines: string[]) => {
    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    return extractFromSource(FILE, [...lines, ''].join('\n'), 'ruby');
  };

  it('preserves real heredocs on both sides of the append and UTF-16 call columns', () => {
    const result = extract([
      'module Writer',
      '  def write(box)',
      '    render <<"COMMAND"',
      '    hidden_command("🚀")',
      'COMMAND',
      '    box <<"雪"',
      '    self.box <<"RECEIVER"',
      '    hidden_receiver()',
      'RECEIVER',
      '    label("🚀"); save()',
      '  end',
      '  def tail; finish(); end',
      'end',
    ]);
    expect(result.errors).toEqual([]);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    expect(result.unresolvedReferences.filter(({ referenceKind }) => referenceKind === 'calls')
      .map(({ referenceName, line, column, fromNodeId }) => [referenceName, line, column, names.get(fromNodeId)]))
      .toEqual([
        ['render', 3, 4, 'Writer::write'],
        ['box', 7, 4, 'Writer::write'],
        ['label', 10, 4, 'Writer::write'],
        ['save', 10, 17, 'Writer::write'],
        ['finish', 12, 12, 'Writer::tail'],
      ]);
  });

  it.each([
    {
      name: 'an unterminated command with a binding in another method',
      lines: ['  def setup(box); prepare(box); end', '  def write', '    box <<"ONE"'],
    },
    {
      name: 'an unterminated command with a trailing semicolon, a prior call, and a binding in another method',
      lines: ['  def setup(box); prepare(box); end', '  def write', '    prepare()', '    box <<"ONE"; # comment'],
    },
    {
      name: 'an unterminated command with a binding in the class body',
      lines: ['  box = []', '  def write', '    box <<"ONE"'],
    },
    {
      name: 'an unterminated command whose name appears only in a keyword default',
      lines: ['  def write(other: box())', '    box <<"ONE"'],
    },
    {
      name: 'an unterminated command whose name is a block parameter inside a keyword default',
      lines: ['  def write(other: ->(box) { box })', '    box <<"ONE"'],
    },
    {
      name: 'two local appends that need more than one retry',
      lines: ['  def write(box)', '    box <<"ONE"', '    box <<"TWO"'],
    },
  ])('keeps the original tree for $name', ({ lines }) => {
    const parse = vi.spyOn(parseBudget, 'parseBeforeDeadline');
    const result = extract([
      'class Writer',
      ...lines,
      '    save()',
      '  end',
      '  def tail; finish(); end',
      'end',
    ]);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(result.nodes.some(({ name }) => name === 'write' || name === 'tail')).toBe(false);
    expect(result.unresolvedReferences.some(({ referenceName }) => (
      referenceName === 'save' || referenceName === 'finish'
    ))).toBe(false);
  });

  it('walks the root prefix once and releases the cursor when the deadline expires', () => {
    const earlier = Array.from({ length: 520 }, (_, index) => `  def earlier_${index}; prepare(); end`);
    const source = [
      'class Writer', ...earlier, '  def write(box)', '    box <<"TEXT"', '    save()', '  end', 'end', '',
    ].join('\n');
    const deadline = Date.now() + 5_000;
    const tree = parseBudget.parseBeforeDeadline(getParser('ruby')!, source, deadline);
    if (!tree) throw new Error('Ruby parse timed out');
    try {
      const siblings = vi.spyOn(SyntaxNode.prototype, 'nextNamedSibling', 'get');
      const steps = vi.spyOn(TreeCursor.prototype, 'gotoNextSibling');
      const release = vi.spyOn(TreeCursor.prototype, 'delete');
      const visible = new Map<number, string>();
      const append = rubyQuotedAppendInRootError(tree.rootNode, source, deadline, visible);
      expect(append?.start).toBe(source.indexOf('box <<"TEXT"'));
      expect(visible.size).toBe(earlier.length);
      expect(siblings.mock.calls.length).toBe(0);
      expect(steps.mock.calls.length).toBeGreaterThanOrEqual(earlier.length);
      expect(steps.mock.calls.length).toBeLessThanOrEqual(earlier.length + 8);
      expect(release).toHaveBeenCalledTimes(1);

      steps.mockClear();
      release.mockClear();
      visible.clear();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1).mockReturnValueOnce(0);
      const expired = rubyQuotedAppendInRootError(tree.rootNode, source, 1, visible);
      expect(now).toHaveBeenCalledTimes(2);
      now.mockRestore();
      expect(expired).toBeNull();
      expect(visible.size).toBeGreaterThan(0);
      expect(visible.size).toBeLessThanOrEqual(256);
      expect(steps.mock.calls.length).toBeLessThanOrEqual(260);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      tree.delete();
    }
  });

  it('uses one retry with many preceding methods', () => {
    const parse = vi.spyOn(parseBudget, 'parseBeforeDeadline');
    const earlier = Array.from({ length: 280 }, (_, index) => `  def earlier_${index}; prepare(); end`);
    const result = extract([
      'class Writer',
      ...earlier,
      '  private()',
      '  def write(box)',
      '    box <<"TEXT"',
      '    save()',
      '  end',
      '  def tail; finish(); end',
      'end',
    ]);
    expect(result.errors).toEqual([]);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(parse.mock.calls[1]?.[2]).toBe(parse.mock.calls[0]?.[2]);
    const methods = result.nodes.filter(({ kind }) => kind === 'method' || kind === 'function');
    expect(methods).toHaveLength(earlier.length + 2);
    expect(methods.slice(-2).map(({ qualifiedName, visibility }) => [qualifiedName, visibility]))
      .toEqual([['Writer::write', 'private'], ['Writer::tail', 'private']]);
  });
});
