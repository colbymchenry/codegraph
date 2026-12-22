// name-matcher.ts's Go source functions (blankGoCode, goClosing, and the scope reader they belong
// to) held to their port in the native kernel (codegraph-kernel/src/resolve/go_scopes.rs), function
// for function (docs/design/kernel-resolution.md).
//
// Shared by __tests__/kernel-resolve-go-scopes.test.ts. The reference is reached without changing
// what src/ exports: the functions are cut out of the TypeScript source by name, transpiled as the
// build compiles them (ES2022, CommonJS), and evaluated as one module.
//
// A text crosses to the kernel as UTF-16 units (`debugResolveLookup(step, frame, arg)`), so a lone
// surrogate crosses as it is.

/** The constants and functions of the Go scope reader, cut out of the source by name. */
const CONSTS = ['GO_QUALIFIERS', 'GO_SCOPE_INDEXES', 'GO_TYPE_KEYWORDS', 'GO_PREDECLARED_CALLS'];
const FUNCTIONS = ['goRefQualification', 'goRefQualifier', 'isGoUnknownQualified', 'goLocalDecl', 'goLocalDeclAt',
  'goRedeclared', 'goLocalDeclarationAt', 'isGoLocallyBound', 'goScopeIndex', 'isGoIdentChar', 'readGoScopes',
  'goClosing', 'goSignature', 'goParamNames', 'goBlockAt', 'goContinuesAfterDot', 'goStatementEnd',
  'goHeaderBlocks', 'goScopesOf', 'blankGoCode', 'goClauseLines', 'goScopeFinder', 'goBlockScopes'];

/** One top-level declaration of the source, cut by its name. */
function cut(lines, name, isConst) {
  const head = new RegExp(`^(?:export )?${isConst ? 'const' : 'function'} ${name}\\b`);
  const from = lines.findIndex((l) => head.test(l));
  if (from < 0) throw new Error(`the reference has no ${name}`);
  // A function ends at the first line that is `}`; a constant at the first line that ends with `;`.
  let to = from;
  while (to < lines.length && !(isConst ? lines[to].trimEnd().endsWith(';') : lines[to] === '}')) to++;
  if (to >= lines.length) throw new Error(`${name} does not end`);
  return lines.slice(from, to + 1).join('\n').replace(/^export /, '');
}

/** The Go scope functions of name-matcher.ts as a module of their own. */
export function referenceFromSource(tsText, typescript) {
  const lines = tsText.split(/\r?\n/);
  const text = [...CONSTS.map((n) => cut(lines, n, true)), ...FUNCTIONS.map((n) => cut(lines, n, false)),
    `module.exports = { ${[...CONSTS, ...FUNCTIONS].join(', ')} };`].join('\n\n');
  const out = typescript.transpileModule(text, { compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS } });
  const m = { exports: {} };
  new Function('exports', 'module', out.outputText)(m.exports, m);
  return m.exports;
}

// ---------------------------------------------------------------- frames

/** A seeded generator (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sizeOfText(t) {
  return 4 + 2 * t.length;
}

class Writer {
  constructor(size) {
    this.buf = Buffer.allocUnsafe(size);
    this.k = 0;
  }
  u8(x) {
    this.buf.writeUInt8(x, this.k);
    this.k += 1;
  }
  u32(x) {
    this.buf.writeUInt32LE(x, this.k);
    this.k += 4;
  }
  f64(x) {
    this.buf.writeDoubleLE(x, this.k);
    this.k += 8;
  }
  text(t) {
    this.u32(t.length);
    for (let i = 0; i < t.length; i++, this.k += 2) this.buf.writeUInt16LE(t.charCodeAt(i), this.k);
  }
}

/** Texts framed: per text its length in units (u32 LE), then its units (UTF-16LE). */
export function frameTexts(texts) {
  let size = 0;
  for (const t of texts) size += sizeOfText(t);
  const w = new Writer(size);
  for (const t of texts) w.text(t);
  return w.buf;
}

/** One text, then a u32 count, then that many u32 offsets. */
export function frameClosing(text, offsets) {
  const w = new Writer(sizeOfText(text) + 4 + 4 * offsets.length);
  w.text(text);
  w.u32(offsets.length);
  for (const o of offsets) w.u32(o);
  return w.buf;
}

// ---------------------------------------------------------------- the two sides

/** The kernel's blankGoCode for each text: a JSON string per text. */
export function kernelBlank(kernel, texts) {
  return JSON.parse(kernel.debugResolveLookup('goBlank', frameTexts(texts), ''));
}

/** The kernel's goClosing for one text at each offset: a number per offset. */
export function kernelClosing(kernel, text, offsets) {
  return JSON.parse(kernel.debugResolveLookup('goClosing', frameClosing(text, offsets), ''));
}

