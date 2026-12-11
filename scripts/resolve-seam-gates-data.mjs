// The seam gates on data (RES-9): small contexts written as data, generated over
// every value each condition of the gates turns on (languages, reference kinds,
// names, node kinds, line spans, decorators and imports, qualified names,
// files and directories), each run through the reference function on a context
// object (`dataContext`) and through the port on the same data
// (`debugResolveGateOnData`, `debugResolveRunOnData`), the answers compared.
// Used by __tests__/kernel-resolve-seam-gates.test.ts and
// scripts/resolve-seam-gates-proof.mjs (`data`).
import { dataContext as baseDataContext } from './kernel-resolve-cases.mjs';
import { referenceModule, kernel, rng } from './resolve-seam-gates-lib.mjs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT } from './resolve-seam-gates-lib.mjs';

const require = createRequire(import.meta.url);

/** The context the data makes for the reference: kernel-resolve-cases.mjs's, with `getSupertypes` as data_context.rs answers it. */
export function dataContext(data) {
  const ctx = baseDataContext(data);
  const nodes = data.nodes ?? [];
  const supers = data.superclasses ?? {};
  ctx.getSupertypes = (typeName, language) => {
    const names = [];
    for (const n of nodes.filter((x) => x.name === typeName && x.language === language)) {
      for (const id of supers[n.id] ?? []) {
        const s = nodes.find((x) => x.id === id);
        if (s && s.name !== typeName && !names.includes(s.name)) names.push(s.name);
      }
    }
    return names;
  };
  return ctx;
}

let nextId = 0;
const node = (kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn = 0) => ({
  id: `n${nextId++}`, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn, endColumn: 0,
});
const ref = (referenceName, referenceKind, filePath, line, column, language, fromNodeId = '') => ({ fromNodeId, referenceName, referenceKind, line, column, filePath, language });

/** Cases of `gateTypeParameter`: `{ fn, data, calls: [[ref, targetNodeId], …] }`. */
export function typeParameterCases() {
  const cases = [];
  const HEADS = {
    scala: ['class Box[T, +A](x: T) {', 'def Box[F[_]: M, T](fa: F[T])(f: T => Int): T = {'],
    java: ['class Box<T extends Comparable<T>> {', 'public <T> T Box(Class<T> c) {'],
    kotlin: ['class Box<in T, out R> {', 'fun <reified T> Box(): T {'],
    csharp: ['class Box<T> where T : class {', 'T Box<T>(T x) {'],
    typescript: ['class Box<T = string> {', 'function Box<T extends K, U>(t: T): U {'],
    tsx: ['class Box<T> {'],
    swift: ['struct Box<T: Equatable> {', 'func Box<T>(_ t: T) -> T {'],
    rust: ['struct Box<T: Display> {', 'fn Box<T: Clone>(t: T) -> T {'],
    dart: ['class Box<T extends Object> {'],
    go: ['type Box[T any] struct {', 'func (p *Box[T]) Get() T {'],
    cpp: ['template <typename T, class U = Dflt>\nclass Box {'],
    vbnet: ['Class Box<T>'],
    arkts: ['class Box<T> {'],
    python: ['class Box<T>:'],
    ruby: ['class Box<T>'],
  };
  for (const [language, heads] of Object.entries(HEADS)) {
    for (const head of heads) {
      for (const kind of ['references', 'type_of', 'returns', 'instantiates', 'calls', 'imports']) {
        for (const name of ['T', 'U', 't', 'T1', '_T', 'Box']) {
          const lines = `${head}\n  body ${name}\n}\n`.split('\n');
          const start = head.split('\n').length;
          const dkind = language === 'go' && head.startsWith('func') ? 'method' : /^(class|struct|type|template|Class)/.test(head) ? (language === 'rust' || language === 'swift' || language === 'go' ? 'struct' : 'class') : 'function';
          const decl = node(dkind, 'Box', 'Box', 'f.src', language, start, start + 2);
          const target = node('class', name, name, 'g.src', language, 1, 1);
          const qualified = node('method', 'm', `Dflt::m`, 'g.src', language, 2, 2);
          const data = { nodes: [decl, target, qualified], files: { 'f.src': lines.join('\n') } };
          const calls = [[ref(name, kind, 'f.src', start + 1, 7, language), target.id]];
          if (language === 'cpp') calls.push([ref(`${name}::m`, 'calls', 'f.src', start + 1, 7, language), qualified.id], [ref(`${name}::m`, 'calls', 'f.src', start + 1, 7, language), target.id]);
          if (language === 'cpp') calls.push([ref(`${name}:m`, 'calls', 'f.src', start + 1, 7, language), qualified.id], [ref(`${name}:::m`, 'calls', 'f.src', start + 1, 7, language), qualified.id]);
          cases.push({ fn: 'gateTypeParameter', data, calls });
        }
      }
    }
  }
  // Every name declared as the parameter it is asked about (names with digits and underscores too).
  for (const language of ['scala', 'java', 'kotlin', 'typescript', 'go', 'cpp', 'swift']) {
    for (const name of ['T1', 'A2B', 'T_1', 'X', 't1', 'xT', '_T', 'aB1', 'T$']) {
      const head = language === 'cpp' ? `template <typename ${name}>\nclass Box {` : language === 'go' ? `type Box[${name} any] struct {` : language === 'scala' ? `class Box[${name}] {` : `class Box<${name}> {`;
      const start = head.split('\n').length;
      const decl = node(language === 'go' ? 'struct' : 'class', 'Box', 'Box', 'f.src', language, start, start + 2);
      const target = node('class', name, name, 'g.src', language, 1, 1);
      const qualified = node('method', 'm', 'Other::m', 'g.src', language, 2, 2);
      const data = { nodes: [decl, target, qualified], files: { 'f.src': `${head}\n  body ${name}\n}\n` } };
      cases.push({ fn: 'gateTypeParameter', data, calls: [[ref(name, 'type_of', 'f.src', start + 1, 7, language), target.id], [ref(`${name}::m`, 'calls', 'f.src', start + 1, 7, language), qualified.id], [ref(`${name}:m`, 'calls', 'f.src', start + 1, 7, language), qualified.id]] });
    }
  }
  // Scala: value parameters, members out of scope, imports, supertypes.
  const MODS = ['', 'implicit ', 'using ', 'val ', 'var ', 'override ', 'private ', 'protected ', 'final ', 'inline ', 'erased ', 'lazy '];
  for (const mod of MODS) {
    for (const k of ['calls', 'references', 'type_of']) {
      for (const dk of ['function', 'method', 'class']) {
        const text = `object O {\n  def go[A](${mod}f: A => Int, @deprecated("x") g: Int)(implicit h: Int): Int = {\n    f(g)\n  }\n}\n`;
        const decl = node(dk, 'go', 'O::go', 'a.scala', 'scala', 2, 4);
        const t = node('property', 'f', 'Cfg::f', 'b.scala', 'scala', 1, 1);
        cases.push({ fn: 'gateTypeParameter', data: { nodes: [decl, t], files: { 'a.scala': text } }, calls: [[ref('f', k, 'a.scala', 3, 4, 'scala'), t.id], [ref('g', k, 'a.scala', 3, 6, 'scala'), t.id], [ref('h', k, 'a.scala', 3, 6, 'scala'), t.id]] });
      }
    }
  }
  const IMPORTS = ['', 'import app.Outer._\n', 'import app.Outer.{X, Y}\n', 'import app.Outer.{Y}\n', 'import app.Outer.*\n', 'import app.Outer.X\n', 'import app.Outer.XX\n', 'import app.Outer.given\n', 'import xOuter.X\n', 'import app.Outer.{YX}\n', 'import app.Outer.{Y_}\n', 'import app.Outer.{a, YX, Z}\n'];
  const OWNER_KINDS = ['class', 'trait', 'module', 'interface', 'struct', 'enum', 'function', 'method', 'namespace'];
  const TARGET_KINDS = ['class', 'trait', 'type_alias', 'property', 'interface', 'struct', 'enum'];
  for (const imp of IMPORTS) {
    for (const ok of OWNER_KINDS) {
      for (const tk of TARGET_KINDS) {
        for (const shape of ['bare', 'dotted', 'inside', 'subtype', 'other-in-scope', 'two-in-scope', 'same-file-in-scope', 'off-column', 'dot-space', 'java-target', 'def-before', 'first-line', 'namesake-around', 'odd-owner', 'odd-target']) {
          const ownerName = shape === 'odd-owner' ? 'Outer$1' : 'Outer';
          const around = shape === 'namesake-around' ? 'Outer' : 'Use';
          const useText = `package app\n${imp}object ${around} extends Base {\n  val v: ${shape === 'dotted' ? 'Outer.' : shape === 'dot-space' ? 'Outer. ' : ''}X = null // X\n}\n`;
          const useLine = imp ? 4 : 3;
          const at = useText.split('\n')[useLine - 1];
          const col = shape === 'off-column' ? 2 : shape === 'dotted' ? at.indexOf('Outer.X') + 6 : shape === 'dot-space' ? at.indexOf('Outer. X') + 7 : at.indexOf(': X') + 2;
          const outer = node(ok, ownerName, ownerName, 'o.scala', 'scala', 1, 10);
          const targetName = shape === 'odd-target' ? 'X$1' : 'X';
          const target = node(tk, targetName, `${ownerName}::${targetName}`, 'o.scala', shape === 'java-target' ? 'java' : 'scala', 2, 3);
          const use = node('module', around, around, 'u.scala', 'scala', imp ? 3 : 2, imp ? 5 : 4);
          const nodes = [outer, target, use];
          const superclasses = {};
          if (shape === 'subtype') {
            const base = node('class', 'Base', 'Base', 'b.scala', 'scala', 1, 1);
            const outerAsBase = node('class', 'Outer', 'Outer', 'z.scala', 'scala', 1, 1);
            nodes.push(base, outerAsBase);
            superclasses[use.id] = [outerAsBase.id];
          }
          if (shape === 'other-in-scope' || shape === 'two-in-scope') nodes.push(node('trait', 'X', 'X', 'x.scala', 'scala', 1, 1));
          if (shape === 'two-in-scope') nodes.push(node('class', 'X', 'X', 'y.scala', 'scala', 1, 1));
          if (shape === 'same-file-in-scope') nodes.push(node('class', 'X', 'X', 'x2.scala', 'scala', 1, 1), node('class', 'X', 'X', 'u.scala', 'scala', 9, 9));
          // A container of the owner's name that ends before the target does (a def on the first line).
          if (shape === 'def-before') nodes.push(node('method', ownerName, ownerName, 'o.scala', 'scala', 1, 1));
          const files = { 'u.scala': useText, 'o.scala': shape === 'first-line' ? 'object Outer { val q: X = null\n  class X\n}\n' : 'object Outer {\n  class X\n}\n' };
          const fileOf = shape === 'inside' || shape === 'first-line' ? 'o.scala' : 'u.scala';
          const line = shape === 'inside' ? 2 : shape === 'first-line' ? 1 : useLine;
          const r = ref('X', 'references', fileOf, line, shape === 'inside' ? 8 : shape === 'first-line' ? 22 : col, 'scala');
          cases.push({ fn: 'gateTypeParameter', data: { nodes, files, superclasses }, calls: [[r, target.id], [{ ...r, referenceKind: 'type_of' }, target.id]] });
        }
      }
    }
  }
  cases.push(...typeParameterNeighbourCases());
  return cases;
}

/** Every node kind there is: those that declare type parameters and those that do not. */
const ALL_KINDS = ['class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'type_alias', 'function', 'method', 'union', 'module',
  'namespace', 'property', 'field', 'variable', 'constant', 'enum_member', 'parameter', 'import', 'export', 'route', 'component', 'file'];

/**
 * One case per member of each list and set the type parameter gate reads, per bound and per
 * condition: the declaration kinds (around the reference, and around a method of a generic one);
 * the Scala value parameters' names and modifiers; the kinds of an in-scope namesake; C++ names
 * qualified with something before the parameter; the owner's containers and the declarations
 * around a reference; each modifier and variance before a parameter.
 */
