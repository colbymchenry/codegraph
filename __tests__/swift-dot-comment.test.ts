import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift comments after a dot (%s)', (_, eol) => {
  it.each([
    '/*note*/',
    '/**/',
    '/* look(up(1,2)) */',
    '/* outer /* inside() */ end */',
    '/* a • 例 🎵 */',
    '/* // line */',
  ])('keeps %s separate from an implicit member', (comment) => {
    const source = [
      'enum Kind { case load(Int) }',
      'func seed() -> Int { 1 }',
      'func read() -> Kind { return .' + comment + 'load(seed()) }',
      'let (k, n): (Kind, Int) = (.' + comment + ' load(seed()), 3)',
      '',
    ].join(eol);
    const tree = getParser('swift')!.parse(source)!;
    try {
      const root = tree.rootNode;
      const comments = root.descendantsOfType('multiline_comment');
      expect(comments.map((node) => [node.startIndex, node.text])).toEqual([
        [source.indexOf(comment), comment],
        [source.lastIndexOf(comment), comment],
      ]);
      expect(root.hasError, root.toString()).toBe(false);
      expect(root.descendantsOfType('custom_operator')).toHaveLength(0);
      expect(root.descendantsOfType('call_expression').map((node) => node.text)).toEqual([
        '.' + comment + 'load(seed())', 'seed()',
        '.' + comment + ' load(seed())', 'seed()',
      ]);
    } finally {
      tree.delete();
    }
  });

  it.each([
    ['', '', ''],
    [' ', ' /* ghost() */ ', 'multiline_comment'],
    [eol + '  ', '/* ghost() */', 'multiline_comment'],
    [eol + '  ', '// ghost()' + eol + '    ', 'comment'],
  ])('keeps the member call in Kind%j.%j', (before, after, type) => {
    const call = `Kind${before}.${after}load(seed())`;
    const source = `func read() -> Kind { return ${call} }${eol}`;
    const tree = getParser('swift')!.parse(source)!;
    try {
      const root = tree.rootNode;
      expect(root.hasError, root.toString()).toBe(false);
      const dot = source.indexOf('.');
      expect(root.descendantsOfType('.').map((node) => [node.startIndex, node.endIndex]))
        .toEqual([[dot, dot + 1]]);
      if (type) {
        expect(root.descendantsOfType(type).map((node) => [node.startIndex, node.text.trimEnd()]))
          .toEqual([[source.indexOf('/'), after.trim()]]);
      }
      expect(root.descendantsOfType('call_expression').map((node) => node.text))
        .toEqual([call, 'seed()']);
    } finally {
      tree.delete();
    }

    const calls = extractFromSource('Demo.swift', source, 'swift').unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => ref.referenceName);
    expect(calls).toContain('seed');
    expect(calls).not.toContain('ghost');
  });

  describe.each(['.⊕', '.⊕/'])('Unicode operator %s', (op) => {
    it.each([
      ['on one line', ' ', ' '],
      ['at the start of a line', eol + '    ', ' '],
      ['after a line comment', eol + '// x' + eol + '  ', ' '],
      ['after a trailing comment', ' // note' + eol + '    ', ' '],
      ['at the end of a line', ' ', eol + '    '],
      ['before a comment', ' ', ' /* ghost() */ '],
    ])('keeps the full operator %s', (_label, before, after) => {
      const source = [
        `infix operator ${op}`,
        `func ${op}(l: Int, r: Int) -> Int { l + r }`,
        'func food() -> Int { 42 }',
        `let n = food()${before}${op}${after}food()`,
        'func tail() -> Int { food() }',
        '',
      ].join(eol);
      const tree = getParser('swift')!.parse(source)!;
      try {
        const root = tree.rootNode;
        expect(root.hasError, root.toString()).toBe(false);
        const operators = root.descendantsOfType('custom_operator');
        expect(operators.map((node) => node.text)).toEqual([op, op, op]);
        expect(operators[2]!.startIndex).toBe(source.lastIndexOf(op));
        expect(root.descendantsOfType('call_expression').map((node) => node.text))
          .toEqual(['food()', 'food()', 'food()']);
      } finally {
        tree.delete();
      }
    });
  });

  it.each(['./', './+', '.+.'])('retains %s as a custom operator', (op) => {
    const source = ['infix operator ' + op, 'let total = a ' + op + ' b', ''].join(eol);
    const tree = getParser('swift')!.parse(source)!;
    try {
      const root = tree.rootNode;
      expect(root.hasError, root.toString()).toBe(false);
      expect(root.descendantsOfType('custom_operator').map((node) => node.text)).toEqual([op, op]);
    } finally {
      tree.delete();
    }
  });
});
