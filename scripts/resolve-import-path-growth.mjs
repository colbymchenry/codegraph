// How resolveImportPath's cost grows, in the reference and in the port: a
// project of 1,000, 4,000 and 16,000 files with as many imports, in each
// shape the closure serves, and one file with 100,000 imports. Every call
// resolves in a fresh context (the per-context indexes are built once by the
// first call that needs one, and nothing is rebuilt per call). Milliseconds,
// median of three interleaved runs; the port timed inside the kernel
// (`debugResolveImportPathTime`, the context read before the clock starts),
// the reference on the same model (`referenceContext`, untraced).
//
//   node scripts/resolve-import-path-growth.mjs [--sizes 1000,4000,16000] [--one 100000]
//
// Also: the shape where the reference is not linear (workspace packages as
// many as the files: `longestName` reads every package name for each import).
import { createRequire } from 'node:module';
import { referenceContext } from './resolve-import-path-harness.mjs';

const require = createRequire(import.meta.url);

const ROOT = '/growth';
const alias = { baseUrl: ROOT, declaresBaseUrl: true, patterns: [{ prefix: '@/', suffix: '', hasWildcard: true, replacements: ['src/*'] }] };

/** A shape: (n) => { data, calls }. */
export const SHAPES = {
  'relative (TS)': (n) => {
    const files = {};
    for (let i = 0; i < n; i++) files[`src/d${i % 97}/f${i}.ts`] = '';
    const calls = [];
    for (let i = 0; i < n; i++) {
      const j = (i * 13) % n;
      calls.push([`../d${j % 97}/f${j}`, `src/d${i % 97}/f${i}.ts`, 'typescript']);
    }
    return { data: { projectRoot: ROOT, files }, calls };
  },
  'tsconfig paths': (n) => {
    const files = {};
    for (let i = 0; i < n; i++) files[`src/d${i % 97}/f${i}.ts`] = '';
    const calls = [];
    for (let i = 0; i < n; i++) {
      const j = (i * 13) % n;
      calls.push([`@/d${j % 97}/f${j}`, `src/d${i % 97}/f${i}.ts`, 'typescript']);
    }
    return { data: { projectRoot: ROOT, files, aliasMaps: [alias], projectAliases: 0 }, calls };
  },
  'workspace (50 packages)': (n) => workspace(n, 50),
  'Python modules': (n) => {
    const files = { 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["src"]\n' };
    const allFiles = ['pyproject.toml'];
    for (let p = 0; p < 50; p++) {
      files[`src/p${p}/__init__.py`] = '';
      allFiles.push(`src/p${p}/__init__.py`);
    }
    for (let i = 0; i < n; i++) {
      files[`src/p${i % 50}/m${i}.py`] = '';
      allFiles.push(`src/p${i % 50}/m${i}.py`);
    }
    const calls = [];
    for (let i = 0; i < n; i++) {
      const j = (i * 13) % n;
      calls.push([`p${j % 50}.m${j}`, `src/p${i % 50}/m${i}.py`, 'python']);
    }
    return { data: { projectRoot: ROOT, files, allFiles }, calls };
  },
  'C include directories': (n) => {
    const files = {};
    for (let i = 0; i < n; i++) files[`inc${i % 10}/h${i}.h`] = '';
    const calls = [];
    for (let i = 0; i < n; i++) calls.push([`h${(i * 13) % n}.h`, `src/f${i}.c`, 'c']);
    return { data: { projectRoot: ROOT, files, cppIncludeDirs: Array.from({ length: 10 }, (_, k) => `inc${k}`) }, calls };
  },
  'COBOL copybooks': (n) => {
    const nodes = [];
    for (let i = 0; i < n; i++) nodes.push({ id: `f${i}`, kind: 'file', name: `C${i}.cpy`, qualifiedName: `C${i}.cpy`, filePath: `cpy/C${i}.cpy`, language: 'cobol', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
    const calls = [];
    for (let i = 0; i < n; i++) calls.push([`C${(i * 13) % n}`, `app/P${i}.cbl`, 'cobol']);
    return { data: { projectRoot: ROOT, files: {}, nodes }, calls };
  },
};

function workspace(n, packages) {
  const files = {};
  const byName = [];
  for (let p = 0; p < packages; p++) byName.push([`@s/p${p}`, `packages/p${p}`]);
  for (let i = 0; i < n; i++) files[`packages/p${i % packages}/src/f${i}.ts`] = '';
  const calls = [];
  for (let i = 0; i < n; i++) {
    const j = (i * 13) % n;
    calls.push([`@s/p${j % packages}/src/f${j}`, `app/a${i}.ts`, 'typescript']);
  }
  return { data: { projectRoot: ROOT, files, workspace: { byName: { $map: byName } } }, calls };
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const sizes = opt('--sizes', '1000,4000,16000').split(',').map(Number);
  const one = Number(opt('--one', '100000'));
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const { resolveImportPathReference } = require('../dist/resolution/import-resolver.js');
  const kernel = getKernel();
  const measure = (data, calls) => {
    const json = JSON.stringify(data);
    const cj = JSON.stringify(calls);
    const ref = [];
    const port = [];
    let refFound = 0;
    let portFound = 0;
    for (let r = 0; r < 3; r++) {
      const { ctx } = referenceContext(data, { trace: false });
      const t0 = performance.now();
      refFound = 0;
      for (const [a, b, c] of calls) if (resolveImportPathReference(a, b, c, ctx) !== null) refFound++;
      ref.push(performance.now() - t0);
      const [ms, found] = kernel.debugResolveImportPathTime(json, cj);
      port.push(ms);
      portFound = found;
    }
    if (refFound !== portFound) throw new Error(`answers differ: reference ${refFound}, port ${portFound}`);
    return { ref: median(ref), port: median(port), found: refFound };
  };
  const fmt = (x) => x.toFixed(1);
  console.log(`| Shape | ${sizes.map((s) => `${s.toLocaleString('en-US')} ref / port`).join(' | ')} | last / first, ref | last / first, port |`);
  console.log(`|---|${sizes.map(() => '---').join('|')}|---|---|`);
  const all = { ...SHAPES, 'workspace (packages = files / 10): reference not linear': (n) => workspace(n, Math.max(1, n / 10)) };
  for (const [name, make] of Object.entries(all)) {
    const row = sizes.map((n) => {
      const { data, calls } = make(n);
      return measure(data, calls);
    });
    const last = row[row.length - 1];
    console.log(`| ${name} | ${row.map((r) => `${fmt(r.ref)} / ${fmt(r.port)} (${r.found})`).join(' | ')} | ${(last.ref / row[0].ref).toFixed(1)} | ${(last.port / row[0].port).toFixed(1)} |`);
  }
  // One file with `one` imports, every one of them distinct.
  const files = {};
  for (let i = 0; i < one; i++) files[`src/f${i}.ts`] = '';
  const calls = Array.from({ length: one }, (_, i) => [`./f${(i * 7) % one}`, 'src/main.ts', 'typescript']);
  const r = measure({ projectRoot: ROOT, files }, calls);
  console.log(`| one file, ${one.toLocaleString('en-US')} imports | ${fmt(r.ref)} / ${fmt(r.port)} (${r.found}) | | | | |`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
