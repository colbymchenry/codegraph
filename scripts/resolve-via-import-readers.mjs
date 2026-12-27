// resolveViaImport's readers of a text alone, both engines: the reference's own
// function (the compiled module, dist/) and the kernel's step
// (codegraph-kernel/src/resolve/via_import_steps.rs), each answer written as
// the same JSON. Used by scripts/resolve-via-import-readers-proof.mjs and
// __tests__/kernel-resolve-via-import.test.ts.
//
// Where the reference's function is not exported (readDefaultExport,
// EXPORT_DEFAULT_HEAD, ESM_DEFAULT_EXPORT_RE, COMMONJS_DEFAULT_EXPORT,
// pythonStarExports, PUBSPEC_NAME, yamlPathDependencies), the compiled module
// is loaded a second time, test-only, with one line appended that hands its
// own bindings out (`reach`): src/ exports nothing more than before. The one
// inline literal (`/\bexport\s+default\b/` in statedDefaultExport) is read out
// of the compiled text, where it must occur exactly once. `isTestFile` in the
// other flavour is the compiled module loaded afresh with `require('path')`
// answering `path.win32` or `path.posix` (its process-wide memo is that copy's).
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

/** The compiled module `rel` loaded afresh, with `names` (its own top-level bindings) handed out; `require('path')` as `flavour`'s when given. */
export function reach(rel, names, flavour = null) {
  const file = path.join(DIST, rel);
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  if (flavour) {
    const own = m.require.bind(m);
    m.require = (id) => (id === 'path' || id === 'node:path' ? path[flavour] : own(id));
  }
  m._compile(`${readFileSync(file, 'utf8')}\n;module.exports.__reach = { ${names.join(', ')} };\n`, file);
  return m.exports.__reach;
}

/** The one regular-expression literal `needle` in the compiled module `rel`. */
function literalIn(rel, needle) {
  const text = readFileSync(path.join(DIST, rel), 'utf8');
  const at = text.indexOf(needle);
  if (at < 0 || text.indexOf(needle, at + 1) >= 0) throw new Error(`${needle} is not in ${rel} exactly once`);
  return new Function(`return ${needle};`)();
}

let refs;
/** The reference's readers, each `(text, arg) => answer` (JSON-able), loaded once. */
export function referenceReaders() {
  if (refs) return refs;
  const ir = reach('resolution/import-resolver.js', ['readDefaultExport', 'EXPORT_DEFAULT_HEAD', 'ESM_DEFAULT_EXPORT_RE', 'COMMONJS_DEFAULT_EXPORT', 'pythonStarExports']);
  const dart = reach('resolution/dart-libraries.js', ['PUBSPEC_NAME', 'yamlPathDependencies']);
  const { stripCommentsForRegex, templateLiteralTextAt } = require(path.join(DIST, 'resolution/strip-comments.js'));
  const { extractLocalExportAliases } = require(path.join(DIST, 'resolution/alias-binding.js'));
  const { scanAmbientModules, scanNamespaceBlocks } = require(path.join(DIST, 'resolution/ambient-modules.js'));
  const { normalizeInferredTypeName, isPythonFromImportModule } = require(path.join(DIST, 'resolution/name-matcher.js'));
  const SAYS = literalIn('resolution/import-resolver.js', '/\\bexport\\s+default\\b/');
  const testFile = { posix: reach('search/query-utils.js', ['isTestFile'], 'posix').isTestFile, win32: reach('search/query-utils.js', ['isTestFile'], 'win32').isTestFile };
  const block = (b) => ({ specifier: b.specifier, startLine: b.startLine, startColumn: b.startColumn, endLine: b.endLine, endColumn: b.endColumn, defaultName: b.defaultName, exportAliases: [...b.exportAliases], pattern: b.pattern });
  refs = {
    viaExportAliases: (t) => extractLocalExportAliases(t).map((a) => [a.exportedName, a.localName]),
    viaDefaultHeads: (t) => {
      // statedDefaultExport's loop, every head (no node is looked up, so none stops it).
      const code = stripCommentsForRegex(t, 'typescript');
      const inTemplateText = templateLiteralTextAt(t);
      const out = [];
      const re = ir.EXPORT_DEFAULT_HEAD;
      re.lastIndex = 0;
      for (let m = re.exec(code); m !== null; m = re.exec(code)) {
        if (inTemplateText?.(m.index)) continue;
        const v = ir.readDefaultExport(code, m.index + m[0].length);
        out.push([m.index, v === null ? null : v === 'anonymous' ? 'anonymous' : [v.name, v.nameAt, v.declared, v.object === true]]);
      }
      return out;
    },
    viaSaysExportDefault: (t) => SAYS.test(t),
    viaEsmDefaultExport: (t) => ir.ESM_DEFAULT_EXPORT_RE.test(t),
    viaCommonJsDefault: (t) => {
      const m = ir.COMMONJS_DEFAULT_EXPORT.exec(t);
      return !m ? null : m[1] ? ['source', m[1]] : ['name', m[2] ?? m[3] ?? m[4] ?? null];
    },
    viaAllNames: (t) => {
      const names = ir.pythonStarExports('m.py', { readFile: () => t });
      return names === null ? null : [...names].sort();
    },
    viaAmbientModules: (t) => {
      const s = scanAmbientModules(t);
      return { script: s.script, blocks: s.blocks.map(block) };
    },
    viaNamespaceBlocks: (t, arg) => scanNamespaceBlocks(t, arg === 'true').map((b) => ({ path: b.path, startLine: b.startLine, startColumn: b.startColumn, endLine: b.endLine, endColumn: b.endColumn, global: b.global })),
    viaPubspecName: (t) => dart.PUBSPEC_NAME.exec(t)?.[1] ?? null,
    viaYamlPathDependencies: (t, arg) => dart.yamlPathDependencies(t, arg),
    viaIsTestFile: (t, arg) => testFile[arg](t),
    viaNormalizeInferredTypeName: (t) => normalizeInferredTypeName(t),
    viaIsPythonFromImportModule: (t, arg) => {
      const [line, column, referenceName] = JSON.parse(arg);
      return isPythonFromImportModule({ fromNodeId: 'f', referenceName, referenceKind: 'imports', line, column, filePath: 'm.py', language: 'python' }, { readFile: () => t });
    },
  };
  return refs;
}

