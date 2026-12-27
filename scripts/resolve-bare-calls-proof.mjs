#!/usr/bin/env node
// isReceiverLessCall, isBarePhpCall and isGoBareName (src/resolution/name-matcher.ts) against their
// port in the native kernel (codegraph-kernel/src/resolve/bare_calls.rs) on real source lines, and
// the port's growth with the length of the line (docs/design/kernel-resolution.md, "Whether a call
// is written bare").
//
//   node scripts/resolve-bare-calls-proof.mjs projects [--out <file.json>] [--max-files <n>] <project…>
//       Every source file of each project (a file over 2 MB is skipped) in the extensions the
//       reference reads. Every line of the file as written (split on \r?\n), every identifier of
//       the line (at most 40 a line, the rest sampled by a generator seeded from the file's path)
//       at its own column, one left and one right, as a call and as a non-call: bareCall in the
//       file's language; barePhpCall for PHP; goBareName for Go, with the call line equal to the
//       line and, in a file that holds \r\n, once more with the two lines read both ways. Per file
//       the same questions on the first 200 lines of a CRLF copy of the text. --max-files takes
//       that many files a project, chosen by a seeded generator. Batches of 20,000 queries. Exits 1
//       on any difference; the first 10 are printed (and kept in the JSON).
//   node scripts/resolve-bare-calls-proof.mjs growth [--out <file.json>] [--sizes <n,…>] [--steps <step,…>]
//       (a size of shapes (i) and (ii) is a count of repeats of `x `; shapes (v) and (vi) have their own sizes)
//       For each step, 20,000 queries on ONE line of 200, 2,000, 20,000 and 200,000 units (--sizes
//       takes others for shapes (i) to (iv)), for six shapes: (i) the name at the column with an
//       opener after it, at the end of a line of repeats of `x` and a space; (ii) the same in the
//       middle of the line; (iii) a non-call whose name is not at the column, the line `a.b ` repeated;
//       (iv) a non-call on one unclosed double quote followed by `a ` repeated; (v) the name at the end
//       of a line of `x` repeats with no space before it (bareCall and goBareName only); (vi) the name
//       at the end of a line of blanks (every step; sizes 200, 2,000 and 20,000 only). The port's time
//       (time:<step>: the least of three readings of one frame of a batch, times the number of batches,
//       which are equal; the frame holds one batch of the same query) and the reference's
//       (the same queries, least of three). The reference at 200,000 units only when its time at
//       20,000 units was under 20 seconds. Prints milliseconds and the ratio of each size to the one
//       before. Exits 1 if the answers differ.
//
// Options: --dist <dist> (default ./dist, for the kernel loader). The reference is cut out of
// src/resolution/name-matcher.ts by name (scripts/resolve-bare-calls-lib.mjs).
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  fromText, GROWTH_SHAPES, kernelBareCall, kernelBarePhp, kernelGoBare, portGrowth, refBareCall, refBarePhp, refGoBare, refGrowth,
  referenceFromSource, rng,
} from './resolve-bare-calls-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let maxFiles = Infinity;
let sizes = [200, 2000, 20000, 200000];
let steps = ['bareCall', 'barePhpCall', 'goBareName'];
let mode = 'projects';
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--max-files') {
    maxFiles = Number(args[++i]);
    if (!Number.isInteger(maxFiles) || maxFiles < 1) {
      console.error('--max-files takes a whole number of files');
      process.exit(2);
    }
  } else if (a === '--steps') {
    steps = args[++i].split(',');
    if (steps.some((st) => !['bareCall', 'barePhpCall', 'goBareName'].includes(st))) {
      console.error('--steps takes bareCall, barePhpCall or goBareName');
      process.exit(2);
    }
  } else if (a === '--sizes') {
    sizes = args[++i].split(',').map(Number);
    if (sizes.some((n) => !Number.isInteger(n) || n < 20)) {
      console.error('--sizes takes whole numbers of units, 20 or more');
      process.exit(2);
    }
  } else if (i === 0 && (a === 'projects' || a === 'growth')) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
const modPath = join(dist, 'extraction', 'kernel', 'loader.js');
if (!existsSync(modPath)) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const { getKernel } = require(modPath);
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}
const R = referenceFromSource(readFileSync(join(here, '..', 'src', 'resolution', 'name-matcher.ts'), 'utf8'), ts);