/** The kernel's milliseconds for a step on a frame already built. */
export function kernelTime(kernel, step, frame) {
  return Number(kernel.debugResolveLookup(`time:${step}`, frame, ''));
}

// ---------------------------------------------------------------- texts

/** The tokens random Go texts are made of (one backslash, one `\r\n`, a lone surrogate). */
export const VOCAB = ['func', 'var', 'const', 'if', 'for', 'switch', 'case', 'default', 'else', 'select', 'struct',
  'interface', 'map', 'chan', 'new', 'return', 'x', 'y', 'err', 'T', 'pkg', '_', 'a1', '1', ':=', '=', '==', ':', ';',
  ',', '.', '...', '<-', '*', '&', '(', ')', '[', ']', '{', '}', '"s"', '"', "'c'", "'", '`', '//', '/*', '*/', '\\',
  ' ', '\t', '\n', '\r\n', 'é', '\ud800'];

/** The eight tokens every sequence of one to five of which is enumerated (37,448 texts). */
export const ENUM_VOCAB = ['/', '*', '"', "'", '`', '\\', '\n', 'x'];

/** `n` tokens of VOCAB drawn with `rand`, joined with nothing, a space or a line feed at random. */
export function randomText(rand, n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += VOCAB[Math.floor(rand() * VOCAB.length)];
    if (i + 1 < n) {
      const g = rand();
      s += g < 1 / 3 ? '' : g < 2 / 3 ? ' ' : '\n';
    }
  }
  return s;
}

/** Every text of `k` tokens of `vocab`, the tokens joined with nothing, in order. */
export function enumerate(vocab, k) {
  const out = [];
  const total = vocab.length ** k;
  for (let x = 0; x < total; x++) {
    let s = '';
    let y = x;
    for (let j = 0; j < k; j++) {
      s = vocab[y % vocab.length] + s;
      y = Math.floor(y / vocab.length);
    }
    out.push(s);
  }
  return out;
}

/** Every sequence of `k` tokens of `vocab`, the tokens joined with a space, in order (vocab.length ** k texts). */
export function enumerateSpaced(vocab, k) {
  const out = [];
  const total = vocab.length ** k;
  for (let x = 0; x < total; x++) {
    const seq = [];
    let y = x;
    for (let j = 0; j < k; j++) {
      seq.unshift(vocab[y % vocab.length]);
      y = Math.floor(y / vocab.length);
    }
    out.push(seq.join(' '));
  }
  return out;
}

/** The text with every line feed made a CR LF. */
export function crlf(t) {
  return t.replace(/\n/g, '\r\n');
}