function typeParameterNeighbourCases() {
  const cases = [];
  // The declaration kinds: a declaration of each kind around the reference declares T.
  for (const kind of ALL_KINDS) {
    for (const [language, head] of [['java', 'class Box<T> {'], ['scala', 'class Box[T] {'], ['rust', 'struct Box<T> {'], ['swift', 'struct Box<T> {'], ['typescript', 'type Box<T> = {']]) {
      const decl = node(kind, 'Box', 'Box', 'f.src', language, 1, 5);
      const inner = node('method', 'get', 'Box::get', 'f.src', language, 2, 3);
      const target = node('class', 'T', 'T', 'g.src', language, 1, 1);
      const qualified = node('method', 'm', 'Dflt::m', 'g.src', language, 2, 2);
      const data = { nodes: [decl, inner, target, qualified], files: { 'f.src': `${head}\n  get(): T {\n    T x\n  }\n}\n` } };
      cases.push({ fn: 'gateTypeParameter', data, calls: [[ref('T', 'type_of', 'f.src', 3, 4, language), target.id], [ref('T', 'references', 'f.src', 2, 9, language), target.id]] });
    }
    // C++: a template above a declaration of each kind.
    const decl = node(kind, 'Box', 'Box', 'f.cc', 'cpp', 2, 5);
    const target = node('class', 'T', 'T', 'g.cc', 'cpp', 1, 1);
    const member = node('method', 'f', 'TcParser::f', 'g.cc', 'cpp', 2, 2);
    const data = { nodes: [decl, target, member], files: { 'f.cc': 'template <typename T = TcParser>\nclass Box {\n  T x;\n  T::f();\n};\n' } };
    cases.push({ fn: 'gateTypeParameter', data, calls: [[ref('T', 'type_of', 'f.cc', 3, 2, 'cpp'), target.id], [ref('T::f', 'calls', 'f.cc', 4, 2, 'cpp'), member.id], [ref('T::f', 'calls', 'f.cc', 4, 2, 'cpp'), target.id]] });
  }
  // A Scala def whose head does not hold its name where the reader looks, or holds a list it never closes.
  for (const head of ['x(f: Int) = {', '(f: Int) def go[A(g: Int) = {', 'xx(f: Int)(g: Int) = {', 'def go[A](f: Int', 'def go(f: Int', 'go(f: Int)',
    'def go(h: Map<A, f: B>, g: Int) = {', 'def go(h: A => B, f: Int)(g: C -> D) = {', 'def go(implicit @a f: Int, val @b(1) g: Int) = {', 'def go(h: Int @a f: Int, g: Int) = {', 'def go(x@a f: Int, implicit @b g: Int) = {', 'def go(@a @b f: Int, @c(1) @d.e g: Int) = {', 'def go(@a(1)@b f: Int) = {']) {
    for (const kind of ['method', 'function']) {
      const decl = node(kind, 'go', 'O::go', 'a.scala', 'scala', 1, 3);
      const t = node('property', 'f', 'Cfg::f', 'b.scala', 'scala', 1, 1);
      // (and the names an annotation dropped from the middle of a parameter would join)
      const calls = ['f', 'g', 'xf', 'implicitg', 'implicitf', 'valg'].map((n) => [ref(n, 'calls', 'a.scala', 2, 2, 'scala'), t.id]);
      cases.push({ fn: 'gateTypeParameter', data: { nodes: [decl, t], files: { 'a.scala': `${head}\n  f(g)\n}\n` } }, calls });
    }
  }
  // Heads over several lines, CRLF and LF, read through getFileLines and through readFile (a context without it).
  for (const eol of ['\n', '\r\n']) {
    for (const lacks of [[], ['getFileLines']]) {
      for (const [language, head] of [['java', 'class Box<T,\n    U> {'], ['scala', 'def go[A](\n  f: A => Int,\n  g: Int): A = {'], ['cpp', 'template <typename T,\n  class U = TcParser>\nclass Box {'], ['go', 'func (p *Box[T,\n  U]) Get() T {']]) {
        const lines = `${head}\n  T U f g\n}\n`.split('\n');
        const start = language === 'cpp' ? 3 : 1;
        const decl = node(language === 'go' ? 'method' : language === 'scala' ? 'method' : 'class', language === 'scala' ? 'go' : language === 'go' ? 'Get' : 'Box', 'Box', 'f.src', language, start, lines.length - 1);
        const body = lines.findIndex((l) => l.startsWith('  T U')) + 1;
        const nodes = [decl, ...['T', 'U', 'f', 'g'].map((n) => node('class', n, n, 'g.src', language, 1, 1))];
        const calls = nodes.slice(1).flatMap((t) => [[ref(t.name, 'type_of', 'f.src', body, 2, language), t.id], [ref(t.name, 'calls', 'f.src', body, 2, language), t.id]]);
        cases.push({ fn: 'gateTypeParameter', data: { nodes, files: { 'f.src': lines.join(eol) }, lacks }, calls });
      }
    }
  }
  // A Go method's receiver declares its type's parameters only with a space after the name: `func (r *List[T])` declares
  // T, so a reference to T in the body is dropped; `func (r*List[T])` declares none, so the reference is kept. Side by side.
  for (const recv of ['r *List[T]', 'r*List[T]']) {
    const decl = node('method', 'Push', 'List::Push', 'l.go', 'go', 1, 3);
    const t = node('class', 'T', 'T', 'g.go', 'go', 1, 1);
    const text = `func (${recv}) Push(x T) {\n\tvar y T\n\t_ = y\n}\n`;
    cases.push({ fn: 'gateTypeParameter', data: { nodes: [decl, t], files: { 'l.go': text } }, calls: [[ref('T', 'type_of', 'l.go', 2, 7, 'go'), t.id], [ref('T', 'references', 'l.go', 2, 7, 'go'), t.id]] });
  }
  // A Scala method's value parameter read through a context without getFileLines: the lines come from readFile,
  // split at the line ends (LF text is one line when split at \r\n), and the call is on the body's third line.
  for (const eol of ['\n', '\r\n']) {
    const text = ['class C {', '  def run(f: Int => Int, a: Int): Int = {', '    f(a)', '  }', '}'].join(eol) + eol;
    const decl = node('method', 'run', 'C::run', 'a.scala', 'scala', 2, 4);
    const t = node('property', 'f', 'Cfg::f', 'b.scala', 'scala', 1, 1);
    cases.push({ fn: 'gateTypeParameter', data: { nodes: [decl, t], files: { 'a.scala': text }, lacks: ['getFileLines'] }, calls: [[ref('f', 'calls', 'a.scala', 3, 4, 'scala'), t.id], [ref('f', 'references', 'a.scala', 3, 4, 'scala'), t.id]] });
  }
  // Scala value parameters named every way a name starts, under each kind of enclosing declaration.
  const PARAMS = ['_f', 'f', 'F', 'f1', '_', '__', 'f_g', '$f', '1f', 'ff$'];
  for (const kind of ALL_KINDS) {
    const text = `object O {\n  def go[A](${PARAMS.map((p) => `${p}: Int`).join(', ')}): Int = {\n    ${PARAMS.join(' ')}\n  }\n}\n`;
    const decl = node(kind, 'go', 'O::go', 'a.scala', 'scala', 2, 4);
    const t = node('property', 'f', 'Cfg::f', 'b.scala', 'scala', 1, 1);
    const line = text.split('\n')[2];
    const calls = [];
    for (const p of PARAMS) for (const k of ['calls', 'references', 'type_of', 'imports']) calls.push([ref(p, k, 'a.scala', 3, line.indexOf(p), 'scala'), t.id]);
    cases.push({ fn: 'gateTypeParameter', data: { nodes: [decl, t], files: { 'a.scala': text } }, calls });
  }
  // A Scala type out of scope, and a namesake of each kind that is in scope (a package member).
  for (const kind of ALL_KINDS) {
    for (const targetKind of ['class', 'trait', 'interface', 'struct', 'enum', 'type_alias', 'module', 'function', 'property']) {
      const outer = node('module', 'Outer', 'Outer', 'o.scala', 'scala', 1, 3);
      const target = node(targetKind, 'X', 'Outer::X', 'o.scala', 'scala', 2, 2);
      const use = node('module', 'Use', 'Use', 'u.scala', 'scala', 1, 3);
      const namesake = node(kind, 'X', 'X', 'x.scala', 'scala', 1, 1);
      const nodes = [outer, target, use, namesake];
      const files = { 'o.scala': 'object Outer {\n  class X\n}\n', 'u.scala': 'object Use {\n  val v: X = null\n}\n' };
      // From Scala, and from a language that is not (the Scala member test reads any reference to a Scala member).
      const calls = ['scala', 'java', 'kotlin', 'python'].map((l) => [ref('X', 'references', 'u.scala', 2, 9, l), target.id]);
      cases.push({ fn: 'gateTypeParameter', data: { nodes, files }, calls });
      // The namesake in another language.
      cases.push({ fn: 'gateTypeParameter', data: { nodes: [outer, target, use, node(kind, 'X', 'X', 'x.java', 'java', 1, 1)], files }, calls });
      // Two namesakes in scope, one in the reference's file.
      const second = node(kind, 'X', 'X', 'u.scala', 'scala', 3, 3);
      cases.push({ fn: 'gateTypeParameter', data: { nodes: [...nodes, second], files }, calls: [[ref('X', 'references', 'u.scala', 2, 9, 'scala'), target.id]] });
    }
  }
  // The Scala site of a member reference: names that are not words, a line past the file, a dot earlier on
  // the line, a dot at the line's start, each as written and through a context without getFileLines over CRLF.
  {
    const lines = ['object Use {', '  val v: Outer.X = null; val w: |+| = 1; val z: 1X', '  val y = a.b; val v: X = null', '.X', '}'];
    const sites = [['Outer.X', 2, lines[1].indexOf('Outer.X')], ['|+|', 2, lines[1].indexOf('|+|')], ['1X', 2, lines[1].indexOf('1X')], ['X', 3, lines[2].indexOf(': X') + 2],
      ['X', 4, 1], ['X', 4, 0], ['X', 99, 0], ['X', 2, lines[1].indexOf('.X') + 1], ['X.Y', 3, 4]];
    for (const [eol, lacks] of [['\n', []], ['\r\n', ['getFileLines']], ['\n', ['getFileLines']]]) {
      for (const ok of ['module', 'class', 'function']) {
        const outer = node(ok, 'Outer', 'Outer', 'o.scala', 'scala', 1, 3);
        const target = node('class', 'X', 'Outer::X', 'o.scala', 'scala', 2, 2);
        const use = node('module', 'Use', 'Use', 'u.scala', 'scala', 1, 5);
        const files = { 'o.scala': 'object Outer {\n  class X\n}\n', 'u.scala': lines.join(eol) + eol };
        const calls = sites.map(([name, line, col]) => [ref(name, 'references', 'u.scala', line, col, 'scala'), target.id]);
        cases.push({ fn: 'gateTypeParameter', data: { nodes: [outer, target, use], files, lacks }, calls });
      }
    }
  }
  // C++: the declarations around a reference in either order, the template on the outer one only.
  for (const order of ['inner first', 'outer first']) {
    const cls = node('class', 'Box', 'Box', 'f.cc', 'cpp', 2, 7);
    const method = node('method', 'run', 'Box::run', 'f.cc', 'cpp', 4, 6);
    const fn = node('function', 'free', 'free', 'f.cc', 'cpp', 3, 6);
    const target = node('method', 'f', 'TcParser::f', 'g.cc', 'cpp', 1, 1);
    const other = node('method', 'f', 'Other::f', 'g.cc', 'cpp', 2, 2);
    const text = 'template <typename T = TcParser>\nclass Box {\n  // x\n  void run() {\n    T::f();\n  }\n};\n';
    const nodes = order === 'inner first' ? [method, fn, cls, target, other] : [cls, fn, method, target, other];
    cases.push({ fn: 'gateTypeParameter', data: { nodes, files: { 'f.cc': text } }, calls: [[ref('T::f', 'calls', 'f.cc', 5, 4, 'cpp'), target.id], [ref('T::f', 'calls', 'f.cc', 5, 4, 'cpp'), other.id], [ref('T', 'type_of', 'f.cc', 5, 4, 'cpp'), target.id]] });
  }
  // C++: a name qualified by a template parameter, with something before it or between.
  for (const name of ['T', 'T::U', '::T', '~T', 'x T', 'T<int>', '9T', '_T', 'T1', 'TT']) {
    const decl = node('class', 'Box', 'Box', 'f.cc', 'cpp', 2, 4);
    const target = node('method', 'f', 'TcParser::f', 'g.cc', 'cpp', 1, 1);
    const other = node('method', 'f', 'Other::f', 'g.cc', 'cpp', 2, 2);
    const data = { nodes: [decl, target, other], files: { 'f.cc': `template <typename T = TcParser, class U>\nclass Box {\n  ${name}::f();\n};\n` } };
    cases.push({ fn: 'gateTypeParameter', data, calls: [[ref(`${name}::f`, 'calls', 'f.cc', 3, 2, 'cpp'), target.id], [ref(`${name}::f`, 'calls', 'f.cc', 3, 2, 'cpp'), other.id]] });
  }
  // scalaMemberInScope: the owner's containers (another file's of its name, one starting later, one ending
  // earlier, a one-line owner, a reference on the owner's last line) and the declarations around a reference.
  for (const ok of ['class', 'trait', 'module', 'interface', 'struct', 'enum', 'function', 'method', 'namespace', 'property']) {
    // Each container of the owner's name: of this kind and of a def's (another file's, one starting on a later
    // line, one ending before the target, one on the target's own first and last line).
    const shapes = {};
    for (const ck of [ok, 'method']) {
      shapes[`elsewhere ${ck}`] = { extra: [node(ck, 'Outer', 'Outer', 'e.scala', 'scala', 1, 10)] };
      shapes[`later ${ck}`] = { extra: [node(ck, 'Outer', 'Outer', 'o.scala', 'scala', 3, 12)] };
      shapes[`earlier ${ck}`] = { extra: [node(ck, 'Outer', 'Outer', 'o.scala', 'scala', 1, 1)] };
      shapes[`on the target ${ck}`] = { extra: [node(ck, 'Outer', 'Outer', 'o.scala', 'scala', 2, 2)] };
    }
    // The reference on the owner's last line, after it, before it (an owner opening on line 2), inside a
    // one-line owner and outside it.
    Object.assign(shapes, {
      lastLine: { at: ['o.scala', 4, 9] }, after: { at: ['o.scala', 5, 7] }, before: { before: true, at: ['o.scala', 1, 7] },
      oneLine: { oneLine: true, at: ['o.scala', 1, 36] }, oneLineOutside: { oneLine: true },
    });
    for (const [, s] of Object.entries(shapes)) {
      for (const imp of ['', 'import Outer._\n']) {
        const oText = s.oneLine ? 'object Outer { class X; val q: X = null }\n' : s.before ? 'val s: X = null\nobject Outer {\n  class X\n  val q = 1 }\n' : 'object Outer {\n  class X\n  val p = 1\n  val q: X = null }\nval r: X = null\n';
        const outer = node(ok, 'Outer', 'Outer', 'o.scala', 'scala', s.before ? 2 : 1, s.oneLine ? 1 : 4);
        const target = node('class', 'X', 'Outer::X', 'o.scala', 'scala', s.oneLine ? 1 : s.before ? 3 : 2, s.oneLine ? 1 : s.before ? 3 : 2);
        const use = node('module', 'Use', 'Use', 'u.scala', 'scala', imp ? 2 : 1, imp ? 4 : 3);
        for (const first of [true, false]) {
          const nodes = first ? [...(s.extra ?? []), outer, target, use] : [outer, target, use, ...(s.extra ?? [])];
          const files = { 'o.scala': oText, 'u.scala': `${imp}object Use {\n  val v: X = null\n}\n`, 'e.scala': 'object Outer {\n}\n' };
          const [file, line, col] = s.at ?? ['u.scala', imp ? 3 : 2, 9];
          cases.push({ fn: 'gateTypeParameter', data: { nodes, files }, calls: [[ref('X', 'references', file, line, col, 'scala'), target.id]] });
        }
      }
    }
    // A declaration of each kind around the reference, named like the owner (or a subtype of it), alone and
    // inside or around a declaration of another kind.
    for (const aroundName of ['Outer', 'Other']) {
      const outer = node(ok, 'Outer', 'Outer', 'o.scala', 'scala', 1, 3);
      const target = node('class', 'X', 'Outer::X', 'o.scala', 'scala', 2, 2);
      const around = node(ok === 'property' ? 'function' : ok, aroundName, aroundName, 'u.scala', 'scala', 1, 3);
      const files = { 'o.scala': 'object Outer {\n  class X\n}\n', 'u.scala': `def ${aroundName}() = {\n  val v: X = null\n}\n` };
      const superclasses = aroundName === 'Other' ? { [around.id]: [outer.id] } : {};
      cases.push({ fn: 'gateTypeParameter', data: { nodes: [outer, target, around], files, superclasses }, calls: [[ref('X', 'references', 'u.scala', 2, 9, 'scala'), target.id]] });
      for (const otherKind of ['function', 'method', 'property', 'class']) {
        const other = node(otherKind, 'f', 'f', 'u.scala', 'scala', 1, 3);
        const owners = node('class', aroundName, aroundName, 'u.scala', 'scala', 1, 3);
        const sup = aroundName === 'Other' ? { [owners.id]: [outer.id] } : {};
        for (const nodes of [[outer, target, other, owners], [outer, target, owners, other]]) cases.push({ fn: 'gateTypeParameter', data: { nodes, files, superclasses: sup }, calls: [[ref('X', 'references', 'u.scala', 2, 9, 'scala'), target.id]] });
      }
    }
  }
  // Owners and targets whose names are words, are not, start with a digit or a dollar, or are one letter;
  // an owner of an empty qualified name; a target the context does not know.
  for (const ownerName of ['Outer', '$Outer', '1Outer', 'Outer$1', 'O', '_Outer', 'Ou.ter']) {
    for (const targetName of ['X', '$X', '1X', 'XY', 'X$1', '_X', 'X.Y']) {
      for (const imp of ['', `import ${ownerName}._\n`, `import ${ownerName}.${targetName}\n`]) {
        const outer = node('module', ownerName, ownerName, 'o.scala', 'scala', 1, 3);
        const target = node('class', targetName, `${ownerName}::${targetName}`, 'o.scala', 'scala', 2, 2);
        const files = { 'o.scala': 'object O {\n  class X\n}\n', 'u.scala': `${imp}object Use {\n  val v: X = null\n}\n` };
        cases.push({ fn: 'gateTypeParameter', data: { nodes: [outer, target], files }, calls: [[ref('X', 'references', 'u.scala', imp ? 3 : 2, 9, 'scala'), target.id]] });
      }
    }
  }
  // A bare reference to a member of `Outer` (a class) inside a class that does not extend it, under a declaration
  // that is not a class, trait or object but is named like the owner (`def Outer()`), or is a method `Helper` whose
  // class `Helper extends Outer` exists elsewhere (so getSupertypes('Helper') holds Outer). Those declarations do not
  // bring the owner's members into scope; the twin with a class of that name does.
  {
    const useText = (head) => `object Use {\n  class Other {\n    ${head}\n      val v: X = null\n    }\n  }\n}\n`;
    const owner = node('class', 'Outer', 'Outer', 'o.scala', 'scala', 1, 3);
    const target = node('class', 'X', 'Outer::X', 'o.scala', 'scala', 2, 2);
    const use = node('module', 'Use', 'Use', 'u.scala', 'scala', 1, 7);
    const other = node('class', 'Other', 'Use::Other', 'u.scala', 'scala', 2, 6);
    const shapes = [
      { head: 'def Outer() = {', kind: 'method', name: 'Outer' },
      { head: 'class Outer() {', kind: 'class', name: 'Outer' },
      { head: 'def Helper() = {', kind: 'method', name: 'Helper', subclass: true },
      { head: 'class Helper() {', kind: 'class', name: 'Helper', subclass: true },
    ];
    for (const { head, kind, name, subclass } of shapes) {
      const text = useText(head);
      const around = node(kind, name, `Use::Other::${name}`, 'u.scala', 'scala', 3, 5);
      const nodes = [owner, target, use, other, around];
      const files = { 'o.scala': 'object Outer {\n  class X\n}\n', 'u.scala': text };
      let superclasses = {};
      if (subclass) {
        const helper = node('class', 'Helper', 'Helper', 'h.scala', 'scala', 1, 3);
        nodes.push(helper);
        files['h.scala'] = 'class Helper extends Outer {\n}\n';
        superclasses = { [helper.id]: [owner.id] };
      }
      const r = ref('X', 'references', 'u.scala', 4, text.split('\n')[3].indexOf('X'), 'scala');
      cases.push({ fn: 'gateTypeParameter', data: { nodes, files, superclasses }, calls: [[r, target.id], [{ ...r, referenceKind: 'type_of' }, target.id]] });
    }
  }
  for (const qn of ['::X', 'X', 'Outer::X']) {
    const blank = node('module', 'Outer', '', 'o.scala', 'scala', 1, 3);
    const target = node('class', 'X', qn, 'o.scala', 'scala', 2, 2);
    const files = { 'o.scala': 'object Outer {\n  class X\n}\n', 'u.scala': 'object Use {\n  val v: X = null\n}\n' };
    cases.push({ fn: 'gateTypeParameter', data: { nodes: [blank, target], files }, calls: [[ref('X', 'references', 'u.scala', 2, 9, 'scala'), target.id], [ref('X', 'references', 'u.scala', 2, 9, 'scala'), 'missing']] });
  }
  // Each modifier and variance before a parameter, alone, with a name, and with two.
  for (const mod of ['in', 'out', 'reified', 'const', 'typename', 'class', 'struct', '+', '-', "'", 'inline', 'where']) {
    for (const [language, head] of [['kotlin', `class Box<${mod} T, ${mod}  U> {`], ['rust', `struct Box<${mod} N: usize, ${mod}> {`], ['scala', `class Box[${mod}A, ${mod} B] {`], ['typescript', `class Box<${mod} ${mod} T> {`]]) {
      const decl = node('class', 'Box', 'Box', 'f.src', language, 1, 3);
      const calls = [];
      const nodes = [decl];
      for (const name of ['T', 'U', 'N', 'A', 'B', mod.replace(/\W/g, '') || 'Z']) {
        const t = node('class', name, name, 'g.src', language, 1, 1);
        nodes.push(t);
        calls.push([ref(name, 'type_of', 'f.src', 2, 2, language), t.id]);
      }
      cases.push({ fn: 'gateTypeParameter', data: { nodes, files: { 'f.src': `${head}\n  x\n}\n` } }, calls });
    }
  }
  return cases;
}

