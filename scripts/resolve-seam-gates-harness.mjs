#!/usr/bin/env node
// The seam gates (type-parameters.ts, override-parameters.ts,
// python-overloads.ts, swift-type-visibility.ts) on whole projects, in one
// process with the built dist/:
//
//   node scripts/resolve-seam-gates-harness.mjs projects <fixture.json> [--crlf] [--dist <dist>]
//     Each project of the fixture (`{"projects": [{"name", "files": {path: text}}]}`)
//     is written to a temporary folder (with every line end `\r\n` under
//     --crlf) and indexed with CODEGRAPH_KERNEL_RESOLVE=check: every call of a
//     routed function runs both engines and is compared
//     (src/resolution/kernel-route.ts). The override pass's filter is run by
//     both engines too, call by call (below). Prints one JSON line: per
//     project and in all, the route's counts per function, the branches the
//     kernel answered by, and the override calls.
//
//   node scripts/resolve-seam-gates-harness.mjs override <project…> [--dist <dist>] [--check]
//     Each project is copied (without .codegraph, node_modules, .git) and
//     indexed (the route on, or in check mode with --check); every call of
//     the override pass's filter (`overrideFilter(ctx)(base, methods)`) is
//     answered by the reference and by the kernel's port of it on the same
//     context and compared: the methods kept, in order, by identity. Prints
//     the calls, those where the filter dropped a method, and the differences.
//
// Exits 1 on any difference, gate violation, kernel failure or failed index.
import { createRequire } from 'node:module';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const mode = args.shift();
let dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
let crlf = false;
let check = false;
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dist') dist = resolve(args[++i]);
  else if (args[i] === '--crlf') crlf = true;
  else if (args[i] === '--check') check = true;
  else rest.push(args[i]);
}
// The route is opt-in: `override` without --check indexes with the route on (=1), not in check mode.
process.env.CODEGRAPH_KERNEL_RESOLVE = mode === 'projects' || check ? 'check' : '1';
process.env.CODEGRAPH_NO_DAEMON = '1';
process.env.CODEGRAPH_TELEMETRY = '0';
process.env.DO_NOT_TRACK = '1';
process.env.CODEGRAPH_NO_UPDATE_CHECK = '1';
process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';

const require = createRequire(import.meta.url);
const { CodeGraph } = require(join(dist, 'index.js'));
const route = require(join(dist, 'resolution', 'kernel-route.js'));
const overrides = require(join(dist, 'resolution', 'override-parameters.js'));
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
getKernel()?.resolveSeamBranchCounting?.(true);

/** The override filter's calls of one project: both engines, compared. */
const ov = { filters: 0, calls: 0, drops: 0, differences: 0, crossLanguage: 0, csharp: 0, first: null, kernelEntries: [0, 0] };
const reference = overrides.overrideFilter;
const live = [];
overrides.overrideFilter = (ctx) => {
  const want = reference(ctx);
  const kernel = route.kernelOverrideFilter(ctx);
  live.push(kernel);
  ov.filters++;
  return (base, methods) => {
    const kept = want(base, methods);
    const places = kernel.call(base, methods);
    ov.calls++;
    if (kept.length < methods.length) ov.drops++;
    if (methods.some((m) => m.language !== base.language)) ov.crossLanguage++;
    if (base.language === 'csharp') ov.csharp++;
    const got = places.map((k) => methods[k]);
    if (got.length !== kept.length || got.some((m, i) => m !== kept[i])) {
      ov.differences++;
      ov.first ??= { base: base.id, methods: methods.map((m) => m.id), reference: kept.map((m) => m.id), kernel: got.map((m) => m?.id) };
    }
    return kept;
  };
};

function writeProject(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, crlf ? text.replace(/\r?\n/g, '\r\n') : text);
  }
}

async function index(root) {
  route.resetKernelRouteCounts();
  getKernel()?.debugResolveSeamBranches?.(true);
  Object.assign(ov, { filters: 0, calls: 0, drops: 0, differences: 0, crossLanguage: 0, csharp: 0, first: null, kernelEntries: [0, 0] });
  let error = null;
  const differences = [];
  const t0 = Date.now();
  try {
    const cg = await CodeGraph.init(root, { index: true });
    cg.close();
  } catch (e) {
    error = String(e?.stack ?? e);
    if (/KernelResolveDifference/.test(error)) differences.push(error.split('\n')[0]);
  }
  for (const k of live.splice(0)) {
    const [a, b] = k.drop();
    ov.kernelEntries[0] += a;
    ov.kernelEntries[1] += b;
  }
  const branches = JSON.parse(getKernel()?.debugResolveSeamBranches?.(true) ?? '{}');
  return { ms: Date.now() - t0, error, differences, counts: route.kernelRouteCounts(), branches, override: { ...ov } };
}

const FIELDS = ['calls', 'gated', 'answered', 'deferred', 'reference', 'failed', 'differences', 'gateViolations', 'results', 'nulls', 'trues', 'kept', 'retargeted'];
function add(into, counts) {
  for (const [fn, c] of Object.entries(counts)) {
    into[fn] ??= Object.fromEntries(FIELDS.map((f) => [f, 0]));
    for (const f of FIELDS) into[fn][f] += c[f] ?? 0;
  }
}

const out = { projects: [], all: {}, branches: {}, override: { calls: 0, drops: 0, differences: 0, filters: 0 }, bad: false };
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
const list = mode === 'projects' ? JSON.parse(readFileSync(rest[0], 'utf8')).projects : rest.map((p) => ({ name: basename(p), dir: resolve(p) }));
for (const p of list) {
  const work = mkdtempSync(join(tmpdir(), 'cg-seam-gates-'));
  const root = join(work, 'p');
  try {
    if (p.files) {
      mkdirSync(root, { recursive: true });
      writeProject(root, p.files);
    } else cpSync(p.dir, root, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    const r = await index(root);
    add(out.all, r.counts);
    for (const [b, n] of Object.entries(r.branches)) out.branches[b] = (out.branches[b] ?? 0) + n;
    for (const f of ['calls', 'drops', 'differences', 'filters']) out.override[f] += r.override[f];
    const bad = !!r.error || r.override.differences > 0 || Object.values(r.counts).some((c) => c.differences || c.gateViolations || c.failed);
    if (bad) out.bad = true;
    out.projects.push({ name: p.name, ms: r.ms, error: r.error && r.error.slice(0, 2000), override: r.override, bad, ...(bad ? { counts: r.counts } : {}) });
    if (mode === 'override') console.error(`${p.name}: ${r.override.calls} calls, ${r.override.drops} dropping, ${r.override.crossLanguage} across languages, ${r.override.differences} differences (${(r.ms / 1000).toFixed(1)} s)`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
process.stdout.write(JSON.stringify(out) + '\n');
process.exit(out.bad ? 1 : 0);