/** Go texts written by hand: the constructs the blanking and the bracket matching read. */
export const WRITTEN = [
  '',
  'x',
  'x := 1 // a comment with no line end',
  'x := 1\n// a comment line\ny := 2\n',
  '/* one\ntwo\nthree */\nx := 1',
  'x := a / b\ny := c / d\n',
  'x /* an open comment\ny := 2',
  'x /* closed */ y /**/ z',
  's := "a\\"b"',
  'u := "http://example.com" // c',
  's := "abc\ny := 2',
  "r := '\\''",
  "r := 'a' + '\\n'",
  'raw := `a "b // c\nd`',
  'raw := `abc\nx := 1',
  'x := "tail \\',
  'f(a[b{c}]) + g((d), [e])',
  'x) y]} z',
  'f(a, [b',
  '/', '"', "'", '`', '\\', '(', ')', '[', ']', '{', '}',
  'q := "\ud800"',
  '\ud800',
  's := "é"',
  'func main() {\n\tx := "s" // c\n\tif x > 0 { y := x / 2 }\n}\n',
  'var s = `multi\nline // not a comment\nend`\n',
  'func f() {\n\t/* block\n\tcomment */\n\tv := \'x\'\n}\n',
  'x := "a\\\\" // after an escaped backslash\n',
  "c := '\\\\'\n",
  'y := "" + \'\'\n',
  'z := "unclosed\n"\n',
  '// only a comment\n',
  '/* only */',
  'a := "x" /* y */ + "z" // w',
  'e := "\\n\\t\\"\\\\"',
  '\r\nq := 1\r\n',
  'x := `ends with a raw string`',
  // The signatures and parameter lists (goSignature and goParamNames in name-matcher.ts).
  'func f(a, b int, c string) {',
  'func (r *T) m(x pkg.T) (n int, err error) {',
  'func g[T any, U comparable](x T) U {',
  'func h(int, pkg.T) {',
  'func v(args ...string) {',
  'func k(f func(int) error, m map[string][]int) {',
  'x := func(a int) {',
  'type F func(a int) error\n',
  'var f func(x int)\n',
  'func s() struct {\n\tx int\n} {\n\treturn nil\n}\n',
  'func i() interface{} {\n\treturn nil\n}\n',
  'func(a int) (b, c string) {',
  'func m(\n\ta int,\n\tb string,\n) {\n}\n',
  '[]func(x int) {',
  'chan func(x int) {',
  'chan<- func(x int) {',
  'func (r T) N[T any](a int) (n int) {\n}\n',
  'func (r T',
  'func (r T) N',
  'func (r T) N[T any',
  'func (r T) N[T any](a int',
  'func (r T) N[T any](a int) (n int',
  'func f(a int) struct{ x int }',
  'func ' + 'a'.repeat(130) + '(x int) {\n}\n',
  'func (',
  'func\n',
  'func p(chan int, map string, struct bool) {\n}\n',
  'func q(a , b int) {\n}\n',
  'func u(_ int, _ string) {\n}\n',
  'func w(a.b, c int) {\n}\n',
  'func y(a ..., b int) {\n}\n',
  // The short declarations (the `:=` of the scope reader).
  'x := 1',
  'a, b := f()',
  'a , b:=f()',
  '_ , err := g()',
  'x.y := 1',
  '1x := 2',
  ':= 1',
  'if x := f(); x > 0 {',
  '} else if y := g(); y {',
  '}else if z := 2; z {',
  '}elseif z := 2; z {',
  '}  else   for i := 0; i < n; i++ {',
  'for i := range xs {',
  'switch v := x.(type) {',
  'case v := <-ch:',
  'default: y := 2',
  'x := T{a: 1}',
  'x := &T{}',
  'x := &pkg.T{}',
  'x := pkg.T{}',
  'x := new(T)',
  'x := new(pkg.T)',
  'x := new( T )',
  'x := T{}.Method()',
  'x := new(T).M()',
  'x := T{\n}\n.M()',
  'x := T{\n}.\n  M()',
  'x := pkg.New(1)',
  'x := &pkg.New{}',
  'x := newStore(1)',
  'x := make([]int, 2)',
  'x := f[int](1)',
  'x := f[map[string]int](1)',
  'x := f[a[b[c]]](1)',
  'x := f[\n](1)',
  'x := map[string]int{}',
  'x := struct{}{}',
  'x := func() {}',
  'a, b := T{}, U{}',
  'x := ' + 'a'.repeat(200) + '{}',
  'x := T' + ' '.repeat(170) + '{}',
  'x :=\tT {',
  'x := T\t{',
  's := "a := b"',
  '// x := 1\ny := 2',
  'é := 1',
  'x := 1; y := 2',
  'x:=:=1',
  // The var, const and func declarations (the var, const and func pass of readGoScopes in name-matcher.ts).
  'var x int',
  'var x, y int',
  'var x = 1',
  'var a, b = f()',
  'var x T = v',
  'var x == y',
  'var x\n',
  'var x',
  'var x *T',
  'var x []T',
  'var x func()',
  'var x <-chan int',
  'var x (T)',
  'var a,\n\tb int',
  'var a, 1 = 2',
  'var  x  int  // c',
  'var x int\r\n',
  'var x int \n',
  'var x T ;',
  'const c = 1',
  'const (\n\ta = 1\n\tb\n\tc, d = 2, 3\n)',
  'var (\n\ta = []string{\n\t\t"x",\n\t\tb\n\t}\n\tc = f(\n\t\td,\n\t)\n\te = struct {\n\t\tg int\n\t}{}\n)\n',
  'var (\n\ta = b[\n\t\tc\n\t]\n\td int\n)\n',
  'var (\n\tx int\n',
  'var(\n\tx int\n)',
  'var (\n\tx int\n\t_ = 2\n_ int\n)',
  'x.var y',
  'myvar x',
  'var.x',
  'variable x',
  'const_x y',
  'var x ' + 'T'.repeat(170) + '\n',
  'var x' + ' '.repeat(41) + '= 1',
  'var f func(a int) error\n',
  'var g func(a, b int) (c int)\n',
  'type H func(a int) error',
  'func f(a int) {',
  'func (r *T) m(a, b int) (n int, err error) {',
  'func f[T any](x T) {',
  'func(a int) {',
  'x := func(a int) {',
  '[]func(a int) {',
  '*func(a int) {',
  ')func(a int) {',
  'chan func(a int) {',
  'chan <- func(a int) {',
  'chan<-func(a int) {',
  'xchan func(a int) {',
  'my.func(a int) {',
  'funcs(a int) {',
  'func f(x string) {\n\tx := 1\n\tvar x int\n}\n',
  // The function bodies of the block, statement and scope questions: a parameter, a local before and after its use, if, for, switch and select headers, clauses, a trailing dot, blank lines, redeclarations, a package-level var, closures, a long name list, unbalanced braces.
  'func a(p int) int {\n\treturn p\n}\n',
  'func b() {\n\tuse(q)\n\tq := 1\n\tuse(q)\n}\n',
  'func c() {\n\tif ok {\n\t\tz := 2\n\t\tuse(z)\n\t}\n\tuse(z)\n}\n',
  'func d() {\n\tif x := f(); x > 0 {\n\t\tuse(x)\n\t} else if y := g(); y {\n\t\tuse(x, y)\n\t} else {\n\t\tuse(x, y)\n\t}\n\tuse(x, y)\n}\n',
  'func e() {\n\tfor i := 0; i < n; i++ {\n\t\tuse(i)\n\t}\n\tfor _, v := range []T{{1}, {2}} {\n\t\tuse(v)\n\t}\n}\n',
  'func f2(x any) {\n\tswitch v := x.(type) {\n\tcase int:\n\t\tv := 1\n\t\tuse(v)\n\tcase string:\n\t\tv := 2\n\t\tuse(v)\n\tcase bool:\n\t\tv := 3\n\t\tuse(v)\n\tdefault:\n\t\tv := 4\n\t\tuse(v)\n\t}\n}\n',
  'func g2(ch chan int) {\n\tselect {\n\tcase v := <-ch:\n\t\tuse(v)\n\tcase w := <-ch:\n\t\tuse(w)\n\t}\n}\n',
  'func h2(v int) {\n\tswitch v {\n\tcase 1:\n\t\tz := 1\n\t\tswitch v {\n\t\tcase 2:\n\t\t\tuse(z)\n\t\t}\n\t\tuse(z)\n\tcase 3:\n\t}\n}\n',
  'func i2() {\n\tx := T{}.\n\t\tM()\n\tuse(x)\n}\n',
  'func j2() {\n\tx := f()\n\n\n\n\tuse(x)\n}\n',
  'func j3() {\n\tx := f().\n\n\n\tuse(x)\n}\n',
  'func k2() {\n\tx := 1; y := x\n\tuse(y)\n}\n',
  'func l2(err error) {\n\tv, err := g()\n\tuse(v, err)\n}\n',
  'func m2() (n int, err error) {\n\tn, err := g()\n\tuse(n, err)\n\treturn\n}\n',
  'func n2() {\n\tv := 1\n\tv, w := 2, 3\n\tuse(v, w)\n}\n',
  'func o2() {\n\tv := 1\n\tif c {\n\t\tv, w := 2, 3\n\t\tuse(v, w)\n\t}\n}\n',
  'var pkgLevel = f()\n\nfunc p2() {\n\tuse(pkgLevel)\n}\n',
  'func q2() {\n\tcall := func(a int) int {\n\t\treturn a\n\t}\n\tuse(call(1))\n}\n',
  'func r2(a int) {\n\tuse(a)\n}\n\nfunc s2(a string) {\n\tuse(a)\n}\n',
  'func t2() {\n' + Array.from({ length: 40 }, (_, i) => `\tx := ${i}\n\tuse(x)\n`).join('') + '}\n',
  'func u2() {\n\tx := 1\n\tuse(x)\n',
  'x := 1\n}\nfunc v2() {\n\tuse(x)\n}\n',
  // The cases the sharpness breaks of the scope reader need: a `default :` with a space, a statement that
  // ends at its block's close, a header whose block is followed by more on its line, equal scopes, a
  // parameter used after a block, a redeclaration of an outer block, a column before a line, a line 1.5.
  'func w2() {\n\tx := 1\n\tswitch x {\n\tcase 1:\n\t\ty := 2\n\t\tuse(y)\n\tdefault :\n\t\ty := 3\n\t\tuse(y)\n\t}\n}\n',
  'func x2() { x := 1 }\n',
  'if x := f(); x > 0 { y := 2 }\n',
  'func y2() {\n\tx, x := 1, 2\n\tuse(x)\n}\n',
  'func a2(a int) {\n\tif a > 0 {\n\t}\n\tuse(a)\n}\n',
  'func c3() {\n\tv := 1\n\tif c {\n\t\tv, w := 2, 3\n\t\tuse(v, w)\n\t}\n}\n',
  'func f3() {\n\tx := 1\n\tfoo(x)\n}\n',
  'func b3(x int) {\n\tuse(x)\n}\n',
  // The smallest texts that separate the reference from a copy of it with one of its tests broken: a new(T) under
  // a parenthesis, a call through a nested bracket pair, a new(T) followed by a dot, an else chain after a long run
  // of blanks, a func that opens a line and a func with no parameter list, the same after a bracket and a func
  // type, a digit inside an identifier, a generic func with a space before its parameters, and a select's case
  // declaration redeclared in its clause.
  'x:=(new(T)',
  'x:=g[[]]()',
  'x:=new(T) .}',
  '{\n}' + ' '.repeat(36) + 'else{',
  'func\nfunc(a i){',
  ']func(func(b t){',
  'x0:=',
  'func f[T any] (a T) {\n}',
  'func f(ch chan int) {\n\tselect {\n\tcase x := <-ch:\n\t\tx := 2\n\t\t_ = x\n\t}\n}\n',
];