/**
 * Random small projects for the type parameter gate, seeded: files of each generic language and two
 * that are not, whose lines are declaration heads of every form the readers know (type and value
 * parameters, C++ templates, Go receivers, modifiers, annotations), imports, objects and members;
 * nodes of every kind over a few names and qualified names, on random lines; references named
 * bare, qualified (`T::f`, `::T::f`, `~T::f`, `T:m`) and like value parameters, of every kind.
 */
export function typeParameterRandomCases(seed = 31, count = 1500) {
  const r = rng(seed);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const LANGS = ['scala', 'java', 'kotlin', 'csharp', 'typescript', 'tsx', 'swift', 'rust', 'dart', 'go', 'cpp', 'vbnet', 'arkts', 'python', 'c'];
  const NAMES = ['T', 'U', 'A', 'N', '_f', 'f', 'g', 'Outer', 'X', 'Box', 'T1', 'go', 'TcParser'];
  const LINES = [
    'class Box<T, U> {', 'class Box[T, +A](f: T) {', 'struct Buf<const N: usize> {', 'interface Box<in T, out U> {', 'template <typename T, class U = TcParser>',
    'template <int N = 0>', '  def go[A](f: A => Int, _f: Int)(implicit g: Int): A = {', 'fun <reified T> go(): T {', 'func (p *Box[T]) go() T {', 'type Box[T any] struct {',
    'public <T extends Comparable<T>> T go(T a) {', 'trait Box[@sp(Int) A] {', 'enum Box<T> {', 'typealias Box<T> = [T]', 'union Box<T> {', '  val v: X = null',
    'import app.Outer._', 'import app.Outer.{X, T}', 'object Outer {', '  class X', '}', '  f(g)', '  T::go();', '  ::T::go();', '  body T U N', '  _f(1)', 'def Box[T]', '',
  ];
  const KINDS = [...ALL_KINDS.slice(0, 16), 'class', 'method', 'function', 'module'];
  const cases = [];
  for (let p = 0; p < count; p++) {
    const language = pick(LANGS);
    const files = {};
    for (const f of ['a.src', 'b.src']) files[f] = Array.from({ length: 8 }, () => pick(LINES)).join(r() < 0.2 ? '\r\n' : '\n') + '\n';
    const nodes = [];
    for (let i = 0, n = 3 + Math.floor(r() * 8); i < n; i++) {
      const name = pick(NAMES);
      const start = 1 + Math.floor(r() * 8);
      const qn = r() < 0.5 ? name : `${pick(['Outer', 'TcParser', 'Box', 'Outer::Inner'])}::${name}`;
      nodes.push(node(pick(KINDS), name, qn, pick(['a.src', 'b.src']), r() < 0.9 ? language : pick(LANGS), start, start + Math.floor(r() * 5)));
    }
    const calls = [];
    for (let c = 0; c < 6; c++) {
      const file = pick(['a.src', 'b.src']);
      const line = 1 + Math.floor(r() * 9);
      const text = files[file].split(/\r?\n/)[line - 1] ?? '';
      const base = pick(NAMES);
      const name = r() < 0.25 ? pick([`${base}::go`, `::${base}::go`, `~${base}::go`, `${base}:go`, `${base}::${pick(NAMES)}::go`]) : base;
      const at = text.indexOf(name);
      const column = at >= 0 && r() < 0.8 ? at : Math.floor(r() * 20);
      calls.push([ref(name, pick(['references', 'type_of', 'returns', 'instantiates', 'calls', 'imports']), file, line, column, r() < 0.9 ? language : pick(LANGS)), pick(nodes).id]);
    }
    cases.push({ fn: 'gateTypeParameter', data: { nodes, files }, calls });
  }
  return cases;
}

