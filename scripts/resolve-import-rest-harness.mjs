// The rest of import-resolver.ts the resolver calls, function against
// function, without a database: a project's graph and texts as data (the
// kernel's `DataContext`, and the same model as a plain object for the
// TypeScript reference, `referenceContext` of resolve-via-import-harness.mjs),
// both engines asked the same calls in the same order on one context each (so
// the memos are exercised as the reference keeps them), and per call the
// answer, the effects (`noteModuleConfigFile`) and the trace of every member
// and host helper asked compared.
//
//   node scripts/resolve-import-rest-harness.mjs [--per-function N] [--seed S] [--crlf] [--flavour F] <project> [project…]
//
// The calls: those the resolver made during an index of the project (route
// off, recorded per function), and calls generated from the project's own
// data (see `generate`): every function's shapes, each of its branches'
// inputs, and for Python's sync scopes file sets drawn from the project's files
// (single files, packages' `__init__.py`, scripts, tool configurations, random
// subsets, names written with `\`, files that are not Python). The name
// matcher's functions the port calls back (`tsGlobalScope`,
// `isRustNameFromStd`, `jsReceiverTypeFile`, `inferLocalReceiverType`) are
// answered for the kernel from what the reference's own calls answered.
// `--flavour` and `--crlf` as in resolve-via-import-harness.mjs.
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asFlavour, withProcess, NATIVE, OTHER } from './resolve-import-path-harness.mjs';
import { distUnder, modelOf, referenceContext, rng } from './resolve-via-import-harness.mjs';

const require = createRequire(import.meta.url);
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);

/** The functions of the package by kind: the matchers (a reference), the JSON form with a reference, without one. */
export const MATCHERS = ['resolveJvmImport', 'resolvePhpImportedStaticCall', 'resolvePhpQualifiedClassRef', 'resolveTsQualifiedTypeRef'];
export const WITH_REF = ['reachesAmbientModule', 'isBoundToOutOfRepoImport', 'importBindingTail'];
export const NO_REF = ['moduleDefaultExport', 'pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters'];
const HELPERS = ['tsGlobalScope', 'isRustNameFromStd', 'jsReceiverTypeFile', 'inferLocalReceiverType'];

const fit = (v) => {
  const t = JSON.stringify(v);
  return t !== undefined && t.isWellFormed() && !/\\ud[89a-f]/i.test(t);
};

