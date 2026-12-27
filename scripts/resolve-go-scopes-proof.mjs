#!/usr/bin/env node
// name-matcher.ts's Go scope functions (blankGoCode, the scope index, goScopesOf, goLocalDecl,
// goRedeclared, and the text part of goRefQualification) held to their port in the native kernel
// (codegraph-kernel/src/resolve/go_scopes.rs) on real Go projects and on random texts, and timed as a
// file grows (docs/design/kernel-resolution.md, "Go's scopes and qualification").
//
//   node scripts/resolve-go-scopes-proof.mjs projects [--out <file.json>] <project…>
//       Every .go file of each project (a file over 4 MB is skipped), in four forms: as written, with
//       CRLF line ends, and two damaged copies (cut at a random unit; one `}` dropped), the damage
//       chosen by a seeded generator from the file's path. Per form: blankGoCode; the scope index of
//       the blanked text; goScopesOf for every name the index declares (at most 400 a file, the rest
//       sampled); goLocalDecl at 60 token starts of every declared name and at each declaration's own
//       place; goRedeclared at every position of 50 sampled names; goWrittenQualifier for 200 sampled
//       identifiers, each at its own line and column, one column left and one right.
//   node scripts/resolve-go-scopes-proof.mjs random [--count <n>] [--seed <s>] [--out <file.json>]
//       Random texts of 1 to 60 tokens of the lib's vocabulary, with the same comparisons at every
//       token start, for every name the index declares and every identifier.
//   node scripts/resolve-go-scopes-proof.mjs growth [--sizes 0.3,1.2,3.9] [--cap <seconds>] [--only <shape,…>] [--out <file.json>]
//       Each growth shape (GO_SHAPES) at each size, in MB of text: the port's scope index (time:goScopes)
//       and its 20,000 goLocalDecl questions spread over the text (time:goLocalDecl), median of three
//       inside the kernel; the reference's index at the smallest size only. A size is not run when the
//       shape's index at the size before took more than --cap seconds.
//   node scripts/resolve-go-scopes-proof.mjs square [--out <file.json>]
//       Five shapes, each timed alone at three sizes to show how the reference's time grows with the size,
//       the reference and the port inside the kernel, median of three (the reference's first reading
//       alone when it passes --cap): one line of "s" repeated (blankGoCode); 3,000 declarations of x followed
//       by 3,000 case lines (goScopesOf); a statement, a dot and blank lines (goScopesOf); a declaration
//       group that never closes, "var (" on each of n lines (goScopesOf); and functions that each declare b
//       and call it, at 2,500, 5,000 and 10,000 functions, the reference timed as goScopesOf once and then
//       every question of every `b.` (goLocalDecl), the port as time:goLocalDecl. Each shape's answers are
//       compared with the reference's at its smallest size. Each step's exponent is computed from the
//       unrounded readings; a step whose smaller reading is under one millisecond is marked underFloor.
//       With --smoke: the two smaller sizes of each shape, compared with the reference, and no timing.
//
// Options: --dist <dist> (default ./dist; the kernel's loader is read from there). The reference is
// src/resolution/name-matcher.ts, or the file CODEGRAPH_GO_SCOPE_REFERENCE names. Exits 1 on any
// difference or error.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GO_SHAPES, asCrlf, declaredNamesOf, frameLocal, frameNames, frameTexts, goDamage, joinedLines, kernelBlank, kernelLocalDecl,
  kernelQualifier, kernelRedeclared, kernelScopes, kernelScopesOf, kernelTime, lineStartsOf, pickSample, placeOf, randomText,
  refLocalDecl, refQualifier, refRedeclared, refScopesJson, refScopesOf, referenceFromSource, rng, spreadLocalQueries, tokenStarts,
  // @ts-expect-error: an ES module script without types.
} from './resolve-go-scopes-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const args = process.argv.slice(2);
let dist = join(repo, 'dist');
let out = null;
let count = 200_000;
let seed = 1;
let sizes = [0.3, 1.2, 3.9];
let cap = 60;
let only = null;
let smoke = false;
let mode = 'projects';
const rest = [];
const labels = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--count') count = Number(args[++i]);
  else if (a === '--seed') seed = Number(args[++i]);
  else if (a === '--sizes') sizes = args[++i].split(',').map(Number);
  else if (a === '--cap') cap = Number(args[++i]);
  else if (a === '--only') only = new Set(args[++i].split(','));
  else if (a === '--smoke') smoke = true;
  else if (i === 0 && ['projects', 'random', 'growth', 'square'].includes(a)) mode = a;
  else {
    rest.push(resolve(a));
    labels.push(a);
  }
}