/** Cases of `preferPythonImplementation`. */
export function pythonCases() {
  const cases = [];
  const DECOS = ['@overload', '@typing.overload', '@t.overload', '@ ov', '@typing_extensions.overload', '@other', '@overload()', '@x.overload', '# c\n@overload', '@deco(\n    1,\n)\n@overload', '@overload\n# c', '', '@a.b.', '@functools.wraps(f)\n@overload'];
  const IMPORTS = [[], [{ localName: 'overload', exportedName: 'overload', source: 'typing' }], [{ localName: 't', exportedName: '*', source: 'typing', isNamespace: true }],
    [{ localName: 'ov', exportedName: 'overload', source: 'typing' }], [{ localName: 'overload', exportedName: 'overload', source: 'plum' }], [{ localName: 'typing', exportedName: '*', source: 'typing', isNamespace: true }],
    [{ localName: 'x', exportedName: '*', source: 'typing_extensions', isNamespace: true }]];
  for (const d1 of DECOS) {
    for (const d2 of ['@overload', '@other', '']) {
      for (const imps of IMPORTS) {
        for (const kind of ['function', 'method', 'class']) {
          for (const tail of ['impl', 'none', 'two-impls', 'other-scope', 'same-line']) {
            const parts = [`${d1}\ndef go(x: int) -> int: ...`, `${d2}\ndef go(x: str) -> str: ...`];
            if (tail !== 'none') parts.push('def go(x):\n    return x');
            if (tail === 'two-impls') parts.push('def go(x, y):\n    return y');
            const text = parts.join('\n');
            const lines = text.split('\n');
            const nodes = [];
            lines.forEach((l, i) => {
              if (l.startsWith('def go')) nodes.push(node(kind, 'go', tail === 'other-scope' && nodes.length === 2 ? 'C::go' : 'go', 'lib.py', 'python', tail === 'same-line' && nodes.length === 2 ? i : i + 1, i + 2));
            });
            const data = { nodes, files: { 'lib.py': text }, importMappings: { 'lib.py': imps } };
            const calls = nodes.map((n) => [ref('go', 'calls', 'main.py', 1, 0, 'python'), n.id]);
            calls.push([ref('go', 'calls', 'main.py', 1, 0, 'python'), nodes[0].id], [ref('go', 'calls', 'main.py', 1, 0, 'python'), 'missing']);
            // A reference of another language to the same defs: kept.
            calls.push([ref('go', 'calls', 'main.py', 1, 0, 'javascript'), nodes[0].id], [ref('go', 'calls', 'main.py', 1, 0, 'cython'), nodes[0].id]);
            cases.push({ fn: 'preferPythonImplementation', data, calls });
          }
        }
      }
    }
  }
  // Decorators between the stub's `overload` and its def, and imports of other names and modules,
  // each against each.
  const DECOS2 = [...DECOS, '@overload\n@deco(\n    1,\n)', '@overload\n@deco(1,\n  2)', '@overload\n@ -x', '@overload\n@(x)', '@t.u.overload', '@List', '@np.overload', '@x.overload\n@np.wraps',
    // Lines with more ( than ) between the stub's overload and its def, and above it.
    '@overload\n@b((', '@overload\n@b(()\n@c)', '@a(\n  1)\n@b((\n@overload', '@overload\n@b(\n@c(1))', '@b((\n@overload', '@overload\n((\n)\n@c',
    '@overload\n@deco(\n  1)\n@other', '@overload\n@a(\n  1,\n  2)\n@b\n@c'];
  const IMPORTS2 = [...IMPORTS, [{ localName: 'List', exportedName: 'List', source: 'typing' }], [{ localName: 'np', exportedName: '*', source: 'numpy', isNamespace: true }],
    [{ localName: 't.u', exportedName: '*', source: 'typing', isNamespace: true }], [{ localName: 'x', exportedName: 'overload', source: 'typing', isNamespace: true }],
    [{ localName: 'overload', exportedName: 'overload', source: 'typing' }, { localName: 'List', exportedName: 'List', source: 'typing_extensions' }], [{ localName: 'np', exportedName: 'overload', source: 'numpy' }]];
  const stubs = (d1, tail) => [`${d1}\ndef go(x: int) -> int: ...`, '@overload\ndef go(x: str) -> str: ...', ...(tail === 'none' ? [] : ['def go(x):\n    return x'])].join('\n');
  const defsOf = (text, make) => {
    const nodes = [];
    text.split(/\r?\n/).forEach((l, i) => {
      if (l.startsWith('def go')) nodes.push(make(nodes.length, i + 1));
    });
    return nodes;
  };
  const callsOn = (nodes) => [...nodes.map((n) => [ref('go', 'calls', 'main.py', 1, 0, 'python'), n.id]), [ref('go', 'calls', 'main.py', 1, 0, 'python'), nodes[0].id]];
  for (const d1 of DECOS2) {
    for (const imps of IMPORTS2) {
      for (const tail of ['impl', 'none']) {
        const text = stubs(d1, tail);
        const nodes = defsOf(text, (_, line) => node('function', 'go', 'go', 'lib.py', 'python', line, line + 1));
        cases.push({ fn: 'preferPythonImplementation', data: { nodes, files: { 'lib.py': text }, importMappings: { 'lib.py': imps } }, calls: callsOn(nodes) });
      }
    }
  }
  // One condition each: defs of another language, defs of mixed kinds in one scope, a context without
  // getNodesInFileNamed (other names in the file), and one without getFileLines over CRLF lines.
  for (const d1 of DECOS2) {
    const text = stubs(d1, 'impl');
    const imports = { 'lib.py': IMPORTS[1] };
    const other = defsOf(text, (_, line) => node('function', 'go', 'go', 'lib.py', 'cython', line, line + 1));
    cases.push({ fn: 'preferPythonImplementation', data: { nodes: other, files: { 'lib.py': text }, importMappings: imports }, calls: callsOn(other) });
    for (const kinds of [['function', 'class', 'function'], ['method', 'method', 'function'], ['class', 'function', 'function']]) {
      const mixed = defsOf(text, (k, line) => node(kinds[k] ?? 'function', 'go', 'go', 'lib.py', 'python', line, line + 1));
      cases.push({ fn: 'preferPythonImplementation', data: { nodes: mixed, files: { 'lib.py': text }, importMappings: imports }, calls: callsOn(mixed) });
    }
    const named = [...defsOf(text, (_, line) => node('function', 'go', 'go', 'lib.py', 'python', line, line + 1)), node('function', 'helper', 'go', 'lib.py', 'python', 1, 1), node('function', 'gone', 'go', 'lib.py', 'python', 2, 2)];
    cases.push({ fn: 'preferPythonImplementation', data: { nodes: named, files: { 'lib.py': text }, importMappings: imports, lacks: ['getNodesInFileNamed'] }, calls: callsOn(named) });
    const crlf = text.replace(/\n/g, '\r\n');
    const lined = defsOf(crlf, (_, line) => node('function', 'go', 'go', 'lib.py', 'python', line, line + 1));
    cases.push({ fn: 'preferPythonImplementation', data: { nodes: lined, files: { 'lib.py': crlf }, importMappings: imports, lacks: ['getFileLines'] }, calls: callsOn(lined) });
    cases.push({ fn: 'preferPythonImplementation', data: { nodes: lined, files: { 'lib.py': crlf }, importMappings: imports, lacks: ['getFileLines', 'getNodesInFileNamed'] }, calls: callsOn(lined) });
  }
  // Written: two stubs, each under its own `@overload`, and the implementation below them, read through a context
  // without getFileLines (the lines are split at the line ends), over LF and over CRLF text.
  for (const eol of ['\n', '\r\n']) {
    const text = ['@overload', 'def f(x): ...', '@overload', 'def f(x): ...', 'def f(x): return 1', ''].join(eol);
    const nodes = [node('function', 'f', 'f', 'lib.py', 'python', 2, 2), node('function', 'f', 'f', 'lib.py', 'python', 4, 4), node('function', 'f', 'f', 'lib.py', 'python', 5, 5)];
    const calls = nodes.map((n) => [ref('f', 'calls', 'main.py', 1, 0, 'python'), n.id]);
    cases.push({ fn: 'preferPythonImplementation', data: { nodes, files: { 'lib.py': text }, lacks: ['getFileLines'] }, calls });
  }
  return cases;
}

