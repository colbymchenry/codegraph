// Rust's module system, part one (the leaves of name-matcher.ts and cargo-workspace.ts), held to
// its port in the native kernel (codegraph-kernel/src/resolve/rust_modules.rs), function for
// function (docs/design/kernel-resolution.md, "Rust's module system, part one").
//
// The reference functions are not exported by src/, so they are CUT OUT by name from the two
// TypeScript sources (a top-level function or constant of that name), transpiled as the build
// compiles them (ES2022, CommonJS) and evaluated together. Their imports are the two the cut
// needs: `path` (Node's) and `escapeRegExp` (src/utils.ts, cut out the same way). Nothing else of
// the sources is evaluated.
//
// Shared by scripts/resolve-rust-modules-proof.mjs (written cases, generated cases, real projects,
// growth) and __tests__/kernel-resolve-rust-modules.test.ts. Every function has one answer, a
// JSON text the kernel's debug step writes too (`debugResolveStep('json:rustModules', inputs,
// arg)`), so a comparison is a comparison of two strings.

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/** The functions of this part, by name, and the file each is in. */
export const CARGO_NAMES = ['GLOB_CHARS', 'SKIP_DIRS', 'MAX_GLOB_WALK_DEPTH', 'getSection', 'extractQuotedValues', 'getArrayValue', 'parseTargetPaths', 'addCrateAlias', 'cleanPath'];
export const NAME_MATCHER_NAMES = [
  'rustModuleDir', 'RUST_PRELUDE', 'RUST_CRATES', 'RUST_DEPENDENCIES', 'rustManifestDependencies', 'RUST_CRATE_GRAPHS', 'rustCrateDirOf',
  'RUST_USES', 'RUST_STD_ROOTS', 'rustUseTreeBindings', 'rustCodeBraces', 'isRustMacroBrace', 'rustBlockAt', 'rustJoin', 'rustParentDir',
  'RUST_PATH_DECLS', 'RUST_PATH_LOADS', 'RUST_PATH_LOADERS', 'RUST_FILES_BY_DIR', 'NO_RUST_PATH_DECLS', 'RUST_MOD_DECL', 'rustBraceDepth',
  'rustHasInlineModules', 'rustAttributesBefore', 'rustWalkKey', 'rustCfgChoice', 'rustEnumVariants', 'RUST_USE_ITEMS', 'RUST_VISIBLE_ITEMS',
  'RUST_GLOB_ITEMS', 'rustModuleName', 'RUST_MODULE_ITEM_KINDS', 'RUST_ASSOCIATED_KINDS', 'RUST_SCOPED_REFS', 'RUST_IMPL_HEADERS',
  'parseRustImplHeader', 'declaresRustVariant', 'rustImplLineAt', 'isRustAssocBinding', 'rustQualifiedSelf', 'rustWrittenBare', 'lastRustNameRead',
];
/** The names this part ports, in the order of the kernel's answers. */
export const ALL_NAMES = [...CARGO_NAMES, ...NAME_MATCHER_NAMES];
/** The names the kernel answers as steps; the constants are answered as `const:<name>` (see `answer`). */
export const STEP_NAMES = [
  'GLOB_CHARS', 'SKIP_DIRS', 'MAX_GLOB_WALK_DEPTH', 'getSection', 'extractQuotedValues', 'getArrayValue', 'parseTargetPaths', 'addCrateAlias',
  'cleanPath', 'rustModuleDir', 'rustManifestDependencies', 'rustCrateDirOf', 'rustUseTreeBindings',
  'rustCodeBraces', 'isRustMacroBrace', 'rustBlockAt', 'rustJoin', 'rustParentDir', 'RUST_MOD_DECL', 'rustBraceDepth', 'rustHasInlineModules',
  'rustAttributesBefore', 'rustWalkKey', 'rustCfgChoice', 'rustEnumVariants', 'rustModuleName', 'parseRustImplHeader', 'declaresRustVariant', 'rustImplLineAt', 'isRustAssocBinding', 'rustQualifiedSelf',
  'rustWrittenBare',
];
/** The memos and their names in the reference. */
export const MEMO_NAMES = ['RUST_CRATES', 'RUST_DEPENDENCIES', 'RUST_CRATE_GRAPHS', 'RUST_USES', 'RUST_PATH_DECLS', 'RUST_PATH_LOADS', 'RUST_PATH_LOADERS', 'RUST_FILES_BY_DIR', 'NO_RUST_PATH_DECLS', 'RUST_USE_ITEMS', 'RUST_VISIBLE_ITEMS', 'RUST_GLOB_ITEMS', 'RUST_SCOPED_REFS', 'RUST_IMPL_HEADERS'];

/**
 * The top-level declarations named `names` in a TypeScript source, as text. A function
 * declaration or a `const`/`let`/`interface` of that name; each is cut with its own leading
 * comment. Throws when a name is not there (a moved or renamed function must not pass silently).
 */