/** The fourteen tokens every sequence of one to four of which is enumerated (41,370 texts). */
export const GO_SIG_VOCAB = ['func', '(', ')', '{', '}', '[', ']', 'x', 'T', ',', ' ', '\n', 'struct', '.'];

/** One text, then the pairs as a u32 count and two u32 each: the frame of goParamNames. */
export function frameSpans(text, pairs) {
  const w = new Writer(sizeOfText(text) + 4 + 8 * pairs.length);
  w.text(text);
  w.u32(pairs.length);
  for (const [a, b] of pairs) {
    w.u32(a);
    w.u32(b);
  }
  return w.buf;
}

/** One text, then a u32 count and that many u32 offsets: the frame of goSignature. */
export function frameOffsets(text, offsets) {
  return frameClosing(text, offsets);
}

/** The kernel's goParamNames for each pair of the text: per pair the list of [name, at, type]. */
export function kernelParamNames(kernel, text, pairs) {
  return JSON.parse(kernel.debugResolveLookup('goParamNames', frameSpans(text, pairs), ''));
}

/** The kernel's goSignature for each offset of the text: per offset null or { groups, body }. */
export function kernelSignature(kernel, text, offsets) {
  return JSON.parse(kernel.debugResolveLookup('goSignature', frameOffsets(text, offsets), ''));
}