/** Cases of `gateSwiftTypeTarget` and `resolveSwiftTypePathCall`. */
export function swiftCases() {
  const cases = [];
  // A nested type (a struct or a typealias) named from inside its parent, a subclass, an extension, or outside; bare or qualified.
  const SITES = [
    ['let a: Id', 'Id', 7], ['let a: Build.Id', 'Id', 13], ['let a: Package.Id', 'Id', 15], ['let a: App.Build.Id', 'Id', 17], ['let a: Foundation.Id', 'Id', 18],
    ['let a: Build<T>.Id', 'Id', 16], ['let a: Build<B<C>, D>.Id', 'Id', 22], ['let a: Build<B<C>>.Id', 'Id', 19], ['let a = Build<B<C>, D>.Id()', 'Id', 8], ['let a = Build.Id()', 'Id', 8], ['  & Id', 'Id', 3], ['let a: X.Y.Id', 'Id', 11], ['let a: Id.Id', 'Id', 10],
  ];
  const FROMS = ['Build', 'Build::Inner', 'Sub', 'Sub2', 'Sub3', 'Sub4', 'Sub5', 'Package', 'Other', '', 'X::Build', 'Build::Id'];
  for (const [line, name, column] of SITES) {
    for (const from of FROMS) {
      for (const targetQn of ['Build::Id', 'Package::Id', 'Id', 'Sources/App/Id.swift::Id', 'Id.swift::Id', '::Id', 'Sources/App::Id', 'Build/Id::Id']) {
        // Each variant: Build an extension; the nested Id's kind; the top-level extension's node kind
        // (a struct whose line opens `extension`); a cycle of supertypes back to Build; a deeper namesake.
        for (const [ext, idKind, extKind, cycle, deep] of [[false, 'struct', 'class', false, false], [true, 'struct', 'class', false, false], [false, 'type_alias', 'class', false, false],
          [false, 'struct', 'struct', false, false], [false, 'struct', 'class', true, false], [false, 'struct', 'class', false, true]]) {
          const idText = idKind === 'type_alias' ? 'typealias Id = Int' : 'struct Id {}';
          const files = {
            'Sources/App/Use.swift': `${line}\n`,
            'Sources/App/Build.swift': `${ext ? 'extension' : 'struct'} Build {\n  ${idText}\n}\n`,
            'Sources/Lib/Package.swift': `struct Package {\n  ${idText}\n}\n`,
            'Sources/App/Sub.swift': 'class Sub: Build, Codable {\n}\n',
            'Sources/App/Sub2.swift': 'class Sub2: Sub {\n}\n',
            // A chain of subclasses, each one step further from Build.
            'Sources/App/Sub3.swift': 'class Sub3: Sub2 {\n}\n', 'Sources/App/Sub4.swift': 'class Sub4: Sub3 {\n}\n', 'Sources/App/Sub5.swift': 'class Sub5: Sub4 {\n}\n',
            'Sources/App/Ext.swift': 'extension Id {\n}\n',
            'Sources/App/Cycle.swift': 'extension Build: Sub2 {\n}\n',
          };
          const build = node(ext ? 'class' : 'struct', 'Build', 'Build', 'Sources/App/Build.swift', 'swift', 1, 3);
          const idB = node(idKind, 'Id', 'Build::Id', 'Sources/App/Build.swift', 'swift', 2, 2, 2);
          const pkg = node('struct', 'Package', 'Package', 'Sources/Lib/Package.swift', 'swift', 1, 3);
          const idP = node(idKind, 'Id', 'Package::Id', 'Sources/Lib/Package.swift', 'swift', 2, 2, 2);
          const sub = node('class', 'Sub', 'Sub', 'Sources/App/Sub.swift', 'swift', 1, 2);
          const idExt = node(extKind, 'Id', 'Id', 'Sources/App/Ext.swift', 'swift', 1, 2);
          const sub2 = node('class', 'Sub2', 'Sub2', 'Sources/App/Sub2.swift', 'swift', 1, 2);
          const fromNode = from ? node('function', 'use', `${from}::use`, 'Sources/App/Use.swift', 'swift', 1, 1) : null;
          const chain = [3, 4, 5].map((k) => node('class', `Sub${k}`, `Sub${k}`, `Sources/App/Sub${k}.swift`, 'swift', 1, 2));
          const nodes = [build, idB, pkg, idP, sub, sub2, ...chain, idExt, ...(fromNode ? [fromNode] : [])];
          if (cycle) nodes.push(node('class', 'Build', 'Build', 'Sources/App/Cycle.swift', 'swift', 1, 2));
          if (deep) nodes.push(node('struct', 'Id', 'Build::Id::Id', 'Sources/App/Build.swift', 'swift', 2, 2, 2));
          let target = idB;
          if (targetQn === 'Package::Id') target = idP;
          else if (targetQn === 'Id') target = idExt;
          else if (targetQn !== 'Build::Id') {
            target = node('struct', 'Id', targetQn, 'Sources/App/Id.swift', 'swift', 1, 1);
            nodes.push(target);
          }
          const calls = ['references', 'type_of', 'imports', 'calls'].map((k) => [ref(name, k, 'Sources/App/Use.swift', 1, column, 'swift', fromNode?.id ?? ''), target.id]);
          cases.push({ fn: 'gateSwiftTypeTarget', data: { nodes, files }, calls });
        }
      }
    }
  }
  // One shape each, on a smaller frame: composition sites (`&` read one column left), a scope named like the
  // target, a parent of one letter, a plain top-level type, a deeper namesake in another file, a declaration
  // in a file the context lacks, a target it does not know, a name written with a dot, lines read through
  // readFile over CRLF; and declarations in directories near and far from the site.
  {
    const SITES2 = [['  & Build.Id', 'Id', 3], ['  & Id', 'Id', 2], ['x & Id', 'Id', 3], ['  &Id', 'Id', 2], ['  Id', 'Id', 1], ['  & Id', 'Id', 3], ['let a: Id', 'Id', 7], ['let a: Build.Id', 'Id', 13]];
    for (const [line, name, column] of SITES2) {
      for (const from of ['Build', 'Id', 'Id::X', 'Sub', '']) {
        for (const shape of ['B::Id', 'TopId', 'deep2', 'gone', 'missing', 'dotted', 'crlf']) {
          const eol = shape === 'crlf' ? '\r\n' : '\n';
          const files = {
            'Sources/App/Use.swift': `${line}${eol}`, 'Sources/App/Build.swift': `struct Build {${eol}  struct Id {}${eol}}${eol}`, 'Sources/App/Sub.swift': `class Sub: Build {${eol}}${eol}`,
            'Sources/App/B.swift': 'struct B {\n  struct Id {}\n}\n', 'Sources/App/Top.swift': 'struct Id {}\n', 'Sources/Deep/Deep.swift': 'struct Id {}\n', 'Sources/App/Ext.swift': 'extension Id {\n}\n',
          };
          const build = node('struct', 'Build', 'Build', 'Sources/App/Build.swift', 'swift', 1, 3);
          const idB = node('struct', 'Id', 'Build::Id', 'Sources/App/Build.swift', 'swift', 2, 2, 2);
          const sub = node('class', 'Sub', 'Sub', 'Sources/App/Sub.swift', 'swift', 1, 2);
          const fromNode = from ? node('function', 'use', `${from}::use`, 'Sources/App/Use.swift', 'swift', 1, 1) : null;
          const nodes = [build, idB, sub, ...(fromNode ? [fromNode] : [])];
          let target = idB;
          if (shape === 'B::Id') { nodes.push(node('struct', 'B', 'B', 'Sources/App/B.swift', 'swift', 1, 3)); target = node('struct', 'Id', 'B::Id', 'Sources/App/B.swift', 'swift', 2, 2, 2); }
          if (shape === 'TopId') target = node('struct', 'Id', 'Id', 'Sources/App/Top.swift', 'swift', 1, 1);
          if (shape === 'deep2') nodes.push(node('struct', 'Id', 'Build::Id::Id', 'Sources/Deep/Deep.swift', 'swift', 1, 1));
          if (shape === 'gone') target = node('class', 'Id', 'Id', 'Sources/App/Gone.swift', 'swift', 1, 2);
          if (shape === 'dotted') nodes.push(node('class', 'Id', 'Id', 'Sources/App/Ext.swift', 'swift', 1, 2));
          if (target !== idB) nodes.push(target);
          const calls = ['references', 'type_of'].map((k) => [ref(shape === 'dotted' ? 'Id.Sub' : name, k, 'Sources/App/Use.swift', 1, column, 'swift', fromNode?.id ?? ''), shape === 'missing' ? 'missing' : target.id]);
          cases.push({ fn: 'gateSwiftTypeTarget', data: shape === 'crlf' ? { nodes, files, lacks: ['getFileLines'] } : { nodes, files }, calls });
        }
      }
    }
    // A name standing at its column and one further (`AA` in `X.AAA`): the qualifier read before each.
    const aa = { 'Sources/App/Use.swift': '  & X.AAA\n', 'Sources/App/X.swift': 'struct X {\n  struct AA {}\n}\n', 'Sources/App/Ext.swift': 'extension AA {\n}\n' };
    const aaNodes = [node('struct', 'X', 'X', 'Sources/App/X.swift', 'swift', 1, 3), node('struct', 'AA', 'X::AA', 'Sources/App/X.swift', 'swift', 2, 2, 2), node('class', 'AA', 'AA', 'Sources/App/Ext.swift', 'swift', 1, 2)];
    cases.push({ fn: 'gateSwiftTypeTarget', data: { nodes: aaNodes, files: aa }, calls: [6, 5, 7].flatMap((c) => aaNodes.map((n) => [ref('AA', 'references', 'Sources/App/Use.swift', 1, c, 'swift'), n.id])) });
    // Declarations of an extended type in directories near and far: the same directory, a sibling, a cousin, two alike.
    const dirs = [['Sources/App/Feature/X.swift', 'Sources/Lib/Y.swift'], ['Sources/App/X.swift', 'Sources/App/Y.swift'], ['Sources/App/Feature/X.swift', 'Sources/App/Other/Y.swift'], ['A/B/C/X.swift', 'A/B/D/Y.swift'], ['X.swift', 'Y.swift']];
    for (const [a, b] of dirs) {
      for (const site of ['Sources/App/Feature/Use.swift', 'Sources/App/Use.swift', 'A/B/C/Use.swift', 'Use.swift']) {
        const files = { [site]: 'let a: Id\n', [a]: 'struct Id {}\n', [b]: 'struct Id {}\n', 'E/Ext.swift': 'extension Id {\n}\n' };
        const ext = node('class', 'Id', 'Id', 'E/Ext.swift', 'swift', 1, 2);
        const nodes = [ext, node('struct', 'Id', 'Id', a, 'swift', 1, 1), node('struct', 'Id', 'Id', b, 'swift', 1, 1)];
        cases.push({ fn: 'gateSwiftTypeTarget', data: { nodes, files }, calls: [[ref('Id', 'references', site, 1, 7, 'swift'), ext.id]] });
      }
    }
  }
  // Type-path calls.
  const PATHS = ['API.PackageController.GetRoute.query', 'API.PackageController.GetRoute.Model', 'PackageController.GetRoute.query', 'Vapor.HTTPStatus.ok', 'Path.State.detail', 'Path.Action.detail',
    'App.Path.State.detail', 'API.Missing.call', 'GetRoute.query', 'API.PackageController.GetRoute.helper', 'Other.GetRoute.query', 'Q'];
  for (const reducer of ['@Reducer\n', '', '@Reducer(state: .x)\n', '@ReducerX\n']) {
    for (const extra of [false, true]) {
      const api = 'enum API {\n  enum PackageController {\n    enum GetRoute {\n      static func query() {}\n      struct Model {}\n    }\n  }\n}\n';
      const ext = 'extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n';
      const feat = `${reducer}enum Path {\n  case detail(D)\n}\n`;
      const status = 'struct HTTPStatus {\n  static let ok = 1\n}\n';
      const files = { 'S/API.swift': api, 'S/Ext.swift': ext, 'S/Feature.swift': feat, 'S/Status.swift': status };
      const nodes = [
        node('enum', 'API', 'API', 'S/API.swift', 'swift', 1, 8), node('enum', 'PackageController', 'API::PackageController', 'S/API.swift', 'swift', 2, 7),
        node('enum', 'GetRoute', 'API::PackageController::GetRoute', 'S/API.swift', 'swift', 3, 6), node('method', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 4, 4),
        node('struct', 'Model', 'API::PackageController::GetRoute::Model', 'S/API.swift', 'swift', 5, 5),
        node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 3), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 2, 2),
        node('enum', 'Path', 'Path', 'S/Feature.swift', 'swift', reducer ? 2 : 1, reducer ? 4 : 3), node('enum_member', 'detail', 'Path::detail', 'S/Feature.swift', 'swift', reducer ? 3 : 2, reducer ? 3 : 2),
        node('struct', 'HTTPStatus', 'HTTPStatus', 'S/Status.swift', 'swift', 1, 3), node('property', 'ok', 'HTTPStatus::ok', 'S/Status.swift', 'swift', 2, 2),
      ];
      if (extra) nodes.push(node('method', 'query', 'Other::GetRoute::query', 'S/Other.swift', 'swift', 1, 1), node('enum', 'Vapor', 'Vapor', 'S/V.swift', 'swift', 1, 1));
      for (const p of PATHS) cases.push({ fn: 'resolveSwiftTypePathCall', data: { nodes, files }, refs: [ref(p, 'calls', 'S/Use.swift', 1, 0, 'swift')] });
    }
  }
  // One shape each: an extension's own node on the path (in a file that sorts first), a type at the
  // top level the path names exactly beside a nested one it shortens, a reducer nested in a feature,
  // two overloads of one member, a twin of the extension on its line, an extension head over lines.
  for (const flag of ['extNode', 'top', 'nested', 'nestedPlain', 'overload', 'twin', 'twinFunction', 'twinFunctionFirst', 'otherFirst', 'shortFirst', 'memberBefore', 'multiline', 'string', 'stringAfter', 'escapedQuote', 'wordBefore', 'oneLine', 'innerNamesake', 'innerFirst',
    'reducerInner', 'reducerLate', 'reducerOneLine', 'nestedPlainFar', 'reducerWord', 'topLevel', 'decoyFirst', 'lowerMember', 'overloadFiles', 'overloadFirst', 'kotlinCase']) {
    const multi = flag === 'multiline';
    const files = {
      'S/API.swift': 'enum API {\n  enum PackageController {\n    enum GetRoute {\n      static func query() {}\n      static func query(x: Int) {}\n      struct Model {}\n    }\n  }\n}\n',
      'S/Ext.swift': multi ? 'extension API.\n  PackageController.\n  GetRoute {\n  static func helper() {}\n}\n'
        : flag === 'string' ? '@available(*, message: "extension Old.Path") extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n'
        : flag === 'stringAfter' ? 'extension API.PackageController.GetRoute { static let s = "x"\n  static func helper() {}\n}\n'
        : flag === 'escapedQuote' ? '@available(*, message: "a\\" extension Old.Path \\"b") extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n'
        : flag === 'wordBefore' ? '@objc(myextension Old.Path) extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n'
        : flag === 'oneLine' ? 'extension API.PackageController.GetRoute { static func helper() {} }\n'
        : flag === 'innerNamesake' || flag === 'innerFirst' ? 'extension API.PackageController.GetRoute {\n  enum GetRoute {\n    static func helper() {}\n  }\n}\n'
        : flag === 'memberBefore' ? '  static func helper() {}\nextension API.PackageController.GetRoute {\n}\n'
        : flag === 'otherFirst' || flag === 'shortFirst' ? 'extension Zed.Other {\nextension API.PackageController.GetRoute {\n  static func helper() {}\n}\n}\n'
        : 'extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n',
      'S/Feature.swift': flag === 'reducerInner' ? '// x\n@Reducer\nenum Path {\n  enum Inner {}\n  case detail(D)\n}\n'
        : flag === 'reducerLate' ? '@Reducer\nenum Path {\n  case detail(D)\n}\n// y\n// z\nenum Late {}\n'
        : flag === 'reducerOneLine' ? '@Reducer enum Path { case detail(D) }\n'
        : flag === 'nestedPlainFar' ? 'enum Feature {\n  // a\n  // b\n  @Reducer\n  enum Path {\n    case detail(D)\n  }\n}\n'
        : flag === 'reducerWord' ? '// Reducer\nenum Path {\n  case detail(D)\n}\n'
        : flag === 'nested' ? '@Reducer\nenum Feature {\n  @Reducer\n  enum Path {\n    case detail(D)\n  }\n}\n' : flag === 'nestedPlain' ? 'enum Feature {\n  @Reducer\n  enum Path {\n    case detail(D)\n  }\n}\n' : '@Reducer\nenum Path {\n  case detail(D)\n}\n',
      'S/AExt.swift': 'extension API.PackageController.GetRoute {\n}\n',
      'S/Top.swift': 'enum PackageController {\n  enum GetRoute {\n    static func query() {}\n  }\n}\n',
    };
    const nodes = [
      node('enum', 'API', 'API', 'S/API.swift', 'swift', 1, 9), node('enum', 'PackageController', 'API::PackageController', 'S/API.swift', 'swift', 2, 8),
      node('enum', 'GetRoute', 'API::PackageController::GetRoute', 'S/API.swift', 'swift', 3, 7), node('method', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 4, 4),
      node('struct', 'Model', 'API::PackageController::GetRoute::Model', 'S/API.swift', 'swift', 6, 6),
      node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, multi ? 5 : 3), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', multi ? 4 : 2, multi ? 4 : 2),
    ];
    if (flag === 'nested' || flag === 'nestedPlain') nodes.push(node('enum', 'Feature', 'Feature', 'S/Feature.swift', 'swift', 1, 7), node('enum', 'Path', 'Feature::Path', 'S/Feature.swift', 'swift', 3, 6), node('enum_member', 'detail', 'Feature::Path::detail', 'S/Feature.swift', 'swift', 5, 5));
    else nodes.push(node('enum', 'Path', 'Path', 'S/Feature.swift', 'swift', 1, 4), node('enum_member', 'detail', 'Path::detail', 'S/Feature.swift', 'swift', 3, 3));
    if (flag === 'extNode') nodes.push(node('class', 'GetRoute', 'API::PackageController::GetRoute', 'S/AExt.swift', 'swift', 1, 2));
    if (flag === 'top') nodes.push(node('method', 'query', 'PackageController::GetRoute::query', 'S/Top.swift', 'swift', 3, 3));
    if (flag === 'overload') nodes.push(node('method', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 5, 5));
    if (flag === 'twin') nodes.push(node('struct', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 3));
    // A namesake of the extension on its line that is no type; an inner type of the extension's name, listed after or before it.
    if (flag === 'twinFunction') nodes.push(node('function', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 3));
    // Listed before the extension: a function of its name on its lines, another type around the member, a type of
    // its name ending before the member; and the member above the extension's first line.
    // Enums around a reducer's case: one inside it before the case, one after it, one line for all, a plain enum far
    // above its @Reducer, the word without its @; members at the top level and under an empty path.
    const feature = (...ns) => { nodes.splice(nodes.findIndex((n) => n.filePath === 'S/Feature.swift'), 2, ...ns); };
    if (flag === 'reducerInner') feature(node('enum', 'Path', 'Path', 'S/Feature.swift', 'swift', 3, 6), node('enum', 'Inner', 'Path::Inner', 'S/Feature.swift', 'swift', 4, 4), node('enum_member', 'detail', 'Path::detail', 'S/Feature.swift', 'swift', 5, 5));
    if (flag === 'reducerLate') nodes.push(node('enum', 'Late', 'Late', 'S/Feature.swift', 'swift', 7, 7));
    if (flag === 'reducerOneLine') feature(node('enum', 'Path', 'Path', 'S/Feature.swift', 'swift', 1, 1), node('enum_member', 'detail', 'Path::detail', 'S/Feature.swift', 'swift', 1, 1));
    if (flag === 'nestedPlainFar') feature(node('enum', 'Feature', 'Feature', 'S/Feature.swift', 'swift', 1, 8), node('enum', 'Path', 'Feature::Path', 'S/Feature.swift', 'swift', 5, 7), node('enum_member', 'detail', 'Feature::Path::detail', 'S/Feature.swift', 'swift', 6, 6));
    if (flag === 'topLevel') nodes.push(node('method', 'query', 'query', 'S/Top.swift', 'swift', 3, 3), node('method', 'query', '::query', 'S/Top.swift', 'swift', 3, 3), node('function', 'helper', 'helper', 'S/Top.swift', 'swift', 1, 1));
    // Namesakes of the member that are no candidates, listed first; a type member written in lower case first;
    // overloads of one owner in two files and in one file listed last line first; a case of another language.
    if (flag === 'decoyFirst') nodes.unshift(node('property', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 4, 4), node('method', 'query', 'API::PackageController::GetRoute::query', 'S/K.kt', 'kotlin', 1, 1), node('class', 'Model', 'API::PackageController::GetRoute::Model', 'S/K.kt', 'kotlin', 2, 2));
    if (flag === 'lowerMember') nodes.push(node('struct', 'mOdel', 'API::PackageController::GetRoute::mOdel', 'S/API.swift', 'swift', 6, 6), node('method', 'mOdel', 'API::PackageController::GetRoute::mOdel', 'S/API.swift', 'swift', 5, 5));
    if (flag === 'overloadFiles') nodes.push(node('class', 'GetRoute', 'GetRoute', 'S/AExt.swift', 'swift', 1, 3), node('method', 'query', 'GetRoute::query', 'S/AExt.swift', 'swift', 2, 2));
    if (flag === 'overloadFirst') nodes.unshift(node('method', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 5, 5));
    if (flag === 'kotlinCase') nodes.push(node('enum_member', 'detail', 'Path::detail', 'S/K.kt', 'kotlin', 1, 1), node('enum_member', 'other', 'Path::other', 'S/K.kt', 'kotlin', 2, 2));
    if (flag === 'oneLine') nodes.splice(5, 2, node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 1), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 1, 1));
    if (flag === 'twinFunctionFirst') nodes.splice(5, 0, node('function', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 3));
    if (flag === 'otherFirst') nodes.splice(5, 2, node('class', 'Other', 'Other', 'S/Ext.swift', 'swift', 1, 5), node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 2, 4), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 3, 3));
    if (flag === 'shortFirst') nodes.splice(5, 2, node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 1), node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 2, 4), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 3, 3));
    if (flag === 'memberBefore') nodes.splice(5, 2, node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 2, 3), node('method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 1, 1));
    if (flag === 'innerNamesake' || flag === 'innerFirst') {
      const inner = node('enum', 'GetRoute', 'GetRoute::GetRoute', 'S/Ext.swift', 'swift', 2, 4);
      nodes.splice(5, 2, ...(flag === 'innerFirst' ? [inner] : []), node('class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 5), ...(flag === 'innerFirst' ? [] : [inner]), node('method', 'helper', 'GetRoute::GetRoute::helper', 'S/Ext.swift', 'swift', 3, 3));
    }
    for (const p of [...PATHS, 'API.PackageController.GetRoute', 'Feature.Path.State.detail', 'API.PackageController.GetRoute.GetRoute.helper', 'GetRoute.GetRoute.helper', 'Old.Path.helper', '.query', 'quer.query', 'Feature.Path.Action.detail', 'helpe.helper', 'Path.Stately.detail', 'Path.Actions.detail', 'API.PackageController.GetRoute.mOdel', 'Path.State.other']) cases.push({ fn: 'resolveSwiftTypePathCall', data: { nodes, files }, refs: [ref(p, 'calls', 'S/Use.swift', 1, 0, 'swift')] });
  }
  return cases;
}

/**
 * Random small Swift projects, seeded: nodes of every kind under nested paths of a few names (and
 * qualified names a framework resolver gives, `Dir/File.swift::Name`, `File.swift::Name`, `::Name`),
 * in files of a few directories whose lines are declaration heads, extensions, cases, attributes and
 * sites; references written bare and qualified at their columns and off them, from nodes in scope
 * and out. Both `gateSwiftTypeTarget` (`calls`) and `resolveSwiftTypePathCall` (`refs`) cases.
 */
export function swiftRandomCases(seed = 11, count = 1500, names = ['Id', 'Build', 'Path', 'API', 'Sub', 'State', 'Action', 'detail', 'query', 'Model', 'View', 'Vapor', 'App'], qualified = 0.15) {
  const r = rng(seed);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const NAMES = names;
  const KINDS = ['class', 'struct', 'enum', 'interface', 'protocol', 'type_alias', 'function', 'method', 'enum_member', 'property', 'module'];
  const FILES = ['Sources/App/A.swift', 'Sources/App/B.swift', 'Sources/Lib/C.swift', 'Tests/AppTests/D.swift', 'E.swift'];
  const path = (n) => Array.from({ length: n }, () => pick(NAMES));
  const LINE = () => {
    const [a, b, c] = path(3);
    return pick([
      `extension ${a}: ${b} {`, `extension ${a}.${b} {`, `struct ${a}: ${b}, ${c} {`, `class ${a}: ${b} {`, `enum ${a} {`, `@Reducer`, `@Reducer enum ${a} {`, `  case ${a.toLowerCase()}(${b})`,
      `}`, `  let v: ${a}`, `  let v: ${a}.${b}`, `  let v = ${a}.${b}.${c}()`, `typealias ${a} = ${b}`, `protocol ${a}: ${b} {`, `  & ${a}`, `final class ${a}<T>: ${b}<T> {`,
      `  static func ${a.toLowerCase()}() {}`, `let x: ${a}<${b}>.${c}`, `// ${a}.${b}`, `struct ${a} /* : ${b} */ {`, `class ${a}: #"${b}\\"#, ${c} {`,
      `actor ${a}: ${b} {`, `@MainActor public final class ${a}: ${b} {`, `indirect enum ${a}: ${b} {`, `extension ${a}.${b}: ${c} where T: ${a} {`, `struct ${a}<T>: ${b} where T: ${c} {`,
      `@available(*, message: "class ${b}") extension ${a} {`, `  ${a}.${b}.${c.toLowerCase()}(x)`, `let v: Self.${a}.${b}`,
    ]);
  };
  const cases = [];
  for (let p = 0; p < count; p++) {
    const files = {};
    for (const f of FILES) files[f] = Array.from({ length: 8 }, LINE).join(r() < 0.2 ? '\r\n' : '\n') + '\n';
    const nodes = [];
    const n = 4 + Math.floor(r() * 8);
    for (let i = 0; i < n; i++) {
      const name = pick(NAMES);
      const file = pick(FILES);
      const qn = r() < 0.12 ? pick([`${file}::${name}`, `${file.split('/').pop()}::${name}`, `::${name}`]) : [...path(Math.floor(r() * 3)), name].join('::');
      const start = 1 + Math.floor(r() * 7);
      nodes.push(node(pick(KINDS), name, qn, file, r() < 0.92 ? 'swift' : 'kotlin', start, start + Math.floor(r() * 3), r() < 0.7 ? 0 : 2));
    }
    const data = { nodes, files };
    const calls = [];
    for (let c = 0; c < 6; c++) {
      const file = pick(FILES);
      const line = 1 + Math.floor(r() * 9);
      const text = files[file].split(/\r?\n/)[line - 1] ?? '';
      const name = pick(NAMES);
      const at = text.indexOf(name);
      const column = at >= 0 && r() < 0.8 ? at : Math.floor(r() * 20);
      const from = r() < 0.7 ? pick(nodes) : null;
      const written = r() < qualified ? path(1 + Math.floor(r() * 2)).concat(name).join('.') : name;
      calls.push([ref(written, pick(['references', 'type_of', 'calls', 'imports', 'references']), file, line, column, r() < 0.95 ? 'swift' : 'kotlin', from?.id ?? ''), pick(nodes).id]);
    }
    cases.push({ fn: 'gateSwiftTypeTarget', data, calls });
    const refs = Array.from({ length: 3 }, () => ref([...path(1 + Math.floor(r() * 3)), pick(NAMES)].join('.'), 'calls', pick(FILES), 1, 0, 'swift'));
    cases.push({ fn: 'resolveSwiftTypePathCall', data, refs });
  }
  // Written cases (no draws): the Swift shapes the random cases did not reach. A bare name whose in-scope
  // declarations tie once a path's depth is counted; a qualified name whose target does not end in its own
  // name; a reducer's case declared in another language; and an extension listed before the type it names.
  const aimNode = (id, kind, name, qualifiedName, filePath, language, startLine, endLine) => ({ id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn: 0, endColumn: 0 });
  cases.push(
    { fn: 'gateSwiftTypeTarget', data: { nodes: [aimNode('x1', 'struct', 'N', 'x1::N', 'X.swift', 'swift', 1, 2), aimNode('y1', 'struct', 'N', 'w::x1::N::N', 'Y.swift', 'swift', 1, 2), aimNode('t1', 'struct', 'N', 'q::N', 'T.swift', 'swift', 1, 2), aimNode('f1', 'function', 'm', 'x1::N::m', 'Use.swift', 'swift', 1, 1)], files: { 'X.swift': 'struct N {\n}\n', 'Y.swift': 'struct N {\n}\n', 'T.swift': 'struct N {\n}\n', 'Use.swift': 'let a: N\n' } }, calls: [[ref('N', 'type_of', 'Use.swift', 1, 7, 'swift', 'f1'), 't1']] },
    { fn: 'gateSwiftTypeTarget', data: { nodes: [aimNode('x1', 'struct', 'N', 'x1::N', 'app/X.swift', 'swift', 1, 2), aimNode('y1', 'struct', 'N', 'w::x1::N::N', 'app/Y.swift', 'swift', 1, 2), aimNode('t1', 'struct', 'N', 'q::N', 'far/T.swift', 'swift', 1, 2), aimNode('f1', 'function', 'm', 'x1::N::m', 'app/Use.swift', 'swift', 1, 1)], files: { 'app/X.swift': 'struct N {\n}\n', 'app/Y.swift': 'struct N {\n}\n', 'far/T.swift': 'struct N {\n}\n', 'app/Use.swift': 'let a: N\n' } }, calls: [[ref('N', 'type_of', 'app/Use.swift', 1, 7, 'swift', 'f1'), 't1']] },
    { fn: 'gateSwiftTypeTarget', data: { nodes: [aimNode('x1', 'struct', 'N', 'x1::N', 'X.swift', 'swift', 2, 3), aimNode('y1', 'struct', 'N', 'w::x1::N::N', 'Y.swift', 'swift', 1, 2), aimNode('t1', 'struct', 'N', 'q::N', 'T.swift', 'swift', 1, 2), aimNode('f1', 'function', 'm', 'x1::N::m', 'Use.swift', 'swift', 1, 1)], files: { 'X.swift': 'let a: N\nstruct N {\n}\n', 'Y.swift': 'struct N {\n}\n', 'T.swift': 'struct N {\n}\n', 'Use.swift': 'let a: N\n' } }, calls: [[ref('N', 'type_of', 'X.swift', 1, 7, 'swift', 'f1'), 't1']] },
    { fn: 'gateSwiftTypeTarget', data: { nodes: [aimNode('t1', 'struct', 'Build', 'Other::Foo', 'far/Other.swift', 'swift', 1, 2), aimNode('b1', 'struct', 'Build', 'Build', 'app/Build.swift', 'swift', 1, 2)], files: { 'far/Other.swift': 'struct Build {\n}\n', 'app/Build.swift': 'struct Build {\n}\n', 'app/Use.swift': 'let a: Build.Id\n' } }, calls: [[ref('Build.Id', 'type_of', 'app/Use.swift', 1, 7, 'swift', ''), 't1']] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('e1', 'class', 'Model', 'Model', 'Ext.swift', 'swift', 1, 2), aimNode('m1', 'struct', 'Model', 'API::PackageController::Model', 'Model.swift', 'swift', 1, 2)], files: { 'Ext.swift': 'extension API.PackageController {\n}\n', 'Model.swift': 'struct Model {\n}\n' } }, refs: [ref('API.PackageController.Model', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('e1', 'class', 'Model', 'Model', 'Ext.swift', 'swift', 1, 2), aimNode('m1', 'struct', 'Model', 'Other::API::PackageController::Model', 'Model.swift', 'swift', 1, 2)], files: { 'Ext.swift': 'extension API.PackageController {\n}\n', 'Model.swift': 'struct Model {\n}\n' } }, refs: [ref('API.PackageController.Model', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('e1', 'class', 'Model', 'Model', 'Ext.swift', 'swift', 1, 2), aimNode('m1', 'struct', 'Model', 'API::PackageController::Model', 'Model.swift', 'swift', 1, 2)], files: { 'Ext.swift': 'extension API.PackageController {\n}\n', 'Model.swift': 'struct Model {\n}\n' } }, refs: [ref('PackageController.Model', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('p1', 'enum', 'Path', 'Path', 'Path.swift', 'swift', 2, 4), aimNode('d1', 'enum_member', 'detail', 'Path::detail', 'Path.swift', 'typescript', 3, 3)], files: { 'Path.swift': '@Reducer\nenum Path {\n  case detail\n}\n' } }, refs: [ref('Path.State.detail', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('p1', 'enum', 'Path', 'Path', 'Path.swift', 'swift', 2, 4), aimNode('d1', 'enum_member', 'detail', 'Path::detail', 'Path.swift', 'kotlin', 3, 3)], files: { 'Path.swift': '@Reducer\nenum Path {\n  case detail\n}\n' } }, refs: [ref('Path.Action.detail', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('p1', 'enum', 'Path', 'Path', 'Path.swift', 'swift', 2, 4), aimNode('d1', 'enum_member', 'detail', 'Path::detail', 'Path.swift', 'dart', 3, 3)], files: { 'Path.swift': '@Reducer\nenum Path {\n  case detail\n}\n' } }, refs: [ref('Path.State.detail', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('a1', 'function', 'query', 'API::Route::query', 'a.swift', 'swift', 5, 6), aimNode('b1', 'function', 'query', 'API::Route::query', 'b.swift', 'swift', 1, 2)], files: { 'a.swift': '\n\n\n\nfunc query() {\n}\n', 'b.swift': 'func query() {\n}\n' } }, refs: [ref('API.Route.query', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('a1', 'function', 'query', 'API::Route::query', 'a.swift', 'swift', 1, 2), aimNode('b1', 'function', 'query', 'API::Route::query', 'b.swift', 'swift', 5, 6)], files: { 'a.swift': 'func query() {\n}\n', 'b.swift': '\n\n\n\nfunc query() {\n}\n' } }, refs: [ref('API.Route.query', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('a1', 'function', 'query', 'API::Route::query', 'b.swift', 'swift', 1, 2), aimNode('b1', 'function', 'query', 'API::Route::query', 'a.swift', 'swift', 5, 6)], files: { 'b.swift': 'func query() {\n}\n', 'a.swift': '\n\n\n\nfunc query() {\n}\n' } }, refs: [ref('API.Route.query', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('a1', 'function', 'query', 'API::Route::query', 'a.swift', 'swift', 5, 6), aimNode('b1', 'function', 'query', 'API::Route::query', 'b.swift', 'swift', 1, 2)], files: { 'a.swift': '\n\n\n\nfunc query() {\n}\n', 'b.swift': 'func query() {\n}\n' } }, refs: [ref('API.Route.query', 'calls', 'Use.swift', 1, 0, 'swift')] },
    { fn: 'resolveSwiftTypePathCall', data: { nodes: [aimNode('a1', 'function', 'query', 'API::Route::query', 'z.swift', 'swift', 1, 2), aimNode('b1', 'function', 'query', 'API::Route::query', 'a.swift', 'swift', 5, 6)], files: { 'z.swift': 'func query() {\n}\n', 'a.swift': '\n\n\n\nfunc query() {\n}\n' } }, refs: [ref('API.Route.query', 'calls', 'Use.swift', 1, 0, 'swift')] },
  );
  return cases;
}