export function cutDeclarations(typescript, source, names) {
  const sf = typescript.createSourceFile('cut.ts', source, typescript.ScriptTarget.Latest, true);
  const found = new Map();
  for (const st of sf.statements) {
    const decl = [];
    if (typescript.isFunctionDeclaration(st) && st.name) decl.push([st.name.text, st]);
    if (typescript.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (d.name && typescript.isIdentifier(d.name)) decl.push([d.name.text, st]);
    for (const [name, node] of decl) {
      if (!names.includes(name)) continue;
      const start = node.getStart(sf, true);
      found.set(name, source.slice(start, node.getEnd()));
    }
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length) throw new Error(`not found in the source: ${missing.join(', ')}`);
  return found;
}

/** The reference, evaluated from the two sources (the TypeScript compiler transpiles them). */
export function loadReference({ typescript, repo, nameMatcherPath = null, cargoPath = null }) {
  // The two sources the names are cut from: the real files unless a path names a copy (a switch for the test).
  const nm = fs.readFileSync(nameMatcherPath ?? path.join(repo, 'src', 'resolution', 'name-matcher.ts'), 'utf8');
  const cw = fs.readFileSync(cargoPath ?? path.join(repo, 'src', 'resolution', 'frameworks', 'cargo-workspace.ts'), 'utf8');
  const utils = fs.readFileSync(path.join(repo, 'src', 'utils.ts'), 'utf8');
  const cutNm = cutDeclarations(typescript, nm, NAME_MATCHER_NAMES);
  const cutCw = cutDeclarations(typescript, cw, CARGO_NAMES);
  const cutUtils = cutDeclarations(typescript, utils, ['REGEXP_SYNTAX', 'escapeRegExp']);
  const body = [...cutUtils.values(), ...cutCw.values(), ...cutNm.values()].join('\n\n');
  const exported = ALL_NAMES.concat(['escapeRegExp']);
  const src = `const path = require('path');\n${body}\nmodule.exports.__internals = { ${exported.join(', ')} };\n`;
  const out = typescript.transpileModule(src, { compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS, strict: true } });
  const m = { exports: {} };
  new Function('exports', 'require', 'module', out.outputText)(m.exports, (id) => (id === 'path' ? path : require(id)), m);
  return m.exports.__internals;
}

// ------------------------------------------------------------------ answers

const S = (x) => JSON.stringify(x);

/**
 * A module in the step's input list form `[file, dir, block (an open offset or null), root, alt
 * (or null), choices (a list of such lists, or null)]`, as the canonical object both sides use.
 */
export function canonOf(a) {
  return { file: a[0], dir: a[1], block: a[2], root: a[3], alt: a[4] ?? undefined, choices: a[5] == null ? undefined : a[5].map(canonOf) };
}

/** The reference's module object from a canonical one (block an object whose `open` is the offset). */
export function moduleFromCanon(c) {
  const m = { file: c.file, dir: c.dir, block: c.block === null ? null : { name: '', open: c.block, close: 0, parent: null }, root: c.root };
  if (c.alt !== undefined) m.alt = c.alt;
  if (c.choices !== undefined) m.choices = c.choices.map(moduleFromCanon);
  return m;
}

export function moduleCanon(m) {
  const out = { file: m.file, dir: m.dir, block: m.block ? m.block.open : null, root: m.root };
  if (m.alt !== undefined) out.alt = m.alt;
  if (m.choices !== undefined) out.choices = m.choices.map(moduleCanon);
  return out;
}

/** Blocks from the step's input (`[{name, open, close, parent: index|null}]`), with parents linked. */
function blocksFrom(list) {
  const objs = list.map((b) => ({ name: b[0], open: b[1], close: b[2], parent: null }));
  list.forEach((b, i) => {
    if (b[3] !== null) objs[i].parent = objs[b[3]];
  });
  return objs;
}

/** A fake context from the JSON the kernel reads (`nodes` and `files`): the members the functions read. */
export function contextFrom(text) {
  const j = JSON.parse(text);
  const nodes = j.nodes ?? [];
  const files = j.files ?? {};
  return {
    getNodesInFile: (f) => nodes.filter((n) => n.filePath === f),
    getNodesInFileNamed: (f, name) => nodes.filter((n) => n.filePath === f && n.name === name),
    getFileLines: (f) => (Object.prototype.hasOwnProperty.call(files, f) ? files[f].split(/\r?\n/) : null),
    readFile: (f) => (Object.prototype.hasOwnProperty.call(files, f) ? files[f] : null),
    nodes,
  };
}