/** The reference's goParamNames for each pair: the same shape as kernelParamNames. */
export function refParamNames(R, text, pairs) {
  return pairs.map(([a, b]) => R.goParamNames(text, a, b));
}

/** The reference's goSignature for each offset: the same shape as kernelSignature. */
export function refSignature(R, text, offsets) {
  return offsets.map((a) => R.goSignature(text, a));
}

/**
 * The reference's index of a text as JSON (the shape of the port's to_json): `lineStarts`, `events`,
 * `open`, `close` in the order set, and `decls` in insertion order, each decl as
 * `[at, kind, body, type, from, callee, value]`. With `shortOnly`, a decl is kept only when it comes from
 * a `:=` (its value starts after the two units `:=`), and a name with no decl left is dropped.
 */
export function refScopesJson(R, code, shortOnly) {
  const s = R.readGoScopes(code);
  const decls = [];
  for (const [name, list] of s.decls) {
    const kept = list.filter((d) => !shortOnly || (d.value && code[d.value.at - 2] === ':' && code[d.value.at - 1] === '='));
    if (kept.length === 0) continue;
    decls.push([name, kept.map((d) => [d.at, d.kind, d.body ?? null, d.type ?? null, d.from ?? null, d.callee ?? null,
      d.value ? [d.value.at, d.value.k, d.value.n] : null])]);
  }
  return JSON.stringify({ lineStarts: s.lineStarts, events: s.events, open: s.open, close: [...s.close], decls });
}

/**
 * The kernel's index of each text: the parsed list of goScopes, each made a string again with
 * JSON.stringify, so both sides are the same text for the same answer.
 */
export function kernelScopes(kernel, texts) {
  return JSON.parse(kernel.debugResolveLookup('goScopes', frameTexts(texts), '')).map((s) => JSON.stringify(s));
}

// ---------------------------------------------------------------- blocks, statements and scopes (a block and a statement; the scopes of a name)

/** One text, then a u32 count and that many f64 numbers: the frame of goBlockAt. */
export function frameNumbers(text, values) {
  const w = new Writer(sizeOfText(text) + 4 + 8 * values.length);
  w.text(text);
  w.u32(values.length);
  for (const x of values) w.f64(x);
  return w.buf;
}

/** One text, then a u32 count and that many framed names: the frame of goScopesOf. */
export function frameNames(text, names) {
  let size = sizeOfText(text) + 4;
  for (const n of names) size += sizeOfText(n);
  const w = new Writer(size);
  w.text(text);
  w.u32(names.length);
  for (const n of names) w.text(n);
  return w.buf;
}

/** One text, then a u32 count and per query a framed name, a line and a column (f64 each): the frame of goLocalDecl. */
export function frameLocal(text, queries) {
  let size = sizeOfText(text) + 4;
  for (const [n] of queries) size += sizeOfText(n) + 16;
  const w = new Writer(size);
  w.text(text);
  w.u32(queries.length);
  for (const [n, line, column] of queries) {
    w.text(n);
    w.f64(line);
    w.f64(column);
  }
  return w.buf;
}

