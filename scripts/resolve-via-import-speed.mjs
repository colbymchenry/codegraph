// resolveViaImport's speed, route on against off (reported, not a gate).
//
//   node scripts/resolve-via-import-speed.mjs [--rounds 5] calls <project>
//     every reference resolveViaImport is asked during an index (recorded, the
//     route off), asked again of the resolver's own context with its caches
//     cleared each round (so both engines' memos start empty), rounds
//     alternating off and on; the medians, and the route's counts of the last
//     `on` round (host helper calls among them);
//   node scripts/resolve-via-import-speed.mjs [--rounds 3] index <project>
//     a whole index (`codegraph init`, one resolution thread) of a fresh copy,
//     route off against on, alternating; the medians.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

async function calls(root, rounds) {
  const { CodeGraph } = require('../dist/index.js');
  const ir = require('../dist/resolution/import-resolver.js');
  const { withRouteMode, kernelRouteCounts, kernelHelperCounts, resetKernelRouteCounts } = require('../dist/resolution/kernel-route.js');
  process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
  process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
  process.env.CODEGRAPH_NO_DAEMON = '1';
  const work = mkdtempSync(path.join(tmpdir(), 'cg-via-speed-'));
  const copy = path.join(work, path.basename(root));
  cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
  const refs = [];
  const original = ir.resolveViaImport;
  ir.resolveViaImport = (ref, context) => {
    refs.push({ ...ref });
    return original(ref, context);
  };
  let cg;
  try {
    cg = await CodeGraph.init(copy, { index: true });
  } finally {
    ir.resolveViaImport = original;
  }
  try {
    const resolver = cg.resolver;
    const ctx = resolver.context;
    const time = (mode) => {
      if (mode === 'off') process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
      else delete process.env.CODEGRAPH_KERNEL_RESOLVE;
      resolver.clearCaches();
      resetKernelRouteCounts();
      let found = 0;
      const t0 = performance.now();
      withRouteMode(() => {
        for (const r of refs) if (ir.resolveViaImport({ ...r }, ctx) !== null) found++;
      });
      return { ms: performance.now() - t0, found, counts: kernelRouteCounts().resolveViaImport, helpers: kernelHelperCounts() };
    };
    const on = [];
    const off = [];
    let last;
    let lastOff;
    for (let r = 0; r < rounds; r++) {
      lastOff = time('off');
      off.push(lastOff.ms);
      last = time('on');
      on.push(last.ms);
    }
    const helpers = Object.values(last.helpers).reduce((a, b) => a + b, 0);
    console.log(`${root}: ${refs.length} references, ${last.found} resolved (off: ${lastOff.found}); off ${med(off).toFixed(1)} ms, on ${med(on).toFixed(1)} ms (medians of ${rounds}); on: ${JSON.stringify(last.counts)}; host helper calls ${helpers} (${(helpers / Math.max(refs.length, 1)).toFixed(3)} a reference) ${JSON.stringify(last.helpers)}`);
  } finally {
    cg.close();
    rmSync(work, { recursive: true, force: true });
  }
}

function index(root, rounds) {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'dist', 'bin', 'codegraph.js');
  const once = (mode) => {
    const work = mkdtempSync(path.join(tmpdir(), 'cg-via-index-'));
    const copy = path.join(work, path.basename(root));
    cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) });
    const env = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' };
    if (mode === 'off') env.CODEGRAPH_KERNEL_RESOLVE = '0';
    else delete env.CODEGRAPH_KERNEL_RESOLVE;
    const t0 = performance.now();
    const r = spawnSync(process.execPath, [cli, 'init', '-y', copy], { cwd: copy, env, encoding: 'utf8', maxBuffer: 1 << 28 });
    const ms = performance.now() - t0;
    rmSync(work, { recursive: true, force: true });
    if (r.status !== 0) throw new Error(`index failed (${mode}): ${(r.stderr || '').slice(-2000)}`);
    return ms;
  };
  const on = [];
  const off = [];
  for (let r = 0; r < rounds; r++) {
    off.push(once('off'));
    on.push(once('on'));
  }
  console.log(`${root}: whole index, one resolution thread: off ${med(off).toFixed(0)} ms, on ${med(on).toFixed(0)} ms (medians of ${rounds}; off ${off.map((x) => x.toFixed(0)).join(', ')}; on ${on.map((x) => x.toFixed(0)).join(', ')})`);
}

const args = process.argv.slice(2);
const ri = args.indexOf('--rounds');
const rounds = ri >= 0 ? Number(args.splice(ri, 2)[1]) : 0;
const [mode, project] = args;
if (mode === 'calls') await calls(path.resolve(project), rounds || 5);
else if (mode === 'index') index(path.resolve(project), rounds || 3);
else {
  console.error('usage: resolve-via-import-speed.mjs [--rounds N] calls|index <project>');
  process.exit(2);
}