/** The reference's answer to one step on one input, as the kernel writes it (a JSON text). */
export function answer(R, arg, x) {
  switch (arg) {
    case 'GLOB_CHARS': return String(R.GLOB_CHARS.test(x));
    case 'SKIP_DIRS': return String(R.SKIP_DIRS.has(x));
    case 'MAX_GLOB_WALK_DEPTH': return String(R.MAX_GLOB_WALK_DEPTH);
    case 'const:RUST_PRELUDE': return S([...R.RUST_PRELUDE]);
    case 'const:RUST_STD_ROOTS': return S([...R.RUST_STD_ROOTS]);
    case 'const:RUST_MODULE_ITEM_KINDS': return S([...R.RUST_MODULE_ITEM_KINDS]);
    case 'const:RUST_ASSOCIATED_KINDS': return S([...R.RUST_ASSOCIATED_KINDS]);
    case 'RUST_MOD_DECL': return S([...x.matchAll(new RegExp(R.RUST_MOD_DECL.source, 'g'))].map((m) => [m.index, m[1]]));
    case 'getSection': return S(R.getSection(x[0], x[1]));
    case 'extractQuotedValues': return S(R.extractQuotedValues(x));
    case 'getArrayValue': return S(R.getArrayValue(x[0], x[1]));
    case 'parseTargetPaths': return S(R.parseTargetPaths(x));
    case 'addCrateAlias': {
      const map = new Map(x[0]);
      R.addCrateAlias(map, x[1], x[2]);
      return S([...map]);
    }
    case 'cleanPath': return S(R.cleanPath(x));
    case 'rustModuleDir': return S(R.rustModuleDir(x));
    case 'rustModuleName': return S(R.rustModuleName(x));
    case 'rustManifestDependencies': return S(R.rustManifestDependencies(x));
    case 'rustCrateDirOf': {
      const graph = { crates: new Map(x[1].map((d) => [d, {}])), reach: new Map(), fileCrate: new Map() };
      return S(R.rustCrateDirOf(x[0], graph));
    }
    case 'rustUseTreeBindings': return S(R.rustUseTreeBindings(x));
    case 'rustCodeBraces': return S(R.rustCodeBraces(x));
    case 'isRustMacroBrace': return String(R.isRustMacroBrace(x[0], x[1]));
    case 'rustBlockAt': {
      const objs = blocksFrom(x[0]);
      const got = R.rustBlockAt(objs, x[1]);
      return got === null ? 'null' : String(objs.indexOf(got));
    }
    case 'rustJoin': return S(R.rustJoin(x[0], x[1]));
    case 'rustParentDir': return S(R.rustParentDir(x));
    case 'rustBraceDepth': return String(R.rustBraceDepth(x[0], x[1]));
    case 'rustHasInlineModules': return String(R.rustHasInlineModules(blocksFrom(x[0]), x[1]));
    case 'rustAttributesBefore': return S(R.rustAttributesBefore(x[0], x[1]));
    case 'rustWalkKey': return S(R.rustWalkKey(moduleFromCanon(canonOf(x))));
    case 'rustCfgChoice': {
      const got = R.rustCfgChoice(x.map((c) => moduleFromCanon(canonOf(c))));
      return got === null ? 'null' : S(moduleCanon(got));
    }
    case 'rustEnumVariants': {
      const ctx = contextFrom(x[0]);
      const e = ctx.nodes.find((n) => n.id === x[1]);
      return S(R.rustEnumVariants(e, x[2], ctx).map((n) => n.id));
    }
    case 'declaresRustVariant': {
      const ctx = contextFrom(x[0]);
      const t = ctx.nodes.find((n) => n.id === x[1]);
      return String(R.declaresRustVariant(t, x[2], ctx));
    }
    case 'rustImplLineAt': return String(R.rustImplLineAt(x[1], x[2], contextFrom(x[0])));
    case 'rustWrittenBare': return String(R.rustWrittenBare(x[0], x[1], { column: x[2] }));
    case 'isRustAssocBinding': return String(R.isRustAssocBinding(x[0], x[1], x[2]));
    case 'rustQualifiedSelf': return S(R.rustQualifiedSelf(x) ?? null);
    case 'parseRustImplHeader': return S(R.parseRustImplHeader(x) ?? null);
    default: throw new Error(`no reference answer for ${arg}`);
  }
}

/** The kernel's answer to a list of inputs for one step (a JSON text of the answers). */
export function kernelAnswers(kernel, arg, inputs) {
  return kernel.debugResolveStep('json:rustModules', JSON.stringify(inputs), arg);
}

/** The inputs as the kernel takes them in a `json:` list: a context input is its JSON text. */
export function refAnswers(R, arg, inputs) {
  return `[${inputs.map((x) => answer(R, arg, x)).join(',')}]`;
}

/**
 * Compare one step over inputs: { texts, differences: [{input, want, got}] }. Batches so a
 * large list crosses once; a difference is listed with the reference's answer.
 */
export function compareStep(R, kernel, arg, inputs, maxDiffs = 5) {
  const result = { texts: inputs.length, differences: [], differenceCount: 0 };
  const batch = 2000;
  for (let k = 0; k < inputs.length; k += batch) {
    const chunk = inputs.slice(k, k + batch);
    const want = chunk.map((x) => answer(R, arg, x));
    const got = JSON.parse(kernelAnswers(kernel, arg, chunk));
    for (let i = 0; i < chunk.length; i++) {
      // Both sides are canonical JSON text: the kernel's answer parsed and written again is the same text.
      const gotText = JSON.stringify(got[i]);
      if (gotText !== want[i]) {
        result.differenceCount++;
        if (result.differences.length < maxDiffs) result.differences.push({ input: chunk[i], want: want[i], got: gotText });
      }
    }
  }
  return result;
}

