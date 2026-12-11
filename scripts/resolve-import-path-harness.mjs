// resolveImportPath, function against function, without a database: a
// context built from a project's file list and file texts (`DataContext` in
// the kernel, the same model as a plain object for the TypeScript reference),
// and both engines asked the same calls in the same order on one context each
// (so the memos are exercised as the reference keeps them), every answer and
// every `noteModuleConfigFile` compared.
//
//   node scripts/resolve-import-path-harness.mjs [--importers N] [--seed S] [--flavour F] <project> [project…]
//
// `--flavour`: `native` (the platform's own: bare `path.x` is `path.win32` on
// Windows), `win32` or `posix` (the other platform, emulated: the compiled
// reference loaded afresh with `require('path')` standing for that flavour,
// `process.cwd()` and the drive directories of `process.env` standing for a
// directory of that platform, the project's root and every alias map's
// directories written as that platform writes them, and the kernel's
// `DataContext` told the same), or `both` (the default: native, then the
// other).
//
// The calls are generated from each project's own imports (read with a
// pattern per language): every specifier as written, with its extension
// dropped, swapped and doubled, behind `./` and `../` chains up to and past the
// project root, as a directory, with a trailing slash, with its first letter's
// case changed, an alias prefix alone, and the same calls again (a memo hit)
// and under a second language (the memo's key holds the language).
// Printed per language: calls, non-null answers, differences. Exits 1 on a
// difference. See docs/design/kernel-resolution.md.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** The flavour a bare `path.x` is on this platform. */
export const NATIVE = process.platform === 'win32' ? 'win32' : 'posix';
/** The flavour of the other platform. */
export const OTHER = NATIVE === 'win32' ? 'posix' : 'win32';

/** Where the emulated platform's project lives: its root, a working directory, its drive directories. */
export const EMULATED = {
  win32: { root: 'C:\\work\\proj', cwd: 'C:\\work', relCwd: 'C:\\work\\a\\b', drives: { 'D:': 'D:\\dlib', 'C:': 'C:\\work' } },
  posix: { root: '/work/proj', cwd: '/work', relCwd: '/work/a/b', drives: {} },
};

const references = new Map();
/**
 * `resolveImportPathReference` of the compiled reference (dist/), loaded afresh
 * with `require('path')` standing for `path[flavour]` in every module of it
 * (its `path.posix` stays `path.posix`, as on every platform).
 */
export function referenceUnder(flavour) {
  if (references.has(flavour)) return references.get(flavour);
  const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const dist = path.join(distDir, 'resolution', 'import-resolver.js');
  const load = Module._load;
  const before = new Set(Object.keys(require.cache));
  Module._load = function (request, parent, isMain) {
    if ((request === 'path' || request === 'node:path') && parent?.filename?.startsWith(distDir)) return path[flavour];
    return load.call(this, request, parent, isMain);
  };
  let fresh;
  try {
    for (const k of Object.keys(require.cache)) if (k.startsWith(distDir)) delete require.cache[k];
    fresh = require(dist).resolveImportPathReference;
  } finally {
    Module._load = load;
    // The platform's own copy is loaded again on the next require.
    for (const k of Object.keys(require.cache)) if (k.startsWith(distDir) && !before.has(k)) delete require.cache[k];
  }
  references.set(flavour, fresh);
  return fresh;
}

/** Run `fn` with `process.cwd()` answering `cwd` and `process.env` holding `=X:` for each drive directory. */
export function withProcess({ cwd, drives }, fn) {
  const savedCwd = process.cwd;
  const savedEnv = process.env;
  process.cwd = () => cwd;
  process.env = { ...savedEnv, ...Object.fromEntries(Object.entries(drives ?? {}).map(([d, v]) => [`=${d}`, v])) };
  try {
    return fn();
  } finally {
    process.cwd = savedCwd;
    process.env = savedEnv;
  }
}

