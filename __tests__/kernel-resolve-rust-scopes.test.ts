/**
 * `rust-scopes.ts` (src/resolution/rust-scopes.ts) in the native kernel
 * (codegraph-kernel/src/resolve/rust_scopes.rs), function against function, through
 * `debugResolveLookup('rustScopes' | 'blankRustCode' | 'splitRustTopLevel' | 'rustBoundsOf', …)`
 * (docs/design/kernel-resolution.md, "Rust scopes").
 *
 * - The written cases: every input the reference's own tests hand the module
 *   (`fixtures/kernel-resolve/rust-scopes-cases.json`, captured from those test files: the texts
 *   read, with every query the tests asked of them, and every `splitRustTopLevel` and
 *   `rustBoundsOf` call), as written and with CRLF line ends, each text also with the queries of
 *   `queriesFor`, and every quirk the port's comment lists.
 * - Every text of a few tokens over the scope vocabulary, texts of the scope grammar, random
 *   texts (`scripts/resolve-rust-scopes-proof.mjs` runs the large sweeps).
 * - Each answer three times: with the port's own choice of walk, with the walks' tables always,
 *   and with every walk, search, chain, count and trim done as the reference does it, nothing kept.
 * - "Not exact": a pattern nested past the port's depth, and past the reference's stack.
 * - Texts of megabytes on the shapes where the reference reads more than the text, bounded in time
 *   and held to the reference on a small copy (the reference never gets the large one).
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as mod from '../src/resolution/rust-scopes';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  ALPHABETS, GRAMMAR, SEPARATORS, crlf, damaged, enumerate, frame, grammarTexts, kernelAnswers, kernelBlank, kernelBounds, kernelSplit, queriesFor, randomBoundText,
  randomText, refAnswer, refBounds, rng,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-rust-scopes-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

type Queries = Record<string, unknown>;
interface Cases {
  texts: Array<{ tests: string[]; text: string; queries: Queries }>;
  split: Array<{ tests: string[]; text: string; sep: string }>;
  bounds: Array<{ tests: string[]; name: string; items: Array<{ generics: string; where: string }> }>;
}

describe.skipIf(!kernelBuilt)('Rust scopes in the native kernel', () => {
  const kernel = () => getKernel()!;

  /**
   * Each text with its queries through both engines, the port its three ways (its own choice of
   * walk, the tables always, the reference's own procedure): the answers are the same text.
   * Answers how many texts bound a name.
   */
  function same(texts: string[], queries: Queries[]): number {
    const bad: unknown[] = [];
    let bound = 0;
    const refs = texts.map((t, i) => refAnswer(mod, t, queries[i]));
    for (const m of ['', 'always', 'never']) {
      const port: string[] = kernelAnswers(kernel(), texts, queries, m);
      texts.forEach((t, i) => {
        if (port[i] !== refs[i] && bad.length < 3) bad.push({ mode: m, text: t, queries: queries[i], ref: refs[i].slice(0, 2000), port: port[i].slice(0, 2000) });
      });
    }
    for (const r of refs) if (r.slice(r.lastIndexOf('"bindings":') + 11).startsWith('[[')) bound++;
    expect(bad).toEqual([]);
    return bound;
  }

  /** Each text with the queries of `queriesFor` (every name at every offset when it is short). */
  function sameAsked(texts: string[], seed = 1): number {
    const rnd = rng(seed);
    return same(texts, texts.map((t) => queriesFor(mod, t, rnd, { stride: 1, extra: 16, every: t.length <= 200 })));
  }

  it('gives the reference answer on every input of the reference tests, as written and with CRLF', () => {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'kernel-resolve', 'rust-scopes-cases.json'), 'utf8')) as Cases;
    expect(cases.texts.length).toBeGreaterThan(300);
    const tests = new Set(cases.texts.flatMap((c) => c.tests));
    for (const t of ['rust-typed-receivers.test.ts', 'rust-element-binding-receiver.test.ts', 'rust-pinned-generic-bounds.test.ts', 'rust-as-mut-chains.test.ts']) {
      expect(tests.has(t), t).toBe(true);
    }
    let bound = 0;
    for (let k = 0; k < cases.texts.length; k += 64) {
      const chunk = cases.texts.slice(k, k + 64);
      // The queries the tests asked, then the reference's every edge, as written and with CRLF.
      bound += same(chunk.map((c) => c.text), chunk.map((c) => c.queries));
      bound += sameAsked(chunk.flatMap((c) => [c.text, crlf(c.text)]), k);
    }
    expect(bound).toBeGreaterThan(300);
    expect(kernelSplit(kernel(), cases.split.map((c) => [c.text, c.sep]))).toEqual(cases.split.map((c) => JSON.stringify(mod.splitRustTopLevel(c.text, c.sep))));
    expect(kernelBounds(kernel(), cases.bounds.map((c) => [c.name, c.items]))).toEqual(cases.bounds.map((c) => refBounds(mod, c.name, c.items)));
    expect(kernelBlank(kernel(), cases.texts.map((c) => c.text))).toEqual(cases.texts.map((c) => JSON.stringify(mod.blankRustCode(c.text))));
  }, 120_000);

  it('keeps every quirk of the reference', () => {
    const texts = [
      // blankRustCode: escapes, raw strings after `b` and `c`, a name ending in `r`, `'\…'` within
      // 12 units, `'x'` but not `'\n'`-less pairs, a lone lead surrogate, nested comments, a quote
      // in a comment and a `/` in a string.
      'let a = "x\\"y"; let b = br#"q"#; let c = cr"z"; let d = bar"w";',
      "let e = '\\u{1F600}'; let f = '\\u{1F6000000000}'; let g = 'x'; let h = '\n'; fn i<'a>(j: &'a u8) {}",
      "let k = '😀'; let l = '\ud83d'; /* a /* b */ c */ let m = 1; // ' \" \n let n = \"/* x\";",
      'r###"never closed\n fn hidden(a: u8) {}',
      // Keywords by ASCII \b against wordAt's identifier units above 127.
      'éfn f(a: u8) {} fn g(b: u8) {} let x = 1; xfor y in z {}',
      // angleClose stops at `;`, `{`, `}`; `->` and `=>` close nothing.
      'fn a<T: Fn() -> U>(x: T) {} fn b<T; fn c<T>(y: T) {} fn d<T => U>(z: T) {}',
      // walkTop's depth never goes below zero; an unclosed group ends the walk.
      'fn e() { let x: a > b < c = 1; let y: Vec<(u8 = 2; }',
      // Nested `<…>` in a `let`'s type: the walk comes back to depth 0 only past the outer `>`.
      'fn d() { let a: Vec<Vec<u8>> = v; let b: A<B<C<D>>, E<F>> = w; let c: X<Y<Z = T>, = U>> = u; let e: P<Q<R<S>>>; let g: G<H<I = J>>> = k; }',
      // impl after `{`, `}`, `;`, `]`, the start, `unsafe`, `default`; `impl Trait` in a type.
      'impl A {} #[x] impl B {} unsafe impl C {} xdefault impl D {} pub default impl E {} fn f(x: impl G) {} trait H<T>: I where T: J {}',
      // A `fn` before a non-name, a name followed by neither `(` nor `<…>(`; a declaration.
      'fn (x) {} fn f -> u8 {} fn g(); fn h(a: u8) where u8: X { a }',
      // The windows: `9move |x|`, `if`/`while`/`&&` within 16 units, `else` after a `}` within 64.
      'fn w() { let c = 9move |x| x; let d = move |y| y; if                let Some(z) = o {} while let Some(q) = r && let Ok(s) = t {} }',
      'fn v() { let Some(a) = b else { return }; let c = if d { e } else { f }; let g = h }\nelse { }; }',
      // Keywords inside a pattern's span are bound; destructuring `let`s pass their value as the scrutinee.
      'fn u() { let let let x = 1; for for y in z {} match match a { b => c } {} let (in_, if_) = p; }',
      // Closures: the 2,000-unit bound, the 4,000-unit callee bound, `?` and `)` in the receiver chain, a turbofish.
      `fn t() { a.b(${'x, '.repeat(700)}|c| c); d${' '.repeat(4100)}.e(|f| f); g()?.h()[0].i::<T, U>(|j| j); k.l(m, |n| n, |o| o); }`,
      `fn s() { let p = |${'q, '.repeat(700)}r| r; }`,
      // rustBoundsOf's `T::A: B` and `for<…>`.
      'fn r<T: for<\'a> Fn(&\'a u8) + ?Sized + \'b, U = V>(x: T) where T::A: B, U: C {}',
      // Patterns: `@`, nested tuple structs, struct fields with and without a colon, `ref mut`, `box`, paths with a turbofish.
      'fn q() { match v { x @ Some(A::B(y, (z, w))) => 1, S { f: g, ref mut h, box i, .. } => 2, Vec::<u8>::C(j) => 3, _ => 4 } }',
      // A closure's one parameter as a tuple; a typed one; `||`; `|=`.
      'fn p() { xs.map(|(a, b)| a); ys.map(|c: u8| c); zs.map(|| 0); k |= 1; }',
    ];
    const bound = sameAsked([...texts, ...texts.map(crlf)]);
    expect(bound).toBeGreaterThan(20);
  });

  it('answers every text of a few tokens of the scope vocabulary as the reference', () => {
    const rnd = rng(3);
    let n = 0;
    for (const [alphabet, size, sep] of [['binding', 3, ' '], ['item', 3, ' '], ['closure', 3, ''], ['lexical', 4, '']] as const) {
      const texts = [...enumerate(ALPHABETS[alphabet], size, sep)] as string[];
      for (let k = 0; k < texts.length; k += 2000) {
        const chunk = texts.slice(k, k + 2000);
        same(chunk, chunk.map((t) => queriesFor(mod, t, rnd, { stride: 1, extra: 0, every: true })));
      }
      n += texts.length;
    }
    expect(n).toBeGreaterThan(20_000);
  }, 120_000);

  it('answers texts of the scope grammar and random texts as the reference', () => {
    const rnd = rng(5);
    const texts: string[] = [];
    for (const template of GRAMMAR) texts.push(...grammarTexts(template, ['', ' ', '\n'], 60));
    for (let k = 0; k < 2000; k++) texts.push(randomText(rnd));
    for (let k = 0; k < texts.length; k += 500) sameAsked(texts.slice(k, k + 500), k);
    // blankRustCode, splitRustTopLevel and rustBoundsOf on their own vocabularies.
    const blanks = Array.from({ length: 2000 }, () => randomText(rnd, 40));
    expect(kernelBlank(kernel(), blanks)).toEqual(blanks.map((t) => JSON.stringify(mod.blankRustCode(t))));
    const pairs = Array.from({ length: 2000 }, () => [randomBoundText(rnd), SEPARATORS[Math.floor(rnd() * SEPARATORS.length)]]);
    expect(kernelSplit(kernel(), pairs)).toEqual(pairs.map(([t, s]) => JSON.stringify(mod.splitRustTopLevel(t, s))));
    const calls = Array.from({ length: 2000 }, () => [['T', 'U', 'é', ''][Math.floor(rnd() * 4)], Array.from({ length: Math.floor(rnd() * 3) }, () => ({ generics: randomBoundText(rnd), where: randomBoundText(rnd) }))]);
    expect(kernelBounds(kernel(), calls)).toEqual(calls.map(([n, items]) => refBounds(mod, n as string, items as Array<{ generics: string; where: string }>)));
  }, 120_000);

  it('answers this repository\'s Rust fixtures and their damaged copies as the reference', () => {
    const rnd = rng(9);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(p);
        else if (e.isFile() && e.name.endsWith('.rs') && fs.statSync(p).size < 200_000) files.push(p);
      }
    };
    walk(path.join(__dirname, 'fixtures'));
    const texts = files.flatMap((f) => {
      const t = fs.readFileSync(f, 'utf8');
      return [t, crlf(t), ...damaged(t, rnd)];
    });
    for (let k = 0; k < texts.length; k += 100) {
      const chunk = texts.slice(k, k + 100);
      same(chunk, chunk.map((t) => queriesFor(mod, t, rnd, { stride: 5, extra: 32 })));
    }
  }, 120_000);

  it('answers "not exact" past its depth, and where the reference meets its stack', () => {
    const nested = (d: number): string => `fn f() { let ${'('.repeat(d)}x${')'.repeat(d)} = 1; let y = 2; }`;
    // Within the port's depth: exact.
    expect(sameAsked([nested(200)])).toBe(1);
    // Past it, but within the reference's stack: the reference answers, the port does not.
    const past = nested(300);
    const q = { at: [['y', 20]], binds: [['y', 20]] };
    const ref = JSON.parse(refAnswer(mod, past, q));
    const port = JSON.parse(kernelAnswers(kernel(), [past], [q])[0]);
    expect(Array.isArray(ref.bindings)).toBe(true);
    expect([port.bindings, port.at, port.binds]).toEqual([null, null, null]);
    expect({ ...port, bindings: 0, at: 0, binds: 0 }).toEqual({ ...ref, bindings: 0, at: 0, binds: 0 });
    // Past the reference's stack (about 1,800 levels on a main thread's; 50,000 is past any
    // thread's): it throws, and the port is not exact.
    const deep = nested(50_000);
    expect(refAnswer(mod, deep, q)).toBe(kernelAnswers(kernel(), [deep], [q])[0]);
    expect(JSON.parse(kernelAnswers(kernel(), [deep], [q])[0]).bindings).toBe(null);
  });

  /** The port's milliseconds on a text with its queries (read, bindings, queries; inside the kernel). */
  function portMs(text: string, queries: Queries): [number, number] {
    return JSON.parse(kernel().debugResolveLookup('qtime:rustScopes', frame([text]), JSON.stringify([queries])))[0];
  }

  it('reads megabytes of the shapes where the reference reads more than the text in time linear in the text, as the reference does on a small copy', () => {
    const shapes: Record<string, (units: number) => string> = {
      openGenerics: (u) => 'fn a< '.repeat(u / 6),
      bodilessFns: (u) => 'fn a() '.repeat(u / 7) + ' {}',
      openLetTypes: (u) => 'fn f() { ' + 'let a: Vec< '.repeat(u / 12) + ' }',
      closureChain: (u) => 'fn f() { x' + '.f(|a| a)'.repeat(u / 9) + '; }',
      matchRun: (u) => 'fn f() { ' + 'match a + '.repeat(u / 10) + ' {} }',
      forRun: (u) => 'fn f() { ' + 'for x in '.repeat(u / 9) + ' {} }',
      arrowClosures: (u) => 'fn f() { ' + '= |x| -> T '.repeat(u / 11) + ' }',
      letRun: (u) => 'fn f() { ' + 'let x = a '.repeat(u / 10) + ' }',
      ifLetRun: (u) => 'fn f() { ' + 'if let x = a '.repeat(u / 13) + ' {} }',
      turbofishCalls: (u) => 'fn f() { ' + 'a>(|x| x) '.repeat(u / 10) + ' }',
      closureArgs: (u) => 'fn f() { s.m(' + '|a| a, '.repeat(u / 7) + ') }',
      expressionClosures: (u) => 'fn f() { ' + '= |x| x '.repeat(u / 9) + ' }',
      nestedBlocks: (u) => 'fn f() ' + '{ let x = 1; '.repeat(u / 26) + '}'.repeat(u / 26),
      patternRun: (u) => 'fn f() { let ' + 'élet '.repeat(u / 5) + ' x = 1; }',
      matchArms: (u) => 'fn f() { ' + 'match a + '.repeat(u / 20) + '{ ' + '_ => 0, '.repeat(u / 16) + '} }',
    };
    for (const [name, make] of Object.entries(shapes)) {
      // The reference on a small copy.
      const small = make(5000);
      sameAsked([small]);
      const q = (t: string) => {
        const offs = Array.from({ length: 2000 }, (_, k) => Math.floor((k * t.length) / 2000));
        const pairs = offs.map((x) => ['x', x]);
        return { lite: true, block: offs, impl: offs, fn: offs, at: pairs, binds: pairs };
      };
      // Four times the text each step: about four times the time (linear), never the square's
      // sixteen. The steps start small so that a port gone quadratic fails in seconds rather
      // than hanging the run (a native call cannot be timed out); a time under 5 ms counts as
      // 5, where a timer's noise would decide the ratio. One measurement can be slowed by the
      // machine (a pause of tens of milliseconds inside one call): a step or a bound that looks
      // over its limit has that size, and the one before it, measured twice more, and is judged
      // by the least of each, which a quadratic port does not escape.
      const sizes = [15_625, 62_500, 250_000, 1_000_000, 4_000_000];
      const texts: string[] = [];
      const reads: number[][] = sizes.map(() => []);
      const lookups: number[][] = sizes.map(() => []);
      const measure = (i: number): void => {
        texts[i] ??= make(sizes[i]!);
        const [read, asked] = portMs(texts[i]!, q(texts[i]!));
        reads[i]!.push(read);
        lookups[i]!.push(asked);
      };
      const least = (xs: number[]): number => Math.min(...xs);
      const ratio = (i: number): number => least(reads[i]!) / Math.max(least(reads[i - 1]!), 5);
      for (let i = 0; i < sizes.length; i++) {
        measure(i);
        if (i === 0) continue;
        if (ratio(i) >= 10) for (let again = 0; again < 2; again++) (measure(i - 1), measure(i));
        expect(ratio(i), `${name}: ${reads[i - 1]!.map((x) => x.toFixed(1)).join(', ')} ms, then ${reads[i]!.map((x) => x.toFixed(1)).join(', ')} ms at ${sizes[i]} units`).toBeLessThan(10);
      }
      const last = sizes.length - 1;
      if (least(reads[last]!) >= 15_000 || least(lookups[last]!) >= 200) for (let again = 0; again < 2; again++) measure(last);
      // About a second at most on a Mac; fifteen allows a machine six times slower under load.
      expect(least(reads[last]!), `${name}: 4 MB read in ${reads[last]!.map((x) => x.toFixed(0)).join(', ')} ms`).toBeLessThan(15_000);
      // A query does not read the text (a few milliseconds on a Mac).
      expect(least(lookups[last]!), `${name}: 10,000 queries in ${lookups[last]!.map((x) => x.toFixed(1)).join(', ')} ms`).toBeLessThan(200);
    }
  }, 300_000);
});
