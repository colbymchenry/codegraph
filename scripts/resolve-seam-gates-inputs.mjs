// The test file's reader suites (RES-9): each suite's inputs, per reader, built here so that
// __tests__/kernel-resolve-seam-gates.test.ts and a stand-in run of its reader checks (one break of the
// reference at a time) hold the port to the very same inputs.
import { sequences, rng, ODD, VOCAB } from './resolve-seam-gates-lib.mjs';

const LANGS = [['scala', 'class'], ['java', 'method'], ['kotlin', 'function'], ['typescript', 'class'], ['go', 'method'], ['go', 'function'], ['dart', 'class'], ['swift', 'struct'], ['rust', 'struct'], ['csharp', 'class']];
const splitBoth = (t) => {
  const a = t.split(/\r?\n/);
  const b = t.split('\n');
  return a.length === b.length && a.every((x, i) => x === b[i]) ? [a] : [a, b];
};
function headInputs(texts, name = 'Foo') {
  const out = [];
  for (const t of texts) {
    for (const lines of splitBoth(t)) {
      for (const [language, kind] of LANGS) out.push([lines, 1, 40, name, language, kind]);
      out.push([lines, lines.length, lines.length, name, 'cpp', 'class']);
      out.push([lines, Math.max(1, lines.length - 1), lines.length + 3, name, 'cpp', 'function']);
    }
  }
  return out;
}
const crlf = (t) => t.replace(/\r?\n/g, '\r\n');
const both = (texts) => [...new Set(texts.flatMap((t) => [t, crlf(t)]))];