/**
 * Random rounds of the override filter, seeded: `{ data, calls: [[baseId, [methodId…]], …] }`, every call
 * of a round asked of one filter (its two maps answer a call again). Methods of the four languages it
 * reads and two it does not, their parameter types drawn from a list that holds what each comparison
 * decides on; bases alone and inside generic classes; Java and Kotlin/Scala signatures, C# heads.
 */
export function overrideRounds(seed = 3, rounds = 120) {
  const r = rng(seed);
  // The unreadable heads draw from a sequence of their own, so the rounds are otherwise those of the seed.
  const rOdd = rng(seed + 1000);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const TYPES = ['String', 'int', 'List<String>', 'List<T>', 'T', 'java.lang.String', 'Map<K, V>', 'String?', 'Int', 'Long', 'A', 'double', 'String...', 'Object',
    'Int32', 'System.String', 'int[]', 'String[]', 'List<A>', 'Map<T, V>', 'K', 'V', 'Boolean', 'bool', 'Single', 'float', 'IntPtr', 'nint', 'List<List<T>>', 'Array[T]', 'Seq[String]', 'Seq[A]'];
  const MODS = { java: ['', '', 'final ', '@Nullable ', '@a.b.C(1) '], kotlin: ['', '', 'vararg ', '@param:A '], scala: ['', '', 'implicit '], csharp: ['', '', 'ref ', 'out ', 'in ', 'params ', '[A] ', 'this '] };
  const langs = ['java', 'kotlin', 'scala', 'csharp'];
  // Languages the filter reads no types of: their methods are kept as maybes, and a base of one keeps all.
  const other = ['typescript', 'python'];
  const out = [];
  for (let round = 0; round < rounds; round++) {
    const nodes = [];
    const files = {};
    const csLines = [];
    const method = (id, language, n) => {
      const ts = Array.from({ length: n }, () => pick(TYPES));
      const mods = MODS[language] ?? [''];
      const sig = language === 'java' ? `${pick(['Object ', 'List<T> ', '@Size(max = 3) String ', 'T '])}(${ts.map((t, i) => `${pick(mods)}${t} a${i}`).join(', ')})`
        : language === 'csharp' ? undefined : `(${ts.map((t, i) => `${pick(mods)}a${i}: ${t}`).join(', ')}): Any`;
      const m = { id, kind: 'method', name: 'put', qualifiedName: 'C::put', filePath: `${language}.src`, language, startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 };
      if (sig !== undefined) m.signature = sig;
      if (language === 'csharp') {
        csLines.push(`  public object put(${ts.map((t, i) => `${pick(mods)}${t.replace('...', '[]')} a${i}`).join(', ')}) { }`);
        m.startLine = csLines.length;
        m.endLine = csLines.length;
        m.filePath = 'cs.src';
        // Now and then a head the filter cannot read: a file the context lacks, a line 0, a line past the file.
        const odd = rOdd();
        if (odd < 0.04) m.filePath = 'missing.cs';
        else if (odd < 0.08) m.startLine = 0;
        else if (odd < 0.12) m.startLine = 999;
      }
      return m;
    };
    const calls = [];
    for (let c = 0; c < 6; c++) {
      const bl = r() < 0.1 ? pick(other) : pick(langs);
      const base = method(`b${round}_${c}`, bl, Math.floor(r() * 3));
      // A base inside a generic class: its T, K and V are type parameters a type of an override may fill.
      if (bl !== 'csharp' && langs.includes(bl) && r() < 0.5) {
        const file = `g${round}_${c}.src`;
        files[file] = `${bl === 'scala' ? 'class G[T, K, V] {' : 'class G<T, K, V> {'}\n  put\n}`;
        nodes.push({ id: `g${round}_${c}`, kind: 'class', name: 'G', qualifiedName: 'G', filePath: file, language: bl, startLine: 1, endLine: 3, startColumn: 0, endColumn: 0 });
        Object.assign(base, { filePath: file, startLine: 2, endLine: 2 });
      }
      nodes.push(base);
      const ms = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => method(`m${round}_${c}_${i}`, r() < 0.75 ? bl : r() < 0.2 ? pick(other) : pick(langs), Math.floor(r() * 3)));
      nodes.push(...ms);
      calls.push([base.id, ms.map((m) => m.id)]);
      // A call again: the maps answer it.
      if (r() < 0.3) calls.push([base.id, [...ms].reverse().map((m) => m.id)]);
    }
    // One round in four through a context without getFileLines, over CRLF lines.
    const crlf = round % 4 === 3;
    files['cs.src'] = csLines.join(crlf ? '\r\n' : '\n');
    out.push({ data: crlf ? { nodes, files, lacks: ['getFileLines'] } : { nodes, files }, calls });
  }
  // Written rounds, last (no draws): a Java annotation whose name starts with `_` is taken out of a parameter, so
  // `(@_Nullable String s)` overrides `(String s)` and does not override `(int s)`.
  for (const [base, over] of [['Object (String s)', 'Object (@_Nullable String s)'], ['Object (String s)', 'Object (int s)']]) {
    const method = (id, signature) => ({ id, kind: 'method', name: 'put', qualifiedName: 'C::put', filePath: 'java.src', language: 'java', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, signature });
    out.push({ data: { nodes: [method('wb', base), method('wm', over)], files: {} }, calls: [['wb', ['wm']]] });
  }
  return out;
}

