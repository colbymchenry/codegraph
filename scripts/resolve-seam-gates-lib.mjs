// The seam gates' readers of a text (RES-9), each held to the reference's own
// function: shared by scripts/resolve-seam-gates-proof.mjs and
// __tests__/kernel-resolve-seam-gates.test.ts.
//
// The reference is the compiled module the TypeScript file stands for
// (`referenceModule`): `dist/resolution/<module>.js`, or, where
// `src/resolution/<module>.ts` re-exports a compiled copy
// (`createRequire(__filename)(<path>)`), that copy. It is evaluated afresh with
// one line appended that hands out its inner functions, so a reader the module
// does not export is called as it is written. The port's side is
// `debugResolveStep('json:<step>', …)` (codegraph-kernel/src/resolve/*.rs).
import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..');
const require = createRequire(import.meta.url);

const INNER = {
  'type-parameters': ['declaredTypeParameters', 'declaredValueParameters', 'nameIndex', 'collect', 'matchingBracket', 'splitTopLevel', 'scalaMemberInScope', 'isMemberOfDefault', 'enclosingDeclarations'],
  'override-parameters': ['compareTypes', 'fitsWithTypeParameters', 'looseType', 'parameterTypes', 'parameterList', 'csharpParameterList', 'blankCsharpTrivia', 'parameterType', 'csharpParameterType', 'normalizeType', 'stripAnnotations', 'splitParameters', 'topLevelIndex', 'parenGroups', 'closingBracket', 'closingQuote', 'RECEIVER'],
  'python-overloads': ['implementationOf', 'overloadSpellings', 'isOverloadStub'],
  'swift-type-visibility': ['blankSwiftCommentsAndStrings', 'declaredSupertypes', 'writtenName', 'writtenPath', 'fitsPath', 'extendedPath', 'isReducerEnum', 'ownerPath', 'declarationFor', 'bareScopeDepth', 'INHERITANCE_CLAUSE', 'DECLARATION_KEYWORD', 'GENERIC_ARGS', 'QUALIFIER_BEFORE'],
};

