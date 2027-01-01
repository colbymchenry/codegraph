/**
 * A long chain of calls is stored in proportion to its size (#3797).
 *
 * Each call of `c.a(1).b(2).d(3)` has all the calls before it as its receiver,
 * and the receiver's text, arguments included, was kept in the call's name: a
 * chain of n calls was stored n times over. 2,000 chained calls in 100 KB of
 * PHP stored 99 MB, and four fixtures of Drupal core ended `codegraph init`
 * out of memory. A chain both long and many steps deep is now stored as
 * `(...)` and its last steps. These pin, in both extractors, that the text
 * grows with the source, that every call is still recorded under its method's
 * name, and that a long text which is not a deep chain is kept as written: the
 * resolver reads a type from it.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult, Language } from '../src/types';

const kernelBuilt = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node')
);

/** The longest name these chains may store: 32 steps of one, kept whole. */
const LONGEST = 2000;
const links = (n: number, link: (i: number) => string): string => Array.from({ length: n }, (_, i) => link(i)).join('');
const dotted = (n: number): string => links(n, (i) => `\n    .values(${i}, "row ${i}")`);

/** A chain of `n` calls to `values` in each language whose names kept the receiver's text. */
const CHAINS: Array<[Language, string, (n: number) => string]> = [
  ['php', 'a.php', (n) => `<?php\nfunction load($c) {\n  $c->insert('t')${links(n, (i) => `\n    ->values(['id' => ${i}, 'name' => 'row ${i}'])`)};\n}\n`],
  ['java', 'A.java', (n) => `class A { void load(C c) {\n  c.insert("t")${dotted(n)};\n} }\n`],
  ['csharp', 'A.cs', (n) => `class A { void Load(C c) {\n  c.Insert("t")${dotted(n)};\n} }\n`],
  ['ruby', 'a.rb', (n) => `def load(c)\n  c.insert("t")${dotted(n)}\nend\n`],
  ['cpp', 'a.cpp', (n) => `void load(C& c) {\n  c.insert("t")${dotted(n)};\n}\n`],
  ['c', 'a.c', (n) => `void load(struct C *c) {\n  c->insert("t")${links(n, (i) => `\n    ->values(${i}, "row ${i}")`)};\n}\n`],
  ['kotlin', 'A.kt', (n) => `fun load() {\n  Db.insert("t")${dotted(n)}\n}\n`],
  ['swift', 'a.swift', (n) => `func load() {\n  Db.insert("t")${dotted(n)}\n}\n`],
  ['scala', 'A.scala', (n) => `object A { def load() = {\n  Db.insert("t")${dotted(n)}\n} }\n`],
  ['lua', 'a.lua', (n) => `function load(c)\n  c:insert("t")${links(n, (i) => `\n    :values(${i}, "row ${i}")`)}\nend\n`],
  ['luau', 'a.luau', (n) => `function load(c)\n  c:insert("t")${links(n, (i) => `\n    :values(${i}, "row ${i}")`)}\nend\n`],
  ['r', 'a.R', (n) => `load <- function(c) {\n  c$insert("t")${links(n, (i) => `$values(${i}, "row ${i}")`)}\n}\n`],
  // An attribute between the calls, as pandas chains are written.
  ['python', 'a.py', (n) => `def load(c):\n  return (c${links(n, (i) => `\n    .str.values(${i}, "row ${i}")`)})\n`],
  // A property between the message sends; a plain `[[[c a] b] c]` keeps no receiver.
  ['objc', 'a.m', (n) => `void load(C *c) {\n  ${'['.repeat(n)}c.foo${links(n, (i) => ` values:${i} other:@"row ${i}"].foo`)};\n}\n`],
];

