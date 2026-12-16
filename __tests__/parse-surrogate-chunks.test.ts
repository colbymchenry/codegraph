/**
 * The wasm parser must never be handed half of a character outside the Basic
 * Multilingual Plane.
 *
 * web-tree-sitter copies at most 5,119 UTF-16 units per read. Handed the
 * source as a string, it copied the rest of the file from wherever the lexer
 * asked, so a read could end between the two halves of a surrogate pair: the
 * lexer then decoded two lone surrogates where the file has one character, and
 * a mathematical letter used as a name (U+1D465, a valid identifier character
 * in Python, Go, Java and Rust) became a parse error, its symbol lost.
 * `parseWithinBudget` reads through a callback that never ends a read on a
 * high surrogate whose low half would not fit.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Parser } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages, getParser } from '../src/extraction/grammars';
import { resetKernelForTests } from '../src/extraction/kernel';
import { parseWithinBudget, PARSE_CHUNK_UNITS } from '../src/extraction/parse-budget';
import type { Language } from '../src/types';

/** MATHEMATICAL ITALIC SMALL X: two UTF-16 units, a letter. */
const X = '\u{1D465}';
const HIGH = 0xd835;

interface Shape {
  /** Text before the padding comment. */
  head: string;
  /** A comment line `n` units long, newline included. */
  comment: (n: number) => string;
  /** Declaration of a function (or class) named `name`, starting with its keyword. */
  decl: (name: string) => string;
  /** The keyword text that precedes the name in `decl`. */
  keyword: string;
  /** Node kind the extractor records for `decl`. */
  kind: string;
  file: string;
}

const hash = (n: number) => '#' + 'a'.repeat(n - 2) + '\n';
const slashes = (n: number) => '//' + 'a'.repeat(n - 3) + '\n';

const SHAPES: Partial<Record<Language, Shape>> = {
  python: { head: '', comment: hash, keyword: 'def ', decl: (n) => `def ${n}():\n    pass\n`, kind: 'function', file: 'm.py' },
  go: { head: 'package main\n', comment: slashes, keyword: 'func ', decl: (n) => `func ${n}() {}\n`, kind: 'function', file: 'm.go' },
  java: { head: '', comment: slashes, keyword: 'class ', decl: (n) => `class ${n} {}\n`, kind: 'class', file: 'M.java' },
  rust: { head: '', comment: slashes, keyword: 'fn ', decl: (n) => `fn ${n}() {}\n`, kind: 'function', file: 'm.rs' },
};
const LANGS = Object.keys(SHAPES) as Language[];

/** A file whose one declaration's name starts with X at UTF-16 unit `at`. */
function fileWithNameAt(shape: Shape, at: number, name: string): string {
  const fill = at - shape.head.length - shape.keyword.length;
  const source = shape.head + shape.comment(fill) + shape.decl(name);
  if (source.charCodeAt(at) !== HIGH) throw new Error(`name does not start at ${at}`);
  return source;
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;

describe('a character outside the BMP is never split between two parser reads', () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(LANGS);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // The wasm path is the one under test; the native kernel reads UTF-8 and never split.
    process.env.CODEGRAPH_KERNEL = '0';
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  const parse = (language: Language, source: string) => {
    const tree = parseWithinBudget(getParser(language)!, source, language, 30_000);
    expect(tree).not.toBeNull();
    return tree!;
  };
  const names = (language: Language, source: string, kind: string): string[] => {
    const shape = SHAPES[language]!;
    return extractFromSource(shape.file, source, language)
      .nodes.filter((n) => n.kind === kind)
      .map((n) => n.name);
  };

  // The first read covers units 0..5118: the name's high half is its last unit.
  it.each(LANGS)('%s: a name whose high half is the last unit of the first read', (language) => {
    const shape = SHAPES[language]!;
    const name = `${X}1`;
    const source = fileWithNameAt(shape, PARSE_CHUNK_UNITS - 1, name);
    expect(parse(language, source).rootNode.hasError).toBe(false);
    expect(names(language, source, shape.kind)).toEqual([name]);
  });

  // Where the second read ends depends on where the lexer asked for it, so the name walks across it.
  it.each(LANGS)('%s: a name at each offset around the second read boundary', (language) => {
    const shape = SHAPES[language]!;
    const broken: number[] = [];
    for (let at = 2 * PARSE_CHUNK_UNITS - 6; at <= 2 * PARSE_CHUNK_UNITS + 4; at++) {
      const name = `${X}_${at}`;
      const source = fileWithNameAt(shape, at, name);
      const clean = !parse(language, source).rootNode.hasError;
      const found = names(language, source, shape.kind).includes(name);
      if (!clean || !found) broken.push(at);
    }
    expect(broken).toEqual([]);
  });

  it.each(LANGS)('%s: many such names across many reads', (language) => {
    const shape = SHAPES[language]!;
    // Lines of different lengths, so names fall at many positions relative to the reads,
    // and names that are mostly such characters, so a read is likely to end inside one.
    let source = shape.head;
    const want: string[] = [];
    for (let i = 0; i < 1000; i++) {
      source += shape.comment(3 + ((i * 37) % 29));
      const name = `${X.repeat(1 + (i % 20))}_${i}`;
      want.push(name);
      source += shape.decl(name);
    }
    expect(source.length).toBeGreaterThan(8 * PARSE_CHUNK_UNITS);
    const tree = parse(language, source);
    expect(tree.rootNode.hasError).toBe(false);
    // After the parse, node text is read whole from the source.
    expect(tree.rootNode.text).toBe(source);
    expect(names(language, source, shape.kind).sort()).toEqual(want.sort());
  });
});

describe('parseWithinBudget reads', () => {
  /** A stand-in parser that asks for `indices` and records what each read returned. */
  function readsFor(source: string, indices: number[]): string[] {
    const reads: string[] = [];
    const parser = {
      parse(input: (index: number) => string) {
        for (const i of indices) reads.push(input(i));
        return { rootNode: {} };
      },
      reset() {},
    } as unknown as Parser;
    parseWithinBudget(parser, source, 'python');
    return reads;
  }

  it('are at most what the runtime copies, and never end on a high surrogate inside the source', () => {
    const source = 'a'.repeat(PARSE_CHUNK_UNITS - 1) + X + 'b'.repeat(PARSE_CHUNK_UNITS) + X;
    const [first, second, last, past] = readsFor(source, [0, PARSE_CHUNK_UNITS - 1, source.length - 2, source.length]);
    expect(first.length).toBe(PARSE_CHUNK_UNITS - 1);
    expect(second.length).toBe(PARSE_CHUNK_UNITS);
    expect(second.startsWith(X)).toBe(true);
    expect(last).toBe(X);
    expect(past).toBe('');
    // A lone high surrogate that ends the source is still read.
    const lone = 'a'.repeat(PARSE_CHUNK_UNITS - 1) + '\ud835';
    expect(readsFor(lone, [0])[0]).toBe(lone);
  });

  it('read the rest of the source once the parse is over', () => {
    const source = 'x'.repeat(3 * PARSE_CHUNK_UNITS);
    let read: ((index: number) => string) | null = null;
    const parser = {
      parse(input: (index: number) => string) {
        read = input;
        return {};
      },
      reset() {},
    } as unknown as Parser;
    parseWithinBudget(parser, source, 'python');
    expect(read!(10)).toBe(source.slice(10));
  });
});
