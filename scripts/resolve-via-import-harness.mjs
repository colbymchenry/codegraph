// resolveViaImport, function against function, without a database: a
// project's own graph and texts as data (the kernel's `DataContext`, and the
// same model as a plain object for the TypeScript reference), both engines
// asked the same references in the same order on one context each (so the
// memos are exercised as the reference keeps them), and per reference the
// answer, the effects (`noteModuleConfigFile`) and the trace of every member
// and host helper asked compared.
//
//   node scripts/resolve-via-import-harness.mjs [--per-language N] [--seed S] [--crlf] [--flavour F] <project> [project…]
//
// `--flavour`: `both` (the default: the platform's bare `path`, then the
// other platform's, emulated as resolve-import-path-harness.mjs does it: the
// compiled reference loaded afresh with `require('path')` answering that
// flavour, `process.cwd()` and the drive directories answering for that
// platform, the model's root and alias maps written as it writes them, the
// kernel told `windows`), `native`, `posix` or `win32`.
//
// `--crlf`: every text of the model with CRLF line ends, as a Windows checkout holds it.
//
// A project is copied and indexed in this process with the route off; the
// references `resolveViaImport` was asked during the index are recorded
// (sampled per language), and the model is read through the resolver's own
// context (its node lists, texts, import mappings, re-exports and module
// configuration). The references are then generated from the project's own
// (see `variants`): each as asked, each import's names renamed, dropped (the
// import taken out of the model), aliased (an import of the same name added),
// a member that is not exported, a chain of barrels one link short of and one
// past `REEXPORT_MAX_DEPTH`, and a cycle of re-exports. The name matcher's
// functions the port calls back (host helpers) are answered for the kernel
// from what the reference's own calls of them answered (recorded by wrapping
// them); a helper the kernel asks with other arguments is not answered, and
// that call is a difference. Exits 1 on a difference. See
// docs/design/kernel-resolution.md.
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asFlavour, withProcess, NATIVE, OTHER } from './resolve-import-path-harness.mjs';

const require = createRequire(import.meta.url);

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const copies = new Map();
/**
 * The compiled reference's import resolver and name matcher in a flavour:
 * `native`, the platform's own modules; `posix` or `win32` (not the
 * platform's), every module of dist/ loaded afresh with `require('path')`
 * answering that flavour's `path` (as resolve-import-path-harness.mjs's
 * `referenceUnder` does), the two taken from the same fresh copy so the
 * helpers the harness wraps are the ones that copy calls.
 */
export function distUnder(flavour) {
  const f = flavour === NATIVE ? 'native' : flavour;
  if (copies.has(f)) return copies.get(f);
  let out;
  if (f === 'native') {
    out = { ir: require('../dist/resolution/import-resolver.js'), nm: require('../dist/resolution/name-matcher.js') };
  } else {
    const load = Module._load;
    const saved = Object.fromEntries(Object.entries(require.cache).filter(([k]) => k.startsWith(DIST)));
    Module._load = function (request, parent, isMain) {
      if ((request === 'path' || request === 'node:path') && parent?.filename?.startsWith(DIST)) return path[f];
      return load.call(this, request, parent, isMain);
    };
    try {
      for (const k of Object.keys(saved)) delete require.cache[k];
      out = { ir: require(path.join(DIST, 'resolution/import-resolver.js')), nm: require(path.join(DIST, 'resolution/name-matcher.js')) };
    } finally {
      Module._load = load;
      // The platform's own modules back in the cache, as they were.
      for (const k of Object.keys(require.cache)) if (k.startsWith(DIST)) delete require.cache[k];
      Object.assign(require.cache, saved);
    }
  }
  copies.set(f, out);
  return out;
}

const SKIP = new Set(['.codegraph', 'node_modules', '.git']);

export function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

/** The `Map`s and `Set`s of a value as the route writes them. */
function pairs(_k, v) {
  return v instanceof Map ? { $map: [...v] } : v instanceof Set ? { $set: [...v] } : v;
}

function revive(v) {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    if (Array.isArray(v.$map)) return new Map(v.$map.map(([k, x]) => [k, revive(x)]));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  }
  return v;
}

