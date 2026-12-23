#!/usr/bin/env node
// Check mode over real projects: index each one with CODEGRAPH_KERNEL_RESOLVE=check,
// so every call of every resolution function the native kernel answers is
// answered by both engines and compared field by field (src/resolution/kernel-route.ts),
// and print per function: the calls, those the gate kept in TypeScript, those the
// kernel answered, those it deferred to the reference, and the differences.
// Check mode also runs the reference on every reference the gate kept back and
// requires "not mine": the gate never keeps back a reference the function
// would have answered ("gate violations", which must be 0).
//
//   node scripts/resolve-parity.mjs [--dist <dist>] [--pool] [--keep] <project> [project…]
//
// A project is copied (without .codegraph, node_modules, .git) and indexed in a
// process of its own with the build in <dist> (default: this checkout's dist/).
// Resolution runs on one thread unless --pool (then the resolver workers count
// too: each thread appends its counts to the same file). Exits 1 on any
// difference, gate violation or kernel failure, or when an index fails.
// See docs/design/kernel-resolution.md.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
let dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
let pool = false;
let keep = false;
let branchesOut = null;
const projects = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dist') dist = resolve(args[++i]);
  else if (args[i] === '--pool') pool = true;
  else if (args[i] === '--keep') keep = true;
  // The rest of the import resolver's branch counts (CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1), every project's, written as JSON.
  else if (args[i] === '--branches') branchesOut = resolve(args[++i]);
  else projects.push(resolve(args[i]));
}
if (projects.length === 0) {
  console.error('usage: resolve-parity.mjs [--dist <dist>] [--pool] [--keep] <project> [project…]');
  process.exit(2);
}
const cli = join(dist, 'bin', 'codegraph.js');
if (!existsSync(cli)) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}

const FIELDS = ['calls', 'gated', 'answered', 'deferred', 'reference', 'failed', 'differences', 'gateViolations', 'results', 'nulls', 'trues', 'kept', 'retargeted'];
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
let bad = false;
const all = {};
const allBranches = {};
const perProject = {};

for (const project of projects) {
  const work = mkdtempSync(join(tmpdir(), 'cg-resolve-parity-'));
  const copy = join(work, basename(project));
  const stats = join(work, 'counts.jsonl');
  try {
    cpSync(project, copy, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    const t0 = Date.now();
    const run = spawnSync(process.execPath, [cli, 'init', '-y', copy], {
      cwd: copy,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      env: {
        ...process.env,
        CODEGRAPH_KERNEL_RESOLVE: 'check',
        CODEGRAPH_KERNEL_RESOLVE_STATS: stats,
        CODEGRAPH_NO_DAEMON: '1',
        CODEGRAPH_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
        CODEGRAPH_NO_UPDATE_CHECK: '1',
        ...(pool ? {} : { CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }),
        ...(branchesOut ? { CODEGRAPH_KERNEL_RESOLVE_BRANCHES: '1' } : {}),
      },
    });
    const ms = Date.now() - t0;
    if (run.status !== 0) {
      bad = true;
      console.log(`${project}: the index failed (exit ${run.status})\n${(run.stderr || '').split('\n').slice(-20).join('\n')}`);
    }
    const counts = {};
    const helpers = {};
    const defers = {};
    const branches = {};
    let threads = 0;
    if (existsSync(stats)) {
      for (const line of readFileSync(stats, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        threads++;
        const parsed = JSON.parse(line);
        for (const [h, n] of Object.entries(parsed.helpers ?? {})) helpers[h] = (helpers[h] ?? 0) + n;
        for (const [b, n] of Object.entries(parsed.branches ?? {})) branches[b] = (branches[b] ?? 0) + n;
        for (const [fn, reasons] of Object.entries(parsed.defers ?? {})) {
          for (const [why, n] of Object.entries(reasons)) {
            const key = `${fn}: ${why}`;
            defers[key] = (defers[key] ?? 0) + n;
          }
        }
        for (const [fn, c] of Object.entries(parsed.counts)) {
          counts[fn] ??= Object.fromEntries(FIELDS.map((f) => [f, 0]));
          all[fn] ??= Object.fromEntries(FIELDS.map((f) => [f, 0]));
          for (const f of FIELDS) {
            counts[fn][f] += c[f] ?? 0;
            all[fn][f] += c[f] ?? 0;
          }
        }
      }
    }
    const differences = (run.stderr || '').match(/kernel resolve check: .*/g) ?? [];
    console.log(`\n${project} (${(ms / 1000).toFixed(1)} s, ${threads} thread(s) counted${pool ? ', pool allowed' : ''})`);
    print(counts);
    // Host helpers (the name matcher's functions a port calls back) and why calls deferred.
    const helperTotal = Object.values(helpers).reduce((a, b) => a + b, 0);
    if (helperTotal > 0) console.log(`  host helper calls: ${helperTotal} (${Object.entries(helpers).sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ${n}`).join(', ')})`);
    for (const [why, n] of Object.entries(defers).sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  deferred ${n}: ${why}`);
    // The branches the ports answered through (the seam gates', the Pascal scope's), each as often as it answered.
    for (const [b, n] of Object.entries(branches).sort()) {
      console.log(`  branch ${b}: ${n}`);
      allBranches[b] = (allBranches[b] ?? 0) + n;
    }
    for (const d of differences.slice(0, 5)) console.log(`  ${d}`);
    if (Object.keys(branches).length) console.log(`  branches: ${Object.entries(branches).sort().map(([b, n]) => `${b} ${n}`).join(', ')}`);
    perProject[project] = { counts, helpers, branches, defers, ms, threads };
    for (const c of Object.values(counts)) if (c.differences || c.gateViolations || c.failed) bad = true;
    if (differences.length) bad = true;
  } finally {
    if (!keep) rmSync(work, { recursive: true, force: true });
    else console.log(`  kept ${work}`);
  }
}
if (projects.length > 1) {
  console.log('\nall projects');
  print(all);
  for (const [b, n] of Object.entries(allBranches).sort()) console.log(`  branch ${b}: ${n}`);
}
if (branchesOut) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(branchesOut, JSON.stringify({ all, allBranches, perProject }, null, 1));
}
console.log(bad ? '\nRESOLVE PARITY: DIFFERENCES' : '\nRESOLVE PARITY: no difference');
process.exit(bad ? 1 : 0);

function print(counts) {
  const names = Object.keys(counts).sort();
  if (names.length === 0) {
    console.log('  (no routed call)');
    return;
  }
  const w = Math.max(...names.map((n) => n.length));
  console.log(`  ${'function'.padEnd(w)}  ${FIELDS.map((f) => f.padStart(15)).join('')}`);
  for (const n of names) console.log(`  ${n.padEnd(w)}  ${FIELDS.map((f) => String(counts[n][f]).padStart(15)).join('')}`);
}