/** One text, then a u32 count and per query a framed name and a u32 position: the frame of goRedeclared. */
export function frameRedeclared(text, queries) {
  let size = sizeOfText(text) + 4;
  for (const [n] of queries) size += sizeOfText(n) + 4;
  const w = new Writer(size);
  w.text(text);
  w.u32(queries.length);
  for (const [n, k] of queries) {
    w.text(n);
    w.u32(k);
  }
  return w.buf;
}

const parseAnswer = (kernel, step, frame) => JSON.parse(kernel.debugResolveLookup(step, frame, ''));

/** The kernel's goBlockAt for each offset of the text as it is: null or [open, close] per offset. */
export function kernelBlockAt(kernel, text, offsets) {
  return parseAnswer(kernel, 'goBlockAt', frameNumbers(text, offsets));
}

/** The kernel's goStatementEnd for each offset of the text as it is: a number per offset. */
export function kernelStatementEnd(kernel, text, offsets) {
  return parseAnswer(kernel, 'goStatementEnd', frameOffsets(text, offsets));
}

/** The kernel's goContinuesAfterDot for each [start, newline] of the text as it is: 1 or 0 per pair. */
export function kernelContinuesAfterDot(kernel, text, pairs) {
  return parseAnswer(kernel, 'goContinuesAfterDot', frameSpans(text, pairs));
}

/** The kernel's goHeaderBlocks for each offset of the text's index: a list of [start, end] per offset. */
export function kernelHeaderBlocks(kernel, text, offsets) {
  return parseAnswer(kernel, 'goHeaderBlocks', frameOffsets(text, offsets));
}

/** The kernel's goScopesOf for each name of the text's index: a list of [from, to, decl] per name. */
export function kernelScopesOf(kernel, text, names) {
  return parseAnswer(kernel, 'goScopesOf', frameNames(text, names));
}

/** The kernel's goLocalDecl for each [name, line, column] of the joined text: null or [decl, line, column, type]. */
export function kernelLocalDecl(kernel, text, queries) {
  return parseAnswer(kernel, 'goLocalDecl', frameLocal(text, queries));
}

/** The kernel's goRedeclared for each [name, position] of the text's index: null or a position. */
export function kernelRedeclared(kernel, text, queries) {
  return parseAnswer(kernel, 'goRedeclared', frameRedeclared(text, queries));
}

/** The reference's goBlockAt for each offset, through the index of the text as it is (a fresh index per text). */
export function refBlockAt(R, text, offsets) {
  const index = R.readGoScopes(text);
  return offsets.map((o) => R.goBlockAt(index, o) ?? null);
}

/** The reference's goStatementEnd for each offset of the text as it is. */
export function refStatementEnd(R, text, offsets) {
  return offsets.map((o) => R.goStatementEnd(text, o));
}

/** The reference's goContinuesAfterDot for each [start, newline], as 1 or 0. */
export function refContinuesAfterDot(R, text, pairs) {
  return pairs.map(([s, n]) => (R.goContinuesAfterDot(text, s, n) ? 1 : 0));
}

/** The reference's goHeaderBlocks for each offset, through the index of the text as it is. */
export function refHeaderBlocks(R, text, offsets) {
  const index = R.readGoScopes(text);
  return offsets.map((o) => R.goHeaderBlocks(index, o));
}

/** The reference's goScopesOf for each name, as [from, to, position in the name's list]. */
export function refScopesOf(R, text, names) {
  const index = R.readGoScopes(text);
  return names.map((name) => R.goScopesOf(index, name).map(([a, b, d]) => [a, b, index.decls.get(name).indexOf(d)]));
}

/**
 * The reference's goLocalDecl and goLocalDeclarationAt for each [name, line, column] of a file whose lines are
 * `joined` (a context made new for each text): the position of the declaration in the name's list, its line,
 * its column and its type, or null.
 */
export function refLocalDecl(R, joined, queries) {
  const ctx = { getFileLines: () => joined.split('\n') };
  return queries.map(([name, line, column]) => {
    const at = { filePath: 'f.go', line, column };
    const d = R.goLocalDecl(name, at, ctx);
    if (d === undefined) return null;
    const p = R.goLocalDeclarationAt(name, at, ctx);
    return [R.goScopeIndex('f.go', ctx).decls.get(name).indexOf(d), p.line, p.column, p.type ?? null];
  });
}

/**
 * The reference's goRedeclared for each [name, position] of the text's index: the position of its answer in the
 * name's list, or null (and null, without a call, when the position is past the list).
 */
export function refRedeclared(R, text, queries) {
  const index = R.readGoScopes(text);
  return queries.map(([name, k]) => {
    const list = index.decls.get(name);
    if (!list || k >= list.length) return null;
    const found = R.goRedeclared(index, name, list[k]);
    return found === undefined ? null : list.indexOf(found);
  });
}

