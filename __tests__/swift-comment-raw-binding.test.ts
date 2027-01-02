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

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift comment neighbors (%s)', (_, eol) => {
  const run = (' \t/* prior */  ' + eol).repeat(4221);
  const doc = '/** Order flow **/' + eol;
  const raw = ['let raw = #"""', 'raw', '"""#', ''].join(eol);

  it.each([
    ['raw binding', raw, '', ''],
    ['leading documentation', '', doc, ''],
    ['trailing documentation', '', '', doc],
  ])('preserves calls and the next file with %s', (_, binding, before, after) => {
    const prefix = binding + 'func check() {' + eol + ' bid()' + eol + before;
    const suffix = after + ' ask()' + eol + '}' + eol;
    const source = prefix + run + suffix;
    const first = binding ? 5 : 2;
    const last = first + 4222 + (before || after ? 1 : 0);
    const expected: [string, number, number][] = [['bid', first, 1], ['ask', last, 1]];
    expect.soft(() => checkCalls(wasm('Test.swift', source), 'check', expected)).not.toThrow();
    checkCalls(wasm('Subsequent.swift', 'func fresh() {\n  record() + log()\n}\n'), 'fresh',
      [['record', 2, 2], ['log', 2, 13]]);
    checkCalls(extractFromSource('Test.swift', source, 'swift'), 'check', expected);
  });

  const lookalike = 'left()\n' + '/* ghost() */\n'.repeat(512) + 'right()\n';

  it('keeps comment lookalikes inside raw strings and adjacent documentation verbatim', () => {
    const prefix = ('  var x = ##"""\n' + lookalike + '"""##\nbid()\n/*! License */\n').replaceAll('\n', eol) + doc;
    const suffix = doc + 'ask()' + eol + raw;
    const joined = joinSwiftCommentRuns(prefix + run + suffix);
    const masked = run.replaceAll('*/  ' + eol + ' \t/*', '    ' + eol + ' \t  ');
    expect(joined === prefix + masked + suffix).toBe(true);
  });

  it('leaves ambiguous literals and non-call boundaries untouched', () => {
    for (const source of [
      'let s = #"""\n\\#"""\n' + lookalike + '"""#\n' + lookalike,
      'let s = ##"""\n\\##(value())\n' + lookalike + '"""##\n' + lookalike,
      'let s = ##"""\n"""#\n' + lookalike + '"""##\n',
      'let s = #"""\n"""##\n' + lookalike,
      lookalike + 'let s = #"""\n' + lookalike,
      'import\n/** Doc */\n' + '/* item */\n'.repeat(512) + 'Kit\n',
      'bid(1)\n/** Doc */\n' + '/* item */\n'.repeat(512) + 'ask()\n',
      'start()\n' + '/* item */\n'.repeat(512) + '/** Doc */\n.end()\n',
    ]) {
      const original = source.replaceAll('\n', eol);
      expect(joinSwiftCommentRuns(original) === original).toBe(true);
    }
  });
});