// ------------------------------------------------------------------ generated cases

/** A seeded generator (xorshift32): the same cases on every run. */
export function rng(seed) {
  let s = seed >>> 0 || 0x9e3779b9;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  return {
    int: (n) => next() % n,
    pick: (a) => a[next() % a.length],
    chance: (p) => next() / 4294967296 < p,
  };
}

const RUST_TOKENS = [
  'mod ', 'pub ', 'pub(crate) ', 'mod tests { ', ' }', '{', '}', '{', '}', ';', ' ', ' ', '\n', '\n', '\r\n', '\r', '#[', ']', '#[cfg(test)]',
  '#[path = "x.rs"]', '#[path = "a/b.rs"] ', '#![no_main]', 'fn main() ', 'use ', 'crate::', 'super::', 'self::', '::', ' as ', ' as _',
  'r#type', 'r#"', 'r##"', '"#', '"##', '"', '\\"', "'", "'{'", "'\\''", "'a", 'b"', 'b\'', '//', '/*', '*/', '!', 'macro_rules! m ', 'm! ',
  'impl', 'impl<T> ', 'impl<\'a, T: Into<U>> ', 'for ', ' where ', 'trait ', 'unsafe ', '<', '>', '<T as Tr>::', '->', '=>', 'Self', 'self',
  'x', 'Foo', 'Bar_1', 'é', 'ßx', ' ', ' ', '﻿', '\ud800', '\udc00', '😀', '_', '$', '&', '&mut ', "&'a ", 'dyn ', 'mut ', '=', '==',
  '.', '..', ',', '(', ')', '[', ']', ' = ', 'k = ', 'workspace = true', 'package = "p-q"', 'path = "../x"', ' #', '#', 'enum E { A, B }',
  'E::A', 'Foo::Bar', 'std::fs', 'Vec<u8>',
];

/** A random Rust text of `n` tokens, built from the tokens a Rust file is made of. */
export function randomRustText(r, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += r.pick(RUST_TOKENS);
  return out;
}

const MANIFEST_LINES = [
  '[package]', 'name = "my-crate"', '[dependencies]', 'serde = "1"', 'serde_json = { version = "1", features = ["x"] }',
  'futures-util = "0.3"', 'tokio-test = { path = "../tokio-test" }', 'renamed = { package = "real-pkg", version = "1" }',
  'renamed-two.workspace = true', 'lib-x = { path = "crates\\\\lib-x" }', '[dev-dependencies]', 'pretty_assertions = "1"',
  '[build-dependencies.cc]', 'version = "1"', '[dependencies.log]', 'workspace = true', '[target.\'cfg(unix)\'.dependencies]',
  'libc = "0.2" # comment', '[workspace.dependencies]', 'shared = { path = "shared" }', '[workspace]', 'members = ["crates/*", "tool", "../out"]',
  '[lib]', 'path = "src/lib.rs"', '[[bin]]', 'path = \'src/bin/main.rs\'', '[[example]]', 'path = "examples/e.rs"', '[[test]]',
  'path = "t/x.rs" # path', '[[bench]]', '', '# a comment', '   ', '[dependencies.r#raw]', 'version = "2"', 'name = "a\\"b"', "x = 'y'",
  '[features]', 'default = ["serde"]',
];

/** A random Cargo manifest of `n` lines, some with CRLF. */
export function randomManifest(r, n) {
  const eol = r.chance(0.3) ? '\r\n' : '\n';
  const lines = [];
  for (let i = 0; i < n; i++) lines.push(r.pick(MANIFEST_LINES));
  return lines.join(eol) + (r.chance(0.5) ? eol : '');
}

// ------------------------------------------------------------------ review R17 shapes (H3)
// Token-built inputs for the families the review's breaks needed: an impl header with visibility and `unsafe`
// prefixes with and without spaces, `dyn`, `&mut`, lifetimes, nested generics, `for` in generics, `where`;
// dependency manifests with `=` without spaces, empty values, lone CR, comments, odd headers and dotted keys;
// cargo manifests with the target-section shapes; use trees; quoted text for the braces scan; qualified selves;
// module paths. Each is used for about half of its step's inputs (see generatedInput).
const IMPL_PREFIX = ['', '', 'pub ', 'pub(crate) ', 'pub()', 'pub(crate)', 'pub', 'unsafe ', 'unsafe', 'pub unsafe ', 'pub(super)'];
const IMPL_PIECES = ['impl', 'impl<', 'impl <', 'impl<T> ', 'impl<A, B> ', 'impl<const N: usize> ', 'impl<constT> ', "impl<'a> ",
  'X', 'Y', 'A', 'B', 'T', 'Foo<Bar>', ' for ', 'for', ' for', 'for ', 'for<T> ', '&', '&mut ', '&mut', "&'a ", "&'a", 'mut ', 'dyn ', 'dyn',
  '<', '>', '<T>', '<&', ' where ', 'where', ' Where', 'wherex', 'Nowhere', ', ', ',', ' ', ' ', '(', ')', '{', '}', '::', 'Tr', 'Tr<A>', '!',
  'Self', 'x', 'é', ' unsafe ', 'unsafe', 'impl Tr for ', ' {'];