/** Index a copy of `root` (route off), recording what the resolver asked of each function of the package. */
async function indexAndRecord(root, perFunction, seed) {
  const env = { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const ir = require('../dist/resolution/import-resolver.js');
  const { CodeGraph } = require('../dist/index.js');
  const work = mkdtempSync(path.join(tmpdir(), 'cg-import-rest-'));
  const copy = path.join(work, path.basename(root));
  cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
  const rand = rng(seed);
  const calls = [];
  const seen = new Set();
  const per = {};
  const record = (fn, ref, args) => {
    const key = JSON.stringify([fn, ref, args]);
    if (seen.has(key) || !fit([ref, args])) return;
    seen.add(key);
    per[fn] = (per[fn] ?? 0) + 1;
    if (per[fn] <= perFunction || rand() < 0.02) calls.push({ fn, ref: ref ? { ...ref } : null, args });
  };
  const originals = {};
  const wrap = (name, f) => {
    originals[name] = ir[name];
    ir[name] = f(ir[name]);
  };
  for (const m of MATCHERS) wrap(m, (f) => (ref, context) => (record(m, ref, []), f(ref, context)));
  wrap('reachesAmbientModule', (f) => (ref, s, d, context) => (record('reachesAmbientModule', ref, [s, d]), f(ref, s, d, context)));
  wrap('isBoundToOutOfRepoImport', (f) => (ref, context, target) => (record('isBoundToOutOfRepoImport', ref, [target ? { filePath: target.filePath } : null]), f(ref, context, target)));
  wrap('importBindingTail', (f) => (ref, context, read) => (record('importBindingTail', ref, []), f(ref, context, read)));
  wrap('moduleDefaultExport', (f) => (file, language, context) => (record('moduleDefaultExport', null, [file, language]), f(file, language, context)));
  let cg;
  try {
    cg = await CodeGraph.init(copy, { index: true });
  } finally {
    for (const [k, f] of Object.entries(originals)) ir[k] = f;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return { cg, copy, work, calls };
}

/** Calls generated from the model, every function's shapes. */
export function generate(model, recorded, seed) {
  const rand = rng(seed + 11);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const out = [];
  const add = (fn, ref, args = []) => {
    if (fit([ref, args])) out.push({ fn, ref, args });
  };
  const languageOf = new Map();
  for (const n of model.nodes) if (n.kind === 'file') languageOf.set(n.filePath, n.language);
  const lines = (f) => (model.files[f] ?? '').split(/\r?\n/);
  const refAt = (f, name, kind, line = 1, column = 0) => ({ fromNodeId: `file:${f}`, referenceName: name, referenceKind: kind, line, column, filePath: f, language: languageOf.get(f) ?? 'unknown' });
  const files = model.allFiles.slice();
  // The matchers: each recorded reference as it was asked, and shifted.
  for (const c of recorded.filter((c) => MATCHERS.includes(c.fn) || WITH_REF.includes(c.fn))) {
    add(c.fn, c.ref, c.args);
    if (rand() < 0.2) add(c.fn, { ...c.ref, column: c.ref.column + 1 }, c.args);
    if (rand() < 0.1) add(c.fn, { ...c.ref, line: c.ref.line + 1 }, c.args);
  }
  // JVM: each package-qualified declaration imported by its FQN, its `Kt` facade, `.*`, a wrong package.
  for (const n of model.nodes.filter((x) => (x.language === 'java' || x.language === 'kotlin') && x.qualifiedName.includes('::')).slice(0, 300)) {
    const parts = n.qualifiedName.split('::');
    const fqn = `${parts.slice(0, -1).join('.')}.${parts[parts.length - 1]}`;
    const from = pick(files.filter((f) => /\.(java|kt)$/.test(f))) ?? n.filePath;
    for (const lang of ['java', 'kotlin']) {
      add('resolveJvmImport', { ...refAt(from, fqn, 'imports'), language: lang });
      add('resolveJvmImport', { ...refAt(from, `${parts.slice(0, -1).join('.')}.*`, 'imports'), language: lang });
    }
    const kt = n.filePath.match(/([^/]+)\.kt$/);
    if (kt && n.kind === 'file') add('resolveJvmImport', { ...refAt(from, `${parts.slice(0, -1).join('.')}.${kt[1]}Kt`, 'imports'), language: 'java' });
    add('resolveJvmImport', { ...refAt(from, `nope.${parts[parts.length - 1]}`, 'imports'), language: 'java' });
  }
  for (const f of files.filter((x) => x.endsWith('.kt')).slice(0, 60)) {
    const pkg = model.nodes.find((x) => x.filePath === f && x.kind === 'namespace');
    if (pkg) add('resolveJvmImport', { ...refAt(pick(files.filter((x) => x.endsWith('.java'))) ?? f, `${pkg.qualifiedName}.${path.posix.basename(f, '.kt')}Kt`, 'imports'), language: 'java' });
  }
  // PHP: each `use` binding: `Alias.method` for the class's own methods, another case, a missing one; namespaced names.
  for (const f of files.filter((x) => x.endsWith('.php')).slice(0, 300)) {
    const maps = model.importMappings[f] ?? [];
    const ls = lines(f);
    for (const m of maps.slice(0, 8)) {
      const fqn = m.source.replace(/^\\/, '');
      const cut = fqn.lastIndexOf('\\');
      const qn = cut < 0 ? fqn : `${fqn.slice(0, cut)}::${fqn.slice(cut + 1)}`;
      const methods = model.nodes.filter((n) => n.kind === 'method' && n.qualifiedName.startsWith(`${qn}::`)).map((n) => n.name);
      const line = 1 + Math.floor(rand() * Math.max(1, ls.length));
      for (const meth of [...methods.slice(0, 3), 'missingMethod', methods[0]?.toUpperCase()].filter(Boolean)) {
        add('resolvePhpImportedStaticCall', refAt(f, `${m.localName}.${meth}`, 'calls', line, Math.floor(rand() * 20)));
        add('resolvePhpQualifiedClassRef', refAt(f, `${m.localName}\\${pick(['Sub', 'X'])}.${meth}`, 'calls', line, 0));
      }
      for (const kind of ['instantiates', 'extends', 'implements', 'references', 'calls']) {
        add('resolvePhpQualifiedClassRef', refAt(f, `${m.localName}\\Inner`, kind, line, 0));
        add('resolvePhpQualifiedClassRef', refAt(f, `${m.localName.toUpperCase()}\\Inner`, kind, line, 0));
        add('resolvePhpQualifiedClassRef', refAt(f, `\\${fqn}`, kind, line, 0));
        add('resolvePhpQualifiedClassRef', refAt(f, `\\${fqn}::make`, kind, line, 0));
      }
    }
    // A `$` at the column: a variable, never the class.
    for (const [i, l] of ls.entries()) {
      const at = l.indexOf('$');
      if (at >= 0 && maps.length) add('resolvePhpImportedStaticCall', refAt(f, `${maps[0].localName}.run`, 'calls', i + 1, at));
      if (i > 40) break;
    }
    for (const n of model.nodes.filter((x) => x.filePath === f && (x.kind === 'class' || x.kind === 'interface')).slice(0, 4)) {
      add('resolvePhpQualifiedClassRef', refAt(f, `Sub\\${n.name}`, pick(['instantiates', 'references']), n.startLine + 1, 0));
      add('resolvePhpQualifiedClassRef', refAt(f, `(new Sub\\${n.name}())->run`, 'calls', n.startLine + 1, 0));
    }
  }
  // TS qualified type names: every `A.B` and `A.B.C` written in a TS/JS file, at the last name's column.
  for (const f of files.filter((x) => /\.[cm]?[jt]sx?$/i.test(x)).slice(0, 300)) {
    const ls = lines(f);
    let taken = 0;
    for (const [i, l] of ls.entries()) {
      for (const m of l.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
        const col = m.index + m[0].length - m[2].length;
        add('resolveTsQualifiedTypeRef', refAt(f, m[2], 'references', i + 1, col));
        // The name not at the column given: before it, after it, and at the line's start.
        if (rand() < 0.3) for (const c of [col - 1, col + 1, 0]) add('resolveTsQualifiedTypeRef', refAt(f, m[2], 'references', i + 1, c));
        add('isBoundToOutOfRepoImport', refAt(f, m[1], pick(['extends', 'implements', 'references'])), [null]);
        add('importBindingTail', refAt(f, `${m[1]}.${m[2]}`, pick(['calls', 'references'])));
        if (++taken > 30) break;
      }
      if (taken > 30) break;
    }
  }
  // Each file's import mappings: the bindings' names in every function that asks a binding.
  for (const [f, maps] of Object.entries(model.importMappings).slice(0, 400)) {
    for (const m of maps.slice(0, 10)) {
      const kind = pick(['calls', 'references', 'imports', 'instantiates', 'extends']);
      add('importBindingTail', refAt(f, m.localName, kind));
      add('importBindingTail', refAt(f, `${m.localName}.get`, 'calls'));
      add('isBoundToOutOfRepoImport', refAt(f, m.localName, kind), [null]);
      const target = model.nodes.find((n) => n.name === m.exportedName && n.kind !== 'file');
      if (target) add('isBoundToOutOfRepoImport', refAt(f, m.localName, kind), [{ filePath: target.filePath }]);
      add('isBoundToOutOfRepoImport', refAt(f, m.localName, kind), [{ filePath: f }]);
    }
  }
  // Ambient modules: every `declare module 'x'` of a declaration file against importers' references.
  const declared = [];
  for (const [f, t] of Object.entries(model.files)) {
    if (!/\.d\.[cm]?ts$/i.test(f)) continue;
    for (const m of t.matchAll(/declare\s+module\s+['"]([^'"]+)['"]/g)) declared.push([m[1], f]);
  }
  // Inside every file's own `declare module` block of a specifier (any TS file), at each name's column.
  for (const [f, t] of Object.entries(model.files)) {
    if (!/\.[cm]?[jt]sx?$/i.test(f)) continue;
    const ls = t.split(/\r?\n/);
    for (const m of t.matchAll(/declare\s+module\s+['"]([^'"]+)['"]/g)) {
      const at = t.slice(0, m.index).split('\n').length;
      for (const [spec2, decl2] of declared.filter(([sp]) => sp === m[1]).slice(0, 4)) {
        for (let i = at - 1; i < Math.min(ls.length, at + 6); i++) {
          for (const w of ls[i].matchAll(/[A-Za-z_$][\w$]*/g)) add('reachesAmbientModule', refAt(f, w[0], pick(['references', 'calls']), i + 1, w.index), [spec2, decl2]);
        }
      }
    }
  }
  for (const [spec, decl] of declared.slice(0, 40)) {
    for (const f of files.filter((x) => /\.[cm]?[jt]sx?$/i.test(x)).slice(0, 40)) {
      const maps = model.importMappings[f] ?? [];
      const names = [...maps.map((m) => m.localName), 'Bare', `${maps[0]?.localName ?? 'x'}.Member`];
      for (const name of names.slice(0, 4)) add('reachesAmbientModule', refAt(f, name, pick(['references', 'calls', 'instantiates', 'type_of'])), [spec, decl]);
    }
  }
  // Default exports: every JS-family file, under its language and another.
  for (const f of files.filter((x) => /\.(?:[cm]?[jt]sx?)$/.test(x)).slice(0, 400)) {
    add('moduleDefaultExport', null, [f, languageOf.get(f) ?? 'typescript']);
    if (rand() < 0.2) add('moduleDefaultExport', null, [f, 'python']);
  }
  // Python's sync scopes on file sets.
  const py = files.filter((x) => x.endsWith('.py'));
  const inits = py.filter((x) => /(?:^|\/)__init__\.py$/.test(x));
  const sets = [[], ...py.slice(0, 40).map((x) => [x]), ...inits.slice(0, 40).map((x) => [x]), inits.slice(0, 20), py.slice(0, 50)];
  for (let i = 0; i < 20 && py.length; i++) sets.push(py.filter(() => rand() < 0.1));
  sets.push(['pyproject.toml', 'setup.cfg', 'pytest.ini', 'a.txt'], py.slice(0, 5).map((x) => x.replace(/\//g, '\\')), ['__init__.py', 'new/pkg/__init__.py', 'new/mod.py']);
  if (py.length || rand() < 1) add('pythonRootFingerprint', null, []);
  for (const s of sets) {
    add('pythonReopenScope', null, [s]);
    add('pythonScriptModuleScope', null, [s]);
    add('pythonPackageImporters', null, [s.filter((x) => /__init__\.py$/.test(x))]);
  }
  return out;
}

/** The reference's answer, written as the data entry writes the kernel's. */
function answerOf(fn, v) {
  if (MATCHERS.includes(fn)) {
    if (v === undefined) return { undefined: true };
    if (v === null) return null;
    return { targetNodeId: v.targetNodeId, confidence: v.confidence, resolvedBy: v.resolvedBy };
  }
  if (v === undefined) return { undefined: true };
  if (fn === 'moduleDefaultExport') return { node: v.id };
  if (fn === 'pythonPackageImporters') return JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Map ? { $map: [...x] } : x)));
  return v;
}

function runReference(ir, fn, ref, args, ctx) {
  switch (fn) {
    case 'reachesAmbientModule':
      return ir.reachesAmbientModuleReference(ref, args[0], args[1], ctx);
    case 'isBoundToOutOfRepoImport':
      return ir.isBoundToOutOfRepoImportReference(ref, ctx, args[0]);
    case 'importBindingTail':
      return ir.importBindingTailReference(ref, ctx, ctx);
    case 'moduleDefaultExport':
      return ir.moduleDefaultExportReference(args[0], args[1], ctx);
    case 'pythonRootFingerprint':
      return ir.pythonRootFingerprintReference(ctx);
    case 'pythonReopenScope':
      return ir.pythonReopenScopeReference(ctx, args[0]);
    case 'pythonScriptModuleScope':
      return ir.pythonScriptModuleScopeReference(ctx, args[0]);
    case 'pythonPackageImporters':
      return ir.pythonPackageImportersReference(ctx, args[0]);
    default:
      return ir[`${fn}Reference`](ref, ctx);
  }
}

/** Wrap the name matcher's four: record each outermost call's answer, as the kernel's helper argument keys it. */
function wrapHelpers(state, nm) {
  const saved = {};
  const encode = {
    tsGlobalScope: (args, v) => [JSON.stringify(args[0]), JSON.stringify(v ? [...v.importAliases] : null)],
    isRustNameFromStd: (_args, v) => ['null', JSON.stringify(v)],
    jsReceiverTypeFile: (args, v) => [JSON.stringify(args[0]), v === undefined ? undefined : JSON.stringify(v)],
    inferLocalReceiverType: (args, v) => [JSON.stringify(args[0]), JSON.stringify([v ?? null, args[3]?.raw ?? null])],
  };
  for (const name of HELPERS) {
    const f = nm[name];
    saved[name] = f;
    nm[name] = (...args) => {
      if (state.depth > 0 || !state.recording) return f(...args);
      if (state.trace) state.trace.push(`helper:${name}`);
      state.depth++;
      let v;
      const fresh = name === 'inferLocalReceiverType' && args[3] === undefined ? [...args.slice(0, 3), {}] : args;
      try {
        v = f(...fresh.map((a) => (a === state.mainCtx ? state.helperCtx : a)));
      } finally {
        state.depth--;
      }
      const [arg, enc] = encode[name](fresh, v);
      state.helpers[`${name}\u0001${arg}\u0001${state.run}`] = enc === undefined ? { $undefined: true } : JSON.parse(enc);
      return v;
    };
  }
  return () => {
    for (const name of HELPERS) nm[name] = saved[name];
  };
}

/** Both engines on `calls` over `model`, in `flavour`: per call a difference or nothing. */
export function compareOnModel(model, calls, { flavour = 'native', limit = 10 } = {}) {
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const kernel = getKernel();
  if (!kernel?.debugResolveRestOnData) throw new Error('no kernel with debugResolveRestOnData');
  const native = flavour === 'native' || flavour === NATIVE;
  const m = native ? model : asFlavour(model, flavour);
  const { ir, nm } = distUnder(native ? 'native' : flavour);
  const state = { noted: [], trace: [], depth: 0, helpers: {}, recording: true };
  const restore = wrapHelpers(state, nm);
  const savedMode = process.env.CODEGRAPH_KERNEL_RESOLVE;
  process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
  const want = [];
  const ask = () => {
    const ctx = referenceContext(m, state, ir);
    for (const [run, c] of calls.entries()) {
      state.run = run;
      state.noted.length = 0;
      state.trace = [];
      let answer;
      try {
        answer = answerOf(c.fn, runReference(ir, c.fn, c.ref ? { ...c.ref } : undefined, c.args, ctx));
      } catch (e) {
        answer = { threw: String(e) };
      }
      // The kernel answers `context.resolveModuleFile` of a context whose member is resolveImportPath
      // on itself (`moduleFileSelf`) with the port, directly: the member's own line is not asked
      // (the members the resolution reads are, and stay in the trace).
      const trace = m.moduleFileSelf ? state.trace.filter((t) => !t.startsWith('resolveModuleFile(')) : state.trace;
      want.push({ answer, effects: [...state.noted], trace });
    }
  };
  try {
    if (native) ask();
    else withProcess({ cwd: m.cwd, drives: m.drives }, ask);
  } finally {
    restore();
    if (savedMode === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
    else process.env.CODEGRAPH_KERNEL_RESOLVE = savedMode;
  }
  const got = JSON.parse(kernel.debugResolveRestOnData(JSON.stringify({ ...m, helpers: state.helpers, trace: true }), JSON.stringify(calls)));
  const perFunction = {};
  const diffs = [];
  const defers = {};
  for (let i = 0; i < calls.length; i++) {
    const row = (perFunction[calls[i].fn] ??= { calls: 0, answers: 0, deferred: 0, differences: 0 });
    row.calls++;
    const g = got[i];
    const w = want[i];
    if (g.answer && typeof g.answer === 'object' && 'defer' in g.answer && !/host helper .* was not answered/.test(g.answer.defer)) {
      row.deferred++;
      defers[`${calls[i].fn}: ${g.answer.defer}`] = (defers[`${calls[i].fn}: ${g.answer.defer}`] ?? 0) + 1;
      continue;
    }
    const a = w.answer;
    if (!(a === null || a === false || a === '' || (a && typeof a === 'object' && a.undefined === true))) row.answers++;
    if (JSON.stringify(w) !== JSON.stringify(g)) {
      row.differences++;
      if (diffs.length < limit) diffs.push(`[${native ? NATIVE : flavour}] ${calls[i].fn} ${JSON.stringify(calls[i].ref)} ${JSON.stringify(calls[i].args)}\n    reference ${JSON.stringify(w).slice(0, 1500)}\n    kernel    ${JSON.stringify(g).slice(0, 1500)}`);
    }
  }
  return { perFunction, diffs, defers, helpers: Object.keys(state.helpers).length };
}

/**
 * The model's variants the comparison runs on: as indexed, with `isOutOfRepoImport` answering true for
 * every other bare import source (the TypeScript "outside" branches), and the same without
 * `getFileLines` (PHP's line from `readFile(…).split('\n')`, a CRLF line keeping its `\r`).
 */
export function variantsOf(model) {
  const bare = [...new Set(Object.values(model.importMappings ?? {}).flat().map((m) => m.source))].filter((x) => typeof x === 'string' && !x.startsWith('.') && !x.startsWith('/')).sort();
  const outOfRepo = bare.filter((_, i) => i % 2 === 0);
  const withOut = { ...model, outOfRepo };
  return [
    ['', withOut],
    [' no getFileLines', { ...withOut, lacks: [...(model.lacks ?? []), 'getFileLines'] }],
  ];
}

export async function runProject(root, { perFunction = 400, seed = 1, limit = 10, crlf = false, flavours = ['native', OTHER] } = {}) {
  const { cg, copy, work, calls: recorded } = await indexAndRecord(root, perFunction, seed);
  let model;
  try {
    model = modelOf(cg, copy);
    if (crlf) for (const f of Object.keys(model.files)) model.files[f] = model.files[f].replace(/\r?\n/g, '\r\n');
  } finally {
    cg.close();
  }
  try {
    const calls = [...recorded.filter((c) => NO_REF.includes(c.fn)), ...generate(model, recorded, seed)];
    const rand = rng(seed + 3);
    const again = calls.filter(() => rand() < 0.15).sort(() => rand() - 0.5);
    const all = [...calls, ...again];
    const byFlavour = {};
    for (const flavour of flavours) {
      for (const [label, m] of variantsOf(model)) byFlavour[(flavour === 'native' ? NATIVE : flavour) + label] = compareOnModel(m, all, { flavour, limit });
    }
    return { calls: all.length, recorded: recorded.length, byFlavour };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    if (i < 0) return dflt;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const perFunction = Number(opt('--per-function', '400'));
  const seed = Number(opt('--seed', '1'));
  const ci = args.indexOf('--crlf');
  const crlf = ci >= 0;
  if (crlf) args.splice(ci, 1);
  const fl = opt('--flavour', 'both');
  const flavours = fl === 'both' ? ['native', OTHER] : [fl];
  const total = {};
  let bad = 0;
  for (const root of args.map((a) => path.resolve(a))) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`no project at ${root}`);
    const t0 = Date.now();
    const r = await runProject(root, { perFunction, seed, crlf, flavours });
    console.log(`${root}: ${r.calls} calls (${r.recorded} recorded) (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const [f, res] of Object.entries(r.byFlavour)) {
      for (const [fn, row] of Object.entries(res.perFunction).sort()) {
        console.log(`  ${f.padEnd(6)} ${fn.padEnd(30)} calls ${String(row.calls).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
        const t = (total[`${f} ${fn}`] ??= { calls: 0, answers: 0, deferred: 0, differences: 0 });
        for (const k of Object.keys(t)) t[k] += row[k];
      }
      for (const [why, n] of Object.entries(res.defers)) console.log(`  deferred ${n}: ${why}`);
      for (const d of res.diffs) console.log('  DIFF ' + d);
      bad += res.diffs.length;
    }
  }
  console.log('all projects');
  for (const [k, row] of Object.entries(total).sort()) console.log(`  ${k.padEnd(38)} calls ${String(row.calls).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
  // Branch counts of the kernel's side (CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1), every project together.
  const { restBranchCounts } = require('../dist/resolution/kernel-route.js');
  const branches = restBranchCounts();
  if (Object.keys(branches).length) console.log('  branches: ' + Object.entries(branches).sort().map(([k, n]) => `${k} ${n}`).join(', '));
  console.log(bad === 0 ? 'HARNESS: no difference' : 'HARNESS: DIFFERENCES');
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
