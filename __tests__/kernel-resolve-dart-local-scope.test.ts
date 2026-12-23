/**
 * dart-local-scope.ts (src/resolution/) in the native kernel
 * (codegraph-kernel/src/resolve/dart_local_scope.rs), function for function, through
 * `debugResolveLookup('dart…', …)` (docs/design/kernel-resolution.md, "Dart's local scopes").
 *
 * - The written cases: every text, gate question and isDartLocallyBound question the reference's
 *   own tests hand the module (`fixtures/kernel-resolve/dart-local-scope-cases.json`, captured
 *   from those test files), as written and with CRLF line ends, the lines split both ways.
 * - Every quirk the port's comment lists, every hand-written pattern against V8, the scopes'
 *   "not exact" bound, a small enumeration of the scope vocabulary in each place the reader
 *   looks, random texts, and texts of megabytes on every growth shape, bounded in time and held
 *   to the reference on a small copy (the reference never gets the large one).
 *
 * The reference is the module's TypeScript transpiled as the build compiles it, evaluated with
 * its inner functions handed out (scripts/resolve-dart-scopes-lib.mjs). Skipped when no kernel is
 * built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  PATTERNS, PATTERN_VOCAB, VOCAB, FRAGMENTS, crlf, damaged, enumerate, gateQueries, kernelBlank, kernelBound, kernelGate, kernelNameColumn,
  kernelPattern, kernelScopes, kernelTime, kernelTimeOn, frameGate, randomText, refBound, refGate, refNameColumn, refScopes,
  referenceFromSource, rng, tokenStarts,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-dart-scopes-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

interface Gate { language: string; kind: string; name: string; line: number; column: number }

// CODEGRAPH_DART_SCOPE_REFERENCE names another copy of the module to hold the port to: a copy with
// one piece of the reference broken on purpose, to show that this file notices it.
const REFERENCE_SOURCE = process.env.CODEGRAPH_DART_SCOPE_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'dart-local-scope.ts');
const R = referenceFromSource(fs.readFileSync(REFERENCE_SOURCE, 'utf8'), ts, createRequire(__filename));

/** Odd numbers a caller may hand in for a line, a column or an offset. */
const ODD_NUMBERS = [-1, -0, 0.5, 1.5, NaN, Infinity, -Infinity, 1e300, 2 ** 53];