/** An impl header of a few pieces, with visibility and `unsafe` prefixes that sometimes lack their space. */
export function randomImplHeader(r) {
  let t = r.pick(IMPL_PREFIX);
  for (let i = 0; i < 1 + r.int(9); i++) t += r.pick(IMPL_PIECES);
  return t;
}

const DEP_HEADERS = ['[dependencies]', '[dependencies.foo]', '[dependencies.foo.bar]', '[dependencies.]', '[xdependencies]',
  '[target..dependencies]', '[target.x.dependencies]', '[]', '[dev-dependencies]', '[dependencies.r#raw]', '[dependencies] #',
  '[ dependencies ]', '[target.\'cfg(unix)\'.dependencies.serde]'];
const DEP_LINES = ['a = "1"', 'a=1', 'a =', '= "1"', 'a. = "1"', 'a.b = true', 'a.workspace= true', 'path=""', 'path = "x"',
  'package="real"', 'mypackage = "x"', 'workspace=true', 'workspace =true', 'workspace = trueX', 'workspace = true',
  '# path = "z"', '!x = "1"', 'foo = { path = "", path = "x" }', 'foo = { package = "", package = "real" }', 'foo = { path = "p" } # c',
  '', '\r', 'x', 'foo = "1" # c', 'mypath = "x"', 'name = "x"', '[x]', 'version = "1"'];

/** A dependency manifest with odd headers, `=` without spaces, empty values and lone CRs. */
export function randomDepManifest(r, n) {
  const eol = r.chance(0.2) ? '\r\n' : r.chance(0.2) ? '\r' : '\n';
  const lines = [];
  for (let i = 0; i < n; i++) lines.push(r.chance(0.35) ? r.pick(DEP_HEADERS) : r.pick(DEP_LINES));
  return lines.join(eol) + (r.chance(0.5) ? eol : '');
}

const CARGO_LINES = ['[x[[example]]', '[[example]] x', '[lib] #', '# c\r', '[lib]', 'path="src/p.rs"', 'path = "e.rs"',
  '[package]', 'name="p"', 'name = "p"', '[[bin]]', '[[bin]] name', "path = 'b.rs'", 'path=\'b.rs\' # c', '[workspace]', 'members = [""]',
  "members = ['a]']", 'members=["a" # c', '[[test]]', '[[bench]] #', 'x = "[lib]"', '[workspace.dependencies]', '[]'];

/** A cargo manifest of target sections written in the odd shapes the review's breaks needed. */
export function randomCargoManifest(r, n) {
  const eol = r.chance(0.3) ? '\r\n' : r.chance(0.2) ? '\r' : '\n';
  const lines = [];
  for (let i = 0; i < n; i++) lines.push(r.pick(CARGO_LINES));
  return lines.join(eol) + (r.chance(0.5) ? eol : '');
}

const USE_PIECES = ['a', 'b', 'c', '::', '::', '{', '}', '{', '}', ',', ',', ' ', '*', 'self', ' as ', 'as', 'r#type', 'r#', '$x', '$',
  'x', 'é', 'crate', '\n', '-', '==', '{,}', ':', ':::', 'a::{', ',}'];

/** A use tree built from path, group, glob and alias pieces, some of them malformed. */
export function randomUseTree(r, n) {
  let t = '';
  for (let i = 0; i < n; i++) t += r.pick(USE_PIECES);
  return t;
}

const QUAL_PIECES = ['<', '>', '::', '&', '&mut ', 'mut ', 'mut', "&'a ", "&'a", ' as ', 'Tr', 'T', 'Vec', 'dynFoo', 'dyn ', 'dyn',
  ' ', '(', ')', '<T>', 'x', 'y', '::<', ' as )', '>>', '<<', 'Foo', 'é'];

/** A qualified self (`<…>::`, `Vec<…>`) built from angle, reference and strip pieces. */
export function randomQualifiedText(r, n) {
  let t = '';
  for (let i = 0; i < n; i++) t += r.pick(QUAL_PIECES);
  return t;
}

const QUOTE_PIECES = ['"', '"', '\\', '\\', '\\\\', 'r', 'r#', 'r"', 'b', 'b"', '#', '{', '}', "'", '{', ' ', '\n', 'x', ';'];

/** Quotes, backslashes and raw-string openers: the shapes the brace scan's string and raw-string paths read. */
export function randomQuoteText(r, n) {
  let t = '';
  for (let i = 0; i < n; i++) t += r.pick(QUOTE_PIECES);
  return t;
}