/** The line and the column of every offset of a text (offset k is [line, column], the line 1-based). */
export function placesOf(text) {
  const places = [];
  let line = 1;
  let start = 0;
  for (let k = 0; k < text.length; k++) {
    places.push([line, k - start]);
    if (text[k] === '\n') {
      line++;
      start = k + 1;
    }
  }
  return places;
}

/** The offsets of a text that are not a space or a tab: every token start, and every line feed. */
export function tokenStarts(text) {
  const out = [];
  for (let k = 0; k < text.length; k++) if (text[k] !== ' ' && text[k] !== '\t') out.push(k);
  return out;
}

/**
 * The goLocalDecl queries for one name of a joined text: at every token start (its line and column), and at the
 * special positions: lines 0, lines + 1, 1.5 and NaN at every column from 0 to the first line's length plus 2; and
 * columns -1, NaN, 0.5 and 1e9 at every line.
 */
export function localQueries(name, joined) {
  const places = placesOf(joined);
  const lines = joined.split('\n').length;
  const firstLength = joined.split('\n')[0].length;
  const queries = tokenStarts(joined).map((k) => [name, places[k][0], places[k][1]]);
  for (const line of [0, lines + 1, 1.5, NaN]) {
    for (let column = 0; column <= firstLength + 2; column++) queries.push([name, line, column]);
  }
  for (const column of [-1, NaN, 0.5, 1e9]) {
    for (let line = 1; line <= lines; line++) queries.push([name, line, column]);
  }
  return queries;
}

// ---------------------------------------------------------------- the qualifier a reference is written through (read from the reference's name and its line)

/**
 * The frame of goWrittenQualifier: a u32 count, then per query the reference name (framed), a u8 (1 = the
 * reference is of the imports kind), a u8 (1 = a line follows), the line (framed, only when that u8 is 1), and
 * the column as an f64. A query is `{ name, imports, line, column }`, the line a string or null.
 */
export function frameQualifier(queries) {
  let size = 4;
  for (const q of queries) size += sizeOfText(q.name) + 2 + (q.line === null ? 0 : sizeOfText(q.line)) + 8;
  const w = new Writer(size);
  w.u32(queries.length);
  for (const q of queries) {
    w.text(q.name);
    w.u8(q.imports ? 1 : 0);
    w.u8(q.line === null ? 0 : 1);
    if (q.line !== null) w.text(q.line);
    w.f64(q.column);
  }
  return w.buf;
}

/** The kernel's goWrittenQualifier for each query: null or the qualifier as a string. */
export function kernelQualifier(kernel, queries) {
  return JSON.parse(kernel.debugResolveLookup('goWrittenQualifier', frameQualifier(queries), ''));
}

/**
 * The reference's answer for each query: goRefQualification's `written` (null when there is none), through a
 * context made new for every query (the reference keeps a memo by place and name). With no import, what the
 * reference does after reading `written` changes nothing.
 */
export function refQualifier(R, queries) {
  return queries.map(({ name, imports, line, column }) => {
    const ctx = {
      getFileLines: () => (line === null ? undefined : [line]),
      readFile: () => null,
      getImportMappings: () => [],
    };
    const ref = { referenceKind: imports ? 'imports' : 'calls', referenceName: name, filePath: 'f.go', line: 1, column };
    return R.goRefQualification(ref, ctx).written ?? null;
  });
}

// ---------------------------------------------------------------- the projects, the random texts and the growth shapes

/** The text with every line end made a CR LF (a CR LF already there stays one). */
export function asCrlf(t) {
  return t.replace(/\r?\n/g, '\r\n');
}

/** The text's lines split on /\r?\n/ and joined with `\n`: the text goLocalDecl reads. */
export function joinedLines(t) {
  return t.split(/\r?\n/).join('\n');
}

/** The offset at which each line starts: 0, then the offset after every `\n`. */
export function lineStartsOf(t) {
  const starts = [0];
  for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** The line (from 1) and the column of offset `k`, given the line starts of its text. */
export function placeOf(starts, k) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= k) lo = mid;
    else hi = mid - 1;
  }
  return [lo + 1, k - starts[lo]];
}