const fmt = (n) => n.toLocaleString('en-US');
const BATCH = 20000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** The language of each extension the proof reads. */
const LANGUAGE = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro', '.go': 'go', '.php': 'php', '.py': 'python', '.rb': 'ruby',
  '.java': 'java', '.kt': 'kotlin', '.swift': 'swift', '.rs': 'rust', '.cs': 'csharp', '.dart': 'dart', '.pas': 'pascal',
  '.scala': 'scala', '.c': 'cpp', '.h': 'cpp', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
};

/** FNV-1a, a seed from a path. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------- projects

const totals = { files: 0, lines: 0, queries: { bareCall: 0, barePhpCall: 0, goBareName: 0 }, differences: 0 };
const pending = { bareCall: [], barePhpCall: [], goBareName: [] };
const pendingWhere = { bareCall: [], barePhpCall: [], goBareName: [] };
const firstDiffs = [];
let where = '';

function flush(step) {
  const buf = pending[step];
  if (buf.length === 0) return;
  let ref;
  let port;
  if (step === 'bareCall') {
    ref = refBareCall(R, buf);
    port = kernelBareCall(kernel, buf, R);
  } else if (step === 'barePhpCall') {
    ref = refBarePhp(R, buf);
    port = kernelBarePhp(kernel, buf);
  } else {
    ref = refGoBare(R, buf);
    port = kernelGoBare(kernel, buf);
  }
  totals.queries[step] += buf.length;
  if (ref.length !== port.length) throw new Error(`${step}: ${ref.length} reference answers, ${port.length} port answers`);
  for (let i = 0; i < buf.length; i++) {
    if (ref[i] === port[i]) continue;
    totals.differences++;
    const q = buf[i];
    const entry = { step, where: pendingWhere[step][i], query: q, reference: ref[i], port: port[i] };
    if (firstDiffs.length < 10) firstDiffs.push(entry);
    if (firstDiffs.length <= 10) console.log(`DIFF ${step} ${entry.where} reference ${ref[i]} port ${port[i]} query ${JSON.stringify(q).slice(0, 1500)}`);
  }
  pending[step] = [];
  pendingWhere[step] = [];
}

function add(step, q) {
  pending[step].push(q);
  pendingWhere[step].push(where);
  if (pending[step].length >= BATCH) flush(step);
}

/** The identifiers of a line: all of them, or 40 of them, sampled by the file's generator. */
function identifiersOf(line, gen) {
  const all = [];
  for (const m of line.matchAll(/[A-Za-z_$][\w$]*/g)) all.push({ name: m[0], s: m.index });
  if (all.length <= 40) return all;
  const idx = all.map((_, i) => i);
  for (let k = 0; k < 40; k++) {
    const j = k + Math.floor(gen() * (idx.length - k));
    [idx[k], idx[j]] = [idx[j], idx[k]];
  }
  return idx.slice(0, 40).sort((a, b) => a - b).map((i) => all[i]);
}

/** The questions of each line of a file (or of its CRLF copy). */
function askLines(lines, rel, language, ext, crlf, gen, count) {
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (count) totals.lines++;
    where = `${rel}:${li + 1}`;
    for (const { name, s } of identifiersOf(line, gen)) {
      for (const column of [s, s - 1, s + 1]) {
        for (const calls of [true, false]) {
          add('bareCall', { calls, name, language, line, column });
          if (ext === '.php') add('barePhpCall', { calls, name, language, line, column });
          if (ext === '.go') {
            add('goBareName', { language, calls, name, callLine: line, line, column });
            if (crlf) add('goBareName', { language, calls, name, column, ...fromText(`${line}\r\n`) });
          }
        }
      }
    }
  }
}

/** A file: its own lines, then the first 200 lines of its CRLF copy. */
function checkFile(root, file, language, ext) {
  const rel = relative(root, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const crlf = text.includes('\r\n');
  const fileGen = rng(fnv1a(rel));
  totals.files++;
  askLines(lines, rel, language, ext, crlf, fileGen, true);
  askLines(lines.slice(0, 200), `${rel} (CRLF copy)`, language, ext, true, fileGen, false);
}

function* walk(dir) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && LANGUAGE[extname(e.name)] !== undefined) yield p;
  }
}

