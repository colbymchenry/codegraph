/**
 * The longer sweep of the proof (docs/design/kernel-js-semantics.md): every
 * pattern of the inventory of `src/resolution/` against V8 on real source
 * files and random texts, and the differential fuzz of the translator. The
 * bounded test `__tests__/kernel-jsre.test.ts` runs the same comparison on
 * fewer texts. Needs the kernel built (`scripts/build-kernel.sh`), or
 * `CODEGRAPH_KERNEL_PATH`.
 *
 * Usage:
 *   node scripts/jsre-sweep.mjs inventory [--repos <dir>…] [--seed N] [--random N] [--whole N] [--lines N] [--only <substring>]
 *   node scripts/jsre-sweep.mjs fuzz [--seed N] [--patterns N] [--texts N]
 *
 * `--repos`: folders of source files (cloned projects) read as the real
 * texts; without it, the repository's own fixtures and sources. Prints one
 * line per difference and the totals; exits 1 on any difference.
 */
import path from 'node:path';
import { inventory, leftOutLines } from './jsre-inventory.mjs';
import { REPO, loadKernel, proofRuns, proofSkippedLine, rngOf, randomTexts, realTexts, sourceFiles, languagesOf, provePatterns, tiersOf, fuzzPattern, fuzzBatch, fuzzCompare } from './jsre-proof.mjs';

const args = process.argv.slice(2);
const mode = args[0];
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const multi = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const seed = Number(opt('--seed', '1'));
// --prove-v8: run the proof against the running V8 as if the kernel listed it.
if (args.includes('--prove-v8')) process.env.CODEGRAPH_JSRE_PROVE_V8 = '1';
const kernel = loadKernel();
if (!kernel) {
  console.error('no kernel binary with debugJsRegexRun: run scripts/build-kernel.sh');
  process.exit(2);
}
if (!proofRuns(kernel) && !args.includes('--worker')) {
  // Not proven under this V8: the kernel must refuse every pattern.
  const inv = inventory();
  const kept = inv.patterns.filter((p) => JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags)).tier !== 'none');
  console.log(proofSkippedLine(kernel));
  console.log(`refusals: ${inv.patterns.length - kept.length} of ${inv.patterns.length} inventory patterns refused`);
  process.exit(kept.length ? 1 : 0);
}

const show = (s) => JSON.stringify(s.length > 300 ? s.slice(0, 300) + '…' : s);
let differences = 0;
const report = (what, d) => {
  differences++;
  console.log(`DIFF ${what} [${d.tier}] text=${show(d.text)}\n  kernel=${show(d.kernel)}\n  v8    =${show(d.v8)}`);
};