/** Index a copy of `root` in this process (route off), recording the references `resolveViaImport` is asked. */
async function indexAndRecord(root, perLanguage, seed) {
  // Set for the index alone and put back after it: a test that runs the harness goes on in the same process.
  const env = { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const ir = require('../dist/resolution/import-resolver.js');
  const { CodeGraph } = require('../dist/index.js');
  const work = mkdtempSync(path.join(tmpdir(), 'cg-via-import-'));
  const copy = path.join(work, path.basename(root));
  cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
  const seen = new Map();
  const rand = rng(seed);
  const original = ir.resolveViaImport;
  ir.resolveViaImport = (ref, context) => {
    const key = `${ref.language}\0${ref.referenceKind}\0${ref.referenceName}\0${ref.filePath}\0${ref.line}\0${ref.column}`;
    if (!seen.has(key) && JSON.stringify(ref).isWellFormed() && !/\\ud[89a-f]/i.test(JSON.stringify(ref))) {
      const byLang = [...seen.values()].filter((r) => r.language === ref.language).length;
      if (byLang < perLanguage || rand() < 0.02) seen.set(key, { ...ref });
    }
    return original(ref, context);
  };
  let cg;
  try {
    cg = await CodeGraph.init(copy, { index: true });
  } finally {
    ir.resolveViaImport = original;
    restore();
  }
  return { cg, copy, work, refs: [...seen.values()] };
}

/** The data model of an indexed project, read through the resolver's own context. */
export function modelOf(cg, copy) {
  const resolver = cg.resolver;
  const ctx = resolver.context;
  const files = [...ctx.getAllFiles()];
  const nodes = [];
  const texts = {};
  const importMappings = {};
  const reExports = {};
  const languageOf = new Map();
  // A value the kernel cannot hold (a lone surrogate) is left out of the model on both sides.
  const fit = (v) => JSON.stringify(v).isWellFormed() && !/\\ud[89a-f]/i.test(JSON.stringify(v));
  for (const f of files) {
    const list = ctx.getNodesInFile(f);
    for (const n of list) if (fit(n)) nodes.push(n);
    const fileNode = list.find((n) => n.kind === 'file');
    if (fileNode) languageOf.set(f, fileNode.language);
  }
  for (const f of files) {
    const t = ctx.readFile(f);
    if (typeof t === 'string' && t.length <= 512 * 1024 && t.isWellFormed()) texts[f] = t;
    const lang = languageOf.get(f) ?? 'unknown';
    const maps = ctx.getImportMappings(f, lang);
    if (maps.length > 0) importMappings[f] = maps.map((m) => ({ localName: m.localName, exportedName: m.exportedName, source: m.source, isDefault: !!m.isDefault, isNamespace: !!m.isNamespace })).filter(fit);
    const rex = ctx.getReExports?.(f, lang) ?? [];
    if (rex.length > 0) reExports[f] = rex.map((r) => ({ ...r })).filter(fit);
  }
  // Config files the resolver reads (package.json, pubspec.yaml, tsconfig, …).
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (/^(package\.json|pubspec(_overrides)?\.yaml|tsconfig.*\.json|jsconfig\.json|go\.mod|Cargo\.toml|pyproject\.toml|setup\.cfg|composer\.json)$/.test(e.name) && texts[r] === undefined) {
        const t = ctx.readFile(r);
        if (typeof t === 'string' && t.length <= 512 * 1024 && t.isWellFormed()) texts[r] = t;
      }
    }
  };
  walk(copy, '');
  const aliasObjects = [];
  const idOf = (m) => {
    if (m === null || m === undefined) return null;
    let i = aliasObjects.indexOf(m);
    if (i < 0) {
      aliasObjects.push(m);
      i = aliasObjects.length - 1;
    }
    return i;
  };
  const projectAliases = idOf(ctx.getProjectAliases?.() ?? null);
  const nearestAliases = {};
  for (const f of files) {
    const i = idOf(ctx.getNearestAliases?.(f) ?? null);
    if (i !== null) nearestAliases[f] = i;
  }
  const goPackages = {};
  for (const [f, maps] of Object.entries(importMappings)) {
    if (!f.endsWith('.go')) continue;
    for (const m of maps) {
      if (goPackages[m.source] !== undefined) continue;
      const d = ctx.getGoPackageDir?.(m.source, f);
      if (typeof d === 'string') goPackages[m.source] = d;
    }
  }
  const ws = ctx.getWorkspacePackages?.() ?? null;
  const dirs = new Set();
  for (const f of files) for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  return {
    projectRoot: copy,
    allFiles: files,
    indexed: files,
    exists: [...dirs, ...Object.keys(texts)],
    files: texts,
    nodes: nodes.map((n) => ({ ...n })),
    aliasMaps: aliasObjects.map((m) => JSON.parse(JSON.stringify(m, pairs))),
    projectAliases,
    nearestAliases,
    workspace: ws ? JSON.parse(JSON.stringify(ws, pairs)) : null,
    cppIncludeDirs: [...(ctx.getCppIncludeDirs?.() ?? [])],
    goPackages,
    importMappings,
    reExports,
    phpWebRoot: null,
    moduleFileSelf: true,
    cwd: process.cwd(),
  };
}

