/**
 * The native kernel and the wasm extractor agree on files of some thousand
 * declarations, and both read one in the time its size asks for.
 *
 * Both did work for each declaration that went through its siblings: finding
 * where a declaration stands among its parent's children before looking for
 * the decorators above it, walking back over every sibling for a Ruby method's
 * visibility, reading every child of a C++ parent for an access specifier,
 * searching the whole file for a later `export` of each JS constant, and
 * counting a line's characters for each column. Each is now read once, or
 * from where the last answer left off, in both extractors.
 *
 * These pin that the two still produce the same nodes, edges and references
 * on the shapes those paths decide: decorators and annotations in the eight
 * languages that have them, visibility by section in Ruby and C++, exports
 * written after the declaration, and columns on a long line that holds
 * characters wider in bytes than in UTF-16 units. The parity suites beside
 * this one pin the same on hand-written fixtures; these are the sizes where a
 * slip in what is remembered from one declaration to the next would show.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests, getKernel } from '../src/extraction/kernel';
import { cExtractor, cppExtractor } from '../src/extraction/languages/c-cpp';
import type { ExtractionResult, Language } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What either extractor may take over one of these files. Each takes well under a second. */
const ALLOWED_MS = 30_000;

function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes
      .map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort()))
      .sort(),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())).sort(),
    refs: result.unresolvedReferences
      .map((r) => JSON.stringify(r, Object.keys(r).sort()))
      .sort(),
  };
}

/** `unit(i)` for each of `count`, between a head and a tail. */
const repeat = (count: number, unit: (i: number) => string, head = '', tail = ''): string =>
  head + Array.from({ length: count }, (_, i) => unit(i)).join('') + tail;

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

const LANGUAGES: Language[] = ['python', 'typescript', 'javascript', 'java', 'kotlin', 'swift', 'scala', 'dart', 'ruby', 'cpp'];

