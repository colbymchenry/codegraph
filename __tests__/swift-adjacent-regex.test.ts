import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

// A single literal spanning both fields also gives an error-free tree.
describe.each([
  ['LF', '\n'],
  ['CRLF', '\r\n'],
])('Swift declarations after an extended regex (%s)', (_label, ending) => {
  it.each([
    ['#/v/#', '#/abc/#'],
    ['#/v/#', '#//abc/#'],
    ['#/a//b//#', '##/abc/##'],
    ['#/a\\\\/#', '#/abc/#'],
    // The first /# here is escaped. The apparent declaration is pattern text.
    ['#/a\\/#; let ghost = 18/#', '#/abc/#'],
    ['#/v/#', '"/#"'],
    ['#/v/#', '1 // /#'],
    ['#/a/b/#', '20 / 2'],
  ])('keeps the second field in let read = %s; let visible = %s', (first, second) => {
    const source = [
      'struct Demo {',
      `  let read = ${first}; let visible = ${second}`,
      '  func after() -> Int { 128 / 2 }',
      '}',
      'func tail() {}',
      '',
    ].join(ending);

    const tree = getParser('swift')!.parse(source)!;
    try {
      const expected = second.startsWith('#') ? [first, second] : [first];
      const literals = tree.rootNode.descendantsOfType('regex_literal');
      expect.soft(tree.rootNode.hasError).toBe(false);
      expect.soft(literals.map((n) => [n.startIndex, n.endIndex, n.text])).toEqual(
        expected.map((text) => {
          const start = source.indexOf(text);
          return [start, start + text.length, text];
        }),
      );
    } finally {
      tree.delete();
    }

    const declarations = extractFromSource('Demo.swift', source, 'swift').nodes
      .filter((n) => n.kind !== 'file')
      .map((n) => [n.kind, n.name]);
    expect(declarations).toEqual([
      ['struct', 'Demo'],
      ['field', 'read'],
      ['field', 'visible'],
      ['method', 'after'],
      ['function', 'tail'],
    ]);
  });
});