/**
 * The kernel's answers to `texts`, in order, as JSON texts: `{ ok: json }`, or
 * `{ notExact: why }` where the kernel's reader answers that it is not exact
 * (a name holding a lone surrogate), which the caller counts apart.
 */
export function kernelAnswers(kernel, name, texts, arg = '') {
  try {
    const all = JSON.parse(kernel.debugResolveStep(`json:${name}`, JSON.stringify(texts), arg));
    return all.map((v) => ({ ok: JSON.stringify(v) }));
  } catch {
    if (texts.length === 1) {
      try {
        return [{ ok: JSON.stringify(JSON.parse(kernel.debugResolveStep(`json:${name}`, JSON.stringify(texts), arg))[0]) }];
      } catch (e) {
        return [{ notExact: String(e.message ?? e) }];
      }
    }
    const half = texts.length >> 1;
    return [...kernelAnswers(kernel, name, texts.slice(0, half), arg), ...kernelAnswers(kernel, name, texts.slice(half), arg)];
  }
}

/** Both engines on `texts`: the differences (up to `limit` shown), and the counts. */
export function compareReader(kernel, name, texts, arg = '', limit = 5) {
  const ref = referenceReaders()[name];
  const got = kernelAnswers(kernel, name, texts, arg);
  const diffs = [];
  let notExact = 0;
  let differences = 0;
  for (let i = 0; i < texts.length; i++) {
    if (got[i].notExact !== undefined) {
      notExact++;
      continue;
    }
    let want;
    try {
      want = JSON.stringify(ref(texts[i], arg));
    } catch (e) {
      want = JSON.stringify({ threw: String(e) });
    }
    if (want !== got[i].ok) {
      differences++;
      if (diffs.length < limit) diffs.push(`${name}(${JSON.stringify(texts[i]).slice(0, 300)}${arg ? `, ${arg}` : ''}): reference ${want.slice(0, 300)}, kernel ${got[i].ok.slice(0, 300)}`);
    }
  }
  return { texts: texts.length, differences, notExact, diffs };
}

