/**
 * TypeScript 4.7's variance annotations parse (#3276):
 *
 *   export interface Effect<out A, out E = never, in R = never> { … }
 *   export class Box<in out T> { … }
 *   export type Sink<const in T> = (value: T) => void;
 *
 * The grammar has no rule for `in` and `out` on a type parameter (upstream
 * tree-sitter-typescript#370, open): the modifier parsed as an error. The
 * declaration was still read, but a library that writes them on most of its
 * types (Effect, and code after its pattern) had an error in every such file,
 * the native kernel handed each one to the wasm parser, and references later
 * in a large file were lost. The TypeScript extractor's preParse now blanks
 * each modifier to spaces, offsets kept, in the type parameter list of a
 * declaration that starts a statement, so both engines parse the same bytes
 * without an error. Variance changes nothing the graph records.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import { blankVarianceAnnotations, typescriptExtractor } from '../src/extraction/languages/typescript';
import type { ExtractionResult, Language } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelAvailable = fs.existsSync(KERNEL_PATH) || process.env.CODEGRAPH_KERNEL_EXPECT === '1';

describe('blankVarianceAnnotations', () => {
  it('blanks `in` and `out` on a type parameter, keeping every offset', () => {
    const cases: Array<[string, string]> = [
      // The report's three.
      ['interface S<out A, in E> {}', 'interface S<    A,    E> {}'],
      ['function f<in out T>(x: T) {}', 'function f<       T>(x: T) {}'],
      ['class C<const in T> {}', 'class C<const    T> {}'],
      // A default, a constraint, and what the declaration goes on to say.
      [
        'export interface Effect<out A, out E = never, in R extends Ctx = never> extends Base<A> {}',
        'export interface Effect<    A,     E = never,    R extends Ctx = never> extends Base<A> {}',
      ],
      ['export type Sink<in T> = (value: T) => void;', 'export type Sink<   T> = (value: T) => void;'],
      ['export default class Box<in out T> {}', 'export default class Box<       T> {}'],
      ['export declare abstract class Q<out T> {}', 'export declare abstract class Q<    T> {}'],
      // One parameter a line, with a comment between them.
      [
        'export interface Channel<\n  out OutElem,\n  // what it reads\n  in InElem = unknown, /* both */ in out Env = never\n> {}',
        'export interface Channel<\n      OutElem,\n  // what it reads\n     InElem = unknown, /* both */        Env = never\n> {}',
      ],
      ['interface S<out A,\r\n  in E> {}\r\n', 'interface S<    A,\r\n     E> {}\r\n'],
      // Indented in a namespace, and after `{`, `;`, `}` or a block comment on the same line.
      [
        'declare namespace N {\n  interface Variance<out A> {}\n}',
        'declare namespace N {\n  interface Variance<    A> {}\n}',
      ],
      ['namespace N { interface V<out A> {} }', 'namespace N { interface V<    A> {} }'],
      ['const a = 1; type T<in A> = A;', 'const a = 1; type T<   A> = A;'],
      ['/* a sink */ type T<in A> = A;', '/* a sink */ type T<   A> = A;'],
      // A parameter named `out`: the last word is the name, the one before it the modifier.
      ['interface S<in out> {}', 'interface S<   out> {}'],
      // Only the declaration's own list: a default's type arguments and members are left.
      [
        "type T<out A = Map<string, Array<number>>, in B = (x: 'in' | 'out') => void, out C extends { out: string } = { out: 'x' }> = [A, B, C];",
        "type T<    A = Map<string, Array<number>>,    B = (x: 'in' | 'out') => void,     C extends { out: string } = { out: 'x' }> = [A, B, C];",
      ],
    ];
    for (const [source, expected] of cases) {
      const blanked = blankVarianceAnnotations(source);
      expect(blanked).toBe(expected);
      expect(blanked).toHaveLength(source.length);
    }
  });

  it('leaves everything else as written', () => {
    for (const source of [
      'interface S<A, E> {}',
      'class C<const T> {}',
      // A type parameter named `out`, alone or with a constraint.
      'interface S<out> {}',
      'interface S<out extends string> {}',
      // `in` as a mapped type's keyword, and as the operator.
      'type M<K extends string> = { [P in K]: number };',
      'const has = (key: string, out: object) => key in out;',
      // Type arguments, a comparison, a parameter list.
      'type A = Foo<string, number>;',
      'const less = a < b, out = c;',
      'function join(a: string, out: string[]) { return out.push(a); }',
      // Not where a declaration starts: a comment, a doc, a string, JSX text.
      '// interface Effect<out A, in E> is covariant in A.',
      '/**\n * interface Effect<out A, in E>\n */',
      'const hint = "interface Effect<out A, in E> {}";',
      'const el = <p>Values in, out there, and back</p>;',
    ]) {
      expect(blankVarianceAnnotations(source)).toBe(source);
    }
  });
});