const PATH_PIECES = ['a', 'b', 'x', 'é', '.rs', '.rsb', '.RS', '.rs.', 'mod', '.mod', '/', '/', '\\', '..', 'lib', 'main', 'rsb', 'a.rsb.rs'];

/** A module file path (`a/b/mod.rs` and its near misses). */
export function randomModulePath(r) {
  let t = '';
  for (let i = 0; i < 1 + r.int(5); i++) t += r.pick(PATH_PIECES);
  return t;
}

const ASSOC_NAMES = ['B', 'Item', 'T', 'x', 'M', 'D'];

/** [text, column, name] for an associated-binding test: a generic's text around a name. */
export function randomAssocInput(r) {
  let t = r.pick(['<', 'A<', 'Tr<', 'f<', '<{', '<}', '<;']) + randomQuoteText(r, r.int(3)) + r.pick([' ', '', '(', ')', '-> ', ',', '::', '{', '}', ';']) + r.pick(['', ' ']);
  const name = r.pick(ASSOC_NAMES);
  t += name + r.pick([' = 1', '= 1', ' = &str', '', ' : A', ' = 2>']);
  const col = t.indexOf(name);
  return [t, r.chance(0.8) ? col : r.int(t.length + 1), name];
}

/** A generated project's cases for one step: many inputs of its kind, from one seed. */
export function generatedInputs(arg, seed, count) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) out.push(generatedInput(arg, r));
  return out;
}

const FILES = ['src/a.rs', 'src/net.rs', 'src/net/mod.rs', 'src/lib.rs', 'src/main.rs', 'crates/x/src/y.rs', 'tests/t.rs', 'a/b/c.rs', 'x.rs', 'mod.rs', 'é/ñ.rs', 'src/walk/mod.rs'];