const ESM = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro', 'arkts']);
const KINDS = ['calls', 'references', 'imports', 'instantiates'];

/** The references for a project: those recorded, and the variants generated from its imports. */
export function variants(model, recorded, seed) {
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const refs = [...recorded];
  const exportedIn = new Map();
  for (const n of model.nodes) {
    if (n.kind === 'file') continue;
    if (!exportedIn.has(n.filePath)) exportedIn.set(n.filePath, []);
    exportedIn.get(n.filePath).push(n.name);
  }
  const byFile = new Map();
  for (const r of recorded) if (!byFile.has(r.filePath)) byFile.set(r.filePath, r);
  const files = Object.keys(model.importMappings);
  for (const f of files.slice(0, 400)) {
    const base = byFile.get(f) ?? { fromNodeId: `file:${f}`, line: 1, column: 0, language: model.nodes.find((n) => n.filePath === f && n.kind === 'file')?.language ?? 'unknown' };
    const mk = (name, kind) => ({ fromNodeId: base.fromNodeId, referenceName: name, referenceKind: kind, line: base.line, column: base.column, filePath: f, language: base.language });
    const maps = model.importMappings[f];
    for (const m of maps.slice(0, 12)) {
      const kind = pick(KINDS);
      refs.push(mk(m.localName, kind));
      // A member read through the binding, one the module has and one it has not.
      const target = model.nodes.find((n) => n.name === m.exportedName && n.kind !== 'file');
      const own = target ? exportedIn.get(target.filePath) ?? [] : [];
      if (own.length) refs.push(mk(`${m.localName}.${pick(own)}`, pick(['calls', 'references'])));
      refs.push(mk(`${m.localName}.notExported${Math.floor(rand() * 9)}`, 'calls'));
      // Renamed: nothing binds it.
      refs.push(mk(`${m.localName}Renamed`, kind));
      // As written in another language's file of the same name (the language decides branches).
      if (ESM.has(base.language) && rand() < 0.1) refs.push({ ...mk(m.localName, kind), language: 'python' });
    }
  }
  return refs;
}