// The reference's own heads (type-parameter-refs, ts-generic-class-heads, generic-supertypes,
// cpp-template-*) and each quirk of the module comments.
const HEADS = [
  'object Seqs {\n  def zipWith[A, B, C](fa: ISeq[A], fb: ISeq[B])(f: (A, B) => C): ISeq[C] = ???',
  'def |+|[A](x: A, y: A): A = x', 'def *[B](b: B): B = b', 'trait Heyting[@sp(Int, Long) A] {',
  'def f[F[_]: Monad, A](fa: F[A]): F[A]', 'class Foo<T extends Bar, U = string> {', 'public static <T extends Comparable<T>> T max(T a)',
  'fun <T> f(x: T): T', 'inline fun <reified Q> make(): Q', 'fn f<T: Display>(t: T)', 'func F[T any](t T) T',
  'func (p *Pool[T]) Get() T {', 'func (LazyLoader[K, V]) Load(k K) V {', 'func (p * Pool [T]) Get() T {', 'func ( x [T]) z()',
  'struct Stack<Element> {', 'class Box<in T, out R>', 'class C[+A, -B, \'X]', 'interface Repository<T> {',
  'template <typename T, class U>\nclass Foo {', 'template <typename Parser = TcParser>\nclass Foo {',
  'template <int N = 0, detail::fixed_string S, std::integral T>\nclass Foo {', 'template <class Alloc = std::allocator<T>>\nstruct Foo {',
  'template <typename T>\ntemplate <typename U>\nvoid Foo(T t, U u)', 'template <typename F = std::function<void()>>\nclass Foo {',
  'class Foo<T, F extends (x: T) => void, G = Map<K, V>> {', 'class Foo<T; U>', 'class Foo<T { U }>', 'class Foo<T]', 'class Foo[T>',
  'class Foo   <T>', 'class Foo\t[T]', 'class Foo\n<T>', '@Ann class Foo<A>', 'record Foo(int x) <T>', '<T> Foo', '(<T>Foo', ',<T> Foo',
  'class FooBar<T>', 'class $Foo<T>', 'class Foo$<T>', 'class Foo<@NonNull T, @A.B(1) U>', 'def Foo[A](implicit G: F[A], using x: Int)(val y: Int): A',
  'def Foo(override val f: A => B, private var g: Int)', 'def Foo(a: Int, b)', 'def Foo(implicit: Int)', 'def Foo(val : Int)', 'def Foo[A(fa: A)',
  'def Foo[A] (fa: A) (fb: A)', 'def Foo(fa: (Int, Int), {b}: Int)', 'class Foo<T -> U>', 'class Foo<a=>b, T>', 'class Foo<T, F : (T) -> Unit, U>', 'class Foo<F : (Int) -> Int>(f: F)', 'class Foo<T, F extends (x: T) => void, U>', 'fun <A, B : (A) -> Unit, C> Foo(b: B): C', 'class Foo<class T, typename U, struct V>',
  // A Go receiver, one piece of its pattern at a time.
  'func ( p *Pool[T]) Get() T {', '  func (p *Pool[T]) Get() T {', '\tfunc (p *Pool[T]) Get()', 'x func (p *Pool[T]) Get()', 'func (p * Pool [T]) Get()', 'func (p Pool[T]) Get()',
  'func (Pool[T]) Get()', 'func (_p *Pool[T]) Get()', 'func (pool *Pool[T]) Get()', 'func (p1 *Pool[T]) Get()', 'func (9p *Pool[T]) Get()', 'func (p *_Pool[T]) Get()',
  'func (p *Pool9[T]) Get()', 'func (p *9Pool[T]) Get()', 'func(p *Pool[T]) Get()', 'func (p **Pool[T]) Get()', 'func (p *Pool [T]) Get()', 'funcx (p *Pool[T]) Get()',
  'xtemplate <typename T>\nclass Foo {', '_template <class T>\nclass Foo {', 'a.template <class T>\nclass Foo {', 'template<class T>\nclass Foo {',
  '(x: Int) def Foo[A(f: Int)', 'x(f: Int) = {', '(a: Int)(b: Int) def Foo[',   '<T> x', '[A] x', '(f: Int) x',
  'template <=X, class T>\nclass Foo {', 'template <T = TcParser, U>\nclass Foo {', 'template <typename, class, typename T>\nclass Foo {',
  'x(f: Int) Foo(g: {', 'x(f: Int) Foo(g; h)', 'x(f: Int) Foo[A; B]',   'x(f: Int) Foo(g: Int', 'x(f: Int) Foo[A', 'x(f: Int) Foo[A)', 'x(f: Int) Foo(g: Int]', 'class Foo<,T>', 'class Foo<(A), T>', 'def Foo(, f: Int)', 'def Foo((a), f: Int)',
  'class Foo<A,B,C>', 'def Foo(a: Int,b: Int,c: Int)', 'class Foo[A <: B, C >: D, E]', 'def Foo(a: A < B, b: Int)', 'class Foo<T, T, U = X, T>', 'template <class T, class T = X>\nclass Foo {',
  'template <typename T=TcParser, class U =X, class V= Y>\nclass Foo {', 'class Foo<in @A T, out @B(1) U>', 'class Foo<9T, 1 U, -9V, +W>',
  'template <typename 9T, class 1U = X, int 2>\nclass Foo {', 'template <class T0 = 9X, class _ = Y>\nclass Foo {',
  'class Foo<@A @B T, @C(1) @D.E U, @F(1)@G V>', 'def Foo(@a @b f: Int, @c(1)@d g: Int)',
  'aaaaa[V] func (p *Pool[T]) Get()', '/* c */func (p *Pool[T]) Get()', 'x[U]x[U]func (p *Pool[T]) Get()', '[U][U][Ufunc (p *Pool[T]) Get()',
  'class Foo<class, typename>', 'template <class, struct>\nclass Foo {', 'template <class A = B, struct>\nclass Foo {', 'class Foo<out T, in U, out>',
  // A Go receiver with no space between its name and the `*`: the reference reads no receiver type parameters there.
  'func (r *List[T]) Push(x T) {', 'func (r*List[T]) Push(x T) {',
];
/** The suites: `{ title, timeout, inputs: () => ({ reader: [input, …] }) }`, in the test file's order. */
export const READER_SUITES = [
  {
    title: 'the heads of the reference’s own tests and each quirk, as written and with CRLF (declaredTypeParameters, declaredValueParameters)',
    // About one second on a Mac, six alone on Windows and 23 in a full run of the suite there.
    timeout: 120_000,
    inputs: () => {
        // Each head under every name it writes (and its operators), so each declaration's own list is read.
        const inputs = both(HEADS).flatMap((t) => {
          const names = [...new Set([...(t.match(/[A-Za-z_$][\w$]*/g) ?? []), ...(t.match(/\|\+\||\*/g) ?? []), ''])];
          return names.flatMap((n) => headInputs([t], n));
        });
        return ({ tpDeclared: inputs, tpValues: inputs });
    },
  },
  {
    title: 'every bound of a head at its edge: 40 lines of a declaration, 3 above a C++ one, 40 of C#, 24 above a def, 4 and 6 and 3 of a Swift head, 240 units of a qualifier',
    timeout: 30_000,
    inputs: () => {
        const heads = [];
        for (let k = 36; k <= 41; k++) {
          const typeHead = ['class Foo<A,', ...Array.from({ length: k - 2 }, () => '  B,'), '  T>'];
          const valueHead = ['def Foo(a: Int,', ...Array.from({ length: k - 2 }, () => '  b: Int,'), '  f: Int)'];
          for (const [language, kind] of LANGS) heads.push([typeHead, 1, 99, 'Foo', language, kind], [typeHead, 2, 99, 'A', language, kind], [typeHead, 1, k - 1, 'Foo', language, kind]);
          heads.push([valueHead, 1, 99, 'Foo', 'scala', 'method']);
        }
        for (let up = 0; up <= 4; up++) {
          const lines = ['template <typename T>', ...Array.from({ length: up }, () => '// x'), 'class Foo {'];
          heads.push([lines, lines.length, lines.length + 2, 'Foo', 'cpp', 'class'], [lines, lines.length + 1, lines.length + 2, 'Foo', 'cpp', 'class']);
        }
        const cs = [];
        for (let k = 37; k <= 42; k++) cs.push([['void Put(int a,', ...Array.from({ length: k - 2 }, () => '  int b,'), '  int c)'], 1, 99, 0, 'Put'], [['void Put(', ...Array.from({ length: k - 1 }, () => '  int b,'), '  int c)'], 1, k, 0, 'Put']);
        const py = [];
        for (let k = 20; k <= 27; k++) {
          const lines = ['@overload', ...Array.from({ length: k }, () => '@other'), 'def f(): ...'];
          py.push([lines, lines.length, ['overload'], ['typing']]);
          const spread = ['@deco(', ...Array.from({ length: k }, () => '  1,'), ')', '@overload', 'def f(): ...'];
          py.push([spread, spread.length, ['overload'], ['typing']]);
        }
        const sw = [];
        for (let k = 0; k <= 8; k++) {
          const lines = ['@available(*)', ...Array.from({ length: k }, () => '@MainActor'), 'extension Foo: A, B {'];
          sw.push([lines, 1, 0, 99], [lines, 1, 0, k + 1], [lines, 2, 3, 99]);
          // The same with each head's own shape spread over k lines: a nested path, a clause.
          const path = ['extension A.', ...Array.from({ length: k }, () => '  B.'), '  C: D {'];
          const clause = ['struct S:', ...Array.from({ length: k }, () => '  A,'), '  B {'];
          sw.push([path, 1, 0, 99], [path, 1, 0, k + 1], [clause, 1, 0, 99], [clause, 1, 0, k + 1]);
        }
        // `@Reducer` at every distance above and below an enum's first line.
        const reducer = [];
        for (let at = 0; at < 7; at++) {
          const lines = Array.from({ length: 7 }, (_, i) => (i === at ? '@Reducer' : i === 3 ? 'enum E {' : '// x'));
          for (let s = 1; s <= 7; s++) reducer.push([lines, s]);
        }
        const written = [];
        for (const pad of [230, 231, 232, 233, 234, 235, 236, 240, 241]) {
          const line = `${'x'.repeat(pad)}A.B.Id`;
          written.push([line, 'Id', line.length - 2], [`${'A.'.repeat(pad / 2)}Id`, 'Id', pad - (pad % 2)]);
          written.push([`${'A.'.repeat(pad / 2)}Id`, 'Id', 0]);
        }
        // A construction's chain read from its column, about 240 units long.
        for (let k = 114; k <= 122; k++) written.push([`let a = ${'A.'.repeat(k)}Id()`, 'Id', 8], [`let a = ${'Ab.'.repeat(Math.floor(k * 2 / 3))}Id()`, 'Id', 8]);
        return ({ tpDeclared: heads, tpValues: heads, ovCsharpTypes: cs, pyStub: py, swDeclaresExtension: sw, swSupertypes: sw, swExtendedPath: sw.map((x) => x.slice(0, 3)), swReducer: [...sw.map((x) => [x[0], 1 + (x[3]) % 3]), ...reducer], swWritten: written });
    },
  },
  {
    title: 'every head of up to two tokens of the vocabulary and a sample of three, under nine languages and C++ (and four in Go, three in C++ above)',
    timeout: 300_000,
    inputs: () => {
        const three = [...sequences(VOCAB.typeHead, 3)].filter((_, i) => i % 29 === 0);
        const texts = [...sequences(VOCAB.typeHead, 2), ...three].map((t) => `Foo${t}`);
        const before = [...sequences(VOCAB.typeHead, 2)].map((t) => `${t}Foo(x)`);
        const inputs = headInputs([...texts, ...before]);
        const go = [...sequences(VOCAB.goHead, 3)].flatMap((t) => [[[t], 1, 1, 'Get', 'go', 'method'], [[t], 1, 1, 'Get', 'go', 'function']]);
        const cpp = [...sequences(VOCAB.cppAbove, 3)].filter((_, i) => i % 3 === 0).map((t) => [[t, 'class Foo {'], 2, 3, 'Foo', 'cpp', 'class']);
        return ({ tpDeclared: [...inputs, ...go, ...cpp], tpValues: inputs });
    },
  },
  {
    title: 'nameIndex on every text of three tokens and names that are operators, words and dollars',
    timeout: 60_000,
    inputs: () => {
        const names = ['Foo', 'a', '$', '|+|', '*', 'o$', 'Fo', 'x*x', '+', ''];
        const texts = [...sequences(['Foo', 'a', '$', '|+|', '*', 'x', ' ', '_', '(', 'o', 'x*'], 3), 'ax*x*x ', 'a+++ ', '$x*x*x', 'Foox*x*x'];
        return ({ tpNameIndex: texts.flatMap((t) => names.map((n) => [t, n])) });
    },
  },
  {
    title: 'the Scala import test on every text of three tokens and written imports',
    timeout: 60_000,
    inputs: () => {
        const written = ['import O.{xT}', 'import O.{x_}', 'import O.{a, xT}', 'import O.{x*}', 'import O.{T_}', 'import cats.data.O._', 'import O.*', 'import a.b.O.{x, T}', 'import O.{_}', 'import O.given', 'import O.givenx', 'import O.T', 'import O.TT',
          'import xO.T', 'import x.xO.T', 'import\nO._', 'importO._', 'reimport O._', 'import O.{a,\n T}', 'import O.{ T }', 'import O.{x*y}', 'import O.{ * }', 'import O.{T',
          'import a.O.b.O.T', 'import O. T', 'import O.{_x}', 'import  \t O.{x, _ }'];
        const texts = [...written, ...[...sequences(VOCAB.scalaImport, 3)].map((t) => `import ${t}`), ...[...sequences(VOCAB.scalaImport, 3)]];
        return ({ tpScalaImports: both(texts).map((t) => [t, 'O', 'T']) });
    },
  },
  {
    title: 'the type of a C++ default, on written defaults and every text of three tokens',
    timeout: 30_000,
    inputs: () => {
        const written = ['TcParser', 'std::allocator<T>', 'std::function<void()>', ' a < b ', 'a<b', 'x9 <', '9a', 'a b', 'a <b> c', 'a<>', 'a< >  ', '_ <x>', 'a b<c>'];
        return ({ tpDefaultType: [...written, ...sequences(VOCAB.defaultType, 3)] });
    },
  },
  {
    title: 'the override filter’s readers on written parameter lists and every text of two or three tokens',
    timeout: 120_000,
    inputs: () => {
        const sigs = ['Object (String tairKey)', 'Object (List<String> tairKey, double count)', 'void (final String... parts)', 'void (int data[], Foo this)', 'void (@Named("id") String id)',
          '(tairKey: String): Any?', '(keys: List<String>, count: Double = 1.0): Any', '(vararg keys: String)', '(f: => Unit): Unit', ': Int', '(@param:JsonProperty("x") x: Int)',
          '(id: Long)(implicit ec: Ctx): Any', '(a: (Int, Int) => Int, b: Map[K, V])', '(x: Int = f(1, 2), y: String = "a,b")', 'Object (java.util.List<java.lang.String> a)',
          '(cb: (String) -> Unit)', '(x: Int', '', '()', 'T (T t)', '<A> A (A target, String s)',
          'f(a: Int): Unit', 'suspend (a: Int)', ' (a: Int)', '(a: Int; b: Int)', 'void (int a; int b)', '(x: Int = a<=b, y: Int)', 'void (int x = a<=b, int y)',
          // A return type holding a group; annotations with a dotted name; a quote, a brace or a string holding a closer inside a list.
          'void (int data [ ], String a [] [ ])', 'void (int a[ ], int b [])', '(x: Int = a << 2, y: Int)', 'void (int x = a << 2, int y)', 'void (List<<T>, U> a, int b)', 'void (Foo Outer.this, String s, int t)', 'xa: Int (y)', 'xa: Int, b: Long(c)', 'a: Int(y)', 'x(a: Int)(b: Long)', '@Size(max = 3) String (int x)', 'Map<(A), B> (String k, int v)', '(int a) (String b)', 'void (@javax.annotation.Nullable String key, @a.b.C(1) int v)', '(@javax.annotation.Nullable key: String)',
          "void (char c = ')', int d)", "(c: Char = ')', d: Int)", 'void (Runnable r = () -> { f(a, b); }, int x)', '(f: () => Unit = { a, b }, g: Int)', '(s: String = "a)b", t: Int)', '(f: Int = { (1) }, g: Int)'];
        // And random signatures over the pieces of a list: written before, after and around their list.
        const rs = rng(5);
        const SIG = ['(', ')', 'a', ': ', 'Int', ', ', 'b', 'List<', '>', ' = ', '1', ' ', 'x', '[', ']', ' => ', '@A ', 'vararg ', 'String', '...', ';', '"', '<T>', 'T'];
        const randomSigs = Array.from({ length: 1500 }, () => Array.from({ length: Math.floor(rs() * 12) }, () => SIG[Math.floor(rs() * SIG.length)]).join(''));
        const sigInputs = [...sigs, ...randomSigs].flatMap((s) => ['java', 'kotlin', 'scala'].map((l) => [s, l]));
        const csharp = ['[Obsolete("Put(int) instead")]\npublic object Put(String key) { }', 'object IStore.Put(string key)', 'public T Save<T>(ref T x, out int y, params string[] r)',
          '/* Put( */ Put(int a, // b\n int c)', 'Put(string s = "a,b", int @class = 1)', 'Put([In] int x, [Out] ref int y)', 'void Put<T>(this T x, scoped ref int y)',
          'Put(Func<int, int> f, (int a, int b) t)', 'Put(@"a""b" s)', 'Put($@"x" s)', "Put('\\'' c)", 'xPut(int a)', '@Put(int a)', 'Put (int a)', 'Put <T> (T a)', 'Put<T,(U)>(T a)',
          '[Put(1)]\nvoid Put(int a)', '[A] [Put(2)] Put(string s)', 'x@Put(int a) Put(string b)', '@@Put(int a) Put(string b)', 'Put(@$"a\\" s, int b)', 'Put($"a\\" s, int b)',
          'Put(in int x, ref readonly int y)', 'Put(in this int x, in scoped Span<int> s)', 'Put(int a; int b)', 'Put(int x = a<=b, int y)',
          '[A]Put(int a)', '[A]  Put(int a)', 'Put(int 9x, int y)', 'Put(ref this int x, out scoped int y)', 'Put(readonly params int[] x, ref readonly scoped int y)', 'Put(ref Foo<in T> x)', 'Put(in ref scoped int x)', 'Put(ref out scoped int x)', 'Put(ref in scoped int x)', '[Obsolete(\n Put(int a)', '[A Put(int a)', '  [A] [B Put(int a)', 'Put(@x"a\\" s, int b)', 'Put(@$"a\\" s, int b)', 'Put([NotNull][FromBody] string key, [A] [B(1)] int v)', "Put(char c = ')', int d)", "Put(char c = '\\'', int d)", 'Put(Action a = () => { }, int x)', 'Put(int[] a = { 1, 2 }, int x)', 'Put(int _x)', 'Put(string _value, int __n)', 'Put(ref int _)', 'Put(ref scoped\tint x)', 'Put(out scoped\nint x)', 'Put(in params\tint[] xs)'];
        const csInputs = both(csharp).flatMap((t) => [[t.split(/\r?\n/), 1, 40, 0, 'Put'], [t.split('\n'), 1, 40, 2, 'Put'], [t.split(/\r?\n/), 1, 1, 0, '@Put'],
          // A start past the lines, and an end above the start.
          [t.split(/\r?\n/), 9, 40, 0, 'Put'], [['', ...t.split(/\r?\n/)], 2, 1, 0, 'Put']]);
        const types = [...sequences(VOCAB.types, 2), ...[...sequences(VOCAB.types, 3)].filter((_, i) => i % 9 === 0)];
        const params = [...sequences(VOCAB.params, 2)];
        // Written parameters: attribute sections side by side, dotted annotation names, a quote, a brace or a string around a closer.
        const written = ['@ A int x', '@_Nullable String s', '@__ int y', '@9x int y', '@param :A int x', '@ 1 int x, @A int y', 'ref this int x', 'out scoped int y', 'readonly params int[] x', "c = '\\n', d", "c: Char = '\\'', d: Int", 'char c = \'x, int d', 's = "abc', 'a<<b, c', 'a << 2, c', 'List<<T>, U', '[NotNull][FromBody] string key', '[A] [B(1)] [C] int v', '@javax.annotation.Nullable String key', '@a.b.C(1) @D int v', '@a . b . C int v',
          "char c = ')'", "char c = '\\''", "c: Char = '('", 'Runnable r = () -> { f(a, b); }', 'int[] a = { 1, 2 }', 'f: () => Unit = { a, b }', 's: String = "a)b"', 'f: Int = { (1) }',
          "char c = ')', int d", 'Runnable r = () -> { f(a, b); }, int x', 'int[] a = { 1, (2) }, int x', 's: String = "a,b", t: Int', "c: Char = ',', d: Int", '{ a, b }, c', '(a, b), c', '[a, b], c'];
        const langs = ['java', 'kotlin', 'csharp', 'scala'];
        return ({
          ovSignatureTypes: sigInputs,
          ovCsharpTypes: csInputs,
          // And each C# type that has a keyword, alone, as an argument, qualified, and a name it is only the start of.
          ovNormalize: [...types, '9a::B', 'x::y::Z', 'List<a::B>', 'String_x', 'Int32_t', 'System.String_x', ...['String', 'Object', 'Boolean', 'Byte', 'SByte', 'Char', 'Decimal', 'Double', 'Single', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64', 'IntPtr', 'UIntPtr', 'Int128', 'Half']
            .flatMap((k) => [k, `List<${k}>`, `System.${k}`, `${k}[]`, `${k}x`, `${k}?`])].flatMap((t) => langs.map((l) => [t, l])),
          // And angles that close twice, which a list of one pair must not swallow.
          ovLoose: [...types, 'List<a>b>', 'Map<K, V>>x', 'A<B>C<D>>', 'A[B]C]', 'A<<B>>'].flatMap((t) => langs.map((l) => [t, l])),
          ovFits: [...types.flatMap((t) => [[t, ['T', 'A'], 'List<String>'], [t, ['T'], t.replace(/T/g, 'Int')], ['List<T>', ['T'], t], [t, [''], 'x'], [t.repeat(60), ['', 'T'], 'x'], ['>'.repeat(201), [''], t]]), ['>'.repeat(201), [''], 'x'], ['a'.repeat(201), [''], 'x'], ['a'.repeat(200) + ' ', [''], 'x'],
            // A type parameter filled with nothing is no fit.
            ['List<T>', ['T'], 'List<>'], ['T', ['T'], ''], ['A.T', ['T'], 'A.'], ['Map<K, V>', ['K', 'V'], 'Map<, V>'],
            ['1T', ['T'], '1x'], ['List<9T>', ['T'], 'List<9a>'], ['T1', ['T'], 'x1'], ['$T', ['T'], '$x'], ['T$', ['T'], 'x$'],
            // The length bound on each side, below, at and above it, with a pattern that fits and one that does not.
            ...[198, 199, 200, 201, 202].flatMap((n) => [
              ['List<T>', ['T'], `Map<${'x'.repeat(n - 5)}>`], ['List<T>', ['T'], `List<${'x'.repeat(n - 6)}>`], [`List<${'T'.repeat(n - 6)}>`, ['T'], 'List<x>'],
              [`Map<T, ${'x'.repeat(n - 9)}>`, ['T'], 'Map<y, z>'], ['T', ['T'], 'x'.repeat(n)], ['x'.repeat(n), ['T'], 'x'.repeat(n)], [`${'x'.repeat(n - 1)}T`, ['T'], 'xT'],
            ])],
          ovCompare: types.slice(0, 3000).flatMap((t) => [['List<T>', ['T'], t, 'java'], [t, ['A'], 'A', 'scala']]),
          ovBlankCsharp: both([...sequences(VOCAB.csharp, 2), ...[...sequences(VOCAB.csharp, 3)].filter((_, i) => i % 5 === 0)]),
          ovStripAnnotations: [...params, ...written],
          ovSplit: [...params, 'a: Int; b: Int', 'int a; int b', 'x: Int = a<=b, y: Int', 'int x = a<b, int y = c>d', ...written],
          ovParamType: [...params, 'in int x', 'ref readonly int y', 'scoped in Span<int> s', 'out int o', 'in this int x', 'in scoped Span<int> s', 'in params int[] a', ...written].flatMap((t) => langs.map((l) => [t, l])),
          ovParenGroups: [...params, ...written],
          ovTopLevel: [...params, 'x: Int = a<=b, y: Int', 'a<b, c>d', 'List<A, B>, C', ...written].flatMap((t) => [[t, ','], [t, ':']]),
        });
    },
  },
  {
    title: 'the decorators above a def, on every line of three tokens and written ones (isOverloadStub)',
    timeout: 30_000,
    inputs: () => {
        const lines = ['@overload', '@typing.overload', '@t.overload', '@ t . overload', '@typing_extensions.overload', '@ov', '@a.b.', '@a. .b', '@overload()', '# c', '',
          '@functools.wraps(', ')', '@decorate(1,', '    2)', 'def g(): ...', '@typing.overload # x', '@typing.overloadx', '@x.typing.overload', '@typing.\toverload', '@typing .overload', '@typing.\foverload'];
        const sets = [[['overload'], ['typing', 'typing_extensions']], [['ov'], ['typing', 't']], [[], ['typing']], [['overload', 'x'], ['a', 'typing']]];
        const inputs = [];
        for (const l of [...lines, ...sequences(VOCAB.decorator, 3)]) for (const [b, m] of sets) inputs.push([[l, 'def f(): ...'], 2, b, m]);
        for (const a of lines) for (const b of lines) inputs.push([[a, b, 'def f(): ...'], 3, ['overload', 'ov'], ['typing', 't']]);
        // A decorator over three lines between `@overload` and its stub: the last line holds two `)` and one `(`.
        inputs.push([['@overload', '@deco(', '    arg(1))', 'def f(x): ...', 'def f(x): return 1'], 4, ['overload'], ['typing']]);
        // An unclosed `(` in a comment between a multi-line decorator and its stub: the count going up must not
        // carry the comment's `(` into the decorator's `)` lines. Each is answered "a stub" by the reference, and
        // so are the twins that put the comment above the decorator; the twin without `@overload` is not a stub.
        inputs.push([['@overload', '@deco(', '    arg,', ')', '# see (the note', 'def f(x): ...', 'def f(x): return 1'], 6, ['overload'], ['typing']]);
        inputs.push([['@overload', '@deco(', '    arg)', '# see (the note', '# see (another', 'def f(x): ...', 'def f(x): return 1'], 6, ['overload'], ['typing']]);
        inputs.push([['@overload', '@deco(', '    arg,', ')', '#(', 'def f(x): ...', 'def f(x): return 1'], 6, ['overload'], ['typing']]);
        inputs.push([['# see (the note', '@overload', '@deco(', '    arg,', ')', 'def f(x): ...', 'def f(x): return 1'], 6, ['overload'], ['typing']]);
        inputs.push([['@deco(', '    arg,', ')', '# see (the note', 'def f(x): ...', 'def f(x): return 1'], 5, ['overload'], ['typing']]);
        return ({ pyStub: inputs });
    },
  },
  {
    title: 'the Swift readers on written heads and every text of two or three tokens, as written and with CRLF',
    timeout: 120_000,
    inputs: () => {
        const heads = ['struct HomeView: View, Sendable {', 'extension View {', '@available(*, message: "use class Foo") extension Foo {', 'struct User { enum CodingKeys: String, CodingKey {',
          'final class A<T: Equatable>: B<T>, C where T: D {', 'class A: B<Dictionary<K, V>>, Swift.Codable {', 'enum E: String {', 'actor Act: Sendable {', 'protocol P: AnyObject {',
          'struct S // : Fake\n: Real {', 'struct S /* : Fake */ : Real {', 'struct S: "x" {', 'class A.where X {', 'class A.where : B {', 'struct Swhere {', 'struct S where T: U {',
          'struct S<T> where T: U, V {', 'struct S<A>B> {', 'class X: #"raw "{"#, Y {', 'class X: """\n{\n""", Y {', 'extension API.PackageController.GetRoute {', 'extension A .B. C {',
          'extension A. {', 'extension A {', 'extension 9A.B {', '  extension A.B where C {', '@MainActor\nfinal class A: B {', 'struct A: B<C<D>, E> {', 'class A: B.C.D {',
          '@available(*, message: "extension Old.Path") extension API.Controller {', 'struct S: Anywhere {', '@available(*, message: "a\\" class X \\"b") extension Foo {','struct S: A where{', 'struct S :A {', 'struct S<T>:A{', 'struct S: A, Bwherex {', '@available(*, message: "a\\"extension Old.Path") extension A.B {', 'extension /* Old.Path */ A.B {',
          // A raw string's backslash escapes nothing; a plain one's does.
          'class X: #"a\\"#, Y {', '@available(*, message: #"x\\"#) struct S: A {', 'class X: ##"a"#b\\"##, Y {', 'class X: "a\\"{", Y {', 'class X: #"""\na\\"""#, Y {',
          // A backslash before a line end other than \n escapes nothing: no string there.
          '@A("x\\ class") extension Foo {', '@A("x\\\rclass") extension Foo {', '@A("x\\ class") extension Foo.Bar {', 'class X: "a\\ {", Y {'];
        const swift = both([...heads, ...sequences(VOCAB.swift, 2)]);
        const lineSets = swift.flatMap((t) => splitBoth(t));
        return ({
          swBlank: swift,
          swKeyword: swift,
          // Written heads: a space before a generic clause, a space before the colon after one, a where clause whose keyword ends a name.
          swClause: [...swift.map((t) => t.replace(/\s+/g, ' ')).flatMap((t) => [t, t.slice(t.search(/\b(extension|class|struct|enum|actor|protocol)\b/) >>> 0)]),
            'struct S <T>: A {', 'class C <T: Equatable>: B, D {', 'actor Q <T>: R {', 'struct Box<T> : Sendable {', 'class Node<Value> : Codable, Equatable {', 'enum Result<T, E: Error> : Hashable {',
            'struct S: A whereX {', 'struct S: Protocol whereabouts {', 'class C: Base, Sendable whereValue {'],
          swGenericArgs: [...swift, ...sequences(['<', '>', 'a', ',', ' '], 6)],
          swDeclaresExtension: lineSets.flatMap((l) => [[l, 1, 0, 9], [l, 1, 2, 1], [l, 2, 0, 3]]),
          swSupertypes: lineSets.flatMap((l) => [[l, 1, 0, 9], [l, 1, 4, 2]]),
          swExtendedPath: lineSets.flatMap((l) => [[l, 1, 0], [l, 1, 2]]),
          swReducer: lineSets.flatMap((l) => [[[...l, '@Reducer'], 1], [['@Reducer', ...l], 2], [l, 1]]),
        });
    },
  },
  {
    title: 'the written name of a Swift type reference, on every line of up to three tokens at every column',
    timeout: 150_000,
    inputs: () => {
        const lines = ['let a: Build.Id = x', 'API.PackageController.GetRoute.Model(name: x)', 'x: EventLoopFuture<Success>.Isolated', '  & Foo.Bar', '\t& Id', 'let a: A . B . Id',
          'let a: A<B<C>>.Id', 'f(A.B.Id())', 'Id', 'a.Id', '9A.Id', 'A.Id.Id'];
        const inputs = [];
        for (const l of [...lines, ...sequences(VOCAB.qualifier, 3)]) {
          for (const name of ['Id', 'B', 'Model']) for (let c = -1; c <= l.length + 1; c++) inputs.push([l, name, c]);
          inputs.push([l, 'Id', 0.5], [l, 'Id', -0.5], [l, 'Id', 1e9]);
        }
        // Written: a composition's `&` one column left of a qualified name; a qualifier cut at the 240-character window.
        return ({ swWritten: [...inputs, ['x & Q.Id', 'Id', 5], ['  Q.Id', 'Id', 3], ['&Q.Id', 'Id', 2], ['AB.'.repeat(79) + 'A.Id', 'Id', 0], ['AB. '.repeat(59) + 'AB.Id', 'Id', 0], ['AB.'.repeat(79) + 'A.Idx', 'Id', 0]] });
    },
  },
  {
    title: 'the Swift type-path call test (SWIFT_TYPE_PATH_CALL) on every text of up to four tokens and of five plain ones',
    timeout: 60_000,
    inputs: () => {
        const odd = ['Self', '.', 'A', 'Bc', 'a', '_', '9', '\u00c9', '\ud800', '\n', 'Selfie'];
        const plain = ['Self', '.', 'A', 'a', '_', '9'];
        return ({ swPathCall: [...new Set([...sequences(odd, 4), ...sequences(plain, 5), 'Selfie.A.b', 'SelfA.B.c', 'Ab.Cd.e', 'Bc.A.a', 'Self.A.b', 'A.B.c', 'A.b', 'A.B.', '.A.B.c', 'A..B.c', 'A.B.C.d_1', 'Self.Self.c', 'A.Self.c', 'A.B.c\n', 'A.B.\u00e9'])] });
    },
  },
  {
    title: 'random texts of the vocabularies and odd units (lone surrogates, U+2028, NUL, CRLF)',
    timeout: 60_000,
    inputs: () => {
        const r = rng(9);
        const text = (vocab, n) => {
          let s = '';
          const k = Math.floor(r() * n);
          for (let i = 0; i < k; i++) s += r() < 0.15 ? ODD[Math.floor(r() * ODD.length)] : vocab[Math.floor(r() * vocab.length)];
          return s;
        };
        const many = (vocab, n, count = 1500) => Array.from({ length: count }, () => text(vocab, n));
        return ({
          tpDeclared: headInputs(many(VOCAB.typeHead, 30, 300).map((t) => `Foo${t}`)),
          tpValues: headInputs(many(VOCAB.typeHead, 30, 300).map((t) => `Foo${t}`)),
          tpScalaImports: many(VOCAB.scalaImport, 40).map((t) => [t, 'O', 'T']),
          tpDefaultType: many(VOCAB.defaultType, 20),
          ovNormalize: many(VOCAB.types, 20).flatMap((t) => [[t, 'java'], [t, 'csharp']]),
          ovParamType: many(VOCAB.params, 20).flatMap((t) => [[t, 'java'], [t, 'kotlin'], [t, 'csharp']]),
          ovBlankCsharp: many(VOCAB.csharp, 30),
          ovSplit: many(VOCAB.params, 30),
          swBlank: many(VOCAB.swift, 30),
          swSupertypes: many(VOCAB.swift, 30).map((t) => [t.split(/\r?\n/), 1, 0, 9]),
          swWritten: many(VOCAB.qualifier, 20).map((t) => [t, 'Id', Math.floor(r() * (t.length + 2))]),
        });
    },
  },
];