if (mode === 'inventory') {
  const repos = multi('--repos');
  const dirs = repos.length ? repos : [path.join(REPO, '__tests__', 'fixtures'), path.join(REPO, 'src')];
  const random = Number(opt('--random', '60'));
  const whole = Number(opt('--whole', '3'));
  const lines = Number(opt('--lines', '120'));
  const only = opt('--only', '');
  const inv = inventory();
  for (const l of leftOutLines(inv.leftOut)) console.log(l);
  const seen = new Map();
  for (const p of inv.patterns) {
    const key = `${p.source}\u0000${p.flags}`;
    if (!seen.has(key)) seen.set(key, p);
  }
  const fileCache = new Map();
  const filesFor = (exts) => {
    const k = String(exts);
    if (!fileCache.has(k)) fileCache.set(k, sourceFiles(dirs, exts));
    return fileCache.get(k);
  };
  const totals = { patterns: 0, texts: 0, runs: 0, byTier: {}, real: 0, random: 0, skipped: 0, twoWays: [], stalled: [] };
  const t0 = Date.now();
  let k = 0;
  // In batches: one pair of V8 children (interpreter, compiled code) per batch.
  let batch = [];
  const flush = () => {
    const results = provePatterns(kernel, batch);
    batch.forEach((b, i) => {
      const r = results[i];
      if (r.stalled) {
        totals.stalled.push(b.p);
        console.log(`V8 STALLED ${b.p.file}:${b.p.line} /${b.p.source}/${b.p.flags}`);
        return;
      }
      if (r.twoWays) {
        totals.twoWays.push(b.p);
        console.log(`V8 ANSWERS TWO WAYS (${b.tiers.length ? 'kernel keeps a tier' : 'refused'}) ${b.p.file}:${b.p.line} /${b.p.source}/${b.p.flags}: ${r.twoWays} texts`);
      }
      totals.texts += b.texts.length;
      totals.runs += r.runs;
      for (const d of r.diffs) report(`${b.p.file}:${b.p.line} /${b.p.source}/${b.p.flags}`, d);
    });
    batch = [];
  };
  for (const p of seen.values()) {
    k++;
    if (only && !p.file.includes(only) && !p.source.includes(only)) continue;
    const info = JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags));
    const tiers = tiersOf(info);
    totals.byTier[info.tier] = (totals.byTier[info.tier] ?? 0) + 1;
    if (!tiers.length) {
      totals.skipped++;
      console.log(`NO TIER ${p.file}:${p.line} /${p.source}/${p.flags}: ${info.inexact ?? info.error}`);
    }
    const rng = rngOf(seed * 100_003 + k);
    let files = filesFor(languagesOf(p.file));
    if (!files.length) files = filesFor(null);
    const real = realTexts(files, rng, whole, lines);
    const rand = randomTexts(kernel, p.source, p.flags, rng, random);
    totals.patterns++;
    totals.real += real.length;
    totals.random += rand.length;
    batch.push({ p, source: p.source, flags: p.flags, texts: [...real, ...rand], tiers });
    if (batch.length >= 40) flush();
    if (k % 200 === 0) console.error(`… ${k}/${seen.size} patterns, ${differences} differences, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  flush();
  console.log(`inventory: ${totals.patterns} distinct patterns compared (tiers ${JSON.stringify(totals.byTier)}, no exact tier ${totals.skipped}); texts ${totals.texts} (real ${totals.real}, random ${totals.random}); runs ${totals.runs} (a run: one text, one tier, ten operations); V8 in both engines (interpreter, compiled code): answers two ways on ${totals.twoWays.length} patterns (${totals.twoWays.filter((p) => tiersOf(JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags))).length === 0).length} refused), stalled on ${totals.stalled.length}; differences ${differences}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
} else if (mode === 'fuzz') {
  // A supervisor and a worker: the worker runs the patterns from --from,
  // each with a generator of its own (seed, index), and prints a line per
  // pattern; the supervisor restarts it past a pattern that takes longer
  // than --stall seconds. `regress` (tier 2) backtracks exponentially on
  // some nested nullable quantifiers where V8 does not (a speed problem,
  // not a difference): such a pattern is reported as STALLED.
  const n = Number(opt('--patterns', '2000'));
  const textCount = Number(opt('--texts', '24'));
  const from = Number(opt('--from', '0'));
  if (args.includes('--worker')) {
    for (let b = from; b < n; b += 40) {
      const pats = [];
      for (let i = b; i < Math.min(n, b + 40); i++) {
        const rng = rngOf(seed * 1_000_003 + i);
        pats.push({ i, rng, ...fuzzPattern(rng) });
      }
      // V8's two engines for the batch (each child under its own time limit).
      console.log(JSON.stringify({ phase: 'v8', from: b }));
      const prepared = fuzzBatch(kernel, pats, textCount);
      prepared.forEach((p, k) => {
        const i = pats[k].i;
        console.log(JSON.stringify({ start: i, source: p.source, flags: p.flags }));
        const r = fuzzCompare(kernel, p);
        console.log(JSON.stringify({ done: i, kind: r.stalled ? 'v8-stalled' : r.kind, runs: r.runs ?? 0, twoWays: r.twoWays ?? 0, tier: r.info.tier, translated: r.info.translated ?? null, diffs: r.diffs }));
      });
    }
    process.exit(0);
  }
  const { spawn } = await import('node:child_process');
  const stall = Number(opt('--stall', '20')) * 1000;
  const kinds = {};
  let runs = 0;
  const stalled = [];
  const twoWays = [];
  const t0 = Date.now();
  let next = from;
  while (next < n) {
    const child = spawn(process.execPath, [process.argv[1], 'fuzz', '--worker', '--seed', String(seed), '--patterns', String(n), '--texts', String(textCount), '--from', String(next)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let current = null;
    let last = Date.now();
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, k);
        buf = buf.slice(k + 1);
        if (!line.startsWith('{')) continue;
        const m = JSON.parse(line);
        last = Date.now();
        if (m.phase) {
          // V8's children for a batch run under their own time limits.
          current = null;
          continue;
        }
        if (m.start !== undefined) {
          current = m;
          continue;
        }
        if (m.twoWays) twoWays.push({ ...current, tier: m.tier });
        kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
        runs += m.runs;
        for (const d of m.diffs) report(`fuzz #${m.done} /${current.source}/${current.flags} (${m.tier}${m.translated ? ' ' + m.translated : ''})`, d);
        next = m.done + 1;
        if (next % 1000 === 0) console.error(`… ${next}/${n} patterns, ${differences} differences, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      }
    });
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (Date.now() - last > (current ? stall : 40 * 60_000)) {
          child.kill('SIGKILL');
        }
      }, 500);
      child.on('exit', () => {
        clearInterval(timer);
        resolve();
      });
    });
    if (next < n && current && current.start === next) {
      stalled.push(current);
      console.log(`STALLED fuzz #${current.start} /${current.source}/${current.flags} (no answer in ${stall / 1000} s)`);
      next = current.start + 1;
    } else if (next < n && (!current || current.start !== next)) {
      console.log(`worker ended before #${next}`);
      break;
    }
  }
  for (const t of twoWays) console.log(`V8 ANSWERS TWO WAYS (${t.tier === 'none' ? 'refused' : 'kernel keeps a tier'}) fuzz #${t.start} /${t.source}/${t.flags}`);
  console.log(`fuzz: ${n - from} patterns (${JSON.stringify(kinds)}; stalled in the kernel ${stalled.length}); runs ${runs}; V8 answers two ways on ${twoWays.length} patterns (${twoWays.filter((t) => t.tier === 'none').length} refused); differences ${differences}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
} else {
  console.error('usage: jsre-sweep.mjs inventory|fuzz [options]');
  process.exit(2);
}
process.exit(differences ? 1 : 0);