/** Up to `max` items of `items`, chosen by `rand` without repeats (all of them when there are no more). */
export function pickSample(rand, items, max) {
  if (items.length <= max) return items.slice();
  const pool = items.slice();
  for (let i = 0; i < max; i++) {
    const j = i + Math.floor(rand() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, max);
}

/**
 * Two damaged copies of a text, the damage chosen by `rand`: the text cut at a random unit, and the text
 * with one `}` dropped (a random unit when it has no `}`).
 */
export function goDamage(t, rand) {
  const cut = t.slice(0, Math.floor(rand() * (t.length + 1)));
  const braces = [];
  for (let i = 0; i < t.length; i++) if (t[i] === '}') braces.push(i);
  let at = -1;
  if (braces.length > 0) at = braces[Math.floor(rand() * braces.length)];
  else if (t.length > 0) at = Math.floor(rand() * t.length);
  const dropped = at < 0 ? t : t.slice(0, at) + t.slice(at + 1);
  return [cut, dropped];
}

/**
 * Names a text declares: the names of its short declarations and of its var and const specs, spread over
 * the text (at most `max`). A text with none of those gives its first identifiers; a text with no
 * identifier at all gives `x`, which nothing declares.
 */
export function declaredNamesOf(t, max = 50) {
  const found = [];
  const re = /\b([A-Za-z_]\w*)\s*:=|\b(?:var|const)\s+([A-Za-z_]\w*)/g;
  let m;
  while ((m = re.exec(t)) !== null) found.push(m[1] ?? m[2]);
  let source = found;
  if (source.length === 0) {
    const idRe = /[A-Za-z_]\w*/g;
    while ((m = idRe.exec(t)) !== null && source.length < 100000) source.push(m[0]);
  }
  if (source.length === 0) return ['x'];
  const step = Math.max(1, Math.floor(source.length / max));
  const out = [];
  const seen = new Set();
  for (let k = 0; k < source.length && out.length < max; k += step) {
    if (!seen.has(source[k])) {
      seen.add(source[k]);
      out.push(source[k]);
    }
  }
  return out;
}

/** `count` goLocalDecl questions spread evenly over the text, the names taken in turn: [name, line, column]. */
export function spreadLocalQueries(text, names, count) {
  const starts = lineStartsOf(text);
  const out = [];
  for (let q = 0; q < count; q++) {
    const k = Math.floor(((q + 0.5) * text.length) / count);
    const [line, column] = placeOf(starts, k);
    out.push([names[q % names.length], line, column]);
  }
  return out;
}

const rep = (n, f) => {
  let s = '';
  for (let i = 0; s.length < n; i++) s += f(i);
  return s;
};

/**
 * The growth shapes of the Go scope reader: each a function of the size in units. The reader's time on
 * each is measured at growing sizes by the proof script and by the growth tests (a shape's count of
 * functions, locals or lines grows with its size, except the two shapes that are one fixed unit repeated).
 */
export const GO_SHAPES = {
  'many small functions': (n) => rep(n, (i) => `func f${i}(a, b int) int {\n\tc := a + b\n\treturn c\n}\n`),
  'one enormous function of locals': (n) => 'func f() {\n' + rep(n - 20, (i) => `\tv${i} := ${i}\n`) + '}\n',
  'blocks nested 2,000 deep': (n) => {
    const nest = '{\n\tv := f()\n'.repeat(2000) + '}\n'.repeat(2000);
    return rep(n, () => nest);
  },
  'functions with a 30-parameter list': (n) => {
    const params = Array.from({ length: 30 }, (_, k) => `p${k} int`).join(', ');
    return rep(n, (i) => `func f${i}(${params}) {}\n`);
  },
  'var and const groups': (n) => rep(n, (i) => `var (\n\tv${i}a int = ${i}\n\tv${i}b = "s"\n)\nconst (\n\tc${i} = ${i}\n)\n`),
  'one switch of case lines with :=': (n) => 'func f(x int) {\n\tswitch x {\n' + rep(n - 40, (i) => `\tcase ${i}:\n\t\tv${i} := ${i}\n`) + '\t}\n}\n',
  'a text that is all {': (n) => '{'.repeat(n),
  'a text that is all :=': (n) => ':='.repeat(Math.ceil(n / 2)),
  'an unclosed block comment': (n) => '/*\n' + rep(n, () => 'x := f(y)\n'),
  'an unclosed raw string': (n) => 'x := `\n' + rep(n, () => 'y := 2\n'),
  'one line of x := f(y);': (n) => rep(n, () => 'x := f(y); '),
  'if headers': (n) => rep(n, () => 'if v := f(); v {\n\t}\n'),
  'func with no body': (n) => rep(n, (i) => `func f${i}(a int) int\n`),
  // The shapes of the lookups of a name: every function declares b (or takes t) and asks it, so one
  // name has as many declarations as the text has functions, and its questions grow with the text.
  'functions that each declare b and call it': (n) => rep(n, (i) => `func F${i}(p *T) {\n\tb := newB(p)\n\tb.Add(p)\n\tb.Done()\n}\n`),
  'functions that each take t and call it': (n) => rep(n, (i) => `func Test${i}(t *T) {\n\tt.Add(${i})\n\tt.Done()\n}\n`),
  'one function of t.Run closures': (n) => 'func TestAll(t *T) {\n' + rep(n - 30, () => '\tt.Run("c", func(t *T) {\n\t\tt.Add(1)\n\t})\n') + '}\n',
};