describe.skipIf(!kernelBuilt)('Dart local scopes in the native kernel', () => {
  const kernel = () => getKernel()!;

  /** Every question on a text: its scopes, then (if it binds anything) the questions at every offset and identifier. */
  function same(text: string, extraGate: Gate[] = [], extraBound: Array<[string, number]> = []): { bound: boolean; notExact: boolean } {
    const ref = refScopes(R, text);
    const port = kernelScopes(kernel(), [text])[0];
    if (ref === 'throw') {
      expect(port, `the reference throws: ${JSON.stringify(text.slice(0, 200))}`).toBe('null');
      return { bound: false, notExact: true };
    }
    if (port === 'null') return { bound: false, notExact: true };
    expect(port, JSON.stringify(text)).toBe(ref);
    expect(kernelBlank(kernel(), 'literals', [text])[0]).toBe(R.blankDartLiterals(text));
    expect(kernelBlank(kernel(), 'types', [text])[0]).toBe(R.blankTypeArguments(text));
    const names: Array<[string, Array<[number, number, number]>]> = JSON.parse(ref).names;
    const bq: Array<[string, number]> = [...extraBound];
    const offsets = [...tokenStarts(text), ...ODD_NUMBERS, text.length, text.length + 1];
    for (const [n, scopes] of names) {
      for (const x of offsets) bq.push([n, x]);
      for (const [s, e] of scopes) for (const x of [s - 1, s, e, e + 1, s + 0.5]) bq.push([n, x]);
    }
    bq.push(['nothing', 0], ['', 0], ['\ud800', 1]);
    expect(kernelBound(kernel(), text, bq), JSON.stringify(text)).toBe(refBound(R, text, bq));
    const gq: Gate[] = [...gateQueries(text), ...extraGate];
    for (const m of [0, 1]) expect(kernelGate(kernel(), text, m, gq), `${JSON.stringify(text)} lines ${m}`).toBe(refGate(R, text, m, gq));
    return { bound: names.length > 0, notExact: false };
  }

  it('gives the reference answer on every input of the reference tests, as written and with CRLF', () => {
    const file = path.join(__dirname, 'fixtures', 'kernel-resolve', 'dart-local-scope-cases.json');
    const { texts, gates, bounds } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      texts: Record<string, string>;
      gates: Record<string, Gate[]>;
      bounds: Record<string, Array<[string, number | string]>>;
    };
    const num = (x: number | string): number => (typeof x === 'string' ? Number(x) : x);
    let bound = 0;
    for (const [id, text] of Object.entries(texts)) {
      const g = (gates[id] ?? []).map((q) => ({ ...q, line: num(q.line), column: num(q.column) }));
      const b = (bounds[id] ?? []).map(([n, at]) => [n, num(at)] as [string, number]);
      if (same(text, g, b).bound) bound++;
      same(crlf(text), g, b);
    }
    expect(Object.keys(texts).length).toBeGreaterThan(50);
    expect(bound).toBeGreaterThan(30);
  }, 120_000);

  it('keeps every quirk of the reference', () => {
    const texts = [
      // A string's quotes stay; an escape skips the next unit, a line end too; raw strings.
      "void f(a) { var s = 'x\\\ny'; a(); }",
      "void f(a) { var s = r'\\'; a(); }",
      "r'x' void f(a) { a(); }",
      "void f(a) { var s = xr'\\'; a(); }",
      "void f(a) { var s = '${a + '{'}'; a(); }",
      "void f(a) { var s = '''${'${a}'}'''; a(); }",
      // Block comments nest; a single-quoted string ends at the line's end.
      'void f(a) { /* /* */ a(); */ a(); }',
      "void f(a) { var s = 'open\n a(); }",
      // Type arguments: 400 units, `=>`, glued, before `(`, `[`, `{`, `.`.
      'void f(a) { List<int> x = a; x(); }',
      'void f(a) { var x = a < b > (c); x(); }',
      'void f(a) { var x = <int>[]; x(); }',
      `void f(a) { Map<${'int, '.repeat(90)}int> x = a; x(); }`,
      'void f(a) { var g = <T>(T t) => t; g(); }',
      'void f(a) { x = a < b && c > d; }',
      // Brackets: a stray close, an unclosed body binds no parameter.
      'void f(a) { ) a(); }',
      'void f(a) { a(); ',
      'void f(a) ] { a(); }',
      // async / sync* inside the 8-unit window.
      'f(a) async { a(); }',
      'f(a) async   * { a(); }',
      'f(a) async    * { a(); }',
      'f(a) asyncX { a(); }',
      'f(a) sync* { a(); }',
      'f(a) sync   * { a(); }',
      'f(a) sync    * { a(); }',
      // for heads, `in` as a whole word, var/final without a boundary.
      'void g() { for (variable (a) in xs) a(); }',
      'void g() { for (final x$in in xs) x(); }',
      'void g() { for (var i = 0, j = n; i < j; i++) j(); }',
      'void g() { for (x in xs) x(); }',
      'void g() { for (final (a, b) in ps) b(); }',
      'void g() { for (int i = 0; ; ) i(); }',
      // splitParameters: the last close of the whole list, the rest dropped.
      'void f(int a, {int b} , int c) { c(); }',
      'void f({int a}, [int b]) { b(); }',
      'void f([int a = const [1], int b]) { b(); }',
      'void f(@A(1) int a, @B.c d, void cb(int x)) { cb(); }',
      'void f(int 9abc) { abc(); }',
      // Pattern variables: `$when`, `?`, `when`, `&&`.
      'void g() { switch (v) { case final x$when)   : x$(); } }',
      'void g() { switch (v) { case final x$when y: x$(); } }',
      'void g() { switch (v) { case final x$when ; x$(); } }',
      'void g() { switch (v) { case final x$when$z ; x$(); } }',
      'void g() { if (v case final y?) y(); }',
      'void g() { if (v case final Foo? y) y(); }',
      'void g() { if (v case final y when y > 0) y(); }',
      'void g() { if (v case (final a && final b)) a(); }',
      // Destructuring: `=` within 3 units, `)  =>`, `varFoo(`.
      'void g() { final (a, b) = r; a(); }',
      'void g() { final (a, b)   = r; a(); }',
      'void g() { final (a, b)  => r; a(); }',
      'void g() { varFoo(a) = r; a(); }',
      'void g() { var Point(:x, :y) = p; x(); }',
      // A declaration's type: any word but a keyword.
      'void g() { foo x; x(); return y; }',
      'void g() { Foo? x; x(); }',
      'void g() { void Function() x = f; x(); }',
      // TYPE_BODY_HEAD: an annotation's name gives back to a keyword.
      '@fooclass { int a = 1; a(); }',
      '@a.mixin { int a = 1; a(); }',
      '@A(x(1)) abstract base class C { int a = 1; }',
      'sealed interface class C { int a = 1; void m(b) { b(); } }',
      // Constructors and initializer lists.
      'class C { C(this.a) : b = a, super(a) { a(); } }',
      'class C { const C.named(int x) : y = x; }',
      'class C { C(x) : _m = {} { x(); } }',
      'class C { _C(x) : y = x { x(); } }',
      'var r = c ? f(x) : y; void g(x) => x();',
      // Local functions, catch.
      'void g() { int make() => 2; make(); }',
      'void g() { void h(int z) { z(); } h(1); }',
      'void g() { try { } on Foo catch (e, s) { s(); } }',
      'void g() { try { } catch (_) { } }',
      // Calls through a member, across a line, a comment kept on a CRLF line.
      'void g(a) {\n  x.\n  a();\n}',
      'void g(a) {\n  x. // c\n  a();\n}',
      'void g(a) {\n  x. // c\r\n  a();\r\n}',
      'void g(a) {\n  "//". \n  a();\n}',
      'void g(a) { this.a(); ..a(); a(); }',
      // Non-ASCII before a name: a column counted in bytes.
      "void g(a) { var é = 'ü'; a(); a(); }",
      "void g(a) { '😀'; a(); }",
      // Lone surrogates, U+2028, NUL.
      'void g(a) { \ud800 a(); }',
      'void g(a) { a(); }',
      'void g(a) {\0a();}',
    ];
    for (const t of texts) {
      same(t);
      same(crlf(t));
    }
    // A few answers written down, so a reader sees what the reference does.
    const scopesOf = (t: string) => JSON.parse(refScopes(R, t)).names as Array<[string, unknown]>;
    expect(scopesOf('void g() { switch (v) { case final x$when ; x$(); } }').map((n) => n[0])).toContain('x$');
    expect(scopesOf('@fooclass { int a = 1; }')).toEqual([]);
    expect(scopesOf('void f(a) { a(); ').map((n) => n[0])).toEqual([]);
    expect(scopesOf('void g() { final (a, b)  => r; }').map((n) => n[0])).toEqual(['a', 'b']);
  });

  it('notices each piece of the reference that decides an answer, read on its own', () => {
    // Texts on which one rule of the reference alone decides the scopes or the blanking: each would
    // read differently were that rule changed (a review broke the reference one rule at a time and
    // found these; the first of each group is its shortest text).
    const texts = [
      // `while` heads an expression, not a parameter list.
      "@fooclass { Fox$;\ny = '''m\ncb()''';\n{ while (_p()) { 1; }\n  var Foo(:cb, y: e) = set; } }",
      'void g() { while (cb) { cb(); } }',
      'void g() { do { } while (cb); while (k) => k(); }',
      // `assert(…)` and `this.named(…)` in an initializer list are calls; so are `super(…)` and `super.named(…)`.
      "void in() { assert(i) => c<int>(2); } typede}f F = var;",
      'class C { C(ok) : assert(ok) { ok(); } }',
      "mixin M { C(_, @A(f(1)) x) : this.named(x$) { /* { /* a1( */ } */ } }",
      'class C { C(x) : this.named(x) { x(); } C.b(y) : super.named(y) { y(); } C.c(z) : super(z) { z(); } }',
      // An `external` (or `const`) constructor's head before `:`.
      "enK {a, b; external C() : x = 1; }",
      'class C { external C(int a) : b = a; const C.n(int c) : d = c; }',
      // A brace after a quote, `)` or `]` in an initializer list is the body.
      "C(this.a) : '' { a(); }",
      "class C { C(this.a) : s = 'x' { a(); } C.d(this.b) : t = \"y\" { b(); } C.e(this.c) : u = [1] { c(); } }",
      // An annotation's arguments are blanked with it (a `=` inside them cuts nothing).
      "final of(@A(x = 1) cb, @a.Bref) => {'k': b};",
      'void f(@A(x = 1) int cb, @B.c(y: 2) z) { cb(); z(); }',
      // `in` needs a word boundary before it.
      "void g() { for (f mixin) { a(); } b(); }",
      'void g() { for (final rin in xs) rin(); for (var cabin in ys) cabin(); for (f mixin) {} }',
      // A typed `for` variable, with type arguments, nullable, qualified.
      "int on(_) => [for (Map<String, List<int>> a in c<int>(2)) of.c()];",
      'void g() { for (int i in xs) i(); for (Foo? f in fs) f(); for (p.Bar b in bs) b(); for (Map<String, int> m in ms) m(); }',
      // `late` declares in a `for` head; `==` and `=>` assign nothing there.
      "void g() { for (late=) { a(); } b(); }",
      "void g() { for (late=>) { a(); } b(); }",
      'void g() { for (late = 0; ;) late(); for (var i = 0, j == k; ;) { j(); } for (var f => 1; ;) f(); for (int n = 0, m = 1; ;) m(); }',
      // Only the clause before the first `;` declares: a later clause, with or without a
      // declaration of its own, binds nothing.
      'void g() { for (var i = 0; j = 1; ) { j(); } }',
      'void g() { for (int a = 0, b = 1; c = 2; d = 3) { c(); d(); } }',
      'void g() { for (; e = 1; f = 2) { e(); f(); } for (g = 0; var h = 1; final k = 2) { g(); h(); k(); } }',
      'void g() { for (var p = 0; ; q = 1) q(); for (final r = 0;;) r(); for (s = 0, t = 1; ; ) { s(); t(); } }',
      // `late` is no type: alone, with `final`, with a type, with and without a value.
      'void g() { late a; a(); }',
      'void g() { late b = 1; b(); late final c = 2; c(); late int d; d(); late final int e = 3; e(); late var f; f(); }',
      'class C { late int x; late final y = 1; void m() { late z; z(); } }',
      // A destructuring's names: not a type before a name, not a field name before `:`.
      "typedef F = T;\r\noclass { var {'a':$ set} = a\\; }",
      "int b(_r) { var Foo(:xy: e) = ref; }",
      'void g() { var (int a, String b) = r; int(); var Point(x: px, y: py) = p; x(); px(); final [Foo c, d] = l; Foo(); }',
      // `?` after `)` ends a declaration's type (a nullable function type).
      "vo main() { R Function(A a, {B? b})?\ta1 = super.make(1);yield i; }",
      'void g() { void Function()? cb = f; cb(); int? n; n(); List<int>? l = []; l(); }',
      // Type arguments: before `.`, within 400 units only, never leaving a parenthesis open.
      "<>.",
      'void g(a) { var x = c <int> .d; var y = c <int> (e); var z = c <int> [0]; var w = c <int> {}; a(); }',
      "typedef F = Map<String, List<int>, List<int>, t<int>, List<int>, List<i>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, List<int>, int>;",
      `void g(a) { var m = Map<${'int, '.repeat(55)}int>(); var n = Map<${'int, '.repeat(85)}int>(); a(); }`,
      "List<(> g(a) { a(); }",
      'void g(a) { Map<(int> x; Map<int)> y; Map<{int> z; a(); }',
      // Type arguments: no `=>` (a `>` after `=`), no `[` or `]` inside, glued after `$` too.
      'void g(a) { h(c <d=> (e)); var k = c < d => (e); a(); }',
      'void g(a) { Map<int[]> x = a; x(); List<int>[] y; }',
      'void g(a) { var x = $<int> y; var z = a$<int> w; a(); }',
      // A parameter: its default cut at the first `=`; a function-typed parameter's whole group;
      // a name with digits; annotations with arguments.
      'void f([bool a = x == y], {int b = c = d}) { a(); b(); }',
      'void f(void cb(int Function(int) g), int Function(int)? h) { cb(); h(); Function(); }',
      'void f(int a1, b2c, [int d3e4]) { a1(); b2c(); d3e4(); }',
      // A `for` head's declared variable after `const` and a type.
      'void g() { for (const int x in xs) x(); for (final Foo? y in ys) y(); for (var z in zs) z(); }',
      // Only `Function(…)` before a name types it among groups; a built-in word types nothing.
      'void g() { foo(a) x = 1; x(); Function(int) y = f; y(); required z = 1; z(); covariant w = 2; w(); }',
      // Every modifier a type body's head may hold.
      'augment class C { int a = 1; void m(b) { b(); } } base mixin M { int c = 1; } sealed class S { int d = 1; } abstract interface class I { int e = 1; } final class F { int f = 1; }',
      // A dot with blanks after it ends a line, on the line before and before the name.
      'void g(a) {\n  x. a();\n  y. \n  a();\n  z.\t\n  a();\n}',
      // Blanks between a list and its body other than ASCII ones.
      'void f(a)\n{ a(); }',
      'void f(a)\u00a0{ a(); } void g(b)\u000c{ b(); } void h(c)\u2028{ c(); } void k(d)\ufeff{ d(); }',
    ];
    for (const t of texts) {
      same(t);
      same(crlf(t));
      // Each inside a function body, where a local binds.
      same(`void outer() {\n${t}\n}`);
    }
  });

  it('answers every column and line a caller may hand in as the reference does', () => {
    const text = "void g(a, b) {\n  a(); b(a); x.a();\n  é a ü a;\n}\n";
    const qs: Gate[] = [];
    for (const name of ['a', 'b', 'g', 'x']) {
      for (const line of [1, 2, 3, 4, 5, 0, ...ODD_NUMBERS, 2.5]) {
        for (const column of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 20, ...ODD_NUMBERS, 2.5, -3, 3.0000001]) {
          for (const kind of ['calls', 'function_ref', 'references']) qs.push({ language: 'dart', kind, name, line, column });
        }
      }
    }
    qs.push({ language: 'typescript', kind: 'calls', name: 'a', line: 2, column: 2 }, { language: 'dart', kind: 'calls', name: 'a.b', line: 2, column: 2 });
    for (const t of [text, crlf(text)]) {
      for (const m of [0, 1]) expect(kernelGate(kernel(), t, m, qs)).toBe(refGate(R, t, m, qs));
    }
    // nameColumn alone: the fast paths, the nearest whole word, ties, odd numbers.
    const lines = ['a a a', 'xa a ax a', 'é a', 'ab', '', 'a'.repeat(5) + ' a', '$a a$ a'];
    const cq: Array<[string, string, number]> = [];
    for (const l of lines) for (const n of ['a', 'ab', 'a$']) for (const c of [-2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 1.5, 2.5, ...ODD_NUMBERS]) cq.push([l, n, c]);
    expect(kernelNameColumn(kernel(), cq)).toEqual(refNameColumn(R, cq));
  });

  it('holds every hand-written pattern to V8', () => {
    for (const [id, f] of Object.entries(PATTERNS) as Array<[string, (t: string) => string]>) {
      const vocab: string[] = PATTERN_VOCAB[id];
      const texts: string[] = [];
      for (let k = 0; k <= 4; k++) enumerate(vocab, k, '', (s: string) => texts.push(s));
      const rand = rng(7 + id.length);
      for (let k = 0; k < 2000; k++) texts.push(randomText(rand, vocab, 30));
      const got = kernelPattern(kernel(), id, texts);
      const bad = texts.map((t, i) => [t, f(t), got[i]]).filter(([, a, b]) => a !== b).slice(0, 3);
      expect(bad, id).toEqual([]);
    }
  }, 60_000);

  it('is not exact where the reference would meet the stack, and only there', () => {
    // 256 levels of optional groups are read; 257 are not exact (the reference throws near 4,600).
    const deep = (n: number) => `void f(${'['.repeat(n)}a${']'.repeat(n)}) { a(); }`;
    expect(kernelScopes(kernel(), [deep(256)])[0]).toBe(refScopes(R, deep(256)));
    expect(kernelScopes(kernel(), [deep(257)])[0]).toBe('null');
    expect(refScopes(R, deep(257))).not.toBe('throw');
    expect(refScopes(R, deep(100_000))).toBe('throw');
    expect(kernelScopes(kernel(), [deep(100_000)])[0]).toBe('null');
    // 16,384 items spread from a group are read; one more is not exact (the reference throws near 110,000).
    const wide = (n: number) => `void f({${'int a, '.repeat(n)}}) { a(); }`;
    expect(kernelScopes(kernel(), [wide(16_384)])[0]).toBe(refScopes(R, wide(16_384)));
    expect(kernelScopes(kernel(), [wide(16_385)])[0]).toBe('null');
    // An item of the outer list does not count towards the spread.
    const mixed = `void f(${'int b, '.repeat(20_000)}{int a}) { a(); }`;
    expect(kernelScopes(kernel(), [mixed])[0]).toBe(refScopes(R, mixed));
  }, 60_000);

  it('gives the reference answer on short texts of the scope vocabulary in every place the reader looks', () => {
    const wraps = ['@@', 'void g(@@) {}', 'void g() { @@ }', 'void g() { for (@@) {} }', 'class C { C(@@) : x = 1 {} }', 'void g() { f((@@) { x(); }); }', 'class C { @@ }', 'void g() { var (@@) = r; }'];
    let n = 0;
    for (const w of wraps) {
      for (const gap of ['', ' ', '\n']) {
        const texts: string[] = [];
        enumerate(VOCAB, w === '@@' ? 2 : 1, gap, (s: string) => texts.push(w.replace('@@', () => s)));
        const ports = kernelScopes(kernel(), texts);
        texts.forEach((t, i) => {
          n++;
          expect(ports[i], JSON.stringify(t)).toBe(refScopes(R, t));
        });
      }
    }
    expect(n).toBeGreaterThan(10_000);
    // With every question on those that bind something, for the place a parameter list is.
    enumerate(VOCAB, 1, ' ', (s: string) => same(`void g(${s} a) { a(); ${s}(); }`));
  }, 60_000);

  it('gives the reference answer on random and damaged texts, the lines split both ways', () => {
    const rand = rng(11);
    let bound = 0;
    for (let k = 0; k < 1500; k++) {
      const t = k % 2 === 0 ? randomText(rand, VOCAB, 40) : randomText(rand, [...FRAGMENTS, ...VOCAB], 30);
      if (same(t).bound) bound++;
    }
    expect(bound).toBeGreaterThan(100);
    const own = fs.readFileSync(path.join(__dirname, 'fixtures', 'kernel-parity', 'torture.dart'), 'utf8');
    for (const t of [own, crlf(own), ...damaged(own, rng(3))]) same(t);
  }, 60_000);

  it('reads megabytes in time in proportion to their size, on every growth shape', () => {
    // Whole pieces, never cut: a cut piece can change what the text binds (`int a1, in` binds no
    // `int`, `int a1, int` does), and with it which questions reach the line's word index.
    const rep = (n: number, f: (i: number) => string) => {
      let s = '';
      for (let i = 0; s.length < n; i++) s += f(i);
      return s;
    };
    const shapes: Record<string, (n: number) => string> = {
      'many small functions': (n) => rep(n, (i) => `int f${i}(int a, int b) { final c = a + b; return c; }\n`),
      'one function of locals': (n) => 'void f() {\n' + rep(n, (i) => `  final a${i} = ${i};\n`) + '}\n',
      'closures in closures': (n) => {
        const d = Math.floor(n / 24);
        return 'void f() {\n' + 'g((a) { h((b) { '.repeat(d) + 'x();' + ' }); });'.repeat(d) + '\n}\n';
      },
      'nested blocks': (n) => {
        const d = Math.floor(n / 30);
        return 'void f() {\n' + '{ final x = 1; if (x) '.repeat(d) + '{}' + ' }'.repeat(d) + '\n}\n';
      },
      'unclosed braces': (n) => rep(n, (i) => `void f${i}(int a) { final b = a; `),
      'stray closes': (n) => '{ '.repeat(Math.floor(n / 4)) + ') '.repeat(Math.floor(n / 4)),
      'nested block comments': (n) => '/*'.repeat(Math.floor(n / 4)) + '*/'.repeat(Math.floor(n / 4)),
      'interpolations in interpolations': (n) => {
        const d = Math.floor(n / 12);
        return "void f(a) { var s = '" + "${a + '".repeat(d) + 'x' + "'}".repeat(d) + "'; }";
      },
      'one long line': (n) => rep(n, (i) => `int f${i}(int a) => a + ${i}; `),
      'for heads without bodies': (n) => 'void f() {\n' + rep(n, () => 'for (final x in xs) ') + ';\n}\n',
      'runs of <': (n) => 'void f(a) {\n' + rep(n, () => 'a < b < c < d ') + '\n}\n',
      'a class of fields': (n) => 'class A {\n' + rep(n, (i) => `  int f${i} = ${i};\n`) + '}\n',
      'a parameter list': (n) => 'void f(' + rep(n, (i) => `int a${i}, `) + ') { a0(); }\n',
      'blanks after a declaration': (n) => 'void f(a) {\n  a();\n  final Foo' + ' '.repeat(n),
      'a for head of blanks': (n) => 'void f(a) { a(); for (int' + ' '.repeat(n) + '= 0;;) {} }',
      'declarations each before 100 blanks': (n) => 'void f() {\n' + rep(n, () => 'case final Foo' + ' '.repeat(100) + '\n') + '}\n',
      'arrow bodies without an end': (n) => 'void f() {\n' + rep(n, (i) => `g${i}(a) => a `) + '\n}\n',
      'pattern variables in deep parens': (n) => {
        const d = Math.floor(n / 4);
        return 'void f() { switch (v) { case ' + '('.repeat(d) + rep(Math.floor(n / 2), () => 'final x, ') + ')'.repeat(d) + ': x(); } }';
      },
    };
    // Four times the text each step: about four times the time (linear), never the square's
    // sixteen. A time under 5 ms counts as 5, where a timer's noise would decide the ratio. A
    // measurement can be slowed by the machine (a pause of tens of milliseconds inside one call,
    // another job on the same core, or a machine under a load of sixty): a step or a bound that
    // looks at or over its limit has that size, and the one before it, measured again until it does
    // not, six times more at most, and is judged by the least of each. A port gone quadratic does
    // not escape that way: its least is still about sixteen times the step before (the reading
    // measured again is as slow as the first), against a limit of ten.
    // The scopes are timed by `dartScopes`; the questions alone by `dartGate` with `questions` (the
    // text already read), the column past the name and -1 for every 7th identifier (7, so as not
    // to fall in step with a shape's period). The questions' time takes in the word index of a line
    // a fallback column reads, built once.
    const sizes = [250_000, 1_000_000, 4_000_000];
    // At least twenty times the largest time of any shape at 4 million units on a Mac, over twenty
    // runs of this file beside other jobs (load average 6 to 9): the scopes 442.6 ms, the questions
    // 242.6 ms (both arrow bodies without an end). A machine six times slower under load stays inside.
    const SCOPES_BOUND_MS = 10_000;
    const QUESTIONS_BOUND_MS = 5_000;
    const report: string[] = [];
    const least = (xs: number[]): number => Math.min(...xs);
    for (const [shape, make] of Object.entries(shapes)) {
      // Held to the reference on a small copy (never on the large one: several shapes cost it the square).
      same(make(4_000));
      const frames: Buffer[] = [];
      const texts: string[] = [];
      const reads: number[][] = sizes.map(() => []);
      const asks: number[][] = sizes.map(() => []);
      const measure = (i: number): void => {
        if (texts[i] === undefined) {
          texts[i] = make(sizes[i]!);
          const qs = gateQueries(texts[i]!, [], 7).filter((_q: unknown, k: number) => k % 12 === 1 || k % 12 === 4);
          frames[i] = frameGate(texts[i]!, 1, qs);
        }
        reads[i]!.push(kernelTime(kernel(), 'dartScopes', [texts[i]!]));
        asks[i]!.push(kernelTimeOn(kernel(), 'dartGate', frames[i]!, 'questions'));
      };
      const ratio = (xs: number[][], i: number): number => least(xs[i]!) / Math.max(least(xs[i - 1]!), 5);
      const shown = (xs: number[][], i: number): string => xs[i]!.map((x) => x.toFixed(1)).join(', ');
      for (let i = 0; i < sizes.length; i++) {
        measure(i);
        if (i === 0) continue;
        for (let again = 0; again < 6 && (ratio(reads, i) >= 10 || ratio(asks, i) >= 10); again++) (measure(i - 1), measure(i));
        expect(ratio(reads, i), `${shape}: scopes ${shown(reads, i - 1)} ms, then ${shown(reads, i)} ms at ${sizes[i]} units`).toBeLessThan(10);
        expect(ratio(asks, i), `${shape}: questions ${shown(asks, i - 1)} ms, then ${shown(asks, i)} ms at ${sizes[i]} units`).toBeLessThan(10);
      }
      const last = sizes.length - 1;
      for (let again = 0; again < 6 && (least(reads[last]!) >= SCOPES_BOUND_MS || least(asks[last]!) >= QUESTIONS_BOUND_MS); again++) measure(last);
      expect(least(reads[last]!), `${shape}: 4 million units read in ${shown(reads, last)} ms`).toBeLessThan(SCOPES_BOUND_MS);
      expect(least(asks[last]!), `${shape}: questions on 4 million units in ${shown(asks, last)} ms`).toBeLessThan(QUESTIONS_BOUND_MS);
      const most = (xs: number[]): number => Math.max(...xs);
      report.push(`${shape}: scopes ${sizes.map((_n, i) => least(reads[i]!).toFixed(1)).join(' / ')} ms (most at 4M ${most(reads[last]!).toFixed(1)}); questions ${sizes.map((_n, i) => least(asks[i]!).toFixed(1)).join(' / ')} ms (most at 4M ${most(asks[last]!).toFixed(1)})`);
    }
    console.log(report.join('\n'));
    // At most 16.2 s over twenty runs on a Mac beside other jobs: the timeout is over twenty times that.
  }, 400_000);
});
