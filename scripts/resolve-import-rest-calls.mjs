// The rest of the import resolver's functions that an index calls seldom or never (an index asks no sync
// scope; `moduleDefaultExport` runs in a sync, `reachesAmbientModule` only for a
// guess that lands in a `declare module`), asked in check mode through a real
// resolver's own context after an index: both engines on every call, compared
// (a difference throws), the route's counts printed.
//
//   node scripts/resolve-import-rest-calls.mjs [--per-function N] <project> [project…]
//
// The calls: `moduleDefaultExport` of every JS-family file under its language;
// `reachesAmbientModule` of every declaration a declaration file's `declare
// module` holds, asked from a sample of the files of the project by its name
// and as a member of each of their bindings; `isBoundToOutOfRepoImport` and
// `importBindingTail` of every import binding of a sample of the files; the
// Python sync scopes on file sets drawn from the project (each file, each
// package, a sample, every one) and the fingerprint.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);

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

export async function callProject(root, { perFunction = 5000, seed = 1 } = {}) {
  Object.assign(process.env, { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' });
  const { CodeGraph } = require('../dist/index.js');
  const ir = require('../dist/resolution/import-resolver.js');
  const route = require('../dist/resolution/kernel-route.js');
  const { ambientModuleDeclarations } = require('../dist/resolution/ambient-modules.js');
  const work = mkdtempSync(path.join(tmpdir(), 'cg-rest-calls-'));
  const copy = path.join(work, path.basename(root));
  cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
  const rand = rng(seed);
  let cg;
  const errors = [];
  try {
    cg = await CodeGraph.init(copy, { index: true });
    const resolver = cg.resolver;
    const ctx = resolver.context;
    process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
    route.resetKernelRouteCounts();
    const tryCall = (f) => {
      try {
        f();
      } catch (e) {
        if (errors.length < 10) errors.push(String(e).split('\n')[0]);
      }
    };
    const files = ctx.getAllFiles();
    const lang = new Map();
    for (const f of files) {
      const node = ctx.getNodesInFile(f).find((n) => n.kind === 'file');
      if (node) lang.set(f, node.language);
    }
    const sample = (a, n) => (a.length <= n ? a : a.filter(() => rand() < n / a.length));
    // moduleDefaultExport
    for (const f of sample(files.filter((f) => ir.isJsFamilyFile(f)), perFunction)) tryCall(() => ir.moduleDefaultExport(f, lang.get(f) ?? 'typescript', ctx));
    // reachesAmbientModule
    const decls = ambientModuleDeclarations(ctx);
    const jsFiles = files.filter((f) => /\.[cm]?[jt]sx?$/i.test(f));
    let asked = 0;
    for (const [id, specifier] of decls) {
      if (asked > perFunction) break;
      const n = ctx.getNodeById(id);
      if (!n) continue;
      for (const f of sample(jsFiles, 6)) {
        const maps = ctx.getImportMappings(f, lang.get(f) ?? 'typescript');
        const names = [n.name, ...maps.slice(0, 3).map((m) => `${m.localName}.${n.name}`)];
        for (const name of names) {
          for (const kind of ['references', 'calls', 'instantiates']) {
            const ref = { fromNodeId: `file:${f}`, referenceName: name, referenceKind: kind, line: 1 + Math.floor(rand() * 40), column: 0, filePath: f, language: lang.get(f) ?? 'typescript' };
            tryCall(() => ir.reachesAmbientModule(ref, specifier, n.filePath, ctx));
            asked++;
          }
        }
      }
    }
    // Bindings: out-of-repo and tails.
    for (const f of sample(files, Math.ceil(perFunction / 10))) {
      const language = lang.get(f);
      if (!language) continue;
      for (const m of ctx.getImportMappings(f, language).slice(0, 10)) {
        for (const kind of ['extends', 'calls', 'imports']) {
          const ref = { fromNodeId: `file:${f}`, referenceName: m.localName, referenceKind: kind, line: 1, column: 0, filePath: f, language };
          tryCall(() => ir.isBoundToOutOfRepoImport({ ...ref }, ctx));
          tryCall(() => ir.importBindingTail({ ...ref }, ctx));
          tryCall(() => ir.importBindingTail({ ...ref, referenceName: `${m.localName}.get` }, ctx));
        }
      }
    }
    // Python's sync scopes.
    const py = files.filter((f) => f.endsWith('.py'));
    if (py.length) {
      const inits = py.filter((f) => /(?:^|\/)__init__\.py$/.test(f));
      const sets = [...sample(py, 200).map((f) => [f]), ...inits.slice(0, 100).map((f) => [f]), sample(py, py.length / 10), py];
      for (const s of sets) {
        tryCall(() => ir.pythonReopenScope({ ...ctx }, s));
        tryCall(() => ir.pythonRootFingerprint({ ...ctx }));
        tryCall(() => ir.pythonScriptModuleScope(ctx, s));
        resolver.clearCaches();
        tryCall(() => ir.pythonPackageImporters(ctx, s.filter((f) => /__init__\.py$/.test(f))));
      }
    }
    return { counts: route.kernelRouteCounts(), helpers: route.kernelHelperCounts(), defers: route.kernelDeferralReasons(), branches: route.restBranchCounts(), errors };
  } finally {
    cg?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--per-function');
  const perFunction = at >= 0 ? Number(args.splice(at, 2)[1]) : 5000;
  const out = args.indexOf('--json');
  const jsonOut = out >= 0 ? args.splice(out, 2)[1] : null;
  const all = {};
  let bad = 0;
  const FNS = ['moduleDefaultExport', 'reachesAmbientModule', 'isBoundToOutOfRepoImport', 'importBindingTail', 'pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters'];
  for (const root of args.map((a) => path.resolve(a))) {
    const t0 = Date.now();
    const r = await callProject(root, { perFunction });
    console.log(`${root} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const fn of FNS) {
      const c = r.counts[fn];
      if (!c) continue;
      console.log(`  ${fn.padEnd(26)} calls ${String(c.calls).padStart(7)} gated ${String(c.gated).padStart(6)} answered ${String(c.answered).padStart(7)} deferred ${String(c.deferred).padStart(5)} differences ${c.differences} gateViolations ${c.gateViolations} failed ${c.failed}`);
      const t = (all[fn] ??= { calls: 0, gated: 0, answered: 0, deferred: 0, differences: 0, gateViolations: 0 });
      for (const k of Object.keys(t)) t[k] += c[k];
      bad += c.differences + c.gateViolations + c.failed;
    }
    if (Object.keys(r.branches).length) console.log(`  branches: ${Object.entries(r.branches).sort().map(([b, n]) => `${b} ${n}`).join(', ')}`);
    for (const [fn, reasons] of Object.entries(r.defers)) for (const [why, n] of Object.entries(reasons)) console.log(`  deferred ${n}: ${fn}: ${why}`);
    for (const e of r.errors) console.log(`  ERROR ${e}`);
    bad += r.errors.length;
    if (jsonOut) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(jsonOut, JSON.stringify({ root, counts: r.counts, branches: r.branches, helpers: r.helpers }) + '\n');
    }
  }
  console.log('all projects');
  for (const [fn, c] of Object.entries(all)) console.log(`  ${fn.padEnd(26)} ${JSON.stringify(c)}`);
  console.log(bad === 0 ? 'CALLS: no difference' : 'CALLS: DIFFERENCES');
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