/** The reference's filter on one round: for each call, the indexes of the methods it keeps. */
export function overrideReference(round, root = ROOT) {
  const f = referenceModule('override-parameters', root).overrideFilter(dataContext(round.data));
  const byId = new Map(round.data.nodes.map((n) => [n.id, n]));
  return round.calls.map(([b, ms]) => {
    const methods = ms.map((id) => byId.get(id));
    return f(byId.get(b), methods).map((m) => methods.indexOf(m));
  });
}

/** Every round through both engines; the rounds whose answers differ. */
export function runOverride(rounds, root = ROOT, limit = 10) {
  const k = kernel(root);
  const differences = [];
  let calls = 0;
  for (const round of rounds) {
    calls += round.calls.length;
    const want = JSON.stringify(overrideReference(round, root));
    const got = JSON.stringify(JSON.parse(k.debugResolveOverrideFilterOnData(JSON.stringify(round.data), JSON.stringify(round.calls))));
    if (want !== got && differences.length < limit) differences.push(`reference ${want.slice(0, 120)} / port ${got.slice(0, 120)}`);
  }
  return { rounds: rounds.length, calls, differences };
}

/**
 * Cases of the leaves (`swiftExtendedConformances`, `isSwiftExtension`, `typeParametersInScope`):
 * `{ leaf, data, ids }`, every node of the data asked on one context.
 */