const require = createRequire(import.meta.url);
const ts = require('typescript');
const REFERENCE_SOURCE = process.env.CODEGRAPH_GO_SCOPE_REFERENCE ?? join(repo, 'src', 'resolution', 'name-matcher.ts');
const R = referenceFromSource(readFileSync(REFERENCE_SOURCE, 'utf8'), ts);
const loader = join(dist, 'extraction', 'kernel', 'loader.js');
if (!existsSync(loader)) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const { getKernel } = require(loader);
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}

const fmt = (n) => n.toLocaleString('en-US');
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const KINDS = ['blank', 'index', 'scopesOf', 'localDecl', 'redeclared', 'qualifier'];
const totals = { files: 0, forms: 0, comparisons: 0, differences: 0, errors: 0 };
const byKind = Object.fromEntries(KINDS.map((k) => [k, { comparisons: 0, differences: 0 }]));
/** Where the comparison in hand is: the project, the file, the form, and the text the kernel was handed. */
const where = { project: '', file: '', form: '', text: '' };
/** The first three differing comparisons, each with its whole text (written beside --out). */
const samples = [];
let shown = 0;

function note(kind, query, ref, port) {
  totals.differences++;
  byKind[kind].differences++;
  if (samples.length < 3) samples.push({ kind, project: where.project, file: where.file, form: where.form, text: where.text, query, ref, port });
  if (shown++ < 20) console.log(`DIFF ${kind} ${where.project} ${where.file} ${where.form} ${JSON.stringify(query).slice(0, 300)}`);
}

/** Each element of two answers compared as JSON strings; describe(i) gives the query that asked element i. */
function compareEach(kind, refs, ports, describe) {
  if (refs.length !== ports.length) {
    totals.comparisons++;
    byKind[kind].comparisons++;
    note(kind, { length: [refs.length, ports.length] }, null, null);
    return;
  }
  for (let i = 0; i < refs.length; i++) {
    totals.comparisons++;
    byKind[kind].comparisons++;
    if (JSON.stringify(refs[i]) === JSON.stringify(ports[i])) continue;
    note(kind, describe(i), refs[i], ports[i]);
  }
}

/** Answers asked in batches of at most this many questions, so no frame is large. */
const BATCH = 20_000;

/**
 * Every comparison on one form of a text. `all` asks every token start, every name, every redeclaration
 * position and every identifier (the random texts); otherwise the sampling of the projects' forms.
 */
