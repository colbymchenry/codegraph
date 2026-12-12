// rust-scopes.ts (src/resolution/rust-scopes.ts) against its port in the native kernel
// (codegraph-kernel/src/resolve/rust_scopes.rs), function against function
// (docs/design/kernel-resolution.md, "Rust scopes"). Each text is read by both, and every query
// asked of both; the answers compare as text (scripts/resolve-rust-scopes-lib.mjs). The module's
// patterns hold no lookahead, so V8 answers them one way in either regexp engine, and the
// reference runs in this process.
//
//   node scripts/resolve-rust-scopes-proof.mjs projects [--out <file.json>] [--every-name] <project…>
//       Every .rs file of each project, as written, with CRLF line ends, and six damaged copies;
//       the queries of queriesFor on each. With --every-name, each file as written alone, with
//       every name it binds asked at every token start too (at most 500,000 pairs a file).
//   node scripts/resolve-rust-scopes-proof.mjs enumerate [--only <alphabet,…>] [--n <n>]
//       Every text of up to N tokens of each alphabet (ALPHABETS), side by side and one space
//       apart, and the binding alphabet's inside a function's body (`wrapped`); every query at
//       every offset, for every bound name.
//   node scripts/resolve-rust-scopes-proof.mjs grammar [--limit <n>]
//       Every text of the scope grammar, each gap as nothing, a space, a line end (at most --limit
//       a template, spread evenly; default 200,000).
//   node scripts/resolve-rust-scopes-proof.mjs random [--count <n>] [--seed <s>]
//       Random texts of up to 60 tokens of the vocabulary and units a scanner might mistake.
//   node scripts/resolve-rust-scopes-proof.mjs leaves [--count <n>] [--seed <s>]
//       blankRustCode, splitRustTopLevel and rustBoundsOf on random texts of their vocabulary.
//   node scripts/resolve-rust-scopes-proof.mjs growth [--sizes 0.3,1.2,3.9] [--cap <seconds>] [--only <shape,…>]
//       readRustScopes with its bindings read, and 2,000 queries of each kind, on generated
//       shapes at each size: the reference (this process) and the port (inside the kernel),
//       median of three interleaved; a size is skipped for the reference when its last time
//       grown with the square of the size passes --cap seconds (default 20; probes at a
//       thirty-second and a sixteenth of the first size are taken, the second counting as the last).
//   node scripts/resolve-rust-scopes-proof.mjs speed <project…>
//       Every .rs file of each project: the reference, the port inside the kernel, and the port
//       through the debug entry (medians of five).
//
// Options: --dist <dist> (default ./dist); --modes auto,always,never (the port's ways of answering
// held to the reference, all three by default: its own choice of walk, the walks' tables always,
// the reference's own procedure for every walk, search and trim). Exits 1 on any difference.
// Needs a build (npm run build) and the kernel (scripts/build-kernel.sh).
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALPHABETS, GRAMMAR, SEPARATORS, crlf, damaged, enumerate, enumerationSize, frame, grammarTexts, kernelAnswers, kernelBlank, kernelBounds,
  kernelSplit, kernelTime, queriesFor, randomBoundText, randomText, refAnswer, refBounds, rng,
} from './resolve-rust-scopes-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let only = null;
let count = 1_000_000;
let seed = 1;
let sizes = [0.3, 1.2, 3.9];
let cap = 20;
let nmax = null;
let limit = 200_000;
let everyName = false;
let mode = 'projects';
// The port's three ways of answering, each held to the reference: its own choice of walk, the
// walks' tables always, and the reference's own procedure for every walk, search and trim.
let modes = ['', 'always', 'never'];
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--limit') limit = Number(args[++i]);
  else if (a === '--every-name') everyName = true;
  else if (a === '--modes') modes = args[++i].split(',').map((m) => (m === 'auto' ? '' : m));
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--only') only = new Set(args[++i].split(','));
  else if (a === '--count') count = Number(args[++i]);
  else if (a === '--seed') seed = Number(args[++i]);
  else if (a === '--sizes') sizes = args[++i].split(',').map(Number);
  else if (a === '--cap') cap = Number(args[++i]);
  else if (a === '--n') nmax = Number(args[++i]);
  else if (i === 0 && ['projects', 'enumerate', 'grammar', 'random', 'leaves', 'growth', 'speed'].includes(a)) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