function projects() {
  const per = [];
  for (const root of rest) {
    const t0 = Date.now();
    const before = { files: totals.files, lines: totals.lines, queries: { ...totals.queries }, differences: totals.differences };
    let files = [];
    for (const f of walk(root)) if (statSync(f).size <= MAX_FILE_BYTES) files.push(f);
    if (files.length > maxFiles) {
      const idx = files.map((_, i) => i);
      const g = rng(fnv1a(root));
      for (let k = 0; k < maxFiles; k++) {
        const j = k + Math.floor(g() * (idx.length - k));
        [idx[k], idx[j]] = [idx[j], idx[k]];
      }
      files = idx.slice(0, maxFiles).sort((a, b) => a - b).map((i) => files[i]);
    }
    for (const f of files) {
      const ext = extname(f);
      const language = LANGUAGE[ext];
      checkFile(root, f, language, ext);
    }
    for (const step of ['bareCall', 'barePhpCall', 'goBareName']) flush(step);
    const row = {
      project: basename(root),
      files: totals.files - before.files,
      lines: totals.lines - before.lines,
      queries: {
        bareCall: totals.queries.bareCall - before.queries.bareCall,
        barePhpCall: totals.queries.barePhpCall - before.queries.barePhpCall,
        goBareName: totals.queries.goBareName - before.queries.goBareName,
      },
      differences: totals.differences - before.differences,
      seconds: Math.round((Date.now() - t0) / 100) / 10,
    };
    per.push(row);
    console.log(
      `${row.project}: ${fmt(row.files)} files, ${fmt(row.lines)} lines, queries bareCall ${fmt(row.queries.bareCall)}, ` +
        `barePhpCall ${fmt(row.queries.barePhpCall)}, goBareName ${fmt(row.queries.goBareName)}, ${row.differences} differences, ${row.seconds} s`,
    );
  }
  return per;
}

// ---------------------------------------------------------------- growth

const f = (x) => (x === null ? 'skipped' : x.toFixed(2));
const ratio = (a, b) => (a === null || b === null || a === 0 ? 'n/a' : (b / a).toFixed(1));

function growth() {
  const rows = [];
  for (const step of steps) {
    for (const shape of GROWTH_SHAPES) {
      if (shape.steps && !shape.steps.includes(step)) continue;
      const cells = [];
      let refAt20k = null;
      for (const n of shape.sizes ?? sizes) {
        const q = shape.make(n);
        const port = portGrowth(R, kernel, step, q);
        // The reference at 200,000 units only when its time at 20,000 units was under 20 seconds.
        const refWanted = n < 200000 || (refAt20k !== null && refAt20k < 20000);
        const ref = refWanted ? refGrowth(R, step, q) : null;
        if (n === 20000 && ref) refAt20k = ref.ms;
        if (ref && port.answers.some((a) => a !== ref.answer)) {
          totals.differences++;
          console.log(`DIFF growth ${step} (${shape.id}) at ${n} units: reference ${ref.answer}, port answers ${JSON.stringify(port.answers.slice(0, 3))} (first three)`);
        }
        cells.push({ units: n, port_ms: port.ms, ref_ms: ref ? ref.ms : null, batches: port.batches, answer: ref ? ref.answer : null });
      }
      rows.push({ step, shape: shape.id, what: shape.what, cells });
      const portLine = cells.map((c, i) => `${fmt(c.units)} units ${f(c.port_ms)}${i === 0 ? '' : ` (x${ratio(cells[i - 1].port_ms, c.port_ms)})`}`);
      const refLine = cells.map((c, i) => {
        const r = i === 0 || c.ref_ms === null || cells[i - 1].ref_ms === null ? '' : ` (x${ratio(cells[i - 1].ref_ms, c.ref_ms)})`;
        return `${fmt(c.units)} units ${f(c.ref_ms)}${r}`;
      });
      console.log(`${step} (${shape.id}) ${shape.what}`);
      console.log(`  port ms: ${portLine.join(', ')}`);
      console.log(`  ref ms : ${refLine.join(', ')}`);
    }
  }
  return rows;
}

// ---------------------------------------------------------------- run

const t0 = Date.now();
let result;
if (mode === 'projects') result = projects();
else result = growth();
const summary = {
  mode, node: process.version, v8: process.versions.v8, flags: process.execArgv, seconds: Math.round((Date.now() - t0) / 1000),
  maxFiles: Number.isFinite(maxFiles) ? maxFiles : null, totals, result, differences: firstDiffs,
};
console.log(JSON.stringify({ mode, totals, seconds: summary.seconds }));
if (out) writeFileSync(out, JSON.stringify(summary, null, 1));
process.exit(totals.differences > 0 ? 1 : 0);