/** Calls on calls, `f(1)(2)(3)`: each one's callee is all before it. */
const curried = (n: number): string => links(n, (i) => `\n    ("opt${i}", "row ${i}")`);
const CURRIED: Array<[Language, string, (n: number) => string]> = [
  ['cpp', 'a.cpp', (n) => `void load(D& d) {\n  d.add_options()${curried(n)};\n}\n`],
  ['csharp', 'A.cs', (n) => `class A { void Load() {\n  f${curried(n)};\n} }\n`],
  ['php', 'a.php', (n) => `<?php\nfunction load() {\n  f(1)${curried(n)};\n}\n`],
  ['python', 'a.py', (n) => `def load():\n  return (f(1)${curried(n)})\n`],
  ['lua', 'a.lua', (n) => `function load()\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)}\nend\n`],
  ['r', 'a.R', (n) => `load <- function() {\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)}\n}\n`],
  ['scala', 'A.scala', (n) => `object A { def load() = {\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)}\n} }\n`],
  ['swift', 'a.swift', (n) => `func load() {\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)}\n}\n`],
  ['go', 'a.go', (n) => `package a\nfunc load() {\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)}\n}\n`],
  ['rust', 'a.rs', (n) => `fn load() {\n  f(1)${links(n, (i) => `("opt${i}", "row ${i}")`)};\n}\n`],
];

const calls = (r: ExtractionResult): string[] =>
  r.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls').map((ref) => ref.referenceName);
const valuesCalls = (r: ExtractionResult): string[] => calls(r).filter((name) => /[.:$]values(:other:)?$/.test(name));
const size = (names: string[]): number => names.reduce((sum, name) => sum + name.length, 0);

const saved = { kernel: process.env.CODEGRAPH_KERNEL, langs: process.env.CODEGRAPH_KERNEL_LANGS };
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages([...CHAINS, ...CURRIED].map(([lang]) => lang));
});

afterEach(() => {
  restore('CODEGRAPH_KERNEL', saved.kernel);
  restore('CODEGRAPH_KERNEL_LANGS', saved.langs);
  resetKernelForTests();
});

type Extract = (file: string, source: string, lang: Language) => ExtractionResult;
const ENGINES: Array<[string, Extract]> = [
  ['wasm', (file, source, lang) => {
    process.env.CODEGRAPH_KERNEL = '0';
    resetKernelForTests();
    return extractFromSource(file, source, lang);
  }],
];
if (kernelBuilt) {
  ENGINES.push(['kernel', (file, source, lang) => {
    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    resetKernelForTests();
    const result = tryKernelExtract(file, source, lang);
    expect(result, `the kernel reads ${file}`).not.toBeNull();
    return result!;
  }]);
}

