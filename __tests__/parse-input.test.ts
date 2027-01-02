/**
 * F#'s scanner asks for the column of nearly every token, which over one
 * whole-file string is quadratic, so every parse of F# — indexing, the viewer's
 * highlighting, the branch guards — hands the parser the source in chunks.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Parser } from 'web-tree-sitter';
import { COLUMN_ASKING_CHUNK_UNITS, parseWithinBudget, PARSE_CHUNK_UNITS } from '../src/extraction/parse-budget';
import type { Language } from '../src/types';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

describe('parseWithinBudget chunks', () => {
  it('serves F# in chunks that put the whole source back together, never splitting a surrogate pair', () => {
    const source = `${'x'.repeat(127)}😀${'let a = 1\n'.repeat(40)}`;
    let text = '';
    const parser = {
      language: { name: 'fsharp' },
      parse(input: (index: number) => string) {
        for (let at = 0; at < source.length; at += input(at).length) {
          const chunk = input(at);
          expect(chunk.length).toBeGreaterThan(0);
          expect(chunk.length).toBeLessThanOrEqual(COLUMN_ASKING_CHUNK_UNITS);
          expect(chunk.charCodeAt(chunk.length - 1) & 0xfc00).not.toBe(0xd800);
          text += chunk;
        }
        return { rootNode: {} };
      },
      reset() {},
    } as unknown as Parser;
    parseWithinBudget(parser, source);
    expect(text).toBe(source);
  });

  it('reads F# in the small chunks, and every other grammar in the largest the runtime copies', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['fsharp', 'typescript']);
    const longestRead = (language: Language): number => {
      const parser = getParser(language)!;
      const parse = parser.parse.bind(parser);
      let longest = 0;
      const spy = vi.spyOn(parser, 'parse').mockImplementation(((input: (index: number) => string, ...rest: []) =>
        parse((index) => {
          const read = input(index);
          longest = Math.max(longest, read.length);
          return read;
        }, ...rest)) as typeof parser.parse);
      parseWithinBudget(parser, '// a comment\n'.repeat(2 * PARSE_CHUNK_UNITS / 13));
      spy.mockRestore();
      return longest;
    };
    expect(longestRead('fsharp')).toBe(COLUMN_ASKING_CHUNK_UNITS);
    expect(longestRead('typescript')).toBe(PARSE_CHUNK_UNITS);
  });

  it('parses F# within a request\'s budget to the same tree as the whole string', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['fsharp']);
    const parser = getParser('fsharp')!;
    const source = 'module M\n\nlet f x =\n    x + 1\n\ntype T() =\n    member this.G() = f 1\n';
    const chunked = parseWithinBudget(parser, source)!;
    const whole = parser.parse(source)!;
    expect(chunked.rootNode.toString()).toBe(whole.rootNode.toString());
    expect(chunked.rootNode.hasError).toBe(false);
  });
});