/** Where the reference of `name` is: the compiled copy `src/resolution/<name>.ts` stands for. */
export function referencePath(name, root = ROOT) {
  const src = join(root, 'src', 'resolution', `${name}.ts`);
  let text = '';
  try {
    text = readFileSync(src, 'utf8');
  } catch {
    // No source: the built module.
  }
  const m = /createRequire\(__filename\)\((['"`])(.+?)\1\)/.exec(text);
  return m ? resolve(dirname(src), m[2]) : join(root, 'dist', 'resolution', `${name}.js`);
}

const loaded = new Map();
/** The reference module `name`, its exports and `__inner` (a fresh instance, once per process). */
export function referenceModule(name, root = ROOT) {
  const file = referencePath(name, root);
  const key = `${name}\0${file}`;
  if (loaded.has(key)) return loaded.get(key);
  const code = `${readFileSync(file, 'utf8')}\nmodule.exports.__inner = { ${INNER[name].join(', ')} };\n`;
  const mod = new Module(file);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(dirname(file));
  mod._compile(code, file);
  loaded.set(key, mod.exports);
  return mod.exports;
}

/** The kernel the built dist/ loads (the same binary the suite's route uses). */
export function kernel(root = ROOT) {
  const { getKernel } = require(join(root, 'dist', 'extraction', 'kernel', 'loader.js'));
  const k = getKernel();
  if (!k?.debugResolveStep) throw new Error('no kernel with debugResolveStep');
  return k;
}

const lit = (x) => JSON.stringify(x);
const norm = (text) => JSON.stringify(JSON.parse(text));

/** A context of one file's lines (the reference reads `getFileLines` first). */
function linesContext(lines, extra = {}) {
  return { getFileLines: () => lines, readFile: () => null, getNodesInFile: () => [], getNodesByName: () => [], getNodesByQualifiedName: () => [], ...extra };
}

/**
 * Each reader: `ref(input)` the reference's answer as JSON text, `step` the
 * port's debug step (its answer for the same input, as JSON). `applies(input)`
 * when only some inputs are the reader's (else every input).
 */
export function readers(root = ROOT) {
  const tp = () => referenceModule('type-parameters', root).__inner;
  const ov = () => referenceModule('override-parameters', root).__inner;
  const py = () => referenceModule('python-overloads', root).__inner;
  const sw = () => referenceModule('swift-type-visibility', root);
  const node = ([lines, startLine, endLine, name, language, kind, startColumn = 0]) => ({
    id: 'n', kind, name, qualifiedName: name, filePath: 'f', language, startLine, endLine, startColumn, endColumn: 0,
  });
  return {
    tpDeclared: {
      step: 'tpDeclared',
      ref: (a) => lit([...tp().declaredTypeParameters(node(a), linesContext(a[0])).entries()].map(([k, v]) => [k, v ?? null])),
    },
    tpValues: {
      step: 'tpValues',
      ref: (a) => lit([...tp().declaredValueParameters(node(a), linesContext(a[0]))]),
    },
    tpNameIndex: { step: 'tpNameIndex', ref: ([head, name]) => lit(tp().nameIndex(head, name)) },
    tpScalaImports: {
      step: 'tpScalaImports',
      applies: ([, owner, target]) => /^[A-Za-z_]\w*$/.test(owner) && /^[A-Za-z_]\w*$/.test(target),
      // scalaMemberInScope with every test before the import one passing: the answer is the import test's.
      ref: ([text, owner, target]) => {
        const full = `${text}\nZqz`;
        const lines = full.split(/\r?\n/);
        const t = { id: 't', kind: 'class', name: target, qualifiedName: `${owner}::${target}`, filePath: 'g', language: 'scala', startLine: 2, endLine: 2 };
        const o = { id: 'o', kind: 'class', name: owner, qualifiedName: owner, filePath: 'g', language: 'scala', startLine: 1, endLine: 3 };
        const ctx = {
          getFileLines: (f) => (f === 'f' ? lines : null),
          readFile: (f) => (f === 'f' ? full : null),
          getNodeById: (id) => (id === 't' ? t : null),
          getNodesByQualifiedName: (q) => (q === owner ? [o] : []),
          getNodesInFile: () => [],
          getSupertypes: () => [],
        };
        const ref = { referenceName: 'Zqz', referenceKind: 'references', filePath: 'f', line: lines.length, column: 0, language: 'scala', fromNodeId: '' };
        return lit(tp().scalaMemberInScope({ targetNodeId: 't' }, ref, ctx));
      },
    },
    tpDefaultType: {
      step: 'tpDefaultType',
      // isMemberOfDefault answers true for a target whose qualified name's
      // second-to-last segment is the default's type: asked of every word run
      // of the default, the one it is true for is the type (or none).
      ref: (f) => {
        const cands = new Set();
        for (const m of f.matchAll(/[A-Za-z_]\w*/g)) {
          for (let k = 0; k < m[0].length; k++) if (/[A-Za-z_]/.test(m[0][k])) cands.add(m[0].slice(k));
        }
        const yes = [...cands].filter((c) => tp().isMemberOfDefault({ targetNodeId: 'x' }, f, { getNodeById: () => ({ qualifiedName: `Q::${c}::m` }) }));
        if (yes.length > 1) throw new Error(`two types for one default: ${yes}`);
        return lit(yes[0] ?? null);
      },
    },
    ovSignatureTypes: {
      step: 'ovSignatureTypes',
      // A stored signature is a string the kernel holds (a node with a lone surrogate is unreadable, and its call defers).
      applies: ([signature]) => signature.isWellFormed(),
      ref: ([signature, language]) => lit(ov().parameterTypes({ id: 'm', language, signature, filePath: 'f', name: 'm', startLine: 1, endLine: 1, startColumn: 0 }, linesContext([]))),
    },
    ovCsharpTypes: {
      step: 'ovCsharpTypes',
      ref: ([lines, startLine, endLine, startColumn, name]) =>
        lit(ov().parameterTypes({ id: 'm', language: 'csharp', name, filePath: 'f', startLine, endLine, startColumn }, linesContext(lines))),
    },
    ovNormalize: { step: 'ovNormalize', ref: ([t, l]) => lit(ov().normalizeType(t, l)) },
    ovLoose: { step: 'ovLoose', ref: ([t, l]) => lit(ov().looseType(t, l)) },
    ovFits: { step: 'ovFits', ref: ([p, names, t]) => lit(ov().fitsWithTypeParameters(p, new Set(names), t)) },
    ovCompare: { step: 'ovCompare', ref: ([a, names, b, l]) => lit(ov().compareTypes(a, () => new Set(names), b, l)) },
    ovBlankCsharp: { step: 'ovBlankCsharp', ref: (t) => lit(ov().blankCsharpTrivia(t)) },
    ovStripAnnotations: { step: 'ovStripAnnotations', ref: (t) => lit(ov().stripAnnotations(t)) },
    ovSplit: { step: 'ovSplit', ref: (t) => lit(ov().splitParameters(t)) },
    ovParamType: {
      step: 'ovParamType',
      ref: ([p, l]) => {
        const v = ov().parameterType(p, l);
        return lit(v === ov().RECEIVER ? { receiver: true } : v);
      },
    },
    ovParenGroups: { step: 'ovParenGroups', ref: (t) => lit(ov().parenGroups(t)) },
    ovTopLevel: { step: 'ovTopLevel', ref: ([t, u]) => lit(ov().topLevelIndex(t, (i, s) => s[i] === u)) },
    pyStub: {
      step: 'pyStub',
      ref: ([lines, startLine, bare, modules]) => lit(py().isOverloadStub({ startLine }, lines, { bare: new Set(bare), modules: new Set(modules) })),
    },
    swBlank: { step: 'swBlank', ref: (t) => lit(sw().__inner.blankSwiftCommentsAndStrings(t)) },
    swKeyword: {
      step: 'swKeyword',
      ref: (t) => {
        const re = sw().__inner.DECLARATION_KEYWORD;
        const m = re.exec(t);
        return lit(m ? [m.index, m[1]] : null);
      },
    },
    swClause: {
      step: 'swClause',
      ref: (h) => {
        const m = sw().__inner.INHERITANCE_CLAUSE.exec(h);
        return lit(m === null ? null : m[1] === undefined ? [] : [m[1]]);
      },
    },
    swGenericArgs: { step: 'swGenericArgs', ref: (t) => lit(t.replace(sw().__inner.GENERIC_ARGS, '')) },
    swDeclaresExtension: { step: 'swDeclaresExtension', ref: ([lines, s, c, e]) => lit(sw().declaresExtension(lines, { startLine: s, startColumn: c, endLine: e })) },
    swSupertypes: {
      step: 'swSupertypes',
      ref: ([lines, s, c, e]) =>
        lit(sw().__inner.declaredSupertypes({ id: 'n', filePath: 'f', startLine: s, startColumn: c, endLine: e, language: 'swift', kind: 'struct' }, linesContext(lines))),
    },
    swWritten: {
      step: 'swWritten',
      ref: ([line, name, column]) => lit(sw().__inner.writtenName({ referenceName: name, filePath: 'f', line: 1, column }, linesContext([line]))),
    },
    swExtendedPath: {
      step: 'swExtendedPath',
      // extendedPath reads a head only when the node is an extension.
      applies: ([lines, s, c]) => sw().declaresExtension(lines, { startLine: s, startColumn: c, endLine: s + 4 }),
      ref: ([lines, s, c]) =>
        lit(sw().__inner.extendedPath({ id: 'n', kind: 'class', language: 'swift', filePath: 'f', startLine: s, startColumn: c, endLine: s + 4 }, linesContext(lines))),
    },
    swPathCall: { step: 'swPathCall', ref: (t) => lit(sw().SWIFT_TYPE_PATH_CALL.test(t)) },
    swReducer: {
      step: 'swReducer',
      ref: ([lines, s]) => {
        const owner = { id: 'o', kind: 'enum', name: 'E', qualifiedName: 'E', filePath: 'f', language: 'swift', startLine: s, endLine: s + 1_000_000 };
        const member = { id: 'm', kind: 'enum_member', name: 'c', qualifiedName: 'E::c', filePath: 'f', language: 'swift', startLine: s + 1, endLine: s + 1 };
        return lit(sw().__inner.isReducerEnum(member, linesContext(lines, { getNodesInFile: () => [owner, member] })));
      },
    },
  };
}

/**
 * Hold every reader named in `inputs` (`{ reader: [input, …] }`) to the
 * reference: the inputs a reader applies to, in batches through
 * `json:<step>`. Returns `{ reader: { compared, differences: [{ input, ref, port }] } }`.
 * An input the reference throws on is counted apart (`threw`), never compared.
 */
export function compareReaders(inputs, { root = ROOT, limit = 20, batch = 2000 } = {}) {
  const k = kernel(root);
  const all = readers(root);
  const out = {};
  for (const [name, list] of Object.entries(inputs)) {
    const r = all[name];
    const res = (out[name] = { compared: 0, threw: 0, skipped: 0, differences: [] });
    for (let i = 0; i < list.length; i += batch) {
      const chunk = list.slice(i, i + batch).filter((x) => {
        if (r.applies && !r.applies(x)) {
          res.skipped++;
          return false;
        }
        return true;
      });
      if (chunk.length === 0) continue;
      const want = chunk.map((x) => {
        try {
          return r.ref(x);
        } catch (e) {
          return { threw: String(e) };
        }
      });
      const got = JSON.parse(k.debugResolveStep(`json:${r.step}`, JSON.stringify(chunk), ''));
      for (let j = 0; j < chunk.length; j++) {
        if (typeof want[j] === 'object') {
          res.threw++;
          continue;
        }
        res.compared++;
        const g = got[j];
        const p = g && typeof g === 'object' && 'error' in g && Object.keys(g).length === 1 ? null : JSON.stringify(g);
        if (p === null || norm(want[j]) !== p) {
          if (res.differences.length < limit) res.differences.push({ input: chunk[j], ref: want[j], port: p ?? JSON.stringify(g) });
          else res.differences.length++;
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Inputs: every text of a vocabulary up to N tokens, random texts, real files
// ---------------------------------------------------------------------------

/** Every sequence of up to `n` tokens of `vocab` (each gap nothing). */
export function* sequences(vocab, n) {
  yield '';
  let level = [''];
  for (let k = 1; k <= n; k++) {
    const next = [];
    for (const s of level) for (const t of vocab) {
      const x = s + t;
      next.push(x);
      yield x;
    }
    level = next;
  }
}

/** A small seeded random generator (mulberry32). */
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

/** Odd units a reader might mistake. */
export const ODD = [' ', ' ', '\0', '\ud800', '\udc00', '\u{1F600}', '\r', '\r\n', '﻿', '　', ' ', 'é'];

/** The vocabularies of each family of readers. */
export const VOCAB = {
  typeHead: ['class', 'Foo', '<', '>', '[', ']', '(', ')', ',', ' ', '\n', 'T', 'A', '=', '->', '=>', ';', '{', '@sp(Int)', '@a.b', 'in', 'out', '+', '-', "'", 'typename', 'struct', 'reified', 'Foo<', 'x', ':', 'val', 'implicit'],
  goHead: ['func', ' ', '(', ')', 'p', '*', 'Pool', '[', ']', 'T', ',', 'K', '\t', '\n', 'Get', 'V', 'any'],
  cppAbove: ['template', ' ', '<', '>', 'typename', 'class', 'T', '=', 'Tc', 'P', ',', '\n', 'int', 'N', '0', '::', 'x', 'std', '(', ')', '->', 'struct'],
  scalaImport: ['import', ' ', 'a', '.', 'O', 'T', '_', '*', 'given', '{', '}', ',', '\n', 'x', 'OT', 'given_', '9', '$'],
  defaultType: ['Tc', ' ', '<', '>', 'x', '9', '_', 'a', '::', '(', ')', '\n', 'T', ','],
  types: ['List', '<', '>', 'String', 'T', '?', '[', ']', ' ', '.', 'java', '::', 'Map', ',', '...', 'String', 'Int32', 'a$b', '$', 'A', 'B', '\n', 'out', '@'],
  params: ['(', ')', ',', ' ', 'final', 'String', 'x', 'this', '@A', '@N("a,b")', '"', "'", '\\', '<', '>', ':', '=', '=>', '->', 'vararg', '[', ']', '{', '}', 'List', 'int', 'T', '...', 'out', 'ref', 'params', '@x', '?', '\n'],
  csharp: ['//', '/*', '*/', '"', '@"', '$@"', "'", '\\', '\n', ' ', 'x', 'Put', '(', ')', '[', ']', '<', '>', 'T', ',', 'int', '@', 'string', '=', 'out'],
  decorator: ['@', 'overload', 'typing', '.', ' ', 't', '(', ')', '#', 'x', 'def', '\n', 'a', 'typing_extensions', 'ov'],
  swift: ['//', '/*', '*/', '"', '"""', '#', '\\', '\n', '\r', ' ', 'struct', 'extension', 'class', 'Foo', ':', 'View', ',', '<', '>', '{', '}', 'where', '.', 'A', 'enum', 'actor', 'protocol', 'x', 'B'],
  qualifier: ['A', '.', ' ', '<', '>', 'B', 'Id', 'x', '&', '\t', '9', '_', 'C', ','],
};
