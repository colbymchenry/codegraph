import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift statement separators (%s)', (_, eol) => {
  it.each(['', ' ', '   ', '\t', ' /* text */ ', ' /* nested /* one */ two */ '])(
    'keeps both calls without a warning when %j precedes the semicolon',
    (gap) => {
      const source = `print(9)${gap}; print(3)${eol}`;
      const result = extractFromSource('main.swift', source, 'swift');
      expect.soft(result.errors).toEqual([]);
      expect.soft(result.unresolvedReferences
        .filter((ref) => ref.referenceKind === 'calls' && ref.referenceName === 'print')
        .map((ref) => [ref.line, ref.column])).toEqual([[1, 0], [1, source.lastIndexOf('print')]]);
      const tree = getParser('swift')!.parse(source)!;
      try {
        expect.soft(tree.rootNode.hasError).toBe(false);
      } finally {
        tree.delete();
      }
    },
  );

  it('continues to warn about a malformed expression', () => {
    const result = extractFromSource('main.swift', `print(9 / @)${eol}`, 'swift');
    expect(result.errors.some((error) => error.code === 'parse_error')).toBe(true);
  });
});