export function leafCases() {
  const cases = [];
  const HEADS = ['struct HomeView: View, Sendable, Unknown, Mixed {', 'class Sub: Base, View {', 'extension HomeView: Mixed, View {', 'enum E: String, View {', 'struct Plain {',
    'protocol P: View {', '@MainActor final class F: View, Mixed {', 'actor A: View, Alias {', 'struct G<T: View>: View where T: Mixed {', 'class C: Swift.View, Other.Mixed {'];
  for (const head of HEADS) {
    for (const language of ['swift', 'kotlin']) {
      const name = /(?:struct|class|extension|enum|protocol|actor)\s+(\w+)/.exec(head)[1];
      const kind = /^(?:@\w+ )?(?:final )?class|extension/.test(head) ? 'class' : /protocol/.test(head) ? 'interface' : /enum/.test(head) ? 'enum' : 'struct';
      const files = {
        'S/Home.swift': `${head}\n}\n`, 'S/View.swift': 'extension View {\n}\n', 'S/Send.swift': 'protocol Sendable {\n}\n',
        'S/Mixed.swift': 'extension Mixed {\n}\nstruct Mixed {\n}\n', 'S/Base.swift': 'class Base {\n}\n', 'S/Str.swift': 'extension String {\n}\n', 'S/Alias.swift': 'typealias Alias = View\n',
      };
      const nodes = [
        node(kind, name, name, 'S/Home.swift', language, 1, 2), node('class', 'View', 'View', 'S/View.swift', 'swift', 1, 2), node('interface', 'Sendable', 'Sendable', 'S/Send.swift', 'swift', 1, 2),
        node('class', 'Mixed', 'Mixed', 'S/Mixed.swift', 'swift', 1, 2), node('struct', 'Mixed', 'Mixed', 'S/Mixed.swift', 'swift', 3, 4), node('class', 'Base', 'Base', 'S/Base.swift', 'swift', 1, 2),
        node('class', 'String', 'String', 'S/Str.swift', 'kotlin', 1, 2), node('type_alias', 'Alias', 'Alias', 'S/Alias.swift', 'swift', 1, 1),
        // Namesakes of the supertypes that are no Swift type: a function, a property, a type of another language.
        node('function', 'Sendable', 'Sendable', 'S/F.swift', 'swift', 1, 1), node('property', 'Mixed', 'Mixed', 'S/F.swift', 'swift', 2, 2), node('class', 'Base', 'Base', 'S/B.kt', 'kotlin', 1, 1),
        node('method', 'Alias', 'X::Alias', 'S/F.swift', 'swift', 3, 3),
      ];
      const data = { nodes, files };
      for (const leaf of ['swiftExtendedConformances', 'isSwiftExtension']) cases.push({ leaf, data, ids: [...nodes.map((n) => n.id), nodes[0].id, 'missing'] });
    }
  }
  // Written leaf cases (no draws): a supertype's namesake that is a Swift function or a TypeScript interface (not a Swift
  // type) must not hide the extension it shares a name with; and a declaration read from a CRLF file with no getFileLines
  // answer (the lines are split at the \r\n, and an escaped quote at a line's end swallows the newline).
  {
    const leafNode = (id, kind, name, qualifiedName, filePath, language, startLine, endLine) => ({ id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn: 0, endColumn: 0 });
    // A Swift type declared on its second line with a supertype, read through a context without getFileLines
    // (LF text is one line when split at \r\n): the supertype's extension is its answer, over LF and over CRLF.
    for (const eol of ['\n', '\r\n']) {
      const home = leafNode('h1', 'struct', 'Home', 'Home', 'H.swift', 'swift', 2, 3);
      const view = leafNode('v1', 'class', 'View', 'View', 'V.swift', 'swift', 1, 2);
      cases.push({ leaf: 'swiftExtendedConformances', data: { nodes: [home, view], files: { 'H.swift': `// c${eol}struct Home: View {${eol}}${eol}`, 'V.swift': `extension View {${eol}}${eol}` }, lacks: ['getFileLines'] }, ids: ['h1', 'v1', 'missing'] });
    }
    const conformer = leafNode('s1', 'struct', 'S', 'S', 'S.swift', 'swift', 1, 2);
    const extension = leafNode('e1', 'class', 'A', 'A', 'Ext.swift', 'swift', 1, 2);
    cases.push({ leaf: 'swiftExtendedConformances', data: { nodes: [conformer, extension, leafNode('f1', 'function', 'A', 'A', 'F.swift', 'swift', 1, 1)], files: { 'S.swift': 'struct S: A {\n}\n', 'Ext.swift': 'extension A {\n}\n', 'F.swift': 'func A() {}\n' } }, ids: ['s1', 'e1', 'f1'] });
    cases.push({ leaf: 'swiftExtendedConformances', data: { nodes: [conformer, extension, leafNode('t1', 'interface', 'A', 'A', 'A.ts', 'typescript', 1, 1)], files: { 'S.swift': 'struct S: A {\n}\n', 'Ext.swift': 'extension A {\n}\n', 'A.ts': 'interface A {}\n' } }, ids: ['s1', 'e1', 't1'] });
    cases.push({ leaf: 'swiftExtendedConformances', data: { nodes: [leafNode('s1', 'struct', 'S', 'S', 'S.swift', 'swift', 1, 2), leafNode('e1', 'class', 'A', 'A', 'Ext.swift', 'swift', 1, 2)], files: { 'S.swift': 'struct S: A, "x\\\r\n" { x\r\n', 'Ext.swift': 'extension A {\n}\n' }, answers: { 'getFileLines\u0001S.swift': null } }, ids: ['s1', 'e1'] });
  }
  // typeParametersInScope: every node of a sample of the type parameter cases, of every neighbour case
  // (a method of a generic declaration of each kind) and of the random projects.
  const sample = [...typeParameterCases().filter((_, i) => i % 5 === 0), ...typeParameterNeighbourCases(), ...typeParameterRandomCases(21, 600)];
  for (const c of sample) cases.push({ leaf: 'typeParametersInScope', data: c.data, ids: c.data.nodes.map((n) => n.id) });
  return cases;
}

/** A leaf case through both engines; the differences, as strings. */
function runLeafCase(c, root) {
  const k = kernel(root);
  const mod = referenceModule(c.leaf === 'typeParametersInScope' ? 'type-parameters' : 'swift-type-visibility', root);
  const ctx = dataContext(c.data);
  const got = JSON.parse(k.debugResolveLeafOnData(c.leaf, JSON.stringify(c.ids), JSON.stringify(c.data)));
  const out = [];
  c.ids.forEach((id, i) => {
    const n = c.data.nodes.find((x) => x.id === id);
    const want = !n ? null : c.leaf === 'typeParametersInScope' ? [...mod.typeParametersInScope(n, ctx)] : mod[c.leaf](n, ctx);
    if (JSON.stringify(want) !== JSON.stringify(got[i])) out.push(`${c.leaf} ${n?.kind} ${n?.name} in ${n?.filePath}: reference ${JSON.stringify(want)}, port ${JSON.stringify(got[i])}`);
  });
  return out;
}

/** Run one case through both engines; the differences, as strings. */
export function runCase(c, root = ROOT) {
  if (c.leaf) return runLeafCase(c, root);
  const k = kernel(root);
  const contract = k.contractInfo();
  const id = contract.resolve.indexOf(c.fn);
  const mod = c.fn === 'gateTypeParameter' ? referenceModule('type-parameters', root) : c.fn === 'preferPythonImplementation' ? referenceModule('python-overloads', root) : referenceModule('swift-type-visibility', root);
  const out = [];
  if (c.fn === 'resolveSwiftTypePathCall') {
    const { decodeOutcome } = require(join(root, 'dist', 'resolution', 'kernel-route.js'));
    for (const r of c.refs) {
      const ctx = dataContext(c.data);
      const want = mod.resolveSwiftTypePathCallReference(r, ctx);
      const got = decodeOutcome(k.debugResolveRunOnData(id, JSON.stringify(r), JSON.stringify(c.data)), r);
      // (the answer's `original` is the reference object itself)
      const w = want === null ? 'null' : `${want.targetNodeId} ${want.confidence} ${want.resolvedBy}${want.original === r ? '' : ' original not the reference'}`;
      const g = got.kind !== 'answer' ? `${got.kind}` : got.value === null ? 'null' : `${got.value.targetNodeId} ${got.value.confidence} ${got.value.resolvedBy}`;
      if (w !== g) out.push(`${c.fn} ${r.referenceName}: reference ${w}, port ${g}`);
    }
    return out;
  }
  const reference = c.fn === 'gateTypeParameter' ? mod.gateTypeParameterReference : c.fn === 'preferPythonImplementation' ? mod.preferPythonImplementationReference : mod.gateSwiftTypeTargetReference;
  // One context object for every call of a case, on both sides: the memos live across them.
  const ctx = dataContext(c.data);
  const answers = JSON.parse(k.debugResolveGateOnData(id, JSON.stringify(c.calls.map(([r, t]) => [r, { targetNodeId: t, confidence: 0.7, resolvedBy: 'exact-match' }])), JSON.stringify(c.data)));
  c.calls.forEach(([r, t], i) => {
    const resolved = { original: r, targetNodeId: t, confidence: 0.7, resolvedBy: 'exact-match' };
    const want = reference(resolved, r, ctx);
    const w = want === resolved ? 'keep' : want === null ? 'null' : `to ${want.targetNodeId}`;
    const a = answers[i];
    const g = a === null ? 'null' : a.keep ? 'keep' : a.defer ? `defer ${a.defer}` : `to ${a.targetNodeId}`;
    if (w !== g) out.push(`${c.fn} ${r.language} ${r.referenceKind} ${r.referenceName} at ${r.line}:${r.column} -> ${t}: reference ${w}, port ${g}`);
  });
  return out;
}

/** Every case; how many calls were compared; the first differences. */
export function runAll(cases, root = ROOT, limit = 10) {
  let calls = 0;
  const differences = [];
  for (const c of cases) {
    calls += (c.calls ?? c.refs ?? c.ids).length;
    for (const d of runCase(c, root)) if (differences.length < limit) differences.push(d);
  }
  return { cases: cases.length, calls, differences };
}