describe.skipIf(!kernelBuilt)('kernel and wasm extraction agree on files of some thousand declarations', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(LANGUAGES);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** Both extractors' results for `source`, having checked they are the same and neither took long. */
  function assertParity(filePath: string, source: string, language: Language, minNodes: number): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    let started = Date.now();
    const viaKernel = tryKernelExtract(filePath, source, language);
    expect(Date.now() - started, `${filePath}: kernel time`).toBeLessThan(ALLOWED_MS);
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    started = Date.now();
    const viaWasm = extractFromSource(filePath, source, language);
    expect(Date.now() - started, `${filePath}: wasm time`).toBeLessThan(ALLOWED_MS);
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes.length, `${filePath}: node count`).toBe(w.nodes.length);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaWasm;
  }

  /** How many `decorates` references each decorated name got. */
  const decorations = (result: ExtractionResult): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const ref of result.unresolvedReferences) {
      if (ref.referenceKind === 'decorates') counts.set(ref.referenceName, (counts.get(ref.referenceName) ?? 0) + 1);
    }
    return counts;
  };

  const N = 3000;

  it('Python: a decorator, or two, on the function or the method under them', () => {
    const source = repeat(N, (i) => (i % 3 === 0
      ? `@cached\n@traced(level=${i})\ndef thing${i}(name):\n    return name\n\n`
      : i % 3 === 1 ? `@cached\ndef thing${i}(name):\n    return name\n\n` : `def thing${i}(name):\n    return name\n\n`),
    'def cached(f):\n    return f\n\ndef traced(level):\n    return cached\n\n',
    `class Big:\n${repeat(N, (i) => `    @staticmethod\n    def method${i}(name):\n        return name\n\n`)}`);
    const result = assertParity('big.py', source, 'python', N * 2);
    const counts = decorations(result);
    expect(counts.get('cached')).toBe(N / 3 * 2);
    // A decorator written as a call is recorded as the call it is.
    expect(counts.get('traced')).toBeUndefined();
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls' && r.referenceName === 'traced')).toHaveLength(N / 3);
    expect(counts.get('staticmethod')).toBe(N);
  });

  it('TypeScript: decorators on a class and its methods', () => {
    const source = repeat(N, (i) => (i % 2 === 0
      ? `  @cached()\n  @traced\n  thing${i}(name: string): string {\n    return name;\n  }\n\n`
      : `  thing${i}(name: string): string {\n    return name;\n  }\n\n`),
    'declare function cached(): any;\ndeclare const traced: any;\ndeclare const component: any;\n\n@component\nexport class Big {\n', '}\n');
    const counts = decorations(assertParity('big.ts', source, 'typescript', N));
    expect(counts.get('cached')).toBe(N / 2);
    expect(counts.get('traced')).toBe(N / 2);
    expect(counts.get('component')).toBe(1);
  });

  it('Java: annotations on methods', () => {
    const source = repeat(N, (i) => (i % 2 === 0
      ? `  @Deprecated\n  @Tagged("t${i}")\n  String thing${i}(String name) {\n    return name;\n  }\n\n`
      : `  String thing${i}(String name) {\n    return name;\n  }\n\n`),
    'public class Big {\n', '}\n');
    const counts = decorations(assertParity('Big.java', source, 'java', N));
    expect(counts.get('Deprecated')).toBe(N / 2);
    expect(counts.get('Tagged')).toBe(N / 2);
  });

  it('Kotlin, Swift, Scala and Dart: annotations on top-level functions', () => {
    const cases: Array<[string, Language, (i: number) => string, string, string]> = [
      ['big.kt', 'kotlin', (i) => `${i % 2 ? '' : '@Tagged\n'}fun thing${i}(name: String): String {\n    return name\n}\n\n`, '', ''],
      ['big.swift', 'swift', (i) => `${i % 2 ? '' : '@discardableResult\n'}func thing${i}(name: String) -> String {\n    return name\n}\n\n`, '', ''],
      ['big.scala', 'scala', (i) => `${i % 2 ? '' : '  @deprecated\n'}  def thing${i}(name: String): String = {\n    name\n  }\n\n`, 'object Big {\n', '}\n'],
      // Dart lets a comment stand between an annotation and what it annotates.
      ['big.dart', 'dart', (i) => `${i % 2 ? '' : `@deprecated\n${i % 4 ? '' : '// kept for callers\n'}`}String thing${i}(String name) {\n  return name;\n}\n\n`, '', ''],
    ];
    for (const [file, language, unit, head, tail] of cases) {
      const counts = decorations(assertParity(file, repeat(N, unit, head, tail), language, N));
      expect([...counts.values()].reduce((a, b) => a + b, 0), file).toBe(N / 2);
    }
  });

  it('Ruby: methods under visibility calls, in classes one after another and one inside another', () => {
    // A visibility is read from a call with arguments (`private :name`); the
    // bare word alone is not one to either extractor, and never was.
    const section = (from: number, count: number, indent = '  ') => repeat(count, (i) => `${indent}def thing${from + i}(name)\n${indent}  name\n${indent}end\n\n`);
    const cls = (name: string, from: number) =>
      `class ${name}\n${section(from, 400)}  private :thing${from}\n\n${section(from + 400, 400)}  protected :thing${from}\n\n${section(from + 800, 200)}  public :thing${from}\n\n${section(from + 1000, 200)}` +
      `  class Inner\n${section(from + 1200, 100, '    ')}    private :thing${from + 1200}\n\n${section(from + 1300, 100, '    ')}  end\n\n${section(from + 1400, 100)}  private\n\n${section(from + 1500, 100)}end\n\n`;
    const source = `${repeat(200, (i) => `def top${i}(name)\n  name\nend\n\n`)}private :top0\n\n${repeat(200, (i) => `def hidden${i}(name)\n  name\nend\n\n`)}${cls('First', 0)}${cls('Second', 2000)}`;
    const result = assertParity('big.rb', source, 'ruby', 3000);
    const visibility = (name: string) => result.nodes.find((n) => n.name === name)?.visibility;
    expect(['top0', 'top199', 'hidden0', 'hidden199'].map(visibility)).toEqual(['public', 'public', 'private', 'private']);
    expect(['thing0', 'thing399', 'thing400', 'thing799', 'thing800', 'thing999', 'thing1000', 'thing1199'].map(visibility))
      .toEqual(['public', 'public', 'private', 'private', 'protected', 'protected', 'public', 'public']);
    // The inner class has its own calls, and the outer one goes on as it was after it; a bare `private` changes nothing.
    expect(['thing1200', 'thing1299', 'thing1300', 'thing1399', 'thing1400', 'thing1499', 'thing1500', 'thing1599'].map(visibility))
      .toEqual(['public', 'public', 'private', 'private', 'public', 'public', 'public', 'public']);
    expect(['thing2000', 'thing2400', 'thing2800', 'thing3000'].map(visibility)).toEqual(['public', 'private', 'protected', 'public']);
  });

  it('C++: free functions, and classes with and without access specifiers', () => {
    const source = repeat(N, (i) => `int thing${i}(int name) {\n  return name + ${i};\n}\n\n`,
      'class Marked {\n  int unmarked() { return 1; }\nprivate:\n  int hidden() { return 2; }\npublic:\n  int open() { return 3; }\n};\n\nclass Plain {\n  int bare() { return 4; }\n};\n\nstruct Opened {\npublic:\n  int shown() { return 5; }\n};\n\n',
      `class Wide {\npublic:\n${repeat(N, (i) => `  int method${i}(int name) {\n    return name + ${i};\n  }\n\n`)}};\n`);
    const result = assertParity('big.cpp', source, 'cpp', N * 2);
    const visibility = (name: string) => result.nodes.find((n) => n.name === name)?.visibility;
    // The first specifier among a parent's children decides for all of them.
    expect(['unmarked', 'hidden', 'open', 'bare', 'shown', 'thing0', `thing${N - 1}`, 'method0', `method${N - 1}`].map(visibility))
      .toEqual(['private', 'private', 'private', undefined, 'public', undefined, undefined, 'public', 'public']);
  });

  it('C++: the pre-parse rewrite of runs of macro calls, the same text from both, each in the time its size asks for', () => {
    // A `)` before a macro starts a run of the macros after it, and a declarator's name one of
    // its own. Both rewrites read each run to its end again from every macro in it, which on
    // these took minutes. A macro inside one's arguments (`GUARD_`) still starts a run of its
    // own, and a run that ends where a declarator may end (`RUNMAC`) is blanked whole.
    const MB = 1024 * 1024;
    const part = (unit: (i: number) => string, head: string, tail: string): string => {
      const parts = [head];
      for (let i = 0, n = head.length; n < 0.35 * MB; i++) {
        parts.push(unit(i));
        n += parts[parts.length - 1]!.length;
      }
      return parts.join('') + tail;
    };
    const guard = (i: number, other: string) => (i % 500 === 7 ? `ENTRY(void g${i}() GUARD_${i};)` : other);
    const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
    const source = [
      part((i) => `${guard(i, `ACCESSOR(Klass${i % 100}, field${i}, int)`)}\n`, 'namespace a {\n', '}\n'),
      part((i) => `${guard(i, `ACCESSOR(Klass${i % 100}, other${i}, int)`)}\r\n`, 'namespace b {\r\n', '}\r\n'),
      part((i) => `  ${guard(i, `DECLARE_FIELD(int, member${i})`)}\n`, 'class Big {\n public:\n', '};\n'),
      part((i) => `  ${guard(i, `ROW(${i}, "name${i}")`)}\n`, 'TABLE(\n', ');\n'),
      part((i) => `XENT(${i}) `, 'LIST(', ');\n'),
      part((i) => `  RUNMAC(${i})\n`, 'void f()\n', '{}\n'),
      part((i) => (i % 500 === 7 ? `FOO_A(int y${i} GUARD_${i})\n` : `FIELD_${i % 100} GUARDED_BY(mu${i})\n`), 'int x\n', '+ 1;\n'),
    ].join('');

    let started = Date.now();
    const viaKernel = getKernel()!.debugPreParse!('cpp', 'src/big.cpp', source) ?? source;
    expect(Date.now() - started, 'kernel time').toBeLessThan(ALLOWED_MS);
    started = Date.now();
    const viaTypeScript = cppExtractor.preParse!(source, 'src/big.cpp');
    expect(Date.now() - started, 'TypeScript time').toBeLessThan(ALLOWED_MS);

    expect(viaKernel === viaTypeScript, 'the same text').toBe(true);
    expect(viaTypeScript).toHaveLength(source.length);
    expect(count(source, /GUARD_\d+/g)).toBeGreaterThan(20);
    expect(count(viaTypeScript, /GUARD_\d+|RUNMAC/g)).toBe(0);
    for (const kept of [/GUARDED_BY/g, /XENT/g]) expect(count(viaTypeScript, kept), kept.source).toBe(count(source, kept));
  });

  it('C and C++: the pre-parse rewrite of lines of lone macros, the same text from both, each in the time its size asks for', () => {
    // From each line C++'s rewrite read every line after it (the macros that might open a
    // declaration), and C's and C++'s lone-macro rewrite looked back over every macro it had
    // blanked, read on to where a comment opened below closed from every macro, and read a
    // long line of comment marks above a macro once for each mark: ten seconds at a tenth of a
    // megabyte, minutes at a megabyte.
    const MB = 1024 * 1024;
    const part = (unit: (i: number) => string, head: string, tail: string): string => {
      const parts = [head];
      for (let i = 0, n = head.length; n < 0.35 * MB; i++) {
        parts.push(unit(i));
        n += parts[parts.length - 1]!.length;
      }
      return parts.join('') + tail;
    };
    const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
    const source = [
      part((i) => (i % 500 === 7 ? `FOO_X${i} v${i};\n` : i % 3 === 0 ? `PLAIN_${i}\r\n` : `PLAIN_${i}\n`), 'int x;\n', ''),
      part((i) => `  PLAIN_${i}\n`, 'class Big {\n public:\n', '};\n'),
      part((i) => (i % 500 === 7 ? `int y${i} =\n` : `PLAIN_${i}\n`), 'int q;\n', 'int r;\n'),
      part((i) => `PLAIN_${i}\n/* note ${i}\n`, 'int p;\n', '*/\nint z;\n'),
      part((i) => `AAA(${i}) BBB(x, y)\n`, 'int w;\n', ''),
      part((i) => `AAA(${i}) `, 'int u;\n', ';\n'),
      `int t; ${'a /* '.repeat(0.35 * MB / 5)}b\nFOO_BAR\nint s;\n`,
    ].join('');
    expect(count(source, /PLAIN_/g)).toBeGreaterThan(100_000);
    for (const [language, file, extractor] of [['cpp', 'src/big.cpp', cppExtractor], ['c', 'src/big.c', cExtractor]] as const) {
      let started = Date.now();
      const viaKernel = getKernel()!.debugPreParse!(language, file, source) ?? source;
      expect(Date.now() - started, `${file}: kernel time`).toBeLessThan(ALLOWED_MS);
      started = Date.now();
      const viaTypeScript = extractor.preParse!(source, file);
      expect(Date.now() - started, `${file}: TypeScript time`).toBeLessThan(ALLOWED_MS);

      expect(viaKernel === viaTypeScript, `${file}: the same text`).toBe(true);
      expect(viaTypeScript, file).toHaveLength(source.length);
      // Every lone macro blanked but those under a line that goes on (`int y… =`, and in C the
      // class's `public:`), every declaration kept.
      expect(count(viaTypeScript, /PLAIN_/g), file).toBeLessThanOrEqual(count(source, /^int y\d+ =$/gm) + 1);
      expect(count(viaTypeScript, /FOO_X\d+/g), file).toBe(count(source, /FOO_X\d+/g));
      expect(count(viaTypeScript, /FOO_BAR/g), file).toBe(0);
    }
  });

  it('JavaScript: stores exported where they are declared, by a later statement, or not at all', () => {
    const stores = repeat(N, (i) => `${i % 10 === 0 ? 'export ' : ''}const store${i} = create((set) => ({ act${i}: () => set({ n: ${i} }) }));\n`,
      "import { create } from 'zustand';\n\n");
    const exportsOf = (lines: string[]) => `${stores}\n${lines.join('\n')}\n`;
    const later = ['export default store7;', 'export { store9, store11 as renamed, items$ };', '  export {\n  store13,\n  $store\n}', 'export default store1 ;'];
    for (const [file, source] of [
      ['big.js', exportsOf(later)],
      // As a Windows checkout has it.
      ['crlf.js', exportsOf(later).replace(/\n/g, '\r\n')],
      // Statements that export none of them: a longer name, a name in a string, an `export` that is not at a line's start.
      ['none.js', exportsOf(['export default store77x;', 'const text = "export default store3;";', 'if (ok) export_default(store5);', 'export { store150x, xstore151 };'])],
    ] as const) {
      const result = assertParity(file, source, 'javascript', N);
      const actions = result.nodes.filter((n) => /^act\d+$/.test(n.name)).map((n) => +n.name.slice(3)).sort((a, b) => a - b);
      const declared = Array.from({ length: N / 10 }, (_, i) => i * 10);
      const expected = file === 'none.js' ? declared : [...declared, 1, 7, 9, 11, 13].sort((a, b) => a - b);
      expect(actions, file).toEqual(expected);
    }
  });

  it('TypeScript and JavaScript: the documented data members of an object literal, flat, nested and wrapped', () => {
    const member = (ts: boolean) => (i: number): string => {
      switch (i % 8) {
        // A comment with characters wider in bytes than in UTF-16 units.
        case 0: return `  /** Step ${i}: wie lange, in ms. 日本語 😀 */\n  stepTimeout${i}: ${1000 + i},\n`;
        // A comment trailing a member is that member's, not the next one's.
        case 1: return `  plain${i}: ${i}, // trails its own member\n  after${i}: ${i},\n`;
        // Line comments, a quoted key that reads as a name, a value longer than is shown.
        case 2: return `  // a line comment\n  // of two lines\n  'quoted_${i}': 'é😀 ${'x'.repeat(70)}',\n`;
        // A comment two members down gives the members that hold it their nodes.
        case 3: return `  group${i}: {\n    inner: {\n      /** Deep ${i}. */\n      leaf${i}: [${i}, ${i}],\n      unmarked: ${i},\n    },\n    empty: {},\n  },\n`;
        // A documented member that holds a literal, and a comment on a member's own line.
        case 4: return `  /** A documented group. */\n  doc${i}: {\n    /** Under it. */\n    under${i}: ${i},\n    other: { /** Same line. */ sameLine${i}: 1 },\n  },\n`;
        // Function members are the owner's functions, with or without a comment.
        case 5: return `  /** A function. */\n  load${i}() { return helper(${i}); },\n  /** And another. */\n  arrow${i}: () => helper(${i}),\n`;
        // Keys that do not read as names.
        case 6: return `  /** A locale. */\n  'en-US-${i}': ${i},\n  /** A number. */\n  ${i}: ${i},\n  /** Computed. */\n  [helper(${i})]: 1,\n  /** Spread. */\n  ...spread,\n`;
        // A call in a value stays the constant's.
        default: return `  /** A call in the value. */\n  computed${i}: helper(${i})${ts ? ' as number' : ''},\n`;
      }
    };
    // The cut of a shown value never splits a pair: sixty units would end between the two of 😀.
    // (After a first member, so that the hundred characters the constant's own signature keeps end before it.)
    const cut = `  first: 0,\n  /** Cut before the pair. */\n  cut: '${'y'.repeat(58)}😀 and more',\n`;
    const head = (ts: boolean) => `function helper(x${ts ? ': number' : ''}) { return x; }\nconst spread = { a: 1 };\n`;
    const cases: Array<[string, Language, string]> = [
      ['big.ts', 'typescript', repeat(N, member(true), `${head(true)}export const SETTINGS = {\n${cut}`, '} as const;\n')],
      ['big.js', 'javascript', repeat(N, member(false), `${head(false)}const SETTINGS = {\n${cut}`, '};\nmodule.exports = SETTINGS;\n')],
      // As a Windows checkout has it.
      ['crlf.ts', 'typescript', repeat(N, member(true), `${head(true)}export const SETTINGS = {\n${cut}`, '} as const;\n').replace(/\n/g, '\r\n')],
      // Through parentheses and `satisfies`, and declared with `let`.
      ['wrapped.ts', 'typescript', repeat(N, member(true), `${head(true)}export let SETTINGS = ({\n${cut}`, '} satisfies Record<string, unknown>);\n')],
    ];
    for (const [file, language, source] of cases) {
      const result = assertParity(file, source, language, N);
      const fields = result.nodes.filter((n) => n.kind === 'field');
      const field = (qualifiedName: string) => {
        const found = fields.filter((n) => n.qualifiedName === qualifiedName);
        expect(found, `${file}: ${qualifiedName}`).toHaveLength(1);
        return found[0]!;
      };
      // Of each eight: one, none, one, three, two, none, none, one. And the one at the head.
      expect(fields, file).toHaveLength(N + 1);
      expect(field('SETTINGS::cut').signature, file).toBe(`= '${'y'.repeat(58)}...`);
      expect(field(`SETTINGS::stepTimeout${N - 8}`).docstring, file).toBe(`Step ${N - 8}: wie lange, in ms. 日本語 😀`);
      expect(field(`SETTINGS::quoted_${N - 6}`), file).toMatchObject({ docstring: 'a line comment\nof two lines', signature: `= 'é😀 ${'x'.repeat(55)}...` });
      expect(field(`SETTINGS::group${N - 5}::inner::leaf${N - 5}`).signature, file).toBe(`= [${N - 5}, ${N - 5}]`);
      expect(field(`SETTINGS::group${N - 5}`).docstring ?? null, file).toBeNull();
      expect(field(`SETTINGS::doc${N - 4}::under${N - 4}`).docstring, file).toBe('Under it.');
      expect(field(`SETTINGS::computed${N - 1}`).signature, file).toBe(language === 'typescript' ? `= helper(${N - 1}) as number` : `= helper(${N - 1})`);
      for (const absent of [`after${N - 7}`, `sameLine${N - 4}`, `unmarked`, `empty`, `en-US-${N - 2}`]) {
        expect(fields.filter((n) => n.name === absent), `${file}: ${absent}`).toEqual([]);
      }
      // Each field stands on the line its key is on.
      const lines = source.split('\n');
      for (const n of [field(`SETTINGS::stepTimeout${N - 8}`), field(`SETTINGS::group${N - 5}::inner::leaf${N - 5}`)]) {
        expect(lines[n.startLine - 1], `${file}: ${n.name}`).toContain(`${n.name}:`);
      }
    }
  });

  it('a long line: every column counts UTF-16 units, past characters wider in bytes', () => {
    const head = 'var s="é😀日本";function h(x){return x}';
    const source = `${repeat(N, (i) => `function t${i}(n){var v=h("ü${i}");return t${i ? i - 1 : 0}(v)}`, head)}\n`;
    const result = assertParity('min.js', source, 'javascript', N);
    for (const i of [0, 1, N / 2, N - 1]) {
      const fn = result.nodes.find((n) => n.name === `t${i}`)!;
      expect(fn.startColumn, `t${i}`).toBe(source.indexOf(`function t${i}(`));
    }
    const python = `${repeat(N, (i) => `v${i} = h("ü😀${i}"); `, 'def h(x): return x\ns = "é😀日本"; ')}\n`;
    assertParity('long.py', python, 'python', N);
  });

  it('TypeScript and JavaScript: the names listed for what a module exports, assigns or hands to a call (#3408)', () => {
    // The shapes a file of settings or of messages is written in, a few
    // hundred of each in one file: the file keeps one list for the values no
    // declaration holds, and both extractors must come to them in one order.
    const M = 300;
    const members = (prefix: string, i: number) => `  ${prefix}Plain${i}: ${i},\n  ${prefix}Nested${i}: { ${prefix}Inner${i}: 'x' },\n  /** Documented ${i}. */\n  ${prefix}Doc${i}: ${i},\n`;
    const unit = (ts: boolean) => (i: number): string => {
      switch (i % 6) {
        case 0: return `exports.part${i} = {\n${members('exp', i)}};\n`;
        case 1: return `module.exports.part${i} = {\n${members('mod', i)}};\n`;
        case 2: return `window.App.part${i} = {\n${members('win', i)}};\nthis.skipped${i} = { skippedThis${i}: 1 };\n`;
        case 3: return `const made${i} = make('n', {\n${members('call', i)}}, { second${i}: 1 });\nconst chained${i} = make({ chainedSkipped${i}: 1, long: '${'y'.repeat(100)}' }).build();\n`;
        case 4: return `class Holder${i} {\n  static defaults = {\n  ${members('cls', i).replace(/\n  /g, '\n    ')}  };\n  plain${ts ? ': number' : ''} = ${i};\n}\n`;
        default: return `function fn${i}() {\n  const local = {\n${members('loc', i)}  };\n  const api = { apiLong${i}: '${'z'.repeat(100)}', run() { return local; }, apiData${i}: ${i} };\n  return api;\n}\n`;
      }
    };
    const head = "function make(...args) { return args; }\n";
    const cases: Array<[string, Language, string]> = [
      ['exported.js', 'javascript', repeat(M, unit(false), head, `module.exports = {\n${members('whole', 0)}};\n`)],
      ['exported.ts', 'typescript', repeat(M, unit(true), head.replace('...args', '...args: unknown[]'), `export default defineConfig({\n${members('whole', 0)}});\n`)],
      ['exported-crlf.ts', 'typescript', repeat(M, unit(true), head.replace('...args', '...args: unknown[]'), `export default {\n${members('whole', 0)}} satisfies object;\n`).replace(/\n/g, '\r\n')],
    ];
    for (const [file, language, source] of cases) {
      const result = assertParity(file, source, language, M);
      const fileList = result.nodes.find((n) => n.kind === 'file')!.objectMembers!;
      const names = fileList.names.split(' ').filter((token) => token !== '{' && token !== '}');
      expect(fileList.lines.split(' '), file).toHaveLength(names.length);
      // Of each six units, three are the file's (four names each), and the last statement's four.
      expect(names, file).toHaveLength(M / 6 * 3 * 4 + 4);
      const has = (name: string) => names.includes(name);
      for (const listed of ['exp.Plain0', 'exp.Nested0', 'exp.Inner0', '#exp.Doc0', 'mod.Plain1', 'win.Inner2', 'whole.Plain0', '#whole.Doc0']) expect(has(listed), `${file}: ${listed}`).toBe(true);
      for (const absent of ['skipped.This2', 'call.Plain3', 'cls.Plain4', 'loc.Plain5', 'api.Data5']) expect(has(absent), `${file}: ${absent}`).toBe(false);
      // The declaration, the class property and the local object that owns a function each keep their own.
      const listOf = (qualifiedName: string) => result.nodes.find((n) => n.qualifiedName === qualifiedName)?.objectMembers?.names;
      expect(listOf('made3'), file).toBe('call.Plain3 call.Nested3 { call.Inner3 } #call.Doc3 second3');
      expect(listOf('chained3'), file).toBeUndefined();
      expect(listOf('Holder4::defaults'), file).toBe('cls.Plain4 cls.Nested4 { cls.Inner4 } #cls.Doc4');
      expect(listOf('fn5::api'), file).toBe('api.Long5 api.Data5');
      // A documented member is a node: at file scope for the file's, under its owner for the rest.
      const fieldNames = new Set(result.nodes.filter((n) => n.kind === 'field').map((n) => n.qualifiedName));
      for (const field of ['expDoc0', 'modDoc1', 'winDoc2', 'made3::callDoc3', 'Holder4::defaults::clsDoc4', 'wholeDoc0']) expect(fieldNames.has(field), `${file}: ${field}`).toBe(true);
      expect(fieldNames.has('locDoc5') || fieldNames.has('fn5::local::locDoc5'), file).toBe(false);
    }
  });

  it('TypeScript and JavaScript: the names an object literal lists for its members (#3408)', () => {
    // Every member is listed by name on the constant, in one string, with a
    // line for each in another: the two extractors write the same two strings.
    // One of them reads a plain member from the source and asks the parser
    // about the rest, so each shape here is one it must tell apart.
    const member = (ts: boolean) => (i: number): string => {
      switch (i % 12) {
        case 0: return `  plainNumber${i}: ${i},\n`;
        case 1: return `  'quoted_key_${i}': 'a string é😀',\n  "double${i}": \`a template\`,\n`;
        case 2: return `  truthy${i}: true, falsy${i}: false, nothing${i}: null, negative${i}: -${i}, list${i}: [${i}, { inArray: 1 }],\n`;
        // Words that begin like the three above and are names, and a name can begin a function.
        case 3: return `  nullable${i}: nullish, truest${i}: trueValue, arrowOfNull${i}: nulls => nulls,\n`;
        case 4: return `  nested${i}: {\n    innerOne${i}: 1,\n    innerTwo${i}: { deepest${i}: true },\n  },\n`;
        case 5: return `  arrow${i}: () => ({ insideArrow: 1 }),\n  method${i}() { return { insideMethod: 1 }; },\n  fn${i}: function () { return 1; },\n  asyncArrow${i}: async (x${ts ? ': number' : ''}) => x,\n`;
        case 6: return `  parenthesized${i}: ({ inParens${i}: 1 }),\n  called${i}: helper({ inCall: 1 }),\n  logical${i}: { inLogical: 1 } || spread,\n`;
        case 7: return `  multi${i}: [\n    1,\n    2,\n  ],\n  text${i}: \`line one\nline two\`,\n`;
        case 8: return `  'en-US-${i}': 1,\n  ${i}: 2,\n  [helper(${i})]: 3,\n  ...spread,\n  spread,\n`;
        case 9: return `  spaced${i}   :   ${i},\n  tabbed${i}\t:\t'x',\n  newline${i}:\n    ${i},\n  noSpace${i}:${i},\n`;
        // A comment directly after the colon, which is no mark a literal is searched for.
        case 10: return `  afterColon${i}:// said here\n    ${i},\n  /** Documented. */\n  documented${i}: ${i},\n  trailing${i}: 1, // its own\n`;
        default: return `  HTTPServerURL${i}: '', $dollar${i}: 1, _private${i}: 2, a${i}B: 3, wrapped${i}: { asConst${i}: 1 }${ts ? ' as const' : ''},\n`;
      }
    };
    const head = (ts: boolean) => `function helper(x${ts ? ': unknown' : ''}) { return x; }\nconst spread = { a: 1 };\nconst nullish = null, trueValue = true;\n`;
    const cases: Array<[string, Language, string]> = [
      ['listed.ts', 'typescript', repeat(N, member(true), `${head(true)}export const TABLE = {\n`, '};\n')],
      ['listed.js', 'javascript', repeat(N, member(false), `${head(false)}const TABLE = {\n`, '};\nmodule.exports = TABLE;\n')],
      ['listed-crlf.ts', 'typescript', repeat(N, member(true), `${head(true)}export const TABLE = {\n`, '};\n').replace(/\n/g, '\r\n')],
      ['listed-one-line.ts', 'typescript', repeat(N, (i) => `k${i}: ${i}, `, 'export const TABLE = { ', '};\n')],
    ];
    for (const [file, language, source] of cases) {
      const result = assertParity(file, source, language, 2);
      const list = result.nodes.find((n) => n.name === 'TABLE')!.objectMembers!;
      const names = list.names.split(' ').filter((token) => token !== '{' && token !== '}');
      // A line for each name, and the braces in pairs.
      expect(list.lines.split(' '), file).toHaveLength(names.length);
      expect(list.names.split(' ').filter((token) => token === '{'), file).toHaveLength(list.names.split(' ').filter((token) => token === '}').length);
      if (file === 'listed-one-line.ts') {
        expect(names, file).toHaveLength(N);
        continue;
      }
      const has = (name: string) => names.includes(name);
      // Of each twelve: 1, 2, 5, 2, 4, 0, 4 (with what the parentheses hold), 2, 0, 4, 3, 6.
      expect(names, file).toHaveLength(N / 12 * 33);
      for (const listed of ['plain.Number0', 'quoted_key_1', 'double1', 'truthy2', 'nothing2', 'list2', 'nullable3', 'truest3', 'nested4', 'inner.Two4', 'deepest4',
        'parenthesized6', 'in.Parens6', 'called6', 'logical6', 'multi7', 'text7', 'spaced9', 'tabbed9', 'newline9', 'no.Space9', 'after.Colon10', '#documented10',
        'trailing10', 'HTTP.Server.URL11', '$dollar11', '_private11', 'a11.B', 'wrapped11', 'as.Const11']) {
        expect(has(listed), `${file}: ${listed}`).toBe(true);
      }
      for (const absent of ['arrow.Of.Null3', 'arrow5', 'method5', 'fn5', 'async.Arrow5', 'inside.Arrow', 'in.Call', 'in.Logical', 'in.Array', 'spread', 'en-US-8']) {
        expect(has(absent), `${file}: ${absent}`).toBe(false);
      }
    }
  });
});