/** The report's rows, and the shapes a library that uses them writes. */
const DECLARATIONS: Array<[string, string]> = [
  ['an interface', 'interface S<out A, in E> {}\n'],
  ['a function', 'function f<in out T>(x: T) {}\n'],
  ['a class with const', 'class C<const in T> {}\n'],
  [
    'an interface with defaults that extends',
    'export interface Eff<out A, out E = never, in R = never> extends Base<A>, Pipe { run(r: R): A }\nexport function use(e: Eff<Foo, Bar, Baz>): Qux { return go(e); }\n',
  ],
  [
    'a list of one parameter a line',
    'export interface Chan<\n  out OutElem,\n  in InElem = unknown,\n  in out Env extends Ctx = never\n> extends Chan.Variance<OutElem, InElem, Env> {\n  pipe(): Other<OutElem>;\n}\nexport const mk = (c: Chan<Foo>): Bar => go(c);\n',
  ],
  [
    'a class that extends and implements',
    'export class Box<in out T> extends Base<T> implements Holder<T> {\n  constructor(private v: T) { super(v); }\n  get(): T { return wrap(this.v); }\n}\nexport function open(b: Box<Foo>): Foo { return b.get(); }\n',
  ],
  [
    'type aliases',
    'export type Sink<in T> = (value: T) => Result<void>;\nexport type Source<out T> = () => Produced<T>;\nexport const s: Sink<Foo> = (v) => emit(v);\n',
  ],
  [
    'interfaces in a namespace',
    'export declare namespace Redacted {\n  export interface Variance<out A> {\n    readonly _A: (_: never) => A;\n  }\n  export interface Proto<in out A, out B> extends Pipe {\n    [TypeId]: { _A: Covariant<A>; _B: Invariant<B> };\n  }\n}\nexport const proto: Redacted.Proto<Foo, Bar> = build(seed);\n',
  ],
];

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;

describe('a declaration with variance annotations parses in both engines', () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'tsx']);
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

  const preParsed = (file: string, source: string): string => typescriptExtractor.preParse!(source, file);
  const wasm = (file: string, source: string, language: Language): ExtractionResult => {
    process.env.CODEGRAPH_KERNEL = '0';
    return extractFromSource(file, source, language);
  };
  const kernel = (file: string, source: string, language: Language): ExtractionResult | null => {
    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    // Null when the kernel defers the file to the wasm parser (a file with a parse error outside ASCII).
    return tryKernelExtract(file, source, language);
  };
  const canon = (r: ExtractionResult): string[] => [
    ...r.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())).sort(),
    ...r.unresolvedReferences.map((ref) => JSON.stringify(ref, Object.keys(ref).sort())).sort(),
  ];

  for (const [file, language] of [
    ['src/types.ts', 'typescript'],
    ['src/types.tsx', 'tsx'],
  ] as const) {
    it.each(DECLARATIONS)(`${file}: %s has no parse error`, (_name, source) => {
      // The grammar still has the gap: when this starts failing, the blanking can go.
      expect(getParser(language)!.parse(source)!.rootNode.hasError).toBe(true);
      expect(getParser(language)!.parse(preParsed(file, source))!.rootNode.hasError).toBe(false);
    });

    it.runIf(kernelAvailable).each(DECLARATIONS)(`${file}: the kernel reads %s itself`, (_name, source) => {
      expect(kernel(file, source, language), 'the kernel deferred the file: it saw a parse error').not.toBeNull();
    });

    it.runIf(kernelAvailable).each(DECLARATIONS)(`${file}: the kernel and the wasm extractor agree on %s`, (_name, source) => {
      expect(canon(kernel(file, source, language)!)).toEqual(canon(wasm(file, source, language)));
    });
  }

  it('records what the same declarations record without the annotations', () => {
    for (const [, source] of DECLARATIONS) {
      // The same code with the modifiers already blanked: nothing the graph keeps depends on them.
      const plain = blankVarianceAnnotations(source);
      expect(plain).not.toBe(source);
      expect(canon(wasm('src/types.ts', source, 'typescript'))).toEqual(canon(wasm('src/types.ts', plain, 'typescript')));
    }
  });

  it('keeps the declaration and what follows it', () => {
    const [, source] = DECLARATIONS[4]!;
    const result = wasm('src/types.ts', source, 'typescript');
    expect(result.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind} ${n.name}@${n.startLine}`)).toEqual([
      'interface Chan@1',
      'method pipe@6',
      'function mk@8',
    ]);
    expect(result.unresolvedReferences.map((r) => r.referenceName)).toEqual(
      expect.arrayContaining(['Chan.Variance', 'Other', 'Chan', 'Foo', 'Bar', 'go'])
    );
  });
});
