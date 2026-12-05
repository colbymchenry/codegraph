/**
 * F#'s scanner asks for the column of nearly every token, which over one
 * whole-file string is quadratic, so every parse of F# — indexing, the viewer's
 * highlighting, the branch guards — hands the parser the source in chunks.
 */
import { describe, it, expect } from 'vitest';
import type { Parser } from 'web-tree-sitter';
import { parseChunkUnits, parseWithinBudget, PARSE_CHUNK_UNITS } from '../src/extraction/parse-budget';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

describe('parseWithinBudget chunks', () => {
  it('serves F# in chunks that put the whole source back together, never splitting a surrogate pair', () => {
    const source = `${'x'.repeat(127)}😀${'let a = 1\n'.repeat(40)}`;
    let text = '';
    const parser = {
      parse(input: (index: number) => string) {
        for (let at = 0; at < source.length; at += input(at).length) {
          const chunk = input(at);
          expect(chunk.length).toBeGreaterThan(0);
          expect(chunk.length).toBeLessThanOrEqual(128);
          expect(chunk.charCodeAt(chunk.length - 1) & 0xfc00).not.toBe(0xd800);
          text += chunk;
        }
        return { rootNode: {} };
      },
      reset() {},
    } as unknown as Parser;
    parseWithinBudget(parser, source, 'fsharp');
    expect(text).toBe(source);
  });

  it('reads every other grammar in the largest chunks the runtime copies', () => {
    expect(parseChunkUnits('fsharp')).toBe(128);
    expect(parseChunkUnits('typescript')).toBe(PARSE_CHUNK_UNITS);
  });

  it('parses F# within a request\'s budget to the same tree as the whole string', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['fsharp']);
    const parser = getParser('fsharp')!;
    const source = 'module M\n\nlet f x =\n    x + 1\n\ntype T() =\n    member this.G() = f 1\n';
    const chunked = parseWithinBudget(parser, source, 'fsharp')!;
    const whole = parser.parse(source)!;
    expect(chunked.rootNode.toString()).toBe(whole.rootNode.toString());
    expect(chunked.rootNode.hasError).toBe(false);
  });
});