function generatedInput(arg, r) {
  switch (arg) {
    case 'GLOB_CHARS': return r.pick(['a*', 'a', '[x]', '{a}', '!', '', 'é?', 'x]']);
    case 'SKIP_DIRS': return r.pick(['target', 'node_modules', '.git', 'dist', 'build', 'src', 'targetx', '']);
    case 'MAX_GLOB_WALK_DEPTH': return 0;
    case 'const:RUST_PRELUDE':
    case 'const:RUST_STD_ROOTS':
    case 'const:RUST_MODULE_ITEM_KINDS':
    case 'const:RUST_ASSOCIATED_KINDS':
      return 0;
    case 'RUST_MOD_DECL': {
      const pieces = ['pub(crate)mod c;', 'modfoo;', 'xpub mod a;', 'pub() mod a;', 'pub mod a;', 'mod r#b ;', 'pub(crate) mod c;', 'pub ( super ) mod d;', 'mod e {', '}', ' ', '\n', '// mod f;', '"mod g;"', 'mod;', 'xmod h;', 'mod i', ';', 'é', 'pub mod j ;\r\n'];
      let t = '';
      for (let i = 0; i < 4 + r.int(20); i++) t += r.pick(pieces);
      return t.replace(/[\ud800-\udfff]/g, '');
    }
    case 'getSection': {
      const head = r.pick(['[workspace]', '[package]', '[lib]', '[dependencies]', '[ workspace ]', '[[bin]]']);
      const shape = (n) => (r.chance(0.5) ? randomCargoManifest(r, n) : randomManifest(r, n));
      return [`${shape(r.int(5))}\n${head}${r.pick(['\r\n', '\n'])}${shape(1 + r.int(8))}`, r.pick(['workspace', 'package', 'lib', 'dependencies'])];
    }
    case 'extractQuotedValues': return r.pick(['"a", "b"', "'x' ,\"y\"", '"a\\"b"', '  ', '"  s  ", "", "t"', 'no quotes', '"unclosed']) + randomRustText(r, r.int(3));
    case 'getArrayValue': {
      const key = r.pick(['members', 'exclude', 'x']);
      const items = [];
      for (let i = 0; i < r.int(4); i++) items.push(r.pick(['"a"', "'b c'", '"d/*"', '["n"]', '"x\\"y"', '# c\n', '"]"', '1', '""', "'a]'", '"a" # c']));
      const body = `${r.pick(['', 'x = 1\n', 'xmembers = [1]\n'])}${r.pick([key, key, 'a.' + key])} ${r.pick(['=', '=', ' =', '= ', ''])} ${r.pick(['[', '[', '"no"', ''])}${items.join(r.pick([',', ', ', ',\n']))}${r.pick([']', ']', '', ']]'])}\n${randomManifest(r, r.int(3))}`;
      return [body, key];
    }
    case 'parseTargetPaths': return r.chance(0.5) ? randomCargoManifest(r, 1 + r.int(16)) : randomManifest(r, 1 + r.int(16));
    case 'addCrateAlias': {
      const names = ['a', 'a-b', 'a_b', 'c-d-e', 'x', 'é-q', 'x'];
      const pairs = [];
      for (let i = 0; i < r.int(4); i++) pairs.push([r.pick(names), r.pick(['crates/a', 'x/y', 'é'])]);
      return [pairs, r.pick(names), r.pick(['crates/z', 'q'])];
    }
    case 'cleanPath': return r.pick(['crates/a/', 'a\\b\\', '/', '', 'x', 'é/', 'a//']);
    case 'rustModuleDir':
    case 'rustModuleName':
      return r.chance(0.5) ? randomModulePath(r) : r.pick(FILES);
    case 'rustManifestDependencies': return r.chance(0.5) ? randomDepManifest(r, 1 + r.int(20)) : randomManifest(r, 1 + r.int(20));
    case 'rustCrateDirOf': {
      const dirs = r.pick([[], [''], ['crates/x'], ['', 'crates/x'], ['crates/x', 'crates/x/y'], ['src'], ['a', 'a/b']]);
      const file = r.chance(0.6) && dirs.length ? r.pick(dirs) + '/' + r.pick(['x.rs', 'y/z.rs', 'mod.rs']) : r.pick(FILES);
      return [file, dirs];
    }
    case 'rustUseTreeBindings': if (r.chance(0.5)) return randomUseTree(r, 1 + r.int(12));
      return r.pick(['crate::sync::{watch::{self, Receiver as Rx}, *}', 'a::b', 'x as y', 'r#type::{self}', '*', '{a, b::c as d}', 'std::fs as _', '', 'a::{b::{c}}']) + (r.chance(0.3) ? randomRustText(r, 3) : '');
    case 'rustCodeBraces': return r.chance(0.5) ? randomQuoteText(r, 2 + r.int(20)) : randomRustText(r, 4 + r.int(60));
    case 'isRustMacroBrace': {
      const head = r.pick(['vec!', 'x ! ', 'a::b! ', 'macro_rules! m ', 'macro_rules !', 'if ', 'fn f() ', 'é!', '!', '', 'x', 'macro_rules ']);
      const sep = r.pick([' ', '\n', '\r\n', '', '\t', '  ']);
      const t = randomRustText(r, r.int(3)) + head + sep + '{' + randomRustText(r, r.int(3));
      const brace = t.lastIndexOf('{');
      return [t, r.chance(0.8) ? brace : r.int(t.length + 2)];
    }
    case 'rustBlockAt': {
      const blocks = [];
      for (let i = 0; i < r.int(6); i++) {
        const open = r.int(200);
        blocks.push(['m' + i, open, open + 1 + r.int(80), r.chance(0.4) && blocks.length ? r.int(blocks.length) : null]);
      }
      // Offsets inside a block as often as not, where the answer is a block.
      const inside = blocks.length && r.chance(0.7) ? blocks[r.int(blocks.length)] : null;
      return [blocks, inside ? inside[1] + r.int(inside[2] - inside[1] + 2) : r.int(260)];
    }
    case 'rustJoin': return [r.pick(['', 'src', 'a/b', 'é']), r.pick(['x', 'mod.rs', '', 'é'])];
    case 'rustParentDir': return r.pick(['src/a.rs', 'a', '', '/x', 'a/b/c/', 'é/ñ']);
    case 'rustBraceDepth': {
      const t = randomRustText(r, 4 + r.int(30));
      return [t, r.int(t.length + 3)];
    }
    case 'rustHasInlineModules': {
      const blocks = [];
      for (let i = 0; i < 1 + r.int(5); i++) blocks.push(['m' + r.int(3), i * 10, i * 10 + 9, blocks.length && r.chance(0.6) ? r.int(blocks.length) : null]);
      const names = [];
      for (let i = 0; i < r.int(3); i++) names.push('m' + r.int(3));
      return [blocks, names];
    }
    case 'rustAttributesBefore': {
      // A run of attributes (some well formed, some not) written before an item.
      let t = '';
      for (let i = 0; i < r.int(5); i++) {
        t += r.pick(['#[cfg(test)]', '#[path = "p.rs"]', '#[derive(A, B)]', '#[a[0]]', '#[x]', '#![no]', '# [b]', 'x[0]', ']', '[', '#', '// c\n', '/* d */']) + r.pick([' ', '\n', '', '\r\n', '  ']);
      }
      const item = r.pick(['fn f', 'mod m;', 'struct S', 'pub enum E', 'x', '']);
      t += item + randomRustText(r, r.int(3));
      return [t, r.chance(0.8) ? t.indexOf(item || '\u0000') : r.int(t.length + 1)];
    }
    case 'rustWalkKey':
    case 'rustCfgChoice': {
      const mk = () => [r.pick(FILES), r.pick(['', 'src', 'src/net']), r.chance(0.3) ? r.int(100) : null, r.chance(0.5), r.chance(0.3) ? r.pick(['src/lib.rs', 'é']) : null, null];
      if (arg === 'rustWalkKey') return mk();
      const n = r.int(4);
      return Array.from({ length: n }, mk);
    }
    case 'rustWrittenBare': {
      const line = r.pick(['use x::Result;', 'let v = a.Result();', 'fn f() -> Result<T>', 'x.Result', '  Result  ', '$Result Result', '.Result', '']) + randomRustText(r, 2);
      return [line, r.pick(['Result', 'x', 'é', 'Result$', '']), r.int(line.length + 2)];
    }
    case 'isRustAssocBinding': if (r.chance(0.5)) return randomAssocInput(r);
    {
      // A line of the shapes the reference reads, with a name of its own written at a column.
      const id = () => r.pick(['Item', 'M', 'D', 'X', 'a', 'A', 'C', 'Q', 'E', 'Output']);
      const line = r.pick([
        () => `${id()}<${id()} = ${id()}>`, () => `f(${id()} = 1)`, () => `${id()}<${id()}: ${id()}, ${id()} = ${id()}<${id()}>>`,
        () => `<${id()} as ${id()}>::${id()} = 2`, () => `{ ${id()} = 3 }`, () => `g<${id()} => ${id()}>`, () => `if ${id()} == ${id()}`,
        () => `h(<${id()}>, ${id()} :${id()})`, () => `Writable<${id()}: 'static>`, () => `a<b<${id()}> ${id()} = 1>`,
      ])() + randomRustText(r, 1);
      const names = [...line.matchAll(/[A-Za-z_]\w*/g)];
      const pick = names.length && r.chance(0.8) ? r.pick(names) : null;
      const name = pick ? pick[0] : id();
      return [line, pick ? pick.index : r.int(line.length + 1), name];
    }
    case 'rustQualifiedSelf': if (r.chance(0.5)) return randomQualifiedText(r, 1 + r.int(10));
    {
      const id = () => r.pick(['T', 'Foo', 'a::b::Tr', '&mut Foo', 'Box<X>', 'dyn Y', '&\'a Z', 'Vec<u8>', '-A', '']);
      const shape = r.pick([
        () => `<${id()} as ${id()}>::`, () => `<${id()}>::`, () => `Vec::<${id()}>::`, () => `<${id()} as ${id()}<${id()}>> ::`,
        () => `<${id()} as ${id()}>  ::  `, () => `x<${id()}>::`, () => `<${id()} as ${id()}`, () => `<${id()} as ${id()}> `,
      ]);
      return shape() + randomRustText(r, 1);
    }
    case 'parseRustImplHeader': if (r.chance(0.5)) return randomImplHeader(r);
      return r.pick([
      'impl<\'a, T> From<&\'a Handle> for NonNull<Entry> where T: X {', 'impl Foo for Bar {', 'impl Bar {', 'pub(crate) unsafe impl<T: Into<U>, const N: usize> !Tr<T> for Arc<Vec<T>> {',
      'impl<P: DerefMut> Pin<P> for dyn Visitor {', 'impl A<B> for C<D> where E: F', 'impl ', 'impl X for', 'impl<> Y for Z<W>',
    ]) + randomRustText(r, r.int(3));
    case 'declaresRustVariant':
    case 'rustEnumVariants':
    case 'rustImplLineAt':
      return generatedContext(arg, r);
    default: throw new Error(`no generator for ${arg}`);
  }
}

