import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { joinSwiftCommentRuns } from '../src/extraction/languages/swift';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

function wasm(file: string, source: string) {
  return new TreeSitterExtractor(file, source, 'swift').extract();
}

function checkCalls(result: ReturnType<typeof wasm>, ownerName: string, expected: [string, number, number][]) {
  expect(result.errors).toEqual([]);
  const owner = result.nodes.find((node) => node.kind === 'function' && node.name === ownerName);
  expect(owner).toBeDefined();
  const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
    .sort((a, b) => a.line - b.line || a.column - b.column);
  expect(calls.map((ref) => [ref.referenceName, ref.line, ref.column, ref.fromNodeId]))
    .toEqual(expected.map((call) => [...call, owner!.id]));
}

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift comment context (%s)', (_, eol) => {
  it.each([
    ['documentation', '/** Docs */\n', 'a()', '/* note */', 'z()'],
    ['multiline string', 'let t = """\nHi\n"""\n', 'a()', '/* note */', 'z()'],
    ['path', '', 'a()', '/* a/b */', 'z()'],
    ['arithmetic', '', 'a() + b()', '/* note */', 'z()'],
    ['following arithmetic', '', 'a()', '/* 🎵 / ghost() */', 'z() * c()'],
  ])('preserves calls and the next Wasm parse with %s', (_, prefix, before, comment, after) => {
    const source = (prefix + 'func check() {\n  ' + before + '\n' + (comment + '\n').repeat(4096) +
      '  ' + after + '\n}\n').replaceAll('\n', eol);
    const first = prefix.split('\n').length + 1;
    const last = first + 4097;
    const expected: [string, number, number][] = [['a', first, 2]];
    if (before.includes('b()')) expected.push(['b', first, 8]);
    expected.push(['z', last, 2]);
    if (after.includes('c()')) expected.push(['c', last, 8]);

    // Exercise Wasm directly even when the kernel accepts this file.
    expect.soft(() => checkCalls(wasm('Example.swift', source), 'check', expected)).not.toThrow();
    checkCalls(wasm('Later.swift', 'func later() { next() }'), 'later', [['next', 1, 15]]);
    checkCalls(extractFromSource('Example.swift', source, 'swift'), 'check', expected);
  });

  it('joins only the real run and retains the same offsets and line endings', () => {
    const run = ('  /* a/b 🎵 */\n').repeat(512);
    const prefix = ('let t = """\na()\n' + run + 'z()\n"""\n/** Docs */\nfunc check() {\n  a() + b()\n')
      .replaceAll('\n', eol);
    const suffix = '  z()\n}\n'.replaceAll('\n', eol);
    const source = prefix + run.replaceAll('\n', eol) + suffix;
    const joined = joinSwiftCommentRuns(source);
    expect(joined === source).toBe(false);
    expect(joined.startsWith(prefix)).toBe(true);
    expect(joined.indexOf(suffix)).toBe(source.indexOf(suffix));
    expect(joined.match(/\r?\n/g)).toEqual(source.match(/\r?\n/g));
  });

  it('keeps ambiguous delimiters, nested comments, raw literals and member continuations intact', () => {
    const run = 'a() + b()\n' + '/* a/b */\n'.repeat(512) + 'z()\n';
    for (const source of [
      'let t = #"""\n' + run + '"""#\n',
      'let t = """\n\\"""\n' + run + '"""\n',
      'let t = """\n' + run,
      'let rx = #/\n' + run + '/#\n',
      '/** outer\n' + run + '*/\n',
      '/* outer /* inner */\n' + run + '*/\n',
      'a()\n' + '/* x/*/\n'.repeat(512) + 'z()\n',
      'a() + b()\n' + '/* a/b */\n'.repeat(512) + '.next()\n',
    ]) {
      const original = source.replaceAll('\n', eol);
      expect(joinSwiftCommentRuns(original) === original).toBe(true);
    }
  });
});