function checkForm(F, label, all, rand) {
  totals.forms++;
  where.form = label;
  where.text = F;
  // blankGoCode of the form, then the scope index of its blanked text (the reference's answer on both sides).
  const bRef = R.blankGoCode(F);
  compareEach('blank', [bRef], kernelBlank(kernel, [F]), () => ({ what: 'blankGoCode' }));
  where.text = bRef;
  const idx = R.readGoScopes(bRef);
  compareEach('index', [refScopesJson(R, bRef, false)], kernelScopes(kernel, [bRef]), () => ({ what: 'index' }));
  const names = [...idx.decls.keys()];
  const scopeNames = all || names.length <= 400 ? names : pickSample(rand, names, 400);
  if (scopeNames.length > 0) {
    compareEach('scopesOf', refScopesOf(R, bRef, scopeNames), kernelScopesOf(kernel, bRef, scopeNames), (i) => ({ name: scopeNames[i] }));
  }
  // goLocalDecl reads the index of the lines joined with `\n` (the reference's goScopeIndex).
  const J = joinedLines(F);
  where.text = J;
  const starts = lineStartsOf(J);
  const idxJ = R.readGoScopes(R.blankGoCode(J));
  const tok = tokenStarts(J);
  let batch = [];
  const flush = () => {
    if (batch.length === 0) return;
    const qs = batch;
    batch = [];
    compareEach('localDecl', refLocalDecl(R, J, qs), kernelLocalDecl(kernel, J, qs), (i) => ({ name: qs[i][0], line: qs[i][1], column: qs[i][2] }));
  };
  for (const [name, decls] of idxJ.decls) {
    const places = all ? tok : Array.from({ length: Math.min(60, tok.length) }, () => tok[Math.floor(rand() * tok.length)]);
    for (const k of places) {
      const [line, column] = placeOf(starts, k);
      batch.push([name, line, column]);
    }
    for (const d of decls) {
      const [line, column] = placeOf(starts, d.at);
      batch.push([name, line, column]);
    }
    if (batch.length >= BATCH) flush();
  }
  flush();
  // goRedeclared at every position of 50 sampled names (every name for `all`), on the blanked text.
  where.text = bRef;
  const redNames = all ? names : names.length <= 50 ? names : pickSample(rand, names, 50);
  const rq = [];
  for (const name of redNames) {
    const len = idx.decls.get(name).length;
    for (let k = 0; k < len; k++) rq.push([name, k]);
  }
  for (let s = 0; s < rq.length; s += BATCH) {
    const qs = rq.slice(s, s + BATCH);
    compareEach('redeclared', refRedeclared(R, bRef, qs), kernelRedeclared(kernel, bRef, qs), (i) => ({ name: qs[i][0], position: qs[i][1] }));
  }
  // goWrittenQualifier for identifiers of the joined text, each at its own line and column, and one either side.
  where.text = J;
  const lines = J.split('\n');
  const idRe = /[A-Za-z_]\w*/g;
  const picked = [];
  let seen = 0;
  for (let m = idRe.exec(J); m !== null; m = idRe.exec(J)) {
    seen++;
    if (all || picked.length < 200) picked.push([m[0], m.index]);
    else {
      const j = Math.floor(rand() * seen);
      if (j < 200) picked[j] = [m[0], m.index];
    }
  }
  const qual = [];
  picked.forEach(([name, k], n) => {
    const [line, column] = placeOf(starts, k);
    const text = lines[line - 1];
    const imports = n % 5 === 4;
    for (const c of [column, column - 1, column + 1]) qual.push({ name, imports, line: text, column: c });
  });
  for (let s = 0; s < qual.length; s += BATCH) {
    const qs = qual.slice(s, s + BATCH);
    compareEach('qualifier', refQualifier(R, qs), kernelQualifier(kernel, qs), (i) => ({ query: qs[i] }));
  }
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith('.go')) yield p;
  }
}

function guarded(fn) {
  try {
    fn();
  } catch (err) {
    totals.errors++;
    note('index', { error: String(err && err.message ? err.message : err) }, null, null);
  }
}

function projects() {
  const per = [];
  rest.forEach((root, p) => {
    const label = labels[p];
    const before = { ...totals };
    const t0 = Date.now();
    let files = 0;
    for (const f of walk(root)) {
      if (statSync(f).size > 4 * 1024 * 1024) continue;
      files++;
      totals.files++;
      where.project = label;
      where.file = relative(root, f);
      const text = readFileSync(f, 'utf8');
      const s = fnv1a(where.file) + seed;
      const [cut, dropped] = goDamage(text, rng(s));
      const forms = [['as written', text], ['CRLF', asCrlf(text)], ['cut', cut], ['one } dropped', dropped]];
      forms.forEach(([name, F], i) => guarded(() => checkForm(F, name, false, rng(s * 31 + i + 1))));
    }
    const row = { project: label, files, ms: Date.now() - t0 };
    for (const k of ['forms', 'comparisons', 'differences', 'errors']) row[k] = totals[k] - before[k];
    per.push(row);
    console.log(`${label}: ${fmt(row.files)} files, ${fmt(row.forms)} forms, ${fmt(row.comparisons)} comparisons, ${row.differences} differences, ${row.errors} errors (${row.ms} ms)`);
  });
  return per;
}