function generatedContext(arg, r) {
  const file = r.pick(['src/a.rs', 'src/b.rs']);
  const enumName = r.pick(['E', 'Mode', 'Match']);
  const nodes = [
    { id: 'e1', kind: 'enum', name: enumName, qualifiedName: `m::${enumName}`, filePath: file, language: 'rust', startLine: 1, endLine: 6 },
    { id: 'v1', kind: 'enum_member', name: 'A', qualifiedName: `m::${enumName}::A`, filePath: file, language: 'rust', startLine: 2, endLine: 2 },
    { id: 'v2', kind: 'enum_member', name: r.pick(['B', 'A']), qualifiedName: `m::${enumName}::B`, filePath: file, language: 'rust', startLine: r.int(8), endLine: 4 },
    { id: 's1', kind: 'struct', name: 'S', qualifiedName: 'm::S', filePath: file, language: 'rust', startLine: 9, endLine: 12 },
  ];
  // A context holds its files as text, so a lone surrogate (which a context's JSON cannot carry) is left out.
  const text = (randomRustText(r, 4 + r.int(20)) + r.pick(['\nimpl X {}\n', '\n  pub unsafe trait T {\n', '\ntrait Q {}\n', '\r\nimpl<T> Tr for E {\r\n', ''])).replace(/[\ud800-\udfff]/g, '');
  const files = { [file]: text };
  const ctx = JSON.stringify({ nodes, files });
  if (arg === 'rustImplLineAt') return [ctx, file, r.int(text.split(/\r?\n/).length + 2)];
  if (arg === 'declaresRustVariant') return [ctx, r.pick(['e1', 's1']), r.pick(['A', 'B', 'S'])];
  return [ctx, 'e1', r.pick(['A', 'B', 'C'])];
}

/** Each step's name in the kernel's `json:` list form for a generated batch. */
export function stepInputsFor(arg, seed, count) {
  return generatedInputs(arg, seed, count);
}

export { cutDeclarations as _cutDeclarations };