/**
 * `data` as the other platform holds it: the project's root (absolute, or
 * relative to the working directory) and every alias map's `baseUrl` written
 * with that platform's root and separators, its working directory and drive
 * directories, and the kernel told which flavour a bare `path.x` is.
 */
export function asFlavour(data, flavour) {
  const e = EMULATED[flavour];
  const sep = flavour === 'win32' ? '\\' : '/';
  const seps = (s) => s.replace(/[\\/]/g, sep);
  const root = data.projectRoot ?? '/project';
  const absolute = path.posix.isAbsolute(root) || path.win32.isAbsolute(root);
  const move = (s) => (typeof s === 'string' && s.startsWith(root) ? e.root + seps(s.slice(root.length)) : s);
  return {
    ...data,
    projectRoot: absolute ? e.root : seps(root),
    aliasMaps: (data.aliasMaps ?? []).map((m) => ({ ...m, baseUrl: absolute ? move(m.baseUrl) : seps(m.baseUrl) })),
    cwd: absolute ? e.cwd : e.relCwd,
    drives: e.drives,
    windows: flavour === 'win32',
  };
}

/** The language of a file, by its extension (the harness's own table). */
export function languageOf(file) {
  const ext = path.posix.extname(file).toLowerCase();
  return (
    {
      '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.mjs': 'javascript',
      '.cjs': 'javascript', '.jsx': 'jsx', '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro', '.py': 'python', '.go': 'go',
      '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp', '.hxx': 'cpp', '.php': 'php',
      '.cbl': 'cobol', '.cob': 'cobol', '.cpy': 'cobol', '.rs': 'rust', '.java': 'java', '.rb': 'ruby', '.nix': 'nix', '.ets': 'arkts',
      '.m': 'objc', '.mm': 'objc', '.cs': 'csharp',
    }[ext] ?? null
  );
}

const ESM = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro', 'arkts']);