function random() {
  const rand = rng(seed);
  for (let k = 0; k < count; k++) {
    const n = 1 + Math.floor(rand() * 60);
    where.project = 'random';
    where.file = `text ${k}`;
    const F = randomText(rand, n);
    guarded(() => checkForm(F, 'random', true, rand));
    if (k % 20_000 === 19_999) console.log(`${fmt(k + 1)} random texts, ${totals.comparisons} comparisons, ${totals.differences} differences, ${totals.errors} errors`);
  }
  return { texts: count };
}

function shapeText(make, mb) {
  const n = Math.round(mb * 1024 * 1024);
  return make(n).slice(0, Math.max(n, 0));
}

function timeIt(f) {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
}

/**
 * The exponent of growth between two measured sizes (1 = linear), from the unrounded readings. NaN when a
 * reading is not positive or the two sizes are the same.
 */
function exponent(first, last, sFirst, sLast) {
  if (!(first > 0) || !(last > 0) || sLast === sFirst) return NaN;
  return Math.log(last / first) / Math.log(sLast / sFirst);
}

/**
 * One step of a series: its exponent, and `underFloor: true` when the smaller of its two readings is under one
 * millisecond (the timer's floor is near there, so the exponent of that step is a rough figure).
 */
function step(first, last, sFirst, sLast) {
  const s = { exponent: exponent(first, last, sFirst, sLast) };
  if (Math.min(first, last) < 1) s.underFloor = true;
  return s;
}

function growth() {
  const rows = [];
  for (const [shape, make] of Object.entries(GO_SHAPES)) {
    if (only && !only.has(shape)) continue;
    const row = { shape, sizes: [], refIndexMs: null, refReps: 0 };
    where.project = 'growth';
    where.file = shape;
    // Held to the reference on a sixteenth of the first size first, as the port's answer is held on each size below.
    const probe = shapeText(make, sizes[0] / 16);
    where.form = 'probe';
    where.text = probe;
    compareEach('index', [refScopesJson(R, probe, false)], kernelScopes(kernel, [probe]), () => ({ shape, what: 'probe index' }));
    let skipping = false;
    for (const mb of sizes) {
      const text = shapeText(make, mb);
      if (skipping) {
        row.sizes.push({ mb, units: text.length, skipped: true });
        continue;
      }
      const names = declaredNamesOf(text, 50);
      const qs = spreadLocalQueries(text, names, 20_000);
      const frameI = frameTexts([text]);
      const frameL = frameLocal(text, qs);
      const idx = [];
      const loc = [];
      for (let k = 0; k < 3; k++) {
        idx.push(kernelTime(kernel, 'goScopes', frameI));
        if (idx[idx.length - 1] > cap * 1000) break;
      }
      for (let k = 0; k < 3; k++) {
        loc.push(kernelTime(kernel, 'goLocalDecl', frameL));
        if (loc[loc.length - 1] > cap * 1000) break;
      }
      const cell = { mb, units: text.length, reps: idx.length, index: median(idx), questions: median(loc), names: names.length };
      row.sizes.push(cell);
      if (cell.index > cap * 1000) skipping = true;
      if (mb === sizes[0]) {
        where.form = `${mb} MB`;
        where.text = text;
        const rt = [];
        for (let k = 0; k < 3; k++) {
          rt.push(timeIt(() => R.readGoScopes(text)));
          if (rt[rt.length - 1] > cap * 1000) break;
        }
        row.refIndexMs = median(rt);
        row.refReps = rt.length;
        compareEach('index', [refScopesJson(R, text, false)], kernelScopes(kernel, [text]), () => ({ shape, what: `index at ${mb} MB` }));
      }
    }
    rows.push(row);
    const sum = summaryRow(row);
    console.log(JSON.stringify(sum) + (sum.near ? " (near the timer's floor)" : ''));
  }
  return rows;
}