if (!existsSync(join(dist, 'resolution', 'rust-scopes.js'))) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const mod = require(join(dist, 'resolution', 'rust-scopes.js'));
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}
const fmt = (n) => n.toLocaleString('en-US');

/** The counts of a run, and its first differences. */
const tally = { texts: 0, queries: 0, bound: 0, refThrew: 0, notExact: 0, diffs: 0 };
const firstDiffs = [];

function countQueries(q) {
  return (q.block?.length ?? 0) + (q.impl?.length ?? 0) + (q.fn?.length ?? 0) + (q.at?.length ?? 0) + (q.binds?.length ?? 0);
}

/** Compare a batch: the reference's answer against the port's, under each mode asked. */
function compare(texts, queries, label, modes = ['']) {
  const refs = texts.map((t, i) => refAnswer(mod, t, queries[i]));
  for (const m of modes) {
    const port = kernelAnswers(kernel, texts, queries, m);
    texts.forEach((t, i) => {
      if (port[i] === refs[i]) return;
      // "Not exact": the port answered null for the bindings where the reference read them.
      const p = JSON.parse(port[i]);
      const r = JSON.parse(refs[i]);
      if (p.bindings === null && r.bindings !== null && JSON.stringify({ ...p, bindings: 0, at: 0, binds: 0 }) === JSON.stringify({ ...r, bindings: 0, at: 0, binds: 0 })) {
        if (m === '') tally.notExact++;
        return;
      }
      tally.diffs++;
      if (firstDiffs.length < 20) firstDiffs.push({ label, mode: m, text: t, queries: queries[i], ref: refs[i].slice(0, 4000), port: port[i].slice(0, 4000) });
    });
  }
  for (let i = 0; i < texts.length; i++) {
    tally.texts++;
    tally.queries += countQueries(queries[i]);
    // The answer's own `bindings` (the scopes' object holds a `"bindings":null` of its own).
    const own = refs[i].slice(refs[i].lastIndexOf('"bindings":') + 11);
    if (own.startsWith('null')) tally.refThrew++;
    else if (own.startsWith('[[')) tally.bound++;
  }
}

/** Batches of texts and queries, compared as they fill. */
function batcher(label, modes, maxUnits = 400_000, maxTexts = 256) {
  let texts = [];
  let queries = [];
  let units = 0;
  const flush = () => {
    if (texts.length) compare(texts, queries, label, modes);
    texts = [];
    queries = [];
    units = 0;
  };
  return {
    add(t, q) {
      texts.push(t);
      queries.push(q);
      units += t.length;
      if (units >= maxUnits || texts.length >= maxTexts) flush();
    },
    flush,
  };
}

function report(what, extra = '') {
  console.log(`${what}: ${fmt(tally.texts)} texts, ${fmt(tally.queries)} queries, ${fmt(tally.bound)} with bindings, ${fmt(tally.refThrew)} where the reference threw, ${fmt(tally.notExact)} not exact, ${fmt(tally.diffs)} differences${extra}`);
  if (out) writeFileSync(out, JSON.stringify({ what, tally, firstDiffs }, null, 1));
  if (firstDiffs.length) console.log(JSON.stringify(firstDiffs.slice(0, 3), null, 1));
  if (tally.diffs) process.exitCode = 1;
}

function rustFiles(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === 'target') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) rustFiles(p, acc);
    else if (e.isFile() && e.name.endsWith('.rs')) acc.push(p);
  }
  return acc;
}

// ---------------------------------------------------------------------------

if (mode === 'projects') {
  const rnd = rng(seed);
  for (const project of rest) {
    const files = rustFiles(project);
    const before = { ...tally };
    const b = batcher(project, modes);
    for (const f of files) {
      if (statSync(f).size > 4_000_000) continue;
      const text = readFileSync(f, 'utf8');
      // With --every-name, each file as written alone, every bound name at every token start.
      const variants = everyName ? [text] : [text, crlf(text), ...damaged(text, rnd)];
      variants.forEach((t, k) => b.add(t, queriesFor(mod, t, rnd, k === 0 ? { everyName, cap: 500_000 } : { stride: 23, extra: 32 })));
    }
    b.flush();
    console.log(`${project}: ${fmt(files.length)} files, ${fmt(tally.texts - before.texts)} texts, ${fmt(tally.queries - before.queries)} queries, ${fmt(tally.diffs - before.diffs)} differences, ${fmt(tally.notExact - before.notExact)} not exact`);
  }
  report('projects');
}

