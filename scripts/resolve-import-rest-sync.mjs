// Python's sync scopes (the rest of the import resolver: pythonRootFingerprint, pythonReopenScope,
// pythonScriptModuleScope, pythonPackageImporters) run only when a sync sees
// Python files change. This edits real projects and syncs them in check mode
// (CODEGRAPH_KERNEL_RESOLVE=check: every call answered by both engines and
// compared, a difference throws), in one process per project:
//
//   node scripts/resolve-import-rest-sync.mjs [--syncs N] [--seed S] [--crlf] <project> [project…]
//
// Each round picks one edit at random: a module added (in a package, beside a
// script, at the top), renamed or deleted; an `__init__.py` edited (an import
// added or taken out, a re-export, emptied) or added; a script edited so that it
// defines or stops defining what its importers take; a tool configuration
// (pytest.ini, pyproject.toml, setup.cfg) added, edited or removed. Prints the
// counts of every routed function over the syncs, and exits 1 on a difference.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const SKIP = new Set(['.codegraph', 'node_modules', '.git', '.venv', 'venv', '__pycache__']);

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

function pyFiles(dir, rel = '') {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...pyFiles(path.join(dir, e.name), r));
    else if (e.name.endsWith('.py')) out.push(r);
  }
  return out;
}

export async function syncProject(root, { syncs = 50, seed = 1, crlf = false, log = () => {} } = {}) {
  const env = { CODEGRAPH_KERNEL_RESOLVE: 'check', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };
  Object.assign(process.env, env);
  const { CodeGraph } = require('../dist/index.js');
  const route = require('../dist/resolution/kernel-route.js');
  const work = mkdtempSync(path.join(tmpdir(), 'cg-rest-sync-'));
  const copy = path.join(work, path.basename(root));
  cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const nl = crlf ? '\r\n' : '\n';
  const write = (rel, text) => {
    mkdirSync(path.dirname(path.join(copy, rel)), { recursive: true });
    writeFileSync(path.join(copy, rel), text.replace(/\n/g, nl));
  };
  const totals = {};
  const add = () => {
    for (const [fn, c] of Object.entries(route.kernelRouteCounts())) {
      const t = (totals[fn] ??= { calls: 0, gated: 0, answered: 0, deferred: 0, differences: 0, gateViolations: 0, failed: 0 });
      for (const k of Object.keys(t)) t[k] += c[k] ?? 0;
    }
    route.resetKernelRouteCounts();
  };
  let cg;
  const kinds = {};
  let failures = 0;
  try {
    route.resetKernelRouteCounts();
    cg = await CodeGraph.init(copy, { index: true });
    add();
    for (let i = 0; i < syncs; i++) {
      const files = pyFiles(copy);
      if (files.length === 0) break;
      const inits = files.filter((f) => /(?:^|\/)__init__\.py$/.test(f));
      const mods = files.filter((f) => !/(?:^|\/)__init__\.py$/.test(f));
      const kind = pick(['addModule', 'rename', 'delete', 'editInit', 'addInit', 'editScript', 'toolConfig', 'addModule', 'editInit']);
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      if (kind === 'addModule') {
        const dir = path.posix.dirname(pick(files));
        write(`${dir === '.' ? '' : `${dir}/`}rest_added_${i}.py`, `def added_${i}():\n    return ${i}\n\nclass Added${i}:\n    pass\n`);
      } else if (kind === 'rename' && mods.length) {
        const f = pick(mods);
        renameSync(path.join(copy, f), path.join(copy, f.replace(/\.py$/, `_moved${i}.py`)));
      } else if (kind === 'delete' && mods.length > 3) {
        rmSync(path.join(copy, pick(mods)));
      } else if (kind === 'editInit' && inits.length) {
        const f = pick(inits);
        const text = readFileSync(path.join(copy, f), 'utf8');
        const sibling = pick(files.filter((x) => path.posix.dirname(x) === path.posix.dirname(f) && x !== f)) ?? null;
        const name = sibling ? path.posix.basename(sibling, '.py') : 'nothing';
        const edits = [`${text}\nfrom .${name} import *\n`, `${text}\nfrom . import ${name}\n`, text.split('\n').slice(0, -3).join('\n'), '', `${text}\n__all__ = ["${name}"]\n`];
        write(f, pick(edits));
      } else if (kind === 'addInit') {
        const dir = path.posix.dirname(pick(files));
        write(`${dir === '.' ? '' : `${dir}/`}__init__.py`, '');
      } else if (kind === 'editScript' && mods.length) {
        const f = pick(mods);
        const text = readFileSync(path.join(copy, f), 'utf8');
        write(f, rand() < 0.5 ? `${text}\ndef rest_extra_${i}():\n    return 1\n` : text.replace(/^def (\w+)/m, 'def renamed_$1'));
      } else {
        const cfg = pick(['pytest.ini', 'pyproject.toml', 'setup.cfg']);
        const dir = pick(['src', 'lib', path.posix.dirname(pick(files))]);
        if (existsSync(path.join(copy, cfg)) && rand() < 0.3) rmSync(path.join(copy, cfg));
        else if (cfg === 'pytest.ini') write(cfg, `[pytest]\npythonpath = ${dir}\n`);
        else if (cfg === 'setup.cfg') write(cfg, `[options]\npackage_dir =\n    = ${dir}\n`);
        else write(cfg, `${existsSync(path.join(copy, cfg)) ? readFileSync(path.join(copy, cfg), 'utf8') : ''}\n[tool.pytest.ini_options]\npythonpath = ["${dir}"]\n`);
      }
      try {
        await cg.sync();
      } catch (e) {
        failures++;
        log(`  sync ${i} (${kind}): ${String(e).split('\n')[0]}`);
      }
      add();
    }
  } finally {
    cg?.close();
    rmSync(work, { recursive: true, force: true });
  }
  return { totals, kinds, failures };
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
  const syncs = Number(opt('--syncs', '50'));
  const seed = Number(opt('--seed', '1'));
  const ci = args.indexOf('--crlf');
  const crlf = ci >= 0;
  if (crlf) args.splice(ci, 1);
  let bad = 0;
  const all = {};
  for (const root of args.map((a) => path.resolve(a))) {
    const t0 = Date.now();
    const r = await syncProject(root, { syncs, seed, crlf, log: console.log });
    console.log(`${root}: ${syncs} syncs (${Object.entries(r.kinds).map(([k, n]) => `${k} ${n}`).join(', ')}), ${((Date.now() - t0) / 1000).toFixed(1)} s, ${r.failures} failed`);
    for (const fn of ['pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters', 'importBindingTail', 'isBoundToOutOfRepoImport']) {
      const c = r.totals[fn];
      if (!c) continue;
      console.log(`  ${fn.padEnd(26)} calls ${String(c.calls).padStart(7)} gated ${String(c.gated).padStart(6)} answered ${String(c.answered).padStart(7)} deferred ${String(c.deferred).padStart(5)} differences ${c.differences} gateViolations ${c.gateViolations} failed ${c.failed}`);
      const t = (all[fn] ??= { calls: 0, gated: 0, answered: 0, deferred: 0, differences: 0 });
      for (const k of Object.keys(t)) t[k] += c[k];
    }
    bad += r.failures;
    for (const c of Object.values(r.totals)) bad += c.differences + c.gateViolations + c.failed;
  }
  console.log('all projects');
  for (const [fn, c] of Object.entries(all)) console.log(`  ${fn.padEnd(26)} ${JSON.stringify(c)}`);
  // Branch counts of the kernel's side (CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1), every project together.
  const branches = require('../dist/resolution/kernel-route.js').restBranchCounts();
  if (Object.keys(branches).length) console.log('  branches: ' + Object.entries(branches).sort().map(([k, n]) => `${k} ${n}`).join(', '));
  console.log(bad === 0 ? 'SYNC: no difference' : 'SYNC: DIFFERENCES');
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