/** The import specifiers a file writes, by a pattern per language. */
export function specifiersOf(text, language) {
  const out = [];
  const add = (re, g = 1) => {
    for (const m of text.matchAll(re)) if (m[g]) out.push(m[g]);
  };
  if (ESM.has(language)) {
    add(/\bfrom\s*['"]([^'"\n]+)['"]/g);
    add(/\bimport\s*\(\s*['"]([^'"\n]+)['"]/g);
    add(/\brequire\s*\(\s*['"]([^'"\n]+)['"]/g);
    add(/^\s*import\s+['"]([^'"\n]+)['"]/gm);
  } else if (language === 'python') {
    add(/^\s*from\s+([.\w]+)\s+import/gm);
    add(/^\s*import\s+([\w.]+)/gm);
  } else if (language === 'go') {
    add(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"\n]+)"\s*$/gm);
  } else if (language === 'c' || language === 'cpp' || language === 'objc') {
    add(/^\s*#\s*(?:include|import)\s*[<"]([^>"\n]+)[>"]/gm);
  } else if (language === 'php') {
    add(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"\n]+)['"]/g);
    add(/^\s*use\s+([\w\\]+)/gm);
  } else if (language === 'cobol') {
    add(/\bCOPY\s+["']?([\w-]+)/gi);
    add(/\bEXEC\s+SQL\s+INCLUDE\s+([\w-]+)/gi);
  } else if (language === 'rust') {
    add(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm);
  }
  return [...new Set(out)];
}

const EXT_SWAP = { '.js': '.ts', '.ts': '.js', '.tsx': '.jsx', '.jsx': '.tsx', '.mjs': '.mts', '.h': '.hpp', '.hpp': '.h', '.py': '.pyi', '.php': '.inc', '.vue': '.ts', '.svelte': '.js' };

/** The variants of one specifier for an importer `depth` folders below the root. */
export function variants(s, depth) {
  const out = new Set([s]);
  const ext = path.posix.extname(s);
  if (ext) {
    out.add(s.slice(0, -ext.length));
    out.add(s.slice(0, -ext.length) + (EXT_SWAP[ext] ?? '.js'));
    out.add(s + ext);
  } else {
    out.add(s + '.js');
    out.add(s + '.ts');
  }
  if (!s.startsWith('.')) {
    out.add('./' + s);
    out.add('../' + s);
  }
  out.add('../'.repeat(depth) + s.replace(/^(\.\.?\/)+/, ''));
  out.add('../'.repeat(depth + 1) + s.replace(/^(\.\.?\/)+/, ''));
  out.add(s.endsWith('/') ? s.slice(0, -1) : s + '/');
  const dir = path.posix.dirname(s);
  if (dir && dir !== '.' && dir !== '/') out.add(dir);
  const at = s.search(/[A-Za-z]/);
  if (at >= 0) out.add(s.slice(0, at) + (s[at] === s[at].toUpperCase() ? s[at].toLowerCase() : s[at].toUpperCase()) + s.slice(at + 1));
  return [...out];
}

/** The `Map`s of a workspace map as the route writes them (`{"$map": …}`). */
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

/**
 * The context the TypeScript reference reads: the same model as the
 * kernel's `DataContext` (codegraph-kernel/src/resolve/data_context.rs), member
 * for member, with each alias map a distinct object per index.
 */
export function referenceContext(d, { trace: tracing = true } = {}) {
  const exists = new Set([...(d.exists ?? []), ...Object.keys(d.files ?? {})]);
  const indexed = d.indexed ? new Set(d.indexed) : new Set(Object.keys(d.files ?? {}));
  const maps = (d.aliasMaps ?? []).map((m) => JSON.parse(JSON.stringify(m)));
  const ws = d.workspace ? revive(d.workspace) : null;
  const nodes = d.nodes ?? [];
  const lacks = new Set(d.lacks ?? []);
  const declared = new Set(d.declaredPackages ?? []);
  const noted = [];
  const ctx = {
    getProjectRoot: () => d.projectRoot ?? '/project',
    getAllFiles: () => d.allFiles ?? Object.keys(d.files ?? {}).sort(),
    fileExists: (f) => exists.has(f),
    readFile: (f) => (d.files && Object.prototype.hasOwnProperty.call(d.files, f) ? d.files[f] : null),
    isIndexedFile: (f) => indexed.has(f),
    getProjectAliases: () => (d.projectAliases == null ? null : maps[d.projectAliases]),
    getNearestAliases: (f) => (d.nearestAliases && d.nearestAliases[f] != null ? maps[d.nearestAliases[f]] : null),
    getWorkspacePackages: () => ws,
    getCppIncludeDirs: () => d.cppIncludeDirs ?? [],
    getGoPackageDir: (p) => (d.goPackages && Object.prototype.hasOwnProperty.call(d.goPackages, p) ? d.goPackages[p] : null),
    isDeclaredPackage: (s) => declared.has(s),
    getImportMappings: (f) => (d.importMappings?.[f] ?? []).map((m) => ({ isDefault: false, isNamespace: false, ...m })),
    getNodesInFile: (f) => nodes.filter((n) => n.filePath === f),
    getNodesByKind: (k) => nodes.filter((n) => n.kind === k),
    noteModuleConfigFile: (f) => noted.push(f),
  };
  for (const m of lacks) delete ctx[m];
  // Every member asked, `name(args…)`, in order: the kernel's DataContext records the same (`"trace": true`).
  const trace = [];
  if (tracing) for (const [name, f] of Object.entries(ctx)) {
    if (name === 'noteModuleConfigFile') continue;
    ctx[name] = (...args) => {
      trace.push(`${name}(${args.join(',')})`);
      return f(...args);
    };
  }
  return { ctx, noted, trace };
}

/** Both engines on the calls, one context each, in order: the differences and the counts per language. */
export function compareOnData(kernel, reference, data, calls, limit = 10, emulate = null) {
  const { ctx, noted, trace } = referenceContext(data);
  const ask = () =>
    calls.map(([a, b, c]) => {
      noted.length = 0;
      trace.length = 0;
      let answer;
      try {
        answer = reference(a, b, c, ctx);
      } catch (e) {
        answer = { threw: String(e) };
      }
      return { answer, effects: [...noted], trace: [...trace] };
    });
  const want = emulate ? withProcess(emulate, ask) : ask();
  const got = JSON.parse(kernel.debugResolveImportPathOnData(JSON.stringify({ ...data, trace: true }), JSON.stringify(calls)));
  const diffs = [];
  const perLanguage = {};
  let deferred = 0;
  for (let i = 0; i < calls.length; i++) {
    const lang = calls[i][2];
    const row = (perLanguage[lang] ??= { calls: 0, answers: 0, deferred: 0, differences: 0 });
    row.calls++;
    const g = got[i];
    if (g.answer && typeof g.answer === 'object' && 'defer' in g.answer) {
      // The kernel deferred: the route would answer with the reference. Counted, never compared away.
      row.deferred++;
      deferred++;
      continue;
    }
    if (want[i].answer !== null) row.answers++;
    if (JSON.stringify(want[i]) !== JSON.stringify(g)) {
      row.differences++;
      if (diffs.length < limit) diffs.push(`${JSON.stringify(calls[i])}: reference ${JSON.stringify(want[i])}, kernel ${JSON.stringify(g)}`);
    }
  }
  return { diffs, perLanguage, deferred };
}

/**
 * Both flavours: the platform's own (`reference`, the data as it is), then the
 * other platform's, emulated (`asFlavour`, `referenceUnder`, `withProcess`).
 * The answers each must agree with the kernel; `{ native, other }`.
 */
export function compareBothFlavours(kernel, reference, data, calls, limit = 10) {
  const native = compareOnData(kernel, reference, data, calls, limit);
  const d = asFlavour(data, OTHER);
  const other = compareOnData(kernel, referenceUnder(OTHER), d, calls, limit, { cwd: d.cwd, drives: d.drives });
  return { native, other };
}

/** Compare in one flavour (`native`, `win32`, `posix`). */
export function compareInFlavour(kernel, reference, data, calls, flavour, limit = 10) {
  if (flavour === 'native' || flavour === NATIVE) return compareOnData(kernel, reference, data, calls, limit);
  const d = asFlavour(data, flavour);
  return compareOnData(kernel, referenceUnder(flavour), d, calls, limit, { cwd: d.cwd, drives: d.drives });
}

function gitFiles(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return out.split('\0').filter(Boolean).filter((f) => {
    try {
      return statSync(path.join(root, f)).isFile();
    } catch {
      return false;
    }
  });
}

const CONFIG_NAMES = new Set(['package.json', 'pyproject.toml', 'setup.cfg', 'pytest.ini', '.pytest.ini', 'pytest.toml', '.pytest.toml', 'tox.ini', 'pyrightconfig.json']);

/** The data for a project: its files, configs, aliases, workspace and the sampled importers' texts. */
export function projectData(root, importers) {
  const { loadProjectAliases } = require('../dist/resolution/path-aliases.js');
  const { loadWorkspacePackages } = require('../dist/resolution/workspace-packages.js');
  const { loadCppIncludeDirsHeuristic, loadCppIncludeDirsFromCompileDB } = require('../dist/resolution/import-resolver.js');
  const files = gitFiles(root);
  const dirs = new Set();
  for (const f of files) for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  const texts = {};
  for (const f of files) {
    if (CONFIG_NAMES.has(path.posix.basename(f)) || importers.has(f)) {
      try {
        const t = readFileSync(path.join(root, f), 'utf8');
        if (t.length <= 256 * 1024 && t.isWellFormed()) texts[f] = t;
      } catch {
        // unreadable: not given
      }
    }
  }
  const aliasMaps = [];
  const root0 = loadProjectAliases(root);
  let projectAliases = null;
  if (root0) {
    aliasMaps.push(root0);
    projectAliases = 0;
  }
  // Each nested config's map, and for files under none of them the root map
  // itself (the same object) or a copy of it (an equal object): identity decides.
  const nested = new Map();
  for (const d of dirs) {
    if (['tsconfig.json', 'jsconfig.json'].some((n) => existsSync(path.join(root, d, n)))) {
      const m = loadProjectAliases(path.join(root, d));
      if (m) {
        aliasMaps.push(m);
        nested.set(d, aliasMaps.length - 1);
      }
    }
  }
  let copy = null;
  if (root0) {
    aliasMaps.push(JSON.parse(JSON.stringify(root0)));
    copy = aliasMaps.length - 1;
  }
  const nearestAliases = {};
  let k = 0;
  for (const f of importers) {
    let hit = null;
    for (let d = path.posix.dirname(f); d && d !== '.'; d = path.posix.dirname(d)) {
      if (nested.has(d)) {
        hit = nested.get(d);
        break;
      }
    }
    if (hit === null && root0) hit = k++ % 2 === 0 ? projectAliases : copy;
    if (hit !== null) nearestAliases[f] = hit;
  }
  const ws = loadWorkspacePackages(root);
  let declaredPackages = [];
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) declaredPackages.push(...Object.keys(pkg[field] ?? {}));
  } catch {
    declaredPackages = [];
  }
  let cppIncludeDirs = [];
  if (files.some((f) => /\.(c|cc|cpp|h|hpp)$/.test(f))) cppIncludeDirs = loadCppIncludeDirsFromCompileDB(root) ?? loadCppIncludeDirsHeuristic(root);
  const goPackages = {};
  if (existsSync(path.join(root, 'go.mod'))) {
    const mod = /^module\s+(\S+)/m.exec(readFileSync(path.join(root, 'go.mod'), 'utf8'))?.[1];
    if (mod) for (const f of files) if (f.endsWith('.go')) goPackages[path.posix.join(mod, path.posix.dirname(f)).replace(/\/\.$/, '')] = path.posix.dirname(f);
  }
  const { extractImportMappings } = require('../dist/resolution/import-resolver.js');
  const importMappings = {};
  const nodes = [];
  for (const f of files) nodes.push({ id: `file:${f}`, kind: 'file', name: path.posix.basename(f), qualifiedName: f, filePath: f, language: languageOf(f) ?? 'unknown', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
  for (const f of files) {
    if (!f.endsWith('.py')) continue;
    let t;
    try {
      t = readFileSync(path.join(root, f), 'utf8');
    } catch {
      continue;
    }
    if (t.length > 256 * 1024) continue;
    if (importers.has(f) || nodes.length < 50000) {
      importMappings[f] = extractImportMappings(f, t, 'python').map((m) => ({ localName: m.localName, exportedName: m.exportedName, source: m.source, isDefault: !!m.isDefault, isNamespace: !!m.isNamespace }));
      for (const m of t.matchAll(/^(?:def|class)\s+(\w+)|^(\w+)\s*=/gm)) {
        const name = m[1] ?? m[2];
        nodes.push({ id: `${f}:${name}:${m.index}`, kind: m[1] ? (m[0].startsWith('class') ? 'class' : 'function') : 'variable', name, qualifiedName: name, filePath: f, language: 'python', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
      }
    }
  }
  return {
    projectRoot: root,
    allFiles: files,
    indexed: files.filter((f) => languageOf(f) !== null),
    exists: [...dirs],
    files: texts,
    aliasMaps: aliasMaps.map((m) => JSON.parse(JSON.stringify(m))),
    projectAliases,
    nearestAliases,
    workspace: ws ? JSON.parse(JSON.stringify(ws, pairs)) : null,
    cppIncludeDirs,
    goPackages,
    declaredPackages,
    importMappings,
    nodes,
    cwd: process.cwd(),
  };
}

function rng(seed) {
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

/** The calls for a project: its sampled importers' specifiers and their variants. */
export function projectCalls(root, perLanguage, seed) {
  const rand = rng(seed);
  const files = gitFiles(root);
  const byLang = new Map();
  for (const f of files) {
    const l = languageOf(f);
    if (!l) continue;
    if (!byLang.has(l)) byLang.set(l, []);
    byLang.get(l).push(f);
  }
  const importers = new Set();
  const calls = [];
  const second = { typescript: 'javascript', javascript: 'typescript', tsx: 'typescript', jsx: 'javascript', vue: 'typescript', svelte: 'javascript', astro: 'typescript', python: 'typescript', c: 'cpp', cpp: 'c', go: 'typescript', php: 'javascript', cobol: 'c' };
  const aliases = ['@/', '~/', 'src/', '@app/', '#', '@', ''];
  for (const [lang, list] of byLang) {
    const picked = list.length <= perLanguage ? list : Array.from({ length: perLanguage }, () => list[Math.floor(rand() * list.length)]);
    for (const f of new Set(picked)) {
      let text;
      try {
        text = readFileSync(path.join(root, f), 'utf8');
      } catch {
        continue;
      }
      if (text.length > 256 * 1024) continue;
      importers.add(f);
      const depth = f.split('/').length - 1;
      const specs = specifiersOf(text, lang);
      for (const s of specs.slice(0, 40)) {
        for (const v of variants(s, depth)) {
          calls.push([v, f, lang]);
          if (rand() < 0.15) calls.push([v, f, second[lang] ?? 'typescript']);
        }
      }
      calls.push([aliases[Math.floor(rand() * aliases.length)], f, lang]);
    }
  }
  // The same calls again, in another order: memo hits.
  const again = calls.filter(() => rand() < 0.2);
  for (let i = again.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [again[i], again[j]] = [again[j], again[i]];
  }
  return { calls: [...calls, ...again], importers };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    if (i < 0) return dflt;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const perLanguage = Number(opt('--importers', '300'));
  const flavourArg = opt('--flavour', 'both');
  const flavours = flavourArg === 'both' ? ['native', OTHER] : [flavourArg];
  const seed = Number(opt('--seed', '1'));
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const { resolveImportPathReference } = require('../dist/resolution/import-resolver.js');
  const kernel = getKernel();
  if (!kernel?.debugResolveImportPathOnData) {
    console.error('no kernel with debugResolveImportPathOnData');
    process.exit(2);
  }
  const total = {};
  let bad = 0;
  let deferred = 0;
  for (const root of args.map((a) => path.resolve(a))) {
    const t0 = Date.now();
    const { calls, importers } = projectCalls(root, perLanguage, seed);
    const data = projectData(root, importers);
    for (const flavour of flavours) {
    const r = compareInFlavour(kernel, resolveImportPathReference, data, calls, flavour);
    deferred += r.deferred;
    console.log(`${root} [${flavour === 'native' ? NATIVE : flavour}]: ${calls.length} calls (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const [lang, row] of Object.entries(r.perLanguage).sort()) {
      console.log(`  ${lang.padEnd(11)} calls ${String(row.calls).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
      const t = (total[lang] ??= { calls: 0, answers: 0, deferred: 0, differences: 0 });
      for (const k of Object.keys(t)) t[k] += row[k];
    }
    for (const d of r.diffs) console.log('  DIFF ' + d);
    bad += r.diffs.length;
    }
  }
  console.log('all projects');
  for (const [lang, row] of Object.entries(total).sort()) {
    console.log(`  ${lang.padEnd(11)} calls ${String(row.calls).padStart(7)}  answers ${String(row.answers).padStart(7)}  deferred ${String(row.deferred).padStart(5)}  differences ${row.differences}`);
  }
  console.log(bad === 0 ? `HARNESS: no difference (${deferred} deferred)` : `HARNESS: DIFFERENCES`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