function summaryRow(row) {
  const measured = row.sizes.filter((c) => !c.skipped);
  const f = measured[0];
  const l = measured[measured.length - 1];
  const idx = f && l && f !== l ? step(f.index, l.index, f.mb, l.mb) : { exponent: NaN };
  const qs = f && l && f !== l ? step(f.questions, l.questions, f.mb, l.mb) : { exponent: NaN };
  return {
    shape: row.shape,
    index: row.sizes.map((c) => (c.skipped ? 'skipped' : c.index.toFixed(1))),
    questions: row.sizes.map((c) => (c.skipped ? 'skipped' : c.questions.toFixed(1))),
    refIndexMs: row.refIndexMs === null ? null : row.refIndexMs.toFixed(1),
    exponent: { index: idx, questions: qs },
    flag: idx.exponent > 1.25 || qs.exponent > 1.25 ? 'GROWS FASTER THAN THE SIZE' : '',
    near: Boolean(idx.underFloor || qs.underFloor) || undefined,
  };
}

/** Every occurrence of `name.` in `text` as the [name, line, column] of its first unit: the questions a dotted use asks. */
function dotOccurrences(text, name) {
  const starts = lineStartsOf(text);
  const out = [];
  const re = new RegExp(`\\b${name}\\.`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const [line, column] = placeOf(starts, m.index);
    out.push([name, line, column]);
  }
  return out;
}

/**
 * Five shapes, each timed alone at three sizes to show how the reference's time grows with the size (median of
 * three; one reading when a reading passes the cap): the reference, and the port inside the kernel.
 * Each shape's answers are compared at its smallest size first.
 */