/**
 * Each reader's vocabulary, the arguments it is asked with, its first test
 * (which files of a project it reads at all), the token count the
 * enumeration goes to, and the prefixes it is also enumerated after (a head
 * the reader needs before it reads further: `export default `, `module.exports = `,
 * `__all__ = [`, …), each with one token fewer; and, for a reader marked
 * `lineEnds`, its vocabulary with LINE_ENDS added, one token fewer again;
 * and texts written out for shapes the enumeration's sizes do not reach.
 * The test file also reads `frames` (a statement around the enumerated tokens,
 * `[prefix, suffix]`, which costs nothing in count) and `witnesses`
 * (`[argument, text]`: the shortest text on which a planted fault or a break
 * of the reference shows).
 */
export const READERS = {
  viaExportAliases: { vocab: ['export', '{', '}', 'a', 'as', 'b', ',', ';', 'from', 'type', 'exports.', 'module.', '=', 'function', 'class', 'extends', 'x', '('], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && t.includes('export'), n: 4, prefixes: ['', 'export {', 'exports.a =', 'module.exports = {', 'module.exports = { a', 'export { a }'], written: ["export { $, _$, a$b as $c, $d as e };\n", "export{a as b}\n", "export{$}\r\n", "reexport{ a };\n", "exports.$=$\n", "exports._$a = $_b;\n", "module.exports.$x = function $y() {}\n", "module.exports.$x = class $Y {}\n", "exports.a=b\n", "module.exports={ $a, b: $c }\n", "module.exports={a}\n", "export { a as b, c, type D } from './x';\n", "export {\n  a as b,\n  c\n}\n", "export { a as b }\r\n", "exports.a = async function b() {}\n", "exports.a = async  function* b () {}\n", "module.exports.a = class B {}\n", "module.exports.a = class extends B {}\n", "exports.a = b;\r\n", "module.exports = { a, b: c, d: e }\n", "module.exports = {\n  a,\n  b: c\n}\n", "reexport { a };\n", "export { default as A, b };\n", 'module.exports = { a, { }\n', 'module.exports = { a, b } }\n', 'export { a }\nfrom \'x\'\n', 'export { a }\n\nexport { b }\n'], lineEnds: true, frames: [["export{", "}"], ["exports.$a =", ""], ["export {", "}"], ["export {", "};"], ["export {", "} from 'x'"], ["module.exports = {", "}"], ["exports.a =", ""], ["module.exports.a =", ""], ["export { a as", "}"]], witnesses: [["", "export { type };\n"], ["", "module.exports.a = bx"], ["", "module.exports = { a, b: c }"], ["", "export { a as b }\n"], ["", "export {type}\nexport"], ["", "export { typed };\n"], ["", "export { $a, b$ };\n"], ["", "exports.$a = b\n"], ["", "export{ a };\n"]] },
  viaDefaultHeads: { vocab: ['export', 'default', 'function', 'async', 'class', 'abstract', 'extends', '{', '(', ')', '=>', ':', 'a', '*', ';', '`', '//'], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && /\bexport\s+default\b/.test(t), n: 5, prefixes: ['', 'export default ', 'export default\n'], written: ["export default abstract class A {}\n", "export default async function* g() {}\n", "export default class implements X {}\n", "export default class A extends B {}\n", "export default function* () {}\n", "export default async (x) => 1\n", "export default async x => 1\n", "export default x => 1\n", "export default {}\n", "export default A\r\n", "export default A ;  \n", "export  default\tA\n", "export default (A)\n", "export default (a, b): C => a\n", "  export default A\n", "// export default A\nexport default B\n", "const t = `\nexport default A\n`;\nexport default B\n", 'export default a\rb\n', 'export default a \r\n', 'export default a\u2028b', 'export default async() => 1\n'], lineEnds: true, frames: [["export default", ""], ["export default", ";"], ["export default (", ") =>"], ["\nexport default", "\r\n"]], witnesses: [["", "export default A;\r\n"], ["", "\nexport default A;"], ["", "export default (a, b                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              \nexport default new J();\n  : T) => a\n"], ["", "export default ():"], ["", "export\ndefault ():"], ["", "export default async()=>"], ["", "export default (a): number => a\n"]] },
  viaSaysExportDefault: { vocab: ['export', 'default', 'x', '_', '$', '.'], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f), n: 6, prefixes: [''], lineEnds: true, frames: [["", "export default"], ["export", "default"]], written: ["exportdefault", "export defaultx", "_export default", "export\ndefault", "export default$", "$export default", "\u00e9 export default", "export\u00a0default", "1export default"] },
  viaEsmDefaultExport: { vocab: ['export', 'default', 'x', '_', '$', '.', '\t'], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && t.includes('default'), n: 6, prefixes: [''], lineEnds: true, frames: [["", "export default"], ["export", "default"]], written: ["  export default\n", "\texport default", "x\u2028export default", "x\rexport default", "export default_", "x\u2029  export default", "x export default", "export\u00a0default", "\u00a0export default"] },
  viaCommonJsDefault: { vocab: ['module.exports', 'exports', '=', 'require(', "'a'", '"', "'", ')', 'function', 'async', '*', 'class', 'a', '(', ';', 'x'], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && t.includes('module.exports'), n: 5, prefixes: ['', 'module.exports = ', 'exports = module.exports = '], lineEnds: true, frames: [["module.exports =", ""], ["module.exports =", ";"], ["module.exports = require(", ")"], ["exports = module.exports =", ""]], witnesses: [["", "module.exports = class extends"], ["", "module.exports = require('a\nb')"], ["", "module.exports = require('m');"]], written: ["module.exports = async function a() {}\n", "module.exports = function*a(){}\n", "module.exports = class A {}\n", "exports = module.exports = require('./x')\n", "module.exports = exports = a;\n", "module.exports = require( 'x' ) ;  \n", "module.exports = require(\"x\")\r\n", "  module.exports = a\n", "module.exports = a\u2028", "module.exports = a b\nmodule.exports = c\n"] },
  viaAllNames: { vocab: ['__all__', '=', '+=', ':', '.', '[', ']', '(', ')', "'a'", '"b"', ',', 'x', '#'], args: [''], test: (t, f) => f.endsWith('.py') && t.includes('__all__'), n: 5, prefixes: ['', '__all__ = [', '__all__'], written: ["__all__ = ('a', 'b')\n", "__all__: list[str] = ['a']\n", "__all__ += ['a']\n", "__all__.extend(['a'])\n", "__all__ = ['a'] # c\n", "__all__ = [\n    'a',\n    'b',\n]\n", "__all__ = [\"a\", 'b']\n__all__ += [\"c\"]\n", "__all__ = other + ['a']\n", "x = 1\n__all__ = []\n", "__all__ = ['1a', 'b']\n", "__all__ = ['_a', 'b2']\n"], lineEnds: true, frames: [["__all__ =", ""], ["__all__ = [", "]"], ["__all__", "['a']"], ["__all__ += (", ")"]], witnesses: [["", "__all__x\n__all__ = ['a']"], ["", "__all__ . ['a']"], ["", "__all__ = ['a']="], ["", "__all__ :)\r\n__all__'a' __all__[  \t.\r\n\"b\"=(: 'a' [\n\u00e9\n)\r\n\u00e9 .+=\r\n+= (# :`  \t"], ["", "__all__: list\n= ['a']\n"]] },
  viaAmbientModules: { vocab: ['declare', 'module', "'m'", '{', '}', 'export', 'default', '=', 'as', 'a', 'import', '(', '`', '${', '/', '//', '/*', '*/', '"'], args: [''], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && /\bdeclare\s+module\s*['"]/.test(t), n: 4, prefixes: ['', "declare module 'm' {", "declare module 'm' {\nexport "], written: ["declare module 'x' { export = A; }\n", "declare module 'x' { export default class A {} }\n", "declare module 'x' { import y = require('z'); export { y as w } }\n", "declare module 'x' { const a = `${'}'}`; export default a }\n", "declare module 'x' { /* } */ export default a }\n", "declare module 'x' { // }\n export default a }\n", "export {};\ndeclare module 'x' { export default a }\n", "declare module \"x\" {\n  export { a, b as c, d as default };\n}\n", "declare module 'x' { export default interface A {} }\n", "declare module 'x' { export default async function f(): void }\n", "declare module 'm' { export }\ndeclare module 'n' { default X }\n", "declare module 'm' { export default }\ndeclare module 'n' { X }\n"], lineEnds: true, frames: [["declare module 'm' {", "}"], ["declare module 'm' { export", "}"], ["declare module 'm' { export default", "}"], ["", "export"], ["import x =", ";"]], witnesses: [["", "\u00a0export"], ["", "]/export"], ["", "return/export"], ["", "declare module 'x' { export default enum }"], ["", "/* * export"], ["", "import x = require('y');"], ["", "declare module 'x' { export { = } }"], ["", "declare module '*.z' { export = A }"], ["", "'m'/export"], ["", "'m' /export"]] },
  viaNamespaceBlocks: { vocab: ['declare', 'global', 'namespace', 'module', 'A', '.', '{', '}', "'m'", '`', '${', '/'], args: ['false', 'true'], test: (t, f) => /\.[cm]?[jt]sx?$/.test(f) && /\b(?:namespace|module)\s+[A-Za-z_$]/.test(t), n: 5, prefixes: ['', 'namespace A', 'declare global {'], lineEnds: true, frames: [["namespace A {", "}"], ["declare global {", "}"], ["", "{ }"]], witnesses: [["true", "module \u00a0 {"], ["true", "namespace A { ]/ }"], ["true", "namespace A { return/ }"], ["true", "namespace A { /** }"], ["true", "import x = require('y'); \n  module M { \n /* { */"], ["true", "{ module ${"], ["false", "{ module ${"], ["true", ". module ${"], ["false", ". module ${"], ["true", "namespace A { module ${ }"], ["false", " {global\nA\r\n'm'.{  \tdeclare  \t.{\r\nnamespace 'm'\n{namespace\r\n${ {.{ /'m'"], ["false", "x.{namespace A {}}"], ["true", "x.{namespace A {}}"]], written: ["declare global { namespace NodeJS { interface G {} } }\n", "namespace A.B.C { }\n", "module A { namespace B {} }\n", "declare namespace A { namespace B { } }\n", "class X { namespace = 1 }\n", "namespace A { } namespace A.B { }\n", "declare module 'm' { namespace A {} }\n"] },
  viaPubspecName: { vocab: ['name', ':', ' ', '"', "'", 'a', '_', '#', 'x'], args: [''], test: (t, f) => f.endsWith('pubspec.yaml'), n: 5, prefixes: ['', 'name'], lineEnds: true, frames: [["name", ""], ["", "name: x"]], witnesses: [["", "name: '_x"], ["", "\rname:name"], ["", "\rname :name"]], written: ["name: \"app\"\n", "name:app\n", "  name: app\n", "description: x\nname: app\n", "name: 1app\n", "name:\n  app\n"] },
  viaYamlPathDependencies: { vocab: ['dep', ':', '  ', 'path', "'p'", '"q"', '{', '}', ',', '#', 'x', '\t'], args: ['dep', "app"], test: (t, f) => f.endsWith('pubspec.yaml'), n: 5, prefixes: ['', 'dependencies:\n  dep:', '  dep:'], written: ["dependencies:\n  dep:\n    path: '../x'#c\n", "dependencies:\n  dep:\n    path: ../x #c\n", "dependencies:\n  dep:\n    path: \"../x\"#c\n", "dependencies:\n  dep:\n    path:../x\n", "dependencies:\n  dep:\n    path : ../x\t# c\n", "dependencies:\n  dep:\n    path: ../x\n", "dependencies:\n  dep:\n    git: x\n    path: ../y\n", "dependencies:\n  'dep':\n    path: \"../x\"\n", "dependencies:\n  dep: {path: '../x', version: 1}\n", "dependencies:\n  dep:\n\n    # c\n    path: ../x # d\n", "dependencies:\r\n  dep:\r\n    path: ../x\r\n", "dev_dependencies:\n  dep:\n      path: ../x\n  other:\n    path: ../y\n", 'dependencies:\n  dep: # local\n    path: ../x\n', 'dependencies:\n  dep: {path: ../x}\n', 'dependencies:\n  \'dep":\n    path: x\n', 'dependencies:\n  dep:\n  # a note\n    path: x\n'], lineEnds: true, frames: [["dependencies:\n  dep:", "\n    path: ../x"], ["  dep:", ""], ["  dep: {", "}"]], witnesses: [["dep", "  dep: { path: :#c }"], ["dep", "  dep:\n    dep:\n    path: ../x"], ["app", "  dep:\n    app:\n    path: ../x"], ["dep", "  dep:\n     :\n    path: ../x"], ["dep", "  dep: { path: { }"], ["dep", "dependencies:\n  dep:\n    path: ../x#c\n"]] },
  viaIsTestFile: { vocab: ['test', 'Test', 'spec', '_', '-', '.', '/', 'js', '__mocks__', 'src', 'examples', 'x', 'Tests', '\\'], args: ['posix', 'win32'], test: () => true, n: 4, prefixes: ['', 'src/', 'a/test'], path: true, frames: [["src/", ".ts"], ["a/", "/b.ts"], ["", ".spec.ts"]], witnesses: [["posix", ".specs.ts"], ["win32", ".specs.ts"], ["posix", "Tester.a"], ["win32", "Tester.a"], ["posix", "/testing/"], ["win32", "/testing/"], ["posix", "a/-_test/b.ts"], ["win32", "a/-_test/b.ts"], ["posix", "spec.test"], ["win32", "spec.test"], ["posix", "spec.Test"]], written: ["a/test/b.ts", "test/b.ts", "a/x_test/b.ts", "a/x-test.ts", "a/Xtest.ts", "a/src/test/b.ts", "test.ts", "a/x.test.js", "a\\test\\b.ts", "a/tests/b.ts", "tests/b.ts", "a/x_tests/b.ts", "a/x-tests.ts", "a/Xtests.ts", "a/src/tests/b.ts", "tests.ts", "a/x.tests.js", "a\\tests\\b.ts", "a/unittest/b.ts", "unittest/b.ts", "a/x_unittest/b.ts", "a/x-unittest.ts", "a/Xunittest.ts", "a/src/unittest/b.ts", "unittest.ts", "a/x.unittest.js", "a\\unittest\\b.ts", "a/unittests/b.ts", "unittests/b.ts", "a/x_unittests/b.ts", "a/x-unittests.ts", "a/Xunittests.ts", "a/src/unittests/b.ts", "unittests.ts", "a/x.unittests.js", "a\\unittests\\b.ts", "a/spec/b.ts", "spec/b.ts", "a/x_spec/b.ts", "a/x-spec.ts", "a/Xspec.ts", "a/src/spec/b.ts", "spec.ts", "a/x.spec.js", "a\\spec\\b.ts", "a/specs/b.ts", "specs/b.ts", "a/x_specs/b.ts", "a/x-specs.ts", "a/Xspecs.ts", "a/src/specs/b.ts", "specs.ts", "a/x.specs.js", "a\\specs\\b.ts", "a/testdata/b.ts", "testdata/b.ts", "a/x_testdata/b.ts", "a/x-testdata.ts", "a/Xtestdata.ts", "a/src/testdata/b.ts", "testdata.ts", "a/x.testdata.js", "a\\testdata\\b.ts", "a/testutil/b.ts", "testutil/b.ts", "a/x_testutil/b.ts", "a/x-testutil.ts", "a/Xtestutil.ts", "a/src/testutil/b.ts", "testutil.ts", "a/x.testutil.js", "a\\testutil\\b.ts", "a/testutils/b.ts", "testutils/b.ts", "a/x_testutils/b.ts", "a/x-testutils.ts", "a/Xtestutils.ts", "a/src/testutils/b.ts", "testutils.ts", "a/x.testutils.js", "a\\testutils\\b.ts", "a/test-util/b.ts", "test-util/b.ts", "a/x_test-util/b.ts", "a/x-test-util.ts", "a/Xtest-util.ts", "a/src/test-util/b.ts", "test-util.ts", "a/x.test-util.js", "a\\test-util\\b.ts", "a/test_utils/b.ts", "test_utils/b.ts", "a/x_test_utils/b.ts", "a/x-test_utils.ts", "a/Xtest_utils.ts", "a/src/test_utils/b.ts", "test_utils.ts", "a/x.test_utils.js", "a\\test_utils\\b.ts", "a/fake/b.ts", "fake/b.ts", "a/x_fake/b.ts", "a/x-fake.ts", "a/Xfake.ts", "a/src/fake/b.ts", "fake.ts", "a/x.fake.js", "a\\fake\\b.ts", "a/fakes/b.ts", "fakes/b.ts", "a/x_fakes/b.ts", "a/x-fakes.ts", "a/Xfakes.ts", "a/src/fakes/b.ts", "fakes.ts", "a/x.fakes.js", "a\\fakes\\b.ts", "a/mock/b.ts", "mock/b.ts", "a/x_mock/b.ts", "a/x-mock.ts", "a/Xmock.ts", "a/src/mock/b.ts", "mock.ts", "a/x.mock.js", "a\\mock\\b.ts", "a/mocks/b.ts", "mocks/b.ts", "a/x_mocks/b.ts", "a/x-mocks.ts", "a/Xmocks.ts", "a/src/mocks/b.ts", "mocks.ts", "a/x.mocks.js", "a\\mocks\\b.ts", "a/__mocks__/b.ts", "__mocks__/b.ts", "a/x___mocks__/b.ts", "a/x-__mocks__.ts", "a/X__mocks__.ts", "a/src/__mocks__/b.ts", "__mocks__.ts", "a/x.__mocks__.js", "a\\__mocks__\\b.ts", "a/stubs/b.ts", "stubs/b.ts", "a/x_stubs/b.ts", "a/x-stubs.ts", "a/Xstubs.ts", "a/src/stubs/b.ts", "stubs.ts", "a/x.stubs.js", "a\\stubs\\b.ts", "a/testing/b.ts", "testing/b.ts", "a/x_testing/b.ts", "a/x-testing.ts", "a/Xtesting.ts", "a/src/testing/b.ts", "testing.ts", "a/x.testing.js", "a\\testing\\b.ts", "a/e2e/b.ts", "e2e/b.ts", "a/x_e2e/b.ts", "a/x-e2e.ts", "a/Xe2e.ts", "a/src/e2e/b.ts", "e2e.ts", "a/x.e2e.js", "a\\e2e\\b.ts", "a/testlib/b.ts", "testlib/b.ts", "a/x_testlib/b.ts", "a/x-testlib.ts", "a/Xtestlib.ts", "a/src/testlib/b.ts", "testlib.ts", "a/x.testlib.js", "a\\testlib\\b.ts", "a/__tests__/b.ts", "__tests__/b.ts", "a/x___tests__/b.ts", "a/x-__tests__.ts", "a/X__tests__.ts", "a/src/__tests__/b.ts", "__tests__.ts", "a/x.__tests__.js", "a\\__tests__\\b.ts", "a/integration/b.ts", "integration/b.ts", "a/x_integration/b.ts", "a/x-integration.ts", "a/Xintegration.ts", "a/src/integration/b.ts", "integration.ts", "a/x.integration.js", "a\\integration\\b.ts", "a/sample/b.ts", "sample/b.ts", "a/x_sample/b.ts", "a/x-sample.ts", "a/Xsample.ts", "a/src/sample/b.ts", "sample.ts", "a/x.sample.js", "a\\sample\\b.ts", "a/samples/b.ts", "samples/b.ts", "a/x_samples/b.ts", "a/x-samples.ts", "a/Xsamples.ts", "a/src/samples/b.ts", "samples.ts", "a/x.samples.js", "a\\samples\\b.ts", "a/example/b.ts", "example/b.ts", "a/x_example/b.ts", "a/x-example.ts", "a/Xexample.ts", "a/src/example/b.ts", "example.ts", "a/x.example.js", "a\\example\\b.ts", "a/examples/b.ts", "examples/b.ts", "a/x_examples/b.ts", "a/x-examples.ts", "a/Xexamples.ts", "a/src/examples/b.ts", "examples.ts", "a/x.examples.js", "a\\examples\\b.ts", "a/fixture/b.ts", "fixture/b.ts", "a/x_fixture/b.ts", "a/x-fixture.ts", "a/Xfixture.ts", "a/src/fixture/b.ts", "fixture.ts", "a/x.fixture.js", "a\\fixture\\b.ts", "a/fixtures/b.ts", "fixtures/b.ts", "a/x_fixtures/b.ts", "a/x-fixtures.ts", "a/Xfixtures.ts", "a/src/fixtures/b.ts", "fixtures.ts", "a/x.fixtures.js", "a\\fixtures\\b.ts", "a/benchmark/b.ts", "benchmark/b.ts", "a/x_benchmark/b.ts", "a/x-benchmark.ts", "a/Xbenchmark.ts", "a/src/benchmark/b.ts", "benchmark.ts", "a/x.benchmark.js", "a\\benchmark\\b.ts", "a/benchmarks/b.ts", "benchmarks/b.ts", "a/x_benchmarks/b.ts", "a/x-benchmarks.ts", "a/Xbenchmarks.ts", "a/src/benchmarks/b.ts", "benchmarks.ts", "a/x.benchmarks.js", "a\\benchmarks\\b.ts", "a/demo/b.ts", "demo/b.ts", "a/x_demo/b.ts", "a/x-demo.ts", "a/Xdemo.ts", "a/src/demo/b.ts", "demo.ts", "a/x.demo.js", "a\\demo\\b.ts", "a/demos/b.ts", "demos/b.ts", "a/x_demos/b.ts", "a/x-demos.ts", "a/Xdemos.ts", "a/src/demos/b.ts", "demos.ts", "a/x.demos.js", "a\\demos\\b.ts", "a/Test/b.ts", "Test/b.ts", "a/x_Test/b.ts", "a/x-Test.ts", "a/XTest.ts", "a/src/Test/b.ts", "Test.ts", "a/x.Test.js", "a\\Test\\b.ts", "a/Tests/b.ts", "Tests/b.ts", "a/x_Tests/b.ts", "a/x-Tests.ts", "a/XTests.ts", "a/src/Tests/b.ts", "Tests.ts", "a/x.Tests.js", "a\\Tests\\b.ts", "a/TestCase/b.ts", "TestCase/b.ts", "a/x_TestCase/b.ts", "a/x-TestCase.ts", "a/XTestCase.ts", "a/src/TestCase/b.ts", "TestCase.ts", "a/x.TestCase.js", "a\\TestCase\\b.ts", "a/Tester/b.ts", "Tester/b.ts", "a/x_Tester/b.ts", "a/x-Tester.ts", "a/XTester.ts", "a/src/Tester/b.ts", "Tester.ts", "a/x.Tester.js", "a\\Tester\\b.ts", "a/Spec/b.ts", "Spec/b.ts", "a/x_Spec/b.ts", "a/x-Spec.ts", "a/XSpec.ts", "a/src/Spec/b.ts", "Spec.ts", "a/x.Spec.js", "a\\Spec\\b.ts", "a/Specs/b.ts", "Specs/b.ts", "a/x_Specs/b.ts", "a/x-Specs.ts", "a/XSpecs.ts", "a/src/Specs/b.ts", "Specs.ts", "a/x.Specs.js", "a\\Specs\\b.ts"] },
  viaNormalizeInferredTypeName: { vocab: ['A', '<', '>', '&', '*', '.', ':', '::', 'self', 'B', ' '], args: [''], test: () => false, n: 5, prefixes: [''], frames: [["A<", ">"], ["", "<T>"]], witnesses: [["", "A<><>"]], written: ["Map<K, V>", "&mut Foo", "*const T", "a::b::C", "Foo.Bar", "self", "Self", "this", "super", "cls", "<T>", "A<B<C>>", "  A  "] },
  viaIsPythonFromImportModule: { vocab: ['from', 'a', 'import', '\\', '.', 'x', 'importx'], args: ['[1,0,"a"]', '[1,2,"a"]', '[2,0,"a"]', '[2,0,"app"]'], test: (t, f) => f.endsWith('.py') && t.includes('from'), n: 5, prefixes: ['', 'from a', 'from'], lineEnds: true, frames: [["from a", "import x"], ["x = 1\nfrom a", ""]], witnesses: [["[2,0,\"app\"]", "x = 1\nfrom app\\\n\\\n\\\nimport x"]], written: ["from a import (x)\n", "from a  import x\n", "from a\\\n import x\n", "from a.b import x\n", "from ab import x\n", "  from a import x\n"] },
};

/** The gaps every two tokens of an enumerated text are joined by. */
export const GAPS = ['', ' ', '\n', '\r\n'];

/**
 * The line terminators the gaps do not hold (a `\r` alone, U+2028, U+2029): a
 * reader marked `lineEnds` is also enumerated with them as tokens of its
 * vocabulary, one token fewer.
 */
export const LINE_ENDS = ['\r', '\u2028', '\u2029'];

/** Every text of `count` tokens of `vocab`, each gap one of GAPS, by index (`count` tokens: vocab^count × 4^(count-1) texts). */
export function* enumerate(vocab, count) {
  const v = vocab.length;
  const total = v ** count;
  const gaps = GAPS.length ** Math.max(0, count - 1);
  for (let i = 0; i < total; i++) {
    const toks = [];
    for (let k = 0, x = i; k < count; k++, x = Math.floor(x / v)) toks.push(vocab[x % v]);
    for (let g = 0; g < gaps; g++) {
      let s = toks[0];
      for (let k = 1, y = g; k < count; k++, y = Math.floor(y / GAPS.length)) s += GAPS[y % GAPS.length] + toks[k];
      yield s;
    }
  }
}