if (mode === 'enumerate') {
  // [name, N, joiner, the alphabet when the name is no alphabet's, a text around each one].
  const plan = [
    ['vocab', 4, ''],
    ['vocab', 3, ' '],
    ['binding', 5, ' '],
    ['binding', 5, ''],
    ['item', 5, ' '],
    ['closure', 5, ''],
    ['lexical', 6, ''],
    // The binding vocabulary inside a function's body, where a `let` has a block to be in.
    ['wrapped', 5, ' ', 'binding', ['fn f(a: u8) { ', ' }']],
    ['wrapped', 5, '', 'binding', ['fn f(a: u8) { ', ' }']],
  ];
  for (const [name, n0, sep, alphabetName, wrap] of plan) {
    if (only && !only.has(name)) continue;
    const n = nmax ?? n0;
    const alphabet = ALPHABETS[alphabetName ?? name];
    const before = { ...tally };
    const t0 = Date.now();
    const b = batcher(`${name}/${JSON.stringify(sep)}`, modes, 400_000, 2000);
    const rnd = rng(seed);
    for (const inner of enumerate(alphabet, n, sep)) {
      const t = wrap ? wrap[0] + inner + wrap[1] : inner;
      // Every offset, for every bound name.
      const q = queriesFor(mod, t, rnd, { stride: 1, extra: 0, every: true });
      q.bindings = true;
      b.add(t, q);
    }
    b.flush();
    console.log(`${name} up to ${n} tokens joined by ${JSON.stringify(sep)}: ${fmt(tally.texts - before.texts)} texts (${fmt(enumerationSize(alphabet.length, n))}), ${fmt(tally.diffs - before.diffs)} differences, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  report('enumerate');
}

if (mode === 'grammar') {
  const b = batcher('grammar', modes, 400_000, 1000);
  const rnd = rng(seed);
  for (const template of GRAMMAR) {
    const before = tally.texts;
    for (const t of grammarTexts(template, ['', ' ', '\n'], limit)) b.add(t, queriesFor(mod, t, rnd, { stride: 1, extra: 0, every: true }));
    b.flush();
    console.log(`${template}: ${fmt(tally.texts - before)} texts`);
  }
  report('grammar');
}

if (mode === 'random') {
  const rnd = rng(seed);
  const b = batcher('random', modes, 400_000, 1000);
  for (let k = 0; k < count; k++) {
    const t = randomText(rnd);
    b.add(t, queriesFor(mod, t, rnd, { stride: 1, extra: 16, every: t.length < 120 }));
    if (k % 100_000 === 99_999) console.log(`${fmt(k + 1)} texts, ${fmt(tally.diffs)} differences`);
  }
  b.flush();
  report('random', ` (seed ${seed})`);
}

if (mode === 'leaves') {
  const rnd = rng(seed);
  let n = 0;
  let diffs = 0;
  const firstLeaf = [];
  const note = (what, input, ref, port) => {
    diffs++;
    if (firstLeaf.length < 10) firstLeaf.push({ what, input, ref, port });
  };
  for (let done = 0; done < count; done += 1000) {
    const texts = Array.from({ length: 1000 }, () => randomText(rnd, 40));
    const port = kernelBlank(kernel, texts);
    texts.forEach((t, i) => {
      const ref = JSON.stringify(mod.blankRustCode(t));
      if (ref !== port[i]) note('blankRustCode', t, ref, port[i]);
    });
    const pairs = Array.from({ length: 1000 }, () => [randomBoundText(rnd), SEPARATORS[Math.floor(rnd() * SEPARATORS.length)]]);
    const sp = kernelSplit(kernel, pairs);
    pairs.forEach(([t, s], i) => {
      const ref = JSON.stringify(mod.splitRustTopLevel(t, s));
      if (ref !== sp[i]) note('splitRustTopLevel', [t, s], ref, sp[i]);
    });
    const calls = Array.from({ length: 1000 }, () => {
      const items = Array.from({ length: Math.floor(rnd() * 3) }, () => ({ generics: randomBoundText(rnd), where: randomBoundText(rnd) }));
      return [['T', 'U', 'é', '', 'Into'][Math.floor(rnd() * 5)], items];
    });
    const bp = kernelBounds(kernel, calls);
    calls.forEach(([name, items], i) => {
      const ref = refBounds(mod, name, items);
      if (ref !== bp[i]) note('rustBoundsOf', [name, items], ref, bp[i]);
    });
    n += 3000;
  }
  console.log(`leaves: ${fmt(n)} calls (blankRustCode, splitRustTopLevel, rustBoundsOf a third each), ${fmt(diffs)} differences`);
  if (firstLeaf.length) console.log(JSON.stringify(firstLeaf.slice(0, 3), null, 1));
  if (out) writeFileSync(out, JSON.stringify({ n, diffs, firstLeaf }, null, 1));
  if (diffs) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Growth

/** The shapes: each a function of the size in units, answering the text. */
function fill(unit, units, head = '', tail = '') {
  const k = Math.max(1, Math.floor((units - head.length - tail.length) / unit.length));
  return head + unit.repeat(k) + tail;
}
export const SHAPES = {
  // The brief's shapes.
  smallFns: (u) => fill('fn f(a: u8, b: &str) -> u8 { let c = a + 1; if let Some(d) = b.get(0) { d } else { c } }\n', u),
  oneFn: (u) => fill('    let v = xs.iter().map(|x| x + 1).sum::<u32>();\n', u, 'fn big() {\n', '}\n'),
  nestedBlocks: (u) => {
    const d = Math.floor(u / 26);
    return 'fn f() ' + '{ let x = 1; '.repeat(d) + '}'.repeat(d);
  },
  closuresInClosures: (u) => {
    const depth = 40;
    let s = 'xs';
    for (let k = 0; k < depth; k++) s += `.map(|a${k}| a${k}`;
    s += ')'.repeat(depth) + ';\n';
    return fill(`    let r = ${s}`, u, 'fn f() {\n', '}\n');
  },
  unclosedBraces: (u) => fill('fn f(a: u8) { let x = a; if let Some(y) = x { ', u),
  unclosedComments: (u) => fill('/* fn f(a: u8) { let x = a; } ', u, 'fn g() {} '),
  unclosedRawStrings: (u) => fill('let s = r#"x"; fn f(a: u8) {} ', u, 'fn g() {} '),
  longLine: (u) => fill('fn f(a: u8, b: &str) -> u8 { let c = a + 1; if let Some(d) = b.get(0) { d } else { c } } ', u),
  // Where the reference reads more than the text.
  openGenerics: (u) => fill('fn a< ', u),
  bodilessFns: (u) => fill('fn a() ', u, '', ' {}'),
  openLetTypes: (u) => fill('let a: Vec< ', u, 'fn f() { ', ' }'),
  closureChain: (u) => fill('.f(|a| a)', u, 'fn f() { x', '; }'),
  matchRun: (u) => fill('match a + ', u, 'fn f() { ', ' {} }'),
  forRun: (u) => fill('for x in ', u, 'fn f() { ', ' {} }'),
  arrowClosures: (u) => fill('= |x| -> T ', u, 'fn f() { ', ' }'),
  letRun: (u) => fill('let x = a ', u, 'fn f() { ', ' }'),
  ifLetRun: (u) => fill('if let x = a ', u, 'fn f() { ', ' {} }'),
  turbofishCalls: (u) => fill('a>(|x| x) ', u, 'fn f() { ', ' }'),
  closureArgs: (u) => fill('|a| a, ', u, 'fn f() { s.m(', ') }'),
  expressionClosures: (u) => fill('= |x| x ', u, 'fn f() { ', ' }'),
  patternRun: (u) => fill('élet ', u, 'fn f() { let ', ' x = 1; }'),
  matchArms: (u) => 'fn f() { ' + 'match a + '.repeat(Math.floor(u / 20)) + '{ ' + '_ => 0, '.repeat(Math.floor(u / 16)) + '} }',
};

/** The queries of a growth run: 2,000 of each kind at offsets spread over the text. */
function growthQueries(text, rnd) {
  const offs = Array.from({ length: 2000 }, () => Math.floor(rnd() * text.length));
  const names = ['a', 'x', 'c', 'd', 'v', 'y'];
  const pairs = offs.map((x, k) => [names[k % names.length], x]);
  return { lite: true, block: offs, impl: offs, fn: offs, at: pairs, binds: pairs };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function refTimes(text, q) {
  const t0 = performance.now();
  const s = mod.readRustScopes(text);
  try {
    mod.rustBindsNameAt(s, '', 0);
  } catch {}
  const t1 = performance.now();
  for (const x of q.block) mod.rustInnerBlockAt(s, x);
  for (const x of q.impl) mod.rustImplAt(s, x);
  for (const x of q.fn) mod.rustFnAt(s, x);
  try {
    for (const [n, x] of q.at) mod.rustBindingAt(s, n, x);
    for (const [n, x] of q.binds) mod.rustBindsNameAt(s, n, x);
  } catch {}
  const t2 = performance.now();
  return [t1 - t0, t2 - t1];
}

function portTimes(text, q) {
  const r = JSON.parse(kernel.debugResolveLookup('qtime:rustScopes', frame([text]), JSON.stringify([q])));
  return r[0];
}

if (mode === 'growth') {
  const rnd = rng(seed);
  const rows = [];
  for (const [shape, make] of Object.entries(SHAPES)) {
    if (only && !only.has(shape)) continue;
    // A probe at a sixteenth of the first size counts as the reference's last time.
    // Probes at a thirty-second and a sixteenth of the first size: the second counts as the
    // reference's last time, and the two show how it grows below the sizes it is skipped at.
    const probes = [sizes[0] / 32, sizes[0] / 16].map((mb) => {
      const probe = make(Math.floor(mb * 1_000_000));
      return { mb, ms: refTimes(probe, growthQueries(probe, rnd)) };
    });
    const pt = probes[1].ms;
    let lastRef = { ms: pt[0] + pt[1], mb: probes[1].mb };
    const row = { shape, ref: [], port: [], refQ: [], portQ: [], probes };
    for (const mb of sizes) {
      const text = make(Math.floor(mb * 1_000_000));
      const q = growthQueries(text, rnd);
      const skipRef = lastRef !== null && lastRef.ms * (mb / lastRef.mb) ** 2 > cap * 1000;
      const ref = [];
      const port = [];
      for (let k = 0; k < 3; k++) {
        if (!skipRef) ref.push(refTimes(text, q));
        port.push(portTimes(text, q));
      }
      const rr = skipRef ? null : [median(ref.map((x) => x[0])), median(ref.map((x) => x[1]))];
      const pp = [median(port.map((x) => x[0])), median(port.map((x) => x[1]))];
      if (rr) lastRef = { ms: rr[0] + rr[1], mb };
      row.ref.push(rr ? rr[0] : null);
      row.refQ.push(rr ? rr[1] : null);
      row.port.push(pp[0]);
      row.portQ.push(pp[1]);
      console.log(`${shape} ${mb} MB: reference ${rr ? `${rr[0].toFixed(1)} ms read, ${rr[1].toFixed(1)} ms queries` : 'skipped'}; port ${pp[0].toFixed(1)} ms read, ${pp[1].toFixed(2)} ms queries`);
    }
    rows.push(row);
  }
  if (out) writeFileSync(out, JSON.stringify({ sizes, rows }, null, 1));
}

if (mode === 'speed') {
  for (const project of rest) {
    const files = rustFiles(project).filter((f) => statSync(f).size <= 4_000_000);
    const texts = files.map((f) => readFileSync(f, 'utf8'));
    const rnd = rng(seed);
    // Each file read, its bindings read, and a lookup of each bound name at each token that writes it.
    const queries = texts.map((t) => {
      const q = queriesFor(mod, t, rnd, { stride: 1_000_000, extra: 0 });
      return { lite: true, block: [], impl: [], fn: q.fn.filter((x) => typeof x === 'number' && Number.isInteger(x)), at: q.at.filter(([, x]) => Number.isInteger(x)), binds: [] };
    });
    const nq = queries.reduce((a, q) => a + q.fn.length + q.at.length, 0);
    const ref = [];
    const inside = [];
    const entry = [];
    for (let k = 0; k < 5; k++) {
      let t0 = performance.now();
      texts.forEach((t, i) => {
        const s = mod.readRustScopes(t);
        try {
          for (const x of queries[i].fn) mod.rustFnAt(s, x);
          for (const [n, x] of queries[i].at) mod.rustBindingAt(s, n, x);
        } catch {}
      });
      ref.push(performance.now() - t0);
      inside.push(kernelTime(kernel, texts, queries));
      t0 = performance.now();
      kernelAnswers(kernel, texts, queries);
      entry.push(performance.now() - t0);
    }
    console.log(`${project}: ${fmt(files.length)} files, ${fmt(nq)} queries; reference ${median(ref).toFixed(0)} ms, port inside the kernel ${median(inside).toFixed(0)} ms, through the debug entry ${median(entry).toFixed(0)} ms`);
  }
}