/** The model's own mutations: an alias added, an import dropped, barrel chains and a cycle. */
export function mutate(model, recorded, seed) {
  const rand = rng(seed + 7);
  const extra = [];
  const files = Object.keys(model.importMappings);
  const esmFiles = files.filter((f) => /\.(?:[cm]?[jt]sx?)$/.test(f));
  // Aliased: an import of the same module under another local name.
  for (const f of files.slice(0, 200)) {
    const maps = model.importMappings[f];
    if (!maps.length) continue;
    const m = maps[Math.floor(rand() * maps.length)];
    maps.push({ ...m, localName: `${m.localName}Alias` });
    const r = recorded.find((x) => x.filePath === f);
    if (r) extra.push({ ...r, referenceName: `${m.localName}Alias`, referenceKind: 'calls' });
  }
  // Dropped: an import taken out, a reference to it kept.
  for (const f of files.slice(200, 300)) {
    const maps = model.importMappings[f];
    if (!maps.length) continue;
    const [m] = maps.splice(0, 1);
    const r = recorded.find((x) => x.filePath === f);
    if (r) extra.push({ ...r, referenceName: m.localName, referenceKind: 'references' });
  }
  // A chain of barrels ending at a real module, one link short of and one past the cap, and a cycle.
  const target = model.nodes.find((n) => n.isExported && n.kind !== 'file' && /\.(?:[cm]?[jt]sx?)$/.test(n.filePath));
  if (target && esmFiles.length) {
    const dir = path.posix.dirname(target.filePath);
    const stem = path.posix.basename(target.filePath).replace(/\.[^.]+$/, '');
    for (const len of [1, 8, 9]) {
      let prev = `./${stem}`;
      let head = null;
      for (let i = 0; i < len; i++) {
        const name = `${dir === '.' ? '' : `${dir}/`}__barrel_${len}_${i}.ts`;
        model.files[name] = `export * from '${prev}';\n`;
        model.reExports[name] = [{ kind: 'wildcard', source: prev }];
        model.allFiles.push(name);
        model.indexed.push(name);
        model.exists.push(name);
        model.nodes.push({ id: `file:${name}`, kind: 'file', name: path.posix.basename(name), qualifiedName: name, filePath: name, language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
        prev = `./${path.posix.basename(name).replace(/\.ts$/, '')}`;
        head = name;
      }
      const importer = `${dir === '.' ? '' : `${dir}/`}__importer_${len}.ts`;
      model.files[importer] = `import { ${target.name} } from '${prev}';\n${target.name}();\n`;
      model.importMappings[importer] = [{ localName: target.name, exportedName: target.name, source: prev, isDefault: false, isNamespace: false }];
      model.allFiles.push(importer);
      model.indexed.push(importer);
      model.nodes.push({ id: `file:${importer}`, kind: 'file', name: path.posix.basename(importer), qualifiedName: importer, filePath: importer, language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 0 });
      extra.push({ fromNodeId: `file:${importer}`, referenceName: target.name, referenceKind: 'calls', line: 2, column: 0, filePath: importer, language: 'typescript' });
      void head;
    }
    // A cycle: two barrels forwarding to each other.
    const a = `${dir === '.' ? '' : `${dir}/`}__cycle_a.ts`;
    const b = `${dir === '.' ? '' : `${dir}/`}__cycle_b.ts`;
    for (const [x, y] of [[a, b], [b, a]]) {
      const src = `./${path.posix.basename(y).replace(/\.ts$/, '')}`;
      model.files[x] = `export * from '${src}';\nexport { ${target.name} as Again } from '${src}';\n`;
      model.reExports[x] = [{ kind: 'wildcard', source: src }, { kind: 'named', exportedName: 'Again', originalName: target.name, source: src }];
      model.allFiles.push(x);
      model.indexed.push(x);
      model.exists.push(x);
      model.nodes.push({ id: `file:${x}`, kind: 'file', name: path.posix.basename(x), qualifiedName: x, filePath: x, language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
    }
    const imp = `${dir === '.' ? '' : `${dir}/`}__cycle_importer.ts`;
    model.files[imp] = `import { Missing, Again } from './__cycle_a';\n`;
    model.importMappings[imp] = [
      { localName: 'Missing', exportedName: 'Missing', source: './__cycle_a', isDefault: false, isNamespace: false },
      { localName: 'Again', exportedName: 'Again', source: './__cycle_a', isDefault: false, isNamespace: false },
    ];
    model.allFiles.push(imp);
    model.indexed.push(imp);
    model.nodes.push({ id: `file:${imp}`, kind: 'file', name: path.posix.basename(imp), qualifiedName: imp, filePath: imp, language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
    for (const name of ['Missing', 'Again', 'Again.x']) extra.push({ fromNodeId: `file:${imp}`, referenceName: name, referenceKind: 'calls', line: 1, column: 0, filePath: imp, language: 'typescript' });
  }
  model.allFiles.sort();
  return extra;
}

const HELPER_NAMES = [
  'goRefQualifier', 'isKotlinExtensionInScope', 'localReceiverTypePatterns', 'pythonFunctionImportKeys', 'pythonFunctionModuleAlias',
  'pythonModuleImportKeys', 'pythonReceiverBinding', 'resolveMethodOnType', 'resolveObjectLiteralBinding', 'resolveObjectLiteralMember',
  'retargetSelfOverload', 'rustPathTarget', 'tsImportedTypeFile', 'javaNewOfProjectType',
];

/** A helper's argument as the kernel writes it (a node as its id), and its answer as the route writes it. */
function helperCall(name, args) {
  const [a, b, c, d, e, f, g] = args;
  const strip = (r) => {
    if (r === null) return null;
    const { original: _o, ...rest } = r;
    return rest;
  };
  switch (name) {
    case 'javaNewOfProjectType':
      return { arg: 'null', encode: (v) => JSON.stringify(v) };
    case 'goRefQualifier':
    case 'rustPathTarget':
      return { arg: 'null', encode: (v) => (name === 'rustPathTarget' ? JSON.stringify(v?.id ?? null) : v === undefined ? undefined : JSON.stringify(v)) };
    case 'isKotlinExtensionInScope':
      return { arg: JSON.stringify(a.id), encode: (v) => JSON.stringify(v) };
    case 'localReceiverTypePatterns':
      return { arg: JSON.stringify([a, b]), encode: (v) => JSON.stringify(v.map((p) => [p.source, p.flags])) };
    case 'pythonFunctionImportKeys':
    case 'pythonModuleImportKeys':
      return { arg: JSON.stringify([a, b]), encode: (v) => JSON.stringify([...v]) };
    case 'pythonFunctionModuleAlias':
    case 'pythonReceiverBinding':
      return { arg: JSON.stringify(a), encode: (v) => JSON.stringify(v) };
    case 'resolveMethodOnType':
      return { arg: JSON.stringify([a, b, e, f, g ?? null]), encode: (v) => JSON.stringify(strip(v)) };
    case 'resolveObjectLiteralBinding':
      return { arg: JSON.stringify([a.id, b]), encode: (v) => JSON.stringify(strip(v)) };
    case 'resolveObjectLiteralMember':
      return { arg: JSON.stringify([a.id, b, e, f]), encode: (v) => JSON.stringify(strip(v)) };
    case 'retargetSelfOverload':
      return { arg: JSON.stringify({ targetNodeId: a.targetNodeId, confidence: a.confidence, resolvedBy: a.resolvedBy }), encode: (v) => JSON.stringify(strip(v)) };
    case 'tsImportedTypeFile':
      return { arg: JSON.stringify([a, b.filePath, b.language]), encode: (v) => (v === undefined ? undefined : JSON.stringify(v)) };
    default:
      throw new Error(`no helper ${name}`);
  }
  void c;
  void d;
}

/** The reference's context over the model, with its trace; and the helpers recorded. */
export function referenceContext(model, state, ir = distUnder('native').ir) {
  const nodes = model.nodes;
  const byFile = new Map();
  const byName = new Map();
  const byQn = new Map();
  for (const n of nodes) {
    for (const [m, k] of [[byFile, n.filePath], [byName, n.name], [byQn, n.qualifiedName]]) {
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(n);
    }
  }
  const exists = new Set([...(model.exists ?? []), ...Object.keys(model.files)]);
  const indexed = new Set(model.indexed);
  const maps = model.aliasMaps.map((m) => revive(m));
  const ws = model.workspace ? revive(model.workspace) : null;
  const has = (f) => Object.prototype.hasOwnProperty.call(model.files, f);
  const ctx = {
    getProjectRoot: () => model.projectRoot,
    getAllFiles: () => model.allFiles,
    fileExists: (f) => exists.has(f),
    readFile: (f) => (has(f) ? model.files[f] : null),
    fileContains: (f, needle) => has(f) && model.files[f].includes(needle),
    getFileLines: (f) => (has(f) ? model.files[f].split(/\r?\n/) : null),
    isIndexedFile: (f) => indexed.has(f),
    getProjectAliases: () => (model.projectAliases == null ? null : maps[model.projectAliases]),
    getNearestAliases: (f) => (model.nearestAliases[f] != null ? maps[model.nearestAliases[f]] : null),
    getWorkspacePackages: () => ws,
    getCppIncludeDirs: () => model.cppIncludeDirs,
    getGoPackageDir: (p) => (Object.prototype.hasOwnProperty.call(model.goPackages, p) ? model.goPackages[p] : null),
    isDeclaredPackage: () => false,
    getPhpWebRoot: () => model.phpWebRoot,
    getImportMappings: (f) => model.importMappings[f] ?? [],
    getReExports: (f) => model.reExports[f] ?? [],
    getNodesInFile: (f) => byFile.get(f) ?? [],
    getExportedNodesInFile: (f) => (byFile.get(f) ?? []).filter((n) => n.isExported === true),
    getNodesInFileNamed: (f, name) => (byFile.get(f) ?? []).filter((n) => n.name === name),
    getNodesByName: (name) => byName.get(name) ?? [],
    getNodesByQualifiedName: (q) => byQn.get(q) ?? [],
    getNodesByKind: (k) => nodes.filter((n) => n.kind === k),
    getNodeById: (id) => nodes.find((n) => n.id === id) ?? null,
    noteModuleConfigFile: (f) => state.noted.push(f),
  };
  ctx.resolveImport = (ref) => ir.resolveViaImportReference(ref, ctx);
  // `outOfRepo`: the import sources the context calls out of the repository (absent: none).
  const outOfRepo = new Set(model.outOfRepo ?? []);
  ctx.isOutOfRepoImport = (s) => outOfRepo.has(s);
  ctx.resolveModuleFile = (s, f, l) => ir.resolveImportPathReference(s, f, l, ctx);
  // `lacks`: members the context does not have (as the kernel's DataContext reads it).
  for (const member of model.lacks ?? []) delete ctx[member];
  // The helpers run on a context of their own over the same model: their own
  // memos (the import resolver's, keyed by the context object) and notes stay
  // theirs, as the kernel's DataContext answers them from the table and keeps
  // only the port's (on the route, a helper's own resolveImportPath calls reach
  // the kernel's memo through the route, which check mode compares).
  const helperCtx = { ...ctx, noteModuleConfigFile: () => {} };
  helperCtx.resolveImport = (ref) => ir.resolveViaImportReference(ref, helperCtx);
  helperCtx.resolveModuleFile = (s, f, l) => ir.resolveImportPathReference(s, f, l, helperCtx);
  state.mainCtx = ctx;
  state.helperCtx = helperCtx;
  for (const [name, f] of Object.entries(ctx)) {
    if (name === 'noteModuleConfigFile') continue;
    ctx[name] = (...args) => {
      if (state.depth === 0 && state.trace) state.trace.push(`${name}(${args.join(',')})`);
      return f(...args);
    };
  }
  return ctx;
}

/** Wrap the name matcher's exports: record each outermost call's answer, keep its own member calls out of the trace. */
function wrapHelpers(state, nm = distUnder('native').nm) {
  const saved = {};
  for (const name of HELPER_NAMES) {
    const f = nm[name];
    saved[name] = f;
    nm[name] = (...args) => {
      if (state.depth > 0 || !state.recording) return f(...args);
      const call = helperCall(name, args);
      if (state.trace) state.trace.push(`helper:${name}`);
      state.depth++;
      let v;
      try {
        v = f(...args.map((a) => (a === state.mainCtx ? state.helperCtx : a)));
      } finally {
        state.depth--;
      }
      const enc = call.encode(v);
      state.helpers[`${name}\u0001${call.arg}\u0001${state.run}`] = enc === undefined ? { $undefined: true } : JSON.parse(enc);
      return v;
    };
  }
  return () => {
    for (const name of HELPER_NAMES) nm[name] = saved[name];
  };
}

export async function runProject(root, { perLanguage = 400, seed = 1, limit = 10, crlf = false, flavours = ['native', OTHER] } = {}) {
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const kernel = getKernel();
  if (!kernel?.debugResolveViaImportOnData) throw new Error('no kernel with debugResolveViaImportOnData');
  const { cg, copy, work, refs: recorded } = await indexAndRecord(root, perLanguage, seed);
  let model;
  try {
    model = modelOf(cg, copy);
    // CRLF: every text as a Windows checkout holds it (both engines read the same model).
    if (crlf) for (const f of Object.keys(model.files)) model.files[f] = model.files[f].replace(/\r?\n/g, "\r\n");
  } finally {
    cg.close();
  }
  try {
    const refs = [...variants(model, recorded, seed), ...mutate(model, recorded, seed)];
    // The same references again, in another order: memo hits.
    const rand = rng(seed + 3);
    const again = refs.filter(() => rand() < 0.15).sort(() => rand() - 0.5);
    const all = [...refs, ...again];
    const perLanguage = {};
    const diffs = [];
    const defers = {};
    const byFlavour = {};
    let helpers = 0;
    for (const flavour of flavours) {
      // The platform's own flavour reads the model as it is; the other platform's reads it as that
      // platform holds it (root, alias maps, working and drive directories, `windows`), with the
      // compiled reference loaded under that flavour's `path` and the process answering for it.
      const native = flavour === 'native' || flavour === NATIVE;
      const m = native ? model : asFlavour(model, flavour);
      const { ir, nm } = distUnder(native ? 'native' : flavour);
      const state = { noted: [], trace: [], depth: 0, helpers: {}, recording: true };
      const restore = wrapHelpers(state, nm);
      const savedMode = process.env.CODEGRAPH_KERNEL_RESOLVE;
      // The reference alone: its own routed calls run their reference too.
      process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
      const want = [];
      const ask = () => {
        const ctx = referenceContext(m, state, ir);
        for (const [run, r] of all.entries()) {
          state.run = run;
          state.noted.length = 0;
          state.trace = [];
          let answer;
          try {
            const res = ir.resolveViaImportReference({ ...r }, ctx);
            answer = res === null ? null : { targetNodeId: res.targetNodeId, confidence: res.confidence, resolvedBy: res.resolvedBy };
          } catch (e) {
            answer = { threw: String(e) };
          }
          want.push({ answer, effects: [...state.noted], trace: state.trace });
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
      const got = JSON.parse(kernel.debugResolveViaImportOnData(JSON.stringify({ ...m, helpers: state.helpers, trace: true }), JSON.stringify(all)));
      const fl = (byFlavour[native ? NATIVE : flavour] = { refs: 0, answers: 0, deferred: 0, differences: 0 });
      for (let i = 0; i < all.length; i++) {
        const row = (perLanguage[all[i].language] ??= { refs: 0, answers: 0, deferred: 0, differences: 0 });
        row.refs++;
        fl.refs++;
        const g = got[i];
        const w = want[i];
        if (g.answer && typeof g.answer === 'object' && 'defer' in g.answer && !/host helper .* was not answered/.test(g.answer.defer)) {
          // The route would answer it with the reference. Counted, with its reason, never compared away.
          row.deferred++;
          fl.deferred++;
          defers[g.answer.defer] = (defers[g.answer.defer] ?? 0) + 1;
          continue;
        }
        if (w.answer !== null) {
          row.answers++;
          fl.answers++;
        }
        if (JSON.stringify(w) !== JSON.stringify(g)) {
          row.differences++;
          fl.differences++;
          if (diffs.length < limit) diffs.push(`[${native ? NATIVE : flavour}] ${JSON.stringify(all[i])}\n    reference ${JSON.stringify(w).slice(0, 1500)}\n    kernel    ${JSON.stringify(g).slice(0, 1500)}`);
        }
      }
      helpers += Object.keys(state.helpers).length;
    }
    return { refs: all.length, perLanguage, diffs, defers, helpers, byFlavour };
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
  const perLanguage = Number(opt('--per-language', '400'));
  const seed = Number(opt('--seed', '1'));
  const ci = args.indexOf('--crlf');
  const crlf = ci >= 0;
  if (crlf) args.splice(ci, 1);
  // `--flavour native|posix|win32|both` (default both: the platform's, then the other's, emulated).
  const fl = opt('--flavour', 'both');
  const flavours = fl === 'both' ? ['native', OTHER] : [fl];
  const total = {};
  let bad = 0;
  for (const root of args.map((a) => path.resolve(a))) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`no project at ${root}`);
    const t0 = Date.now();
    const r = await runProject(root, { perLanguage, seed, crlf, flavours });
    console.log(`${root}: ${r.refs} references, ${r.helpers} helper answers recorded (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const [f, row] of Object.entries(r.byFlavour)) console.log(`  flavour ${f.padEnd(6)} refs ${String(row.refs).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
    for (const [lang, row] of Object.entries(r.perLanguage).sort()) {
      console.log(`  ${lang.padEnd(11)} refs ${String(row.refs).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
      const t = (total[lang] ??= { refs: 0, answers: 0, deferred: 0, differences: 0 });
      for (const k of Object.keys(t)) t[k] += row[k];
    }
    for (const [why, n] of Object.entries(r.defers)) console.log(`  deferred ${n}: ${why}`);
    for (const d of r.diffs) console.log('  DIFF ' + d);
    bad += r.diffs.length;
  }
  console.log('all projects');
  for (const [lang, row] of Object.entries(total).sort()) {
    console.log(`  ${lang.padEnd(11)} refs ${String(row.refs).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
  }
  console.log(bad === 0 ? 'HARNESS: no difference' : 'HARNESS: DIFFERENCES');
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