function square() {
  const shapes = [
    {
      name: 'blankGoCode: one line of "s" repeated (units)',
      sizes: [200_000, 400_000, 800_000],
      make: (n) => '"s" '.repeat(Math.ceil(n / 4)).slice(0, n),
      ref: (t) => R.blankGoCode(t),
      port: (t) => kernelTime(kernel, 'goBlank', frameTexts([t])),
      same: (t) => compareEach('blank', [R.blankGoCode(t)], kernelBlank(kernel, [t]), () => ({ what: 'blankGoCode, square' })),
    },
    {
      name: 'goScopesOf for x: 3,000 declarations of x, then 3,000 case lines (n)',
      sizes: [300, 1500, 3000],
      make: (n) => `func f() {\n${'\tx := 1\n'.repeat(n)}\tswitch x {\n${'\tcase 1:\n'.repeat(n)}\t}\n}\n`,
      ref: (t) => R.goScopesOf(R.readGoScopes(t), 'x'),
      port: (t) => kernelTime(kernel, 'goScopesOf', frameNames(t, ['x'])),
      same: (t) => compareEach('scopesOf', refScopesOf(R, t, ['x']), kernelScopesOf(kernel, t, ['x']), () => ({ what: 'goScopesOf, square' })),
    },
    {
      name: 'goScopesOf for x: a statement, a dot, then n blank lines (n)',
      sizes: [2000, 10000, 20000],
      make: (n) => `func f() {\n\tx := f().${'\n'.repeat(n)}\tuse(x)\n}\n`,
      ref: (t) => R.goScopesOf(R.readGoScopes(t), 'x'),
      port: (t) => kernelTime(kernel, 'goScopesOf', frameNames(t, ['x'])),
      same: (t) => compareEach('scopesOf', refScopesOf(R, t, ['x']), kernelScopesOf(kernel, t, ['x']), () => ({ what: 'goScopesOf, square' })),
    },
    {
      name: 'goScopesOf for x: a declaration group that never closes, "var (" on each of n lines (lines)',
      sizes: [2000, 10000, 20000],
      make: (n) => 'var (\n'.repeat(n),
      ref: (t) => R.goScopesOf(R.readGoScopes(t), 'x'),
      port: (t) => kernelTime(kernel, 'goScopesOf', frameNames(t, ['x'])),
      same: (t) => compareEach('scopesOf', refScopesOf(R, t, ['x']), kernelScopesOf(kernel, t, ['x']), () => ({ what: 'goScopesOf, square' })),
    },
    {
      name: 'goLocalDecl for b: functions that each declare b and call it (functions)',
      sizes: [2500, 5000, 10000],
      make: (n) => Array.from({ length: n }, (_, i) => `func F${i}(p *T) {\n\tb := newB(p)\n\tb.Add(p)\n\tb.Done()\n}\n`).join(''),
      ref: (t) => {
        const questions = dotOccurrences(t, 'b');
        const index = R.readGoScopes(R.blankGoCode(t));
        R.goScopesOf(index, 'b');
        const ctx = { getFileLines: () => t.split('\n') };
        return questions.map(([name, line, column]) => R.goLocalDecl(name, { filePath: 'f.go', line, column }, ctx));
      },
      port: (t) => kernelTime(kernel, 'goLocalDecl', frameLocal(t, dotOccurrences(t, 'b'))),
      same: (t) => {
        const questions = dotOccurrences(t, 'b');
        compareEach('localDecl', refLocalDecl(R, t, questions), kernelLocalDecl(kernel, t, questions), () => ({ what: 'goLocalDecl, square' }));
      },
    },
  ];
  const rows = [];
  for (const s of shapes) {
    if (smoke) {
      // The two smaller sizes, each compared with the reference; no timing.
      for (const n of s.sizes.slice(0, 2)) s.same(s.make(n));
      rows.push({ shape: s.name, smoke: true, sizes: s.sizes.slice(0, 2) });
      console.log(JSON.stringify(rows[rows.length - 1]));
      continue;
    }
    const cells = [];
    s.sizes.forEach((n, i) => {
      const text = s.make(n);
      if (i === 0) s.same(text);
      const refs = [];
      for (let k = 0; k < 3; k++) {
        refs.push(timeIt(() => s.ref(text)));
        if (refs[refs.length - 1] > cap * 1000) break;
      }
      const ports = [];
      for (let k = 0; k < 3; k++) ports.push(s.port(text));
      cells.push({ n, units: text.length, ref: median(refs), refReps: refs.length, port: median(ports) });
    });
    const f = cells[0];
    const l = cells[cells.length - 1];
    const steps = [];
    for (let i = 1; i < cells.length; i++) {
      const a = cells[i - 1];
      const b = cells[i];
      steps.push({ from: a.n, to: b.n, ref: step(a.ref, b.ref, a.n, b.n), port: step(a.port, b.port, a.n, b.n) });
    }
    const row = {
      shape: s.name,
      cells,
      steps,
      exponent: { ref: exponent(f.ref, l.ref, f.n, l.n), port: exponent(f.port, l.port, f.n, l.n) },
    };
    rows.push(row);
    const near = steps.some((s2) => s2.ref.underFloor || s2.port.underFloor);
    console.log(JSON.stringify(row) + (near ? " (near the timer's floor)" : ''));
  }
  return rows;
}

const t0 = Date.now();
let result;
if (mode === 'projects') result = projects();
else if (mode === 'random') result = random();
else if (mode === 'growth') result = growth();
else if (mode === 'square') result = square();
const summary = { mode, node: process.version, seed, count, sizes, cap, totals, byKind, seconds: Math.round((Date.now() - t0) / 1000), result };
console.log(JSON.stringify({ mode, totals, byKind, seconds: summary.seconds }));
if (out) {
  writeFileSync(out, JSON.stringify(summary, null, 1));
  if (samples.length > 0) writeFileSync(`${out}.differences.json`, JSON.stringify(samples, null, 1));
}
process.exit(totals.differences + totals.errors > 0 ? 1 : 0);
