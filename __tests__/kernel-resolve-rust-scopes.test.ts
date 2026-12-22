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

  /**
   * Each text with the queries of `queriesFor` (every name at every offset when it is short), and
   * the bindings always read and compared: the names asked come from the reference, so a text on
   * which it binds nothing would otherwise leave the bindings unread on both sides.
   */
  function sameAsked(texts: string[], seed = 1): number {
    const rnd = rng(seed);
    return same(texts, texts.map((t) => ({ ...queriesFor(mod, t, rnd, { stride: 1, extra: 16, every: t.length <= 200 }), bindings: true })));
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

  /**
   * The cases a review found the file blind to: it broke the reference one piece at a time and
   * this file passed against 30 of the breaks. Each group holds the review's witness, cut short,
   * and the forms beside it: a distance at its bound and one unit to each side, each pattern form
   * alone and nested, each lexical form with its neighbours.
   */
  it('holds every piece a review broke one at a time', () => {
    const spaced = (head: string, k: number, tail: string): string => head + ' '.repeat(k) + tail;
    const groups: Record<string, string[]> = {
      // blankRustCode: the `c` (and `b`) prefix of a raw string; `'\…'` closed within 12 units;
      // `'x'` for any unit but `\n`.
      rawPrefix: ['cr#""', 'let s = cr#"a"b"#; fn f(c: u8) { c }', 'let t = br#"a"b"#; let u = xr"a"; let v = c"a";'],
      escapedChar: ["b'\\'\\u{1F600}'é", "'\\u{1F60}' x", "'\\u{1F600}' x", "'\\u{1F6000}' x", "'\\u{1F60000}' x", "let c = '\\x41'; fn f(a: u8) { a }"],
      newlineChar: ["b'\n'\\n'b", "let c = '\n'; fn f(a: u8) { a }", "let d = '\r'; let e = 'x';"],
      // skipSpace's six units, the vertical tab among them.
      verticalTab: [
        'fn\u000bf(a: u8) { a }', 'fn f\u000b(a: u8) { a }', 'fn f<T>\u000b(a: T) { a }', 'fn f() { let (a, b)\u000b= p; a }',
        'fn f() { match e { A(y) =>\u000b{ y }\u000b, B(z) => z } }', 'fn f(S\u000b{ x, y }: S) { x }', 'trait\u000bQ\u000b<X> { }',
      ],
      // identAt: a name starts with a letter or `_`.
      identDigit: ['trait 1 {', 'trait 1 { fn f(a: u8) {} }', 'fn 1(a: u8) { a }', 'fn f() { let A::1(x) = y; let B::_2(z) = w; }'],
      // angleClose stops at `;`, `{`, `}`.
      angleStops: ['fn f<;>() { x }', 'fn f<T;>(a: T) { a }', 'impl<T;> S { fn g(b: u8) {} }', 'fn f() { let A::<;>(x) = y; }', 'trait Q<T; > { }'],
      // walkTop: the `>` of `->` and `=>` closes no `<`.
      arrowInAngles: [
        'fn f(a: Box<dyn Fn() -> u8, b>, c: u8) { c }', 'fn f() { xs.map(|a: Box<dyn Fn() -> T, U>, c| c); }',
        'fn f() { let x: Box<dyn Fn() -> T, U> = y; let z: A<B => C, D> = w; }', 'fn f(a: F<G -> H>, b: u8) { b }',
      ],
      // splitTop: a blank last part is no part (a closure's one parameter, a tuple's fields).
      blankLastPart: [
        'fn f(a: u8, ) { a }', 'fn f() { xs.map(|a, | a); ys.map(|b,\n| b); }', 'fn f() { let (a, ) = p; let (b,\t) = q; }',
        'fn f() { match e { A(x, ) => x, B { y, } => y } }', 'fn f() { for (i, ) in xs { i } }',
      ],
      // topColon: a `:` beside another `:` is no type's.
      pathColons: ['fn f(:: f) { x }', 'fn f(a::b: u8, c: u8) { c }', 'fn f() { xs.map(|a::b| a); let S { x::y: z } = s; }', 'fn f(:a: u8) { a }'],
      // PATTERN_WORDS: `box`, `ref`, `mut` bind nothing.
      box: [
        'fn f() { |box | |_| { 1; } }', 'fn f() { let box x = y; match e { box b => b, Some(box c) => c } }', 'fn f(box: u8) { box }',
        'fn f() { xs.map(|box| box); let (box, ref, mut) = t; }',
      ],
      // A struct pattern's field: any `\w+`, a capital or a digit first too.
      structFieldCase: [
        'fn f() { let S { X: x, y: Y } = s; }', 'fn f() { match p { P { Z: z, _q: q, 0: r } => z } }',
        'fn f() { let Some { r: crate::X { X: acc }, acc: srv, .. }; }',
      ],
      // A slice pattern is entered, alone and nested.
      slicePattern: [
        'fn f() { let [a, b] = s; }', 'fn f() { let Foo(it, [v], mut acc) = x; }', 'fn f() { match s { [first, .., last] => first, [] => 0 } }',
        'fn f() { for [a, [b, c]] in xs { a } }', 'fn f() { if let Some([x]) = o { x } }', 'fn f([p, q]: [u8; 2]) { p }',
      ],
      // opensClosure's words before a `|`.
      closureWords: [
        'fn f() { let c = g(1, static|a| a); }', 'fn f() { let c = g(static |a| a, move |b| b, async |c| c); }',
        'fn f() { return |a| a; }', 'fn f() { let c = g(statics |a| a, xmove |b| b, 9move |c| c); }',
      ],
      // chainStart steps through `::`, `.`, `?`, `)` and `]`.
      chainPath: [
        'fn f() { a.b(A::B ().c(|x| x) }', 'fn f() { Vec::new().iter().map(|x| x); self::m()?.f(|y| y); }',
        'fn f() { a::b::c.d(|x| x); A :: B .e(|y| y); }', 'fn f() { (a).m(|x| x); [b]?.n(|y| y); }',
      ],
      // closureCallee's search back: within 4,000 units (3,999 found, 4,000 not), not past a `;`,
      // a `(` only, a lower-case method.
      calleeBack: [
        ...[3996, 3997, 3998, 3999].map((k) => spaced('fn f() { xs.map(', k, '|x| x) }')),
        ...[3996, 3997, 3998, 3999].map((k) => 'fn f() { xs.map(' + 'a + '.repeat(k / 4) + ' '.repeat(k % 4) + '|x| x) }'),
        'fn f() { xs.map(; |x| x) }', 'fn f() { xs.map(a; b, |x| x); xs.map((a; b), |y| y) }',
        'fn f() { xs.map(x.m { |x| x) }', 'fn f() { v.m[|x| x]; v.m{|y| y}; v.m(|z| z); }',
        'fn f() { opt.M(|x| x); a.Map(|y| y); a.m_1(|z| z); a._m(|w| w); a.Ü(|u| u); }',
      ],
      // bindPattern's tuple: a group followed by nothing but white space.
      tupleAlone: [
        'fn f() { a.b(let ().c(|x| x) }', 'fn f() { let (a, b) | c = p; if let (d) e = x { d } }', 'fn f() { let (a, b): (u8, u8) = p; }',
        'fn f() { match e { (a, b) if a => b, (c) => c } }', 'fn f() { let (a, b)  = p; let (c, d)\n= q; }',
      ],
      // The closing `|` is looked for within 2,000 units (1,999 found, 2,000 not).
      closureForward: [
        ...[1995, 1996, 1997, 1998].map((k) => spaced('fn f() { xs.map(|a', k, '| a) }')),
        ...[1993, 1994, 1995, 1996].map((k) => spaced('fn f() { xs.map(|a: (', k, ')| a) }')),
      ],
      // `|=` opens nothing; a `|` closes the list at `<` depth 0 or below.
      closureBars: [
        'fn f() { xs.map(|= f| x) }', 'fn f() { a |= b; let c = |=| 1; xs.map(|x| x); }',
        'fn f() { xs.map(|f >| x) }', 'fn f() { xs.map(|a, b> c| a); ys.map(|a > > b| b); zs.map(|a: A<B>| a); }',
      ],
      // A condition's `if`, `while` or `&&` within the 16 units before `let`.
      conditionWindow: [
        'fn f() { while\n\n\n\nlet (a, b) = it { a } }',
        ...[5, 6, 7, 13, 14, 15].map((k) => spaced('fn f() { if', k, 'let Some(x) = o { x } }')),
        ...[2, 3, 4, 10, 11, 12].map((k) => spaced('fn f() { while', k, 'let Some(x) = o { x } }')),
        ...[5, 6, 13, 14, 15].map((k) => spaced('fn f() { if a &&', k, 'let Some(x) = o { x } }')),
      ],
      // A `let`'s pattern ends at no `=` of `==`, `!=`, `<=`, `>=`, `=>`.
      letPatternEquals: [
        'fn f() { let a<= b; let c>= d; let e!= f; let g== h; let i => j; let k = 1; }',
        'fn f() { for Vec::<u8> { ref r#type, mut k, .. } in self.items { k } }', 'fn f() { if let a<= b = c { a } }',
      ],
      // A `match`: a scrutinee, its block before any `;` or `}`, an arm block's comma.
      matchForms: [
        'fn f() { match v match { A(x) => x } }', 'fn f() { match { A(x) => x } }', 'fn f() { match  { x => x } }',
        'fn f() { match v } { A(x) => x } }', 'fn f() { match v ; { A(x) => x } }',
        'fn f() { match e { A(x) => { x }, B(y) => y } }', 'fn f() { match e { A(x) => { x } B(y) => y } }',
        'fn f() { match e { A(x) => {x},, B(y) => y, C(z) => { z }\n, D(w) => w } }',
        // The comma after an arm block is passed, so a tuple arm after it is read as a tuple.
        'fn f() { match e { A(x) => { x }, (a, b) => a } }', 'fn f() { match e { A(x) => { x },(c) => c, B => { 0 }\n, (d, e) => d } }',
        'fn f() { match e { A(x) => { x } (a, b) => a } }',
      ],
      // Ambiguity is of one kind: alternatives that bind one name with one scope.
      ambiguousKind: [
        'fn f() { if let x = for x in v { x } }', 'fn f() { if let a = for a in b { a } { a } }',
        'fn f() { match e { A(x) | B(x) => x } }', 'fn f() { if let A(y) | B(y) = e { y } }', 'fn f() { let (A(z) | B(z)) = e; z }',
      ],
    };
    const texts = Object.values(groups).flat();
    expect(texts.length).toBeGreaterThan(100);
    expect(sameAsked([...texts, ...texts.map(crlf)])).toBeGreaterThan(80);
    // rustBoundsOf: lifetimes and `for<…>` (with or without white space before `<`) left out.
    const calls: Array<[string, Array<{ generics: string; where: string }>]> = [
      ['U', [{ generics: "U:'a + for", where: '' }]],
      ['T', [{ generics: "T: 'a + Send + 'b", where: "T: 'c + Sync" }]],
      ['_', [{ generics: "_ : for <'a> Tr<'a>", where: '' }]],
      ['T', [{ generics: "T: for <'a> Fn(&'a u8) + for  <'b>Tr + for<'c> G<'c> + for\n<'d> H", where: "T: for <'e> Into<U>" }]],
      ['T', [{ generics: "T: for 'a + fork<'b> X", where: '' }]],
    ];
    expect(kernelBounds(kernel(), calls)).toEqual(calls.map(([n, items]) => refBounds(mod, n, items)));
  }, 120_000);

  /**
   * The second set a review broke, and the pieces of the module broken one at a time beside them:
   * every unit `skipSpace` passes (and one it does not) in every place it is called, every stop of
   * `angleClose`, the arrows and comparisons in every list that counts `<`, white space around each
   * `::` of a path and a turbofish, a name that occurs earlier in its own pattern, the colons
   * before a callee's turbofish.
   */
  it('holds every unit, stop and form beside the pieces a review broke', () => {
    const fill = (template: string, gap: string): string => template.split('~').join(gap);
    const texts: string[] = [];
    // skipSpace: space, \n, \r, \t, \f, \v; U+00A0 is no unit of it.
    const skipped = [' ', '\n', '\r', '\t', '\f', '\v', '\u00a0'];
    for (const t of [
      'fn~f(a: u8) { a }', 'fn f~(a: u8) { a }', 'fn f<T>~(a: T) { a }', 'impl~<T> S<T> { fn g(b: T) {} }', 'trait~Q~<X> { fn h(c: X) {} }',
      'fn f() { let A~::~B(x) = y; let C::<u8>~::~D(z) = w; let E::~<u8>(v) = u; }', 'fn f() { let S~{ x } = s; let T~(y) = t; let U~@ V(z) = u; }',
      'fn f() { let~(a, b)~= p; let (c, d)~: (u8, u8) = q; a }', 'fn f() { let Some(x) = o else~{ return }~; x }',
      'fn f() { xs.map(|a|~{ a }); ys.map(|b|~-> u8 { b }); }', 'fn f() { match e { A(x) =>~{ x }~, (a, b) => a, B(y) =>~y } }',
      'fn f() { for~(i, x) in xs { i } for~<\'a> y in z {} }',
    ]) {
      for (const gap of skipped) texts.push(fill(t, gap), fill(t, gap + gap));
    }
    // The lists that count `<`: a function's parameters, a closure's, a field pattern's colon, a
    // `let`'s type; `=>`, `->`, `>=`, `<=`, `==` and `>>` in each.
    for (const t of [
      'fn f(a: A<B~C, d>, e: u8) { d }', 'fn f() { xs.map(|a: A<B~C, d>, e| e); }', 'fn f(S { x: A<B~C>, y }: S, z: u8) { y }',
      'fn f() { let s: A<B~C, D> = t; let u: E<F~G> = v; }', 'fn f() { let S { x: A<B~C>, y } = s; }',
    ]) {
      for (const op of ['=>', '->', '>=', '<=', '==', '>>', '<<', '>']) texts.push(fill(t, op));
    }
    // angleClose: `;`, `{`, `}` stop it, in each place it reads generics.
    for (const t of ['fn f<~>() { x }', 'fn f<T~>(a: T) { a }', 'impl<T~> S { fn g(b: u8) {} }', 'trait Q<X~> { fn h(c: u8) {} }', 'fn f() { let A::<T~>::B(x) = y; }']) {
      for (const stop of [';', '{', '}', '{}', 'a;b', 'a{b', 'a}b', '<>', '->']) texts.push(fill(t, stop));
    }
    // A name that occurs earlier in its own pattern's text (`r` in `ref`, `m` in `mut`).
    texts.push(
      'fn f() { let S { ref r } = s; let T { mut m } = t; let U { ref mut u } = v; let V { ref mut re } = w; let W { mut mu, ref e } = x; }',
      'fn f() { let (ref r, mut m, ref mut u, mut mu) = p; let (ref re,) = q; }', 'fn f(mut m: u8, mut mu: u8) { m }',
      'fn f() { xs.map(|mut m| m); ys.map(|mut mu| mu); let mut m = 1; let ref r = 2; let ref mut re = 3; let mut ut = 4; }',
      'fn f() { match e { S { ref r } => r, T(ref mut u) => u } }', 'fn f() { if let (mut m) = o { m } for mut mu in v {} }',
    );
    // One, two and three colons before a callee's turbofish, with white space around them.
    for (const colons of [':', '::', ':::', ' ::', ':: ', ' :: ', '', ': :']) texts.push(`fn f() { xs.m${colons}<T>(|x| x); ys.n ${colons}<T, U>(|y| y); }`);
    expect(texts.length).toBeGreaterThan(250);
    expect(sameAsked([...texts, ...texts.map(crlf)])).toBeGreaterThan(200);
  }, 120_000);

  /**
   * The module broken one piece at a time beyond the review: every comparison flipped, every
   * bound moved by one, every pattern piece, word and stop removed, one at a time. Each case here
   * is the text on which a break answered differently and no other case of this file did, cut
   * short, with its neighbours. (The breaks that can change no answer are listed in the document.)
   */
  it('holds every piece of the module broken one at a time', () => {
    const spaced = (head: string, k: number, tail: string): string => head + ' '.repeat(k) + tail;
    const groups: Record<string, string[]> = {
      // isIdentChar: ASCII letters, digits and `_` only (DEL, U+0080 and `~` are none).
      identChar: ['fn f() { let (a, \u007fx, \u0080y, ~z) = p; }'],
      // blankRustCode: a comment's nesting against a CR, `r` (after `b`) at the text's second unit
      // after a name unit (a string with `\"`, not a raw string), `'\u{…}'` one unit past the
      // window, `'\n'` as a char, a surrogate pair in quotes.
      blank: [
        '/*/*/*/\r', '/*/*/*/\r fn f(a: u8) { a }', ' r#""', ' r#"" fn f(a: u8) { a }', 'ar"\\" fn f(a: u8) { a } "', 'abr"\\" fn g(b: u8) { b } "',
        'cr"\\" fn h(c: u8) { c } "', "'\\u{1F600000}' x", "let c = '\\n'\"a b\"; fn f() {}", "'\\n'//c",
        "'\\n'a' b", "'😀'\"x\"", "'😀'a'", "let c = '😀'; fn f(a: u8) { a }",
      ],
      // angleClose at the end of the text and at its first unit.
      angleEnd: [' (b: u8) { b } fn f<T', '(b: u8) { b } fn f<;', 'fn g(b: u8) { b } fn f<T'],
      // isBindingName: a capital after the first unit.
      bindingName: ['|rT|', 'fn f() { xs.map(|rT| rT); ys.map(|aB, c| c); }'],
      // walkPattern: a group followed by a name, a name past a non-ASCII unit or a digit, struct
      // fields with and without white space, `_`, two spaces after `ref` and `mut`, a capital,
      // `Self`, `ref` alone, `@` without white space.
      patterns: [
        'fn f() { let [a]b = c; let (d)e = h; }', 'fn f() { let (a, éx, b9y) = p; }', 'async|r()c|', 'fn f() { let S {x, y} = s; let T {a: b} = t; }',
        'fn f() { let S {f:g} = s; }', 'fn f() { let S { _x, ref _y } = s; }', 'fn f() { let S { ref  r, mut  m } = s; }', '""{let]o{d)}}',
        'fn f() { let S { X, Self, ref } = s; }', 'fn f() { let S {a}b = s; }', 'for@T@e in{', 'fn f() { for x @ T @ e in v {} }',
      ],
      // opensClosure: the word before `|` within its window of 8 units, after a digit and `_`.
      closureWords: ['fn f() { let c = g(a12345move |x| x, a2345move |z| z, _move |y| y); }'],
      // readRustScopes: `fn` before a tab and a type name, `[…]` for parameters, `impl` after `,`,
      // `impl<…>` with nothing after it.
      items: ['fn\tS{}{', 'fn f[a: u8] { a } fn g{ }', 'unsafe,impl{', 'impl<T>{ fn g(b: u8) {} } impl<U>;'],
      // chainStart: groups at the start of the text, `]::`, `.0`, `:}`, a range's `..`.
      chains: [
        '()().h(|(o)|', '(a).m(|x| x); [b].n(|y| y);', ']::r.p(|a|', '.0.r[].h(|p|', 'p:}e.p(|a|',
        'fn f() { let r = a..b.m(|x| x); let s = 0..map(|y| y); let t = (0..n)..m(|z| z); }',
      ],
      // closureCallee: one colon and a name before a turbofish, a method past a non-ASCII unit, an
      // argument list opening with a comma or a group, a comma before a group or a comma.
      callee: [
        'fn f() { xs.m: <T>(|x| x); ys.n:u<T>(|y| y); }', '().pé::<>(|e|',
        'fn f() { xs.m(,|x| x); ys.n((a, b), |y| y); zs.o([a, b], c, |z| z); ws.p(a,(b, c), |w| w); vs.q(a,,|v| v); }',
      ],
      // A tuple's simple field: `_`, two names, a colon, white space of every kind after `ref` and `mut`.
      tupleFields: ['{let(_x)=', 'fn f() { let (ref  x, mut  y, ref\tz, mut\n w, ref mut  u) = p; }', '|(e x)|', 'match){(t:)=>'],
      // A parameter's `mut` with more than one unit of white space after it.
      params: ['fn f(mut  m: u8, mut\t\tn: u8) { m } fn g() { xs.map(|mut  x| x); }'],
      // A closure's `<` against `->` and `=>`.
      closureAngles: ['|m<->|', '|<{}=>(v){}|'],
      // `let`: `&&` before it, a type with nothing after its colon or ended by `}`, `:=`, `==`, `!=`, `<=`, `>=`,
      // `=>` and `===` in a type, two units after `ref`/`mut`, a condition without `=`, a value
      // opening with `{`, `(`, `;` or `&&`, the `else` window of 64 units at its bound, `}else`, `else{`.
      lets: [
        '{&&let x=', 'fn f() { let x:= 1; let y:(u8, u8) = p; let w:; let v:u8 = 1; let u:Vec<u8> = v; let z:"" = q; }', '{let g:=>', 'fn f() { let g: u8 }', '{let g:""}',
        'fn f() { let x: A==B = c; let y: A!=B = d; let z: A<=B = e; let w: A>=B = g; let v: A => B = h; let u: A===B = i; }',
        'fn f() { let ref  x = 1; let mut  y = 2; let ref\t\tz = 3; let ref mut  w = 4; x }', '{if let t}',
        'fn f() { if let Some(x) ={o} { x } if let Some(y) =(a; b) { y } while let Some(z) =;{ z } if let Some(w) =&&a { w } }',
        'fn f() { let x =; let y =(a; b); let z ={ c }; z }',
        ...[61, 62, 63, 64, 65].map((k) => spaced('fn f() { let x = if a { b }', k, 'else { c }; x }')),
        'fn f() { let x = if a { b }else { c }; x }', 'fn f() { let Some(x) = o else{ return }; x }',
      ],
      // `for`: `;` before `in`, a value opening with `(` or `[` right after `in`.
      fors: ['for;e in{', 'fn f() { for x in(xs) { x } for y in[ys] { y } }'],
      // `match`: a scrutinee of punctuation, an arm opening with a group, an arm with no pattern,
      // an arm right after a block arm's `}` or a comma, a group holding `=>`.
      matches: [
        'match:{S{u}=>', '""match m{(t=>', 'match m{l[=>', 'match t{(b=>', 'match={{s=>', 'match a{=>,q=>',
        'fn f() { match e { A(x) => {x}B(y) => y } }', 'fn f() { match e { A(x) => x,=> y, B(z) => z } match g { C(c) => c,[d => k] => d } }',
      ],
    };
    const texts = Object.values(groups).flat();
    expect(texts.length).toBeGreaterThan(70);
    expect(sameAsked([...texts, ...texts.map(crlf)])).toBeGreaterThan(50);
    // rustBoundsOf: `for<>`, a `for<…>` not at the start, a lower-case or `_` name, no bound after
    // the colon, a default after the bounds, a where clause's lower-case or `_` name, a lifetime before it.
    const calls: Array<[string, Array<{ generics: string; where: string }>]> = [
      ['T', [{ generics: 'T: for<> X', where: '' }]],
      ['T', [{ generics: "T: Tr<for<'a> X>", where: '' }]],
      ['t', [{ generics: 't: A', where: '' }]],
      ['T', [{ generics: 'T:', where: '' }]],
      ['T', [{ generics: 'T:=X', where: '' }]],
      ['T', [{ generics: 'T: A = B', where: '' }]],
      ['T', [{ generics: 'T: A =', where: '' }]],
      ['t', [{ generics: 't', where: 't: X' }]],
      ['_T', [{ generics: '_T: X', where: '' }]],
      ['_T', [{ generics: '_T', where: '_T: X' }]],
      ['_', [{ generics: '_', where: '_: X' }]],
      ['U', [{ generics: 'U', where: "'a U: X" }]],
    ];
    expect(kernelBounds(kernel(), calls)).toEqual(calls.map(([n, items]) => refBounds(mod, n, items)));
  }, 120_000);

  /**
   * The third set a review broke (a word taken out of a list, a walk's flag for `<` flipped, a stop
   * of a list taken out, a piece of `rustBoundsOf` or of `rustBindingAt`'s ambiguity taken out), and
   * every piece of the same kind beside them: every word of every list the module reads, in every
   * place a pattern stands; every walk with `<` and `>` in the place it walks; every stop of every
   * list reader; `rustBoundsOf` on every form of bound and where clause; every tie of bindings.
   */
  it('holds every word, flag, stop and bound form of the module', () => {
    const fill = (template: string, gap: string): string => template.split('~').join(gap);
    const texts: string[] = [];
    // Every word of PATTERN_WORDS (and words beside them) in every place a pattern stands.
    const places = [
      'fn f() { match o { ~ => 0, a => a } }', 'fn f() { match o { Some(~) => 0, (~, a) => a } }', 'fn f() { let (~, a) = p; let [~, b] = q; }',
      'fn f() { let S { ~ } = s; let T { ~, c } = t; let U { x: ~ } = u; }', 'fn f(~: u8, a: u8) { a }', 'fn f((~, a): (u8, u8)) { a }',
      'fn f() { xs.map(|~| 0); ys.map(|~, a| a); }', 'fn f() { let ~ = 1; let mut ~ = 2; }', 'fn f() { for ~ in v {} for (~, a) in w {} }',
      'fn f() { if let Some(~) = o { 0 } while let (~, a) = p { a } }', 'fn f() { let x @ ~ = v; let A::~(y) = w; }',
    ];
    const words = [
      'ref', 'mut', 'box', 'true', 'false', 'self', 'Self', 'crate', 'super', '_', 'ref mut', 'r#ref', 'truex', 'xfalse', 'crates', 'super_', '__', 'b',
      // Names that begin with `ref` or `mut`: the patterns' `ref\s+` and `mut\s+` must not take them.
      'refx', 'mutx', 'refmut', 'mutable', 'reference', 'ref mutx', 'refmutx', 'mut refx', 'ref  mut  x',
    ];
    for (const t of places) for (const w of words) texts.push(fill(t, w));
    // opensClosure's words and their neighbours; the words read by `wordAt` and by the patterns.
    for (const w of ['move', 'return', 'async', 'static', 'moves', 'xmove', 'returned', 'async_', 'Static', 'yield', 'unsafe', 'const']) {
      texts.push(`fn f() { let c = g(${w} |a| a); let d = ${w} |b| b; ${w}|c| c; }`);
    }
    for (const w of ['where', 'else', 'in', 'if', 'impl', 'trait', 'fn', 'let', 'for', 'match', 'while', 'unsafe', 'default']) {
      texts.push(`fn f<T>(a: T) ${w} T: X { let b = a ${w} c; for d ${w} e {} match g { h ${w} i => h } }`, `${w} f() {} x${w} g(a: u8) {} ${w}x h(b: u8) {}`);
    }
    // Every list reader and walk, with each stop, arrow, comparison and bracket in its place: the
    // walks that count `<` and those that do not, each read the other way would differ here.
    const readers = [
      'fn f() { xs.map(|a ~ b| a); }', 'fn f() { let a ~ b = c; let d = 1; }', 'fn f() { let a: T ~ U = c; let d = 1; }', 'fn f() { let a = b ~ c; let d = 1; }',
      'fn f() { if let Some(a) = b ~ c { a } }', 'fn f() { while let Some(a) = b ~ c && d { a } }', 'fn f() { for a ~ b in c { a } }', 'fn f() { for a in b ~ c { a } }',
      'fn f() { match a ~ b { x => x } }', 'fn f() { match e { x => a ~ b, y => y } }', 'fn f() { match e { x if a ~ b => x, y => y } }',
      'fn f(a: A ~ B, c: u8) { c }', 'fn f() { v.f(a ~ b, |x| x); }', 'fn f() { let (a ~ b, c) = p; let [d ~ e, g] = q; }', 'fn f() { let S(a ~ b, c) = p; }',
      'fn f() { let S { a: A ~ B, c } = s; }', 'fn f(S(a ~ b, c): S) { c }', 'fn f(Foo::<T ~ X>(a): u8) { a }', 'fn f() { xs.map(|a: A ~ B, c| c); }',
    ];
    const gaps = [';', ')', ']', '}', ',', '=', '{', '<', '>', '< >', '> <', '->', '=>', '<=', '>=', '|', '&&', 'in', 'if', 'else', ':', '::', '<T: X>', '<A, B>'];
    for (const t of readers) for (const g of gaps) texts.push(fill(t, g));
    texts.push(
      'fn f(Foo::<T: X>(a): u8) {}', 'fn f() { v.f(a < b, |x| x) }', 'f(|x ; y| z)', 'match o{x=><,', 'match o{true=>', 'match o{false=>', 'match o{crate=>', 'match o{super=>',
      'fn f() { let x: Box<dyn Iterator<Item = u8>> = v; let y: A<B = C> = d; }', 'fn f() { let x = a < b; let y = c > d; let z = 1; }',
      // A struct field with no name before its colon; nested turbofish generics before a callee;
      // a typed pattern as a closure's one parameter; more than one unit of white space after `let`.
      'fn f() { let S { : x } = s; let T { : y, z } = t; }', 'fn f() { xs.m::<Vec<u8>>(|x| x); ys.n::<A<B<C>>, D>(|y| y); }',
      'fn f() { xs.map(|(a, b): (u8, u8)| a); ys.map(|S { c }: S| c); zs.map(|[d]: [u8; 1]| d); }',
      'fn f() { let  x = 1; let\n\ty = 2; let \t z: u8 = 3; }',
      // A second `where`; `<` after a condition's `&&` and before a guard's `if`; `let` without `=`
      // whose type holds `<`; `else` followed by no block, and blocks left open.
      'impl<T> S<T> where T: A where T: B { fn g(a: u8) {} } fn h<T>(b: T) where T: A where T: B { b }',
      'fn f() { if let Some(x) = o && a < b { x } while let Some(y) = p && c > d { y } }', 'fn f() { match e { a < b if c => a, d > g if h => d } }',
      'fn f() { let x: A<B; let y = 1; }', 'fn f() { let x: A < B; let y = 1; y }', 'fn f() { let Some(x) = o else (a); x }', 'fn f() { let Some(x) = o else [a]; x }',
      'fn f() { let Some(x) = o else { return', 'fn f() { match e { A(x) => { x', 'fn f() { match e { A(x) => { x }', 'fn f() { let ((a), b) z = p; let S(a, (b = q; }',
      // A `let` without `=` whose type holds `;` or `}` inside `<…>`; a group followed by a name
      // inside a tuple struct's or a struct's field.
      'fn f() { let x: A<B; C>; x }', 'fn f() { let y: A<B } C>; y }', 'fn f() { let S((a) b, c) = p; let T { x: [d] e } = t; let U(V((g) h)) = u; }',
    );
    // rustBindingAt's ties: two bindings of a name with the same scope, of each kind.
    texts.push(
      'fn f() { let x = 1; let x = 2; x }', 'fn f() { let (x, x) = p; x }', 'fn f() { match e { A(x) | B(x) => x, (y, y) => y } }',
      'fn f() { if let A(x) | B(x) = e { x } }', 'fn f() { for (x, x) in v { x } }', 'fn f(x: u8, x: u8) { x }', 'fn f() { xs.map(|x, x| x); }',
      'fn f() { let x = 1; { let x = 2; x } x }', 'fn f() { let S { x, y: x } = s; x }', 'fn f() { let x = 1; let y = 2; let x = 3; x }',
    );
    expect(texts.length).toBeGreaterThan(600);
    expect(sameAsked([...texts, ...texts.map(crlf)])).toBeGreaterThan(300);
    // rustBoundsOf on every form of bound and where clause, for several names.
    const generics = ['', 'T', 'T:', 'T : X', 'T: X', 'T:X', 'T :X', 'T\t:\nX', 'T: ?Sized', "T: 'a", "T: for<'a> X", "T: for<'a> + X", "T: for<> X", 'T: X + Y', 'T: X = D', 'T = D', 'T: = D', 'U: X', 'T: X, U: Y', "T: 'a + X + ?Sized + for<'b> Y<'b>", 'T: Tr<A, B> + C'];
    const wheres = ['', 'T: Y', 'T : Y', 'T:Y + Z', 'U: Z', "'a: 'b", 'T: ?Sized', "for<'a> T: X", 'T::A: B', 'T: Y, U: Z', 'U: Z, T: Y', 'T:', 'T'];
    const calls: Array<[string, Array<{ generics: string; where: string }>]> = [];
    for (const name of ['T', 'U', 't', '_']) for (const g of generics) for (const w of wheres) calls.push([name, [{ generics: g, where: w }]]);
    for (const g of generics) calls.push(['T', [{ generics: g, where: 'T: A' }, { generics: 'U', where: 'T: B' }]]);
    expect(kernelBounds(kernel(), calls)).toEqual(calls.map(([n, items]) => refBounds(mod, n, items)));
    // The same through the text: a function's generics and where clause.
    const fnTexts = generics.flatMap((g) => wheres.map((w) => `fn f<${g}>(t: T) ${w ? 'where ' + w : ''} { t }`));
    sameAsked([...fnTexts, ...fnTexts.map(crlf)]);
  }, 120_000);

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
      // 5, where a timer's noise would decide the ratio. A measurement can be slowed by the
      // machine (a pause of tens of milliseconds inside one call, or a machine under a load of
      // sixty): a step that looks over its limit has that size, and the one before it, measured
      // again until it does not, six times more at most, and a bound twice more; each is judged
      // by the least of its measurements, which a quadratic port does not escape.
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
        for (let again = 0; again < 6 && ratio(i) >= 10; again++) (measure(i - 1), measure(i));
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