describe.each(ENGINES)('a long chain of calls, %s extractor', (_engine, extract) => {
  it.each(CHAINS)('%s: the names stored grow with the source', (lang, file, make) => {
    const short = extract(file, make(100), lang);
    const long = extract(file, make(400), lang);
    expect(valuesCalls(short)).toHaveLength(100);
    expect(valuesCalls(long)).toHaveLength(400);
    // Four times the calls cost about four times the text, where they cost sixteen.
    expect(size(valuesCalls(long))).toBeLessThanOrEqual(5 * size(valuesCalls(short)));
    expect(Math.max(...calls(long).map((name) => name.length))).toBeLessThanOrEqual(LONGEST);
  });

  it.each(CURRIED)('%s: calls on calls grow with the source', (lang, file, make) => {
    const short = calls(extract(file, make(100), lang));
    const long = calls(extract(file, make(400), lang));
    expect(long.length - short.length).toBe(300);
    expect(size(long)).toBeLessThanOrEqual(5 * size(short));
    expect(Math.max(...long.map((name) => name.length))).toBeLessThanOrEqual(LONGEST);
  });

  it('php: static calls on calls grow with the source', () => {
    const make = (n: number): string => `<?php\nfunction load($c) {\n  $c${links(n, (i) => `::values(${i}, "row ${i}")`)};\n}\n`;
    const size4 = size(calls(extract('a.php', make(400), 'php')));
    expect(size4).toBeLessThanOrEqual(5 * size(calls(extract('a.php', make(100), 'php'))));
  });

  it('php: calls on the result of a static call grow with the source', () => {
    const make = (n: number): string => `<?php\nfunction load() {\n  Foo${links(n, (i) => `::make(${i}, "row ${i}")(1)`)};\n}\n`;
    const long = calls(extract('a.php', make(400), 'php'));
    expect(size(long)).toBeLessThanOrEqual(5 * size(calls(extract('a.php', make(100), 'php'))));
    expect(Math.max(...long.map((name) => name.length))).toBeLessThanOrEqual(LONGEST);
  });

  it('a deep chain keeps its last steps, which the resolver reads', () => {
    const names = (tail: string): string[] =>
      calls(extract('A.cs', `class A { void Load(C c) {\n  c.Insert("t")${links(100, (i) => `.Values(${i}, "row ${i}")`)}${tail};\n} }\n`, 'csharp'));
    const name = names('.Mailer.Create().Send(1)').find((n) => n.endsWith('.Send'))!;
    expect(name.startsWith('(...)')).toBe(true);
    expect(name.length).toBeLessThanOrEqual('(...)'.length + 200 + '().Send'.length);
    expect(name.endsWith('.Mailer.Create().Send')).toBe(true);
  });

  const LONG = 'x'.repeat(1500);
  const PATH = `${links(40, (i) => `a_module_with_a_long_name_${i}::`)}Foo`;
  const TYPES = `${links(200, (i) => `Type${i}, `)}Last`;
  it.each<[string, Language, string, string, string]>([
    ['a string literal', 'csharp', 'A.cs', `class A { void Load() { "${LONG}".Dedent(); } }`, `"${LONG}".Dedent`],
    ['one long argument', 'csharp', 'A.cs', `class A { void Load(B b) { b.With("${LONG}").Mailer.Create().Send(1); } }`, `b.With("${LONG}").Mailer.Create().Send`],
    ['one long argument', 'java', 'A.java', `class A { void load(B b) { b.with("${LONG}").Mailer.create().send(); } }`, `b.with("${LONG}").Mailer.create().send`],
    ['a construction', 'php', 'a.php', `<?php\nfunction f() { (new Bag(['${LONG}']))->all(); }`, `(new Bag(['${LONG}'])).all`],
    ['wide characters', 'php', 'a.php', `<?php\nfunction f($c) { $c->a('${'中'.repeat(1500)}')->last(); }`, `c->a('${'中'.repeat(1500)}').last`],
    ['a deep path', 'rust', 'a.rs', `fn f() { ${PATH}::new().run(); }`, `${PATH}::new().run`],
    ['template arguments', 'cpp', 'a.cpp', `void f() { ns::make<${TYPES}>(1); }`, 'ns::make'],
    ['template arguments of the inner call', 'cpp', 'a.cpp', `void f() { make<std::tuple<${TYPES}>>().get(); }`, 'make().get'],
  ])('%s is kept however long, %s', (_what, lang, file, source, name) => {
    expect(calls(extract(file, `${source}\n`, lang))).toContain(name);
  });

  it('the limit counts characters, not bytes', () => {
    // Deep enough to be shortened, so the length decides.
    const deep = (arg: string): string[] =>
      calls(extract('a.php', `<?php\nfunction f($c) { $c->a('${arg}')${'->b()'.repeat(40)}->last(); }\n`, 'php'));
    const name = (arg: string): string => deep(arg).find((n) => n.endsWith('.last'))!;
    const whole = (arg: string): string => `c->a('${arg}')${'->b()'.repeat(40)}.last`;
    for (const [unit, under, over] of [['中', 700, 900], ['😀', 350, 450]] as const) {
      expect(name(unit.repeat(under))).toBe(whole(unit.repeat(under)));
      expect(name(unit.repeat(over))).toMatch(/^\(\.\.\.\)(->b\(\))+\.last$/);
    }
  });
});
