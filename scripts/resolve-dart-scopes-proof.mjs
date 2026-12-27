#!/usr/bin/env node
// dart-local-scope.ts (src/resolution/) against its port in the native kernel
// (codegraph-kernel/src/resolve/dart_local_scope.rs): the scopes of a text, isDartLocallyBound,
// gateDartLocal's decision, nameColumn, the two blanking passes and every hand-written pattern
// (docs/design/kernel-resolution.md, "Dart's local scopes").
//
//   node scripts/resolve-dart-scopes-proof.mjs projects [--out <file.json>] <project…>
//       Every .dart file of each project, as written, with CRLF line ends, and seven damaged
//       copies: the scopes, both blanking passes, isDartLocallyBound for every name the text
//       binds at every offset that starts a token (a sample when there are many) and at the
//       edges of its scopes and odd numbers, the gate for every identifier as a call and as a
//       function value at six columns, the lines split both ways. With --all-offsets, every
//       token start for every name (else at most 200,000 offsets a text, the rest sampled).
//   node scripts/resolve-dart-scopes-proof.mjs enumerate [--min-n <n>] [--max-n <n>] [--contexts] [--gaps none,space,newline]
//       Every sequence of up to N tokens of the scope vocabulary, each gap nothing, a space and
//       a line end; with --contexts, each inside every place the reader looks.
//   node scripts/resolve-dart-scopes-proof.mjs grammar
//       The scope grammar: functions, constructors, closures, loops and patterns, every slot
//       from its values.
//   node scripts/resolve-dart-scopes-proof.mjs random [--count <n>] [--seed <s>]
//       Random texts of up to 60 tokens of the vocabulary and odd units.
//   node scripts/resolve-dart-scopes-proof.mjs patterns [--count <n>] [--seed <s>]
//       Each hand-written pattern against V8 on every short text of its vocabulary and random
//       ones (run under --regexp-interpret-all and --regexp-tier-up-ticks=0 for both engines);
//       --deeper <k> enumerates k tokens further.
//   node scripts/resolve-dart-scopes-proof.mjs growth [--sizes 0.3,1.2,3.9] [--cap <seconds>] [--only <shape,…>]
//       The scopes and the questions on generated shapes at each size, the reference and the
//       port (inside the kernel), median of three interleaved.
//   node scripts/resolve-dart-scopes-proof.mjs refgrowth --sizes <mb,…> --only <shape,…>
//       The reference alone at the sizes given (small ones, where growth skips it).
//   node scripts/resolve-dart-scopes-proof.mjs speed <project…>
//       The scopes and the questions over every file: the reference, the port inside the kernel,
//       the port through the debug entry (medians of five).
//
// Options: --dist <dist> (default ./dist); --first stops at the first difference. Exits 1 on any difference.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PATTERNS, PATTERN_VOCAB, VOCAB, FRAGMENTS, ODD, crlf, damaged, enumerate, gateQueries, kernelBlank, kernelBound, kernelGate,
  kernelNameColumn, kernelPattern, kernelScopes, kernelTime, kernelTimeOn, frameBound, frameGate, randomText, refBound, refGate,
  refNameColumn, refScopes, referenceFrom, rng, tokenStarts, identifiers,
} from './resolve-dart-scopes-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let count = 1_000_000;
let seed = 1;
let sizes = [0.3, 1.2, 3.9];
let cap = 20;
let maxN = 3;
let contexts = false;
let only = null;
let allOffsets = false;
let deeper = 0;
let gaps = ['', ' ', '\n'];
let minN = 1;
let first = false;
let mode = 'projects';
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--count') count = Number(args[++i]);
  else if (a === '--seed') seed = Number(args[++i]);
  else if (a === '--sizes') sizes = args[++i].split(',').map(Number);
  else if (a === '--cap') cap = Number(args[++i]);
  else if (a === '--max-n') maxN = Number(args[++i]);
  else if (a === '--contexts') contexts = true;
  else if (a === '--all-offsets') allOffsets = true;
  else if (a === '--deeper') deeper = Number(args[++i]);
  else if (a === '--gaps') gaps = args[++i].split(',').map((g) => ({ none: '', space: ' ', newline: '\n' })[g]);
  else if (a === '--min-n') minN = Number(args[++i]);
  else if (a === '--first') first = true;
  else if (a === '--only') only = new Set(args[++i].split(','));
  else if (i === 0 && ['projects', 'enumerate', 'grammar', 'random', 'patterns', 'growth', 'refgrowth', 'speed'].includes(a)) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
const modPath = join(dist, 'resolution', 'dart-local-scope.js');
if (!existsSync(modPath)) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const R = referenceFrom(readFileSync(modPath, 'utf8'), require);
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}
const fmt = (n) => n.toLocaleString('en-US');
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const totals = { texts: 0, bound: 0, withBindings: 0, notExact: 0, refThrew: 0, boundQueries: 0, gateQueries: 0, columnQueries: 0, blanks: 0, patternTexts: 0, differences: 0 };
const shown = { n: 0 };
function diff(what, detail) {
  totals.differences++;
  if (shown.n++ < 20) console.log(`DIFF ${what}`, JSON.stringify(detail).slice(0, 2000));
  if (first) {
    // --first: the first difference ends the run (a planted fault needs no more).
    console.log(JSON.stringify({ mode, totals, first: true }));
    process.exit(1);
  }
}

// ---------------------------------------------------------------- one text, every question

/** The offsets asked of each bound name. */
function boundQueries(text, scopesJson, all) {
  const { names } = JSON.parse(scopesJson);
  const starts = tokenStarts(text);
  const odd = [-1, -0.5, NaN, Infinity, -Infinity, text.length, text.length + 1, 1e300, 0.5];
  const qs = [];
  const rand = rng(text.length * 7 + names.length);
  const budget = all ? Infinity : 200_000;
  const perName = Math.max(64, Math.floor(budget / Math.max(1, names.length)));
  if (starts.length > perName) totals.sampledTexts = (totals.sampledTexts ?? 0) + 1;
  for (const [name, scopes] of names) {
    const set = new Set();
    for (const [s, e] of scopes) for (const x of [s - 1, s, s + 1, e - 1, e, e + 1, s + 0.5, e + 0.5]) set.add(x);
    if (starts.length <= perName) for (const x of starts) set.add(x);
    else for (let k = 0; k < perName; k++) set.add(starts[Math.floor(rand() * starts.length)]);
    for (let k = 0; k < 16; k++) set.add(Math.floor(rand() * (text.length + 2)));
    for (const x of odd) qs.push([name, x]);
    for (const x of set) qs.push([name, x]);
  }
  // Names nothing binds, and names that are no identifier.
  for (const n of ['zz_unbound', '', 'é', '\ud800', 'a b']) qs.push([n, 0], [n, 5]);
  return qs;
}

/** Every question on one text; returns whether the scopes bound anything. */
function checkText(text, opts = {}) {
  totals.texts++;
  const ref = refScopes(R, text);
  const port = kernelScopes(kernel, [text])[0];
  if (ref === 'throw') {
    totals.refThrew++;
    if (port !== 'null') diff('scopes: the reference throws, the port answers', { text: text.slice(0, 300) });
    return false;
  }
  if (port === 'null') {
    totals.notExact++;
    return false;
  }
  if (port !== ref) {
    diff('scopes', { text, ref, port });
    return false;
  }
  if (opts.blanks !== false) {
    totals.blanks++;
    const [l, t] = [kernelBlank(kernel, 'literals', [text])[0], kernelBlank(kernel, 'types', [text])[0]];
    if (l !== R.blankDartLiterals(text)) diff('blankDartLiterals', { text });
    if (t !== R.blankTypeArguments(text)) diff('blankTypeArguments', { text });
  }
  const bound = JSON.parse(ref).names.length > 0;
  if (bound) totals.withBindings++;
  if (opts.questions === false || (!bound && opts.gateAlways !== true)) return bound;
  const bq = boundQueries(text, ref, opts.allOffsets);
  totals.boundQueries += bq.length;
  const rb = refBound(R, text, bq);
  const kb = kernelBound(kernel, text, bq);
  if (rb !== kb) {
    const k = [...rb].findIndex((c, i) => c !== kb[i]);
    diff('isDartLocallyBound', { text: text.slice(0, 500), query: bq[k], ref: rb[k], port: kb?.[k] });
  }
  const gq = gateQueries(text, opts.extraGate ?? []);
  for (const m of [0, 1]) {
    // Without getFileLines the reference splits the whole text for each question (its own
    // `readFile(f)?.split('\n')`): on a large text those questions are a sample, every k-th, so that
    // the units it splits stay within 500 million a text.
    let qs = gq;
    if (m === 0 && gq.length * text.length > 5e8) {
      const k = Math.ceil((gq.length * text.length) / 5e8);
      qs = gq.filter((_q, i) => i % k === 0);
      totals.gateSampledTexts = (totals.gateSampledTexts ?? 0) + 1;
    }
    totals.gateQueries += qs.length;
    const rg = refGate(R, text, m, qs);
    const kg = kernelGate(kernel, text, m, qs);
    if (rg !== kg) {
      const k = [...rg].findIndex((c, i) => c !== kg[i]);
      diff(`gate (lines mode ${m})`, { text: text.slice(0, 500), query: qs[k], ref: rg[k], port: kg?.[k] });
    }
  }
  return bound;
}

// ---------------------------------------------------------------- projects

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith('.dart')) yield p;
  }
}

/** The name-column questions of a text: every identifier's line, at its name, past it, bytes, odd numbers. */
function columnQueries(text) {
  const lines = text.split('\n');
  const qs = [];
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  let li = 0;
  for (const [s, e] of identifiers(text)) {
    while (li + 1 < starts.length && starts[li + 1] <= s) li++;
    const line = lines[li];
    const c = s - starts[li];
    const name = text.slice(s, e);
    for (const col of [c, c + e - s, Buffer.byteLength(line.slice(0, c)), c + 0.5, -1, NaN, Infinity, line.length + 2, c - 1, 1e17]) qs.push([line, name, col]);
  }
  return qs;
}

function projects() {
  const per = [];
  for (const root of rest) {
    const before = { ...totals };
    const t0 = Date.now();
    let files = 0;
    for (const f of walk(root)) {
      if (statSync(f).size > 4 * 1024 * 1024) continue;
      files++;
      const text = readFileSync(f, 'utf8');
      const rand = rng(files * 31 + text.length);
      const texts = [text, crlf(text), ...damaged(text, rand)];
      for (const t of texts) checkText(t, { allOffsets });
      // nameColumn on every identifier's line of the file as written.
      const cq = columnQueries(text);
      totals.columnQueries += cq.length;
      for (let k = 0; k < cq.length; k += 5000) {
        const part = cq.slice(k, k + 5000);
        const want = refNameColumn(R, part);
        const got = kernelNameColumn(kernel, part);
        for (let i = 0; i < part.length; i++) if (want[i] !== got[i]) diff('nameColumn', { q: part[i], ref: want[i], port: got[i] });
      }
    }
    const row = { project: root, files, ms: Date.now() - t0 };
    for (const k of Object.keys(totals)) row[k] = totals[k] - before[k];
    per.push(row);
    console.log(`${root}: ${fmt(files)} files, ${fmt(row.texts)} texts (${fmt(row.withBindings)} with bindings, ${row.notExact} not exact, ${row.refThrew} the reference threw), ${fmt(row.boundQueries)} isDartLocallyBound, ${fmt(row.gateQueries)} gate, ${fmt(row.columnQueries)} nameColumn; ${row.differences} differences (${row.ms} ms)`);
  }
  return per;
}

// ---------------------------------------------------------------- enumeration, grammar, random

/** The places the reader looks; `@@` is where a sequence goes. */
export const CONTEXTS = [
  'void g(@@) {}',
  'void g() { @@ }',
  'void g() { for (@@) {} }',
  'void g() { try {} catch (@@) {} }',
  'class C { C(@@) : x = 1 {} }',
  'void g() { f((@@) { x(); }); }',
  'class C { @@ }',
  'void g() { var r = switch (y) { @@ => x, _ => 0 }; }',
  'void g() { var (@@) = r; }',
];

function batchCheck(texts, opts) {
  // Scopes in batches (one crossing per batch); questions only for texts that bind something.
  const ports = kernelScopes(kernel, texts);
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    totals.texts++;
    const ref = refScopes(R, text);
    const port = ports[i];
    if (ref === 'throw') {
      totals.refThrew++;
      if (port !== 'null') diff('scopes: the reference throws, the port answers', { text });
      continue;
    }
    if (port === 'null') {
      totals.notExact++;
      continue;
    }
    if (port !== ref) {
      diff('scopes', { text, ref, port });
      continue;
    }
    if (JSON.parse(ref).names.length > 0) {
      totals.withBindings++;
      totals.texts--;
      totals.withBindings--;
      checkText(text, { ...opts, allOffsets: true });
    }
  }
}

function enumerateAll() {
  const rows = [];
  for (let n = minN; n <= maxN; n++) {
    for (const gap of gaps) {
      const wraps = contexts ? CONTEXTS : ['@@'];
      for (const w of wraps) {
        const before = { ...totals };
        let batch = [];
        enumerate(VOCAB, n, gap, (s) => {
          batch.push(w.replace('@@', () => s));
          if (batch.length === 4000) {
            batchCheck(batch, { blanks: false });
            batch = [];
          }
        });
        batchCheck(batch, { blanks: false });
        const row = { n, gap: JSON.stringify(gap), wrap: w };
        for (const k of Object.keys(totals)) row[k] = totals[k] - before[k];
        rows.push(row);
        console.log(`n=${n} gap=${row.gap} ${w}: ${fmt(row.texts)} texts, ${fmt(row.withBindings)} with bindings, ${fmt(row.boundQueries)} + ${fmt(row.gateQueries)} questions, ${row.differences} differences`);
      }
    }
  }
  return rows;
}

/** The scope grammar: forms with slots, each slot from its values. */
const GRAMMAR = [
  ['T f(P) B', { T: ['void', 'int', 'Foo?', 'Future<int>', 'void Function(int)'], P: ['', 'int a', 'a, b', '{required int a}', '[int? a = 1]', 'this.a', 'super.a', 'void cb(int x)', '@x int a', 'int a, {int b = 0}', 'Map<String, int> m'], B: ['{ a(); }', '=> a();', 'async { a(); }', 'async* { yield a; }', 'sync* { a(); }', '{ final x = a; x(); }'] }],
  ['class C { C(P) : I B }', { P: ['this.a', 'int a', 'a', '{required this.a}'], I: ['x = a', 'super(a)', 'assert(a > 0), x = a', '_m = {}', 'x = f(a)'], B: ['{ a(); }', ';', '{}'] }],
  ['void g() { f(C); }', { C: ['(a) { a(); }', '(a) => a()', '(a, {b}) => b()', 'a', '<T>(T a) => a', '(a) async { await a(); }'] }],
  ['void g() { L }', { L: ['for (final x in xs) x();', 'for (var i = 0; i < n; i++) { i(); }', 'for (var (a, b) in ps) a();', 'for (final Foo(:x) in fs) { x(); }', 'for (int i = 0, j = n; i < j; i++) j();', 'while (a) { final b = 1; b(); }', 'do { var c; c(); } while (c);'] }],
  ['void g() { S }', { S: ['switch (v) { case Foo(:final value): value(); }', 'if (v case final y?) { y(); }', 'final (a, b) = r; a();', 'var Point(:x, :y) = p; x();', 'final [x, ...rest] = l; rest();', "final {'k': v} = m; v();", 'var r = switch (v) { Foo(:final value) => value(), _ => 0 };', 'if (v case [final a, final b] when a > b) a();', 'int make() => 2; make();', 'void local(int z) { z(); } local(1);'] }],
  ['void g() { try { a(); } C }', { C: ['catch (e) { e(); }', 'on Foo catch (e, s) { s(); }', 'on Foo { }', 'catch (_) {}', 'finally { }'] }],
  ['T f(P) { L S }', { T: ['void', 'Foo?'], P: ['a', 'int a, {b}', '[c]', 'this.a', 'void cb(int x)'], L: ['final x = a;', 'var (p, q) = r;', 'for (final y in a) y();', 'int make() => 2;', ''], S: ['a(); x(); b(); y(); make();', 'return (z) => z(a);', 'g((u) { u(); a(); });', 'switch (a) { case final w when w > 0: w(); }'] }],
  ['class C { C(P) : I B }', { P: ['this.a, {required this.b}', 'int a, [int? b]', '{this.a = 1}'], I: ['x = a', 'super.named(a)', 'assert(a != null), _m = {}', 'x = f(a), y = {}'], B: ['{ a(); b(); }', ';'] }],
  ['M', { M: ["var s = '${a(() { final q = 1; q(); })}';", 'var s = r"$a" ; a();', "/* /* nested */ a(); */ void g(a) { a(); }", "var s = '''x\n${y}\n'''; void g(y) { y(); }", '@Annotation(1) class C { final int a = 1; void m(a) { a(); } }', 'extension E on int { void m(a) => a(); }', 'enum E { a; void m(b) { b(); } }', 'mixin M { void m(c) { c(); } }'] }],
];

function* grammarTexts() {
  for (const [form, slots] of GRAMMAR) {
    const keys = Object.keys(slots);
    const idx = new Array(keys.length).fill(0);
    for (;;) {
      let s = form;
      keys.forEach((k, i) => (s = s.replace(k, () => slots[k][idx[i]])));
      // Each gap as written, as a line end, as blanks around a line end, and as nothing.
      for (const gap of [' ', '\n', '  \n ', '']) yield s.replace(/ /g, gap);
      let k = keys.length - 1;
      while (k >= 0 && ++idx[k] === slots[keys[k]].length) idx[k--] = 0;
      if (k < 0) break;
    }
  }
}

function grammar() {
  let batch = [];
  const push = (v) => {
    batch.push(v);
    if (batch.length >= 3000) {
      batchCheck(batch, {});
      batch = [];
    }
  };
  const all = [...grammarTexts()];
  for (const t of all) {
    // Each form as it is, with CRLF, and in every place the reader looks.
    push(t);
    push(crlf(t));
    for (const w of CONTEXTS) push(w.replace('@@', () => t));
  }
  // And two forms side by side, and one inside the other's first body.
  const rand = rng(seed);
  for (let k = 0; k < 100_000; k++) {
    const a = all[Math.floor(rand() * all.length)];
    const b = all[Math.floor(rand() * all.length)];
    push(k % 2 === 0 ? `${a}\n${b}` : a.replace('{', () => `{ ${b} `));
  }
  batchCheck(batch, {});
}

function random() {
  const rand = rng(seed);
  let batch = [];
  for (let k = 0; k < count; k++) {
    // Half from the vocabulary's tokens, half from larger pieces of the places the reader looks.
    batch.push(k % 2 === 0 ? randomText(rand, VOCAB, 60) : randomText(rand, [...FRAGMENTS, ...VOCAB], 40));
    if (batch.length === 4000) {
      batchCheck(batch, {});
      batch = [];
    }
    if (k % 100000 === 99999) console.log(`${fmt(k + 1)} texts, ${totals.differences} differences`);
  }
  batchCheck(batch, {});
}

// ---------------------------------------------------------------- patterns

function patterns() {
  const rows = [];
  for (const [id, f] of Object.entries(PATTERNS)) {
    if (only && !only.has(id)) continue;
    const vocab = PATTERN_VOCAB[id];
    let texts = [];
    const flush = () => {
      if (texts.length === 0) return;
      const got = kernelPattern(kernel, id, texts);
      for (let i = 0; i < texts.length; i++) {
        totals.patternTexts++;
        const want = f(texts[i]);
        if (want !== got[i]) diff(`pattern ${id}`, { text: texts[i], ref: want, port: got[i] });
      }
      texts = [];
    };
    const before = totals.patternTexts;
    const n = (vocab.length <= 8 ? 7 : vocab.length <= 12 ? 6 : 5) + deeper;
    for (let k = 0; k <= n; k++) {
      enumerate(vocab, k, '', (s) => {
        texts.push(s);
        if (texts.length === 5000) flush();
      });
    }
    const rand = rng(seed + id.length);
    for (let k = 0; k < count; k++) {
      texts.push(randomText(rand, vocab, 40, [...ODD, ' ', ' ', '\t']));
      if (texts.length === 5000) flush();
    }
    flush();
    rows.push({ id, texts: totals.patternTexts - before });
    console.log(`pattern ${id}: ${fmt(totals.patternTexts - before)} texts (enumerated to ${n} tokens and ${fmt(count)} random), ${totals.differences} differences so far`);
  }
  return rows;
}

// ---------------------------------------------------------------- growth

/** Shapes, each a function of the size in units. */
const SHAPES = {
  'many small functions': (n) => rep(n, (i) => `int f${i}(int a, int b) { final c = a + b; return c; }\n`),
  'one function of locals': (n) => 'void f() {\n' + rep(n - 20, (i) => `  final a${i} = ${i};\n`) + '}\n',
  'closures in closures': (n) => {
    const d = Math.floor(n / 24);
    return 'void f() {\n' + 'g((a) { h((b) { '.repeat(d) + 'x();' + ' }); });'.repeat(d) + '\n}\n';
  },
  'nested blocks': (n) => {
    const d = Math.floor(n / 30);
    return 'void f() {\n' + '{ final x = 1; if (x) '.repeat(d) + '{}' + ' }'.repeat(d) + '\n}\n';
  },
  'unclosed braces': (n) => rep(n, (i) => `void f${i}(int a) { final b = a; `),
  'stray closes': (n) => '{ '.repeat(Math.floor(n / 4)) + ') '.repeat(Math.floor(n / 4)),
  'unclosed block comment': (n) => 'void f(a) { a(); }\n/* ' + 'x '.repeat(Math.floor(n / 2)),
  'nested block comments': (n) => '/*'.repeat(Math.floor(n / 4)) + '*/'.repeat(Math.floor(n / 4)) + ' void f(a) {}',
  'unclosed triple quote': (n) => "void f(a) { var s = '''" + 'x\n'.repeat(Math.floor(n / 2)),
  'interpolations in interpolations': (n) => {
    const d = Math.floor(n / 12);
    return "void f(a) { var s = '" + "${a + '".repeat(d) + 'x' + "'}".repeat(d) + "'; }";
  },
  'one long line': (n) => rep(n, (i) => `int f${i}(int a) => a + ${i}; `),
  'for heads': (n) => 'void f() {\n' + rep(n - 20, (i) => `for (var i${i} = 0; i${i} < n; i${i}++) {}\n`) + '}\n',
  'for heads without bodies': (n) => 'void f() {\n' + rep(n - 20, () => 'for (final x in xs) ') + ';\n}\n',
  'runs of < that never close': (n) => 'void f(a) {\n' + rep(n - 20, () => 'a < b < c < d ') + '\n}\n',
  'a class of fields': (n) => 'class A {\n' + rep(n - 20, (i) => `  int f${i} = ${i};\n`) + '}\n',
  'a parameter list': (n) => 'void f(' + rep(n - 20, (i) => `int a${i}, `) + ') { a0(); }\n',
  'blanks after a declaration': (n) => 'void f(a) {\n  a();\n  final Foo' + ' '.repeat(n),
  'a for head of blanks': (n) => 'void f(a) { a(); for (int' + ' '.repeat(n) + '= 0;;) {} }',
  'declarations each before 100 blanks': (n) => 'void f() {\n' + rep(n - 40, () => 'case final Foo' + ' '.repeat(100) + '\n') + '}\n',
  'arrow bodies without an end': (n) => 'void f() {\n' + rep(n - 20, (i) => `g${i}(a) => a `) + '\n}\n',
  'constructors with initializers': (n) => 'class C {\n' + rep(n - 20, () => 'C(this.a) : b = a, super(a) { a(); }\n') + '}\n',
  'pattern variables in deep parens': (n) => {
    const d = Math.floor(n / 4);
    return 'void f() { switch (v) { case ' + '('.repeat(d) + rep(Math.floor(n / 2), () => 'final x, ') + ')'.repeat(d) + ': x(); } }';
  },
};

function rep(n, f) {
  let s = '';
  for (let i = 0; s.length < n; i++) s += f(i);
  return s;
}

function shapeText(make, mb) {
  const n = Math.round(mb * 1024 * 1024);
  return make(n).slice(0, Math.max(n, 0));
}

function timeIt(f) {
  const t0 = process.hrtime.bigint();
  f();
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** The questions a growth row asks: every identifier as a call, column past the name, both kinds of lines. */
function growthQuestions(text) {
  // As a call: the column just past the name (the reference's fast path) and -1 (its search of the line).
  return gateQueries(text, [], 4).filter((q, i) => i % 12 === 1 || i % 12 === 4);
}

/** The reference's milliseconds for the questions alone: the context's memo already holds the scopes and lines. */
function refQuestionsTime(text, qs) {
  const lines = text.split(/\r?\n/);
  const context = { readFile: () => text, getFileLines: () => lines };
  const RESOLVED = {};
  const ask = (q) => R.gateDartLocal(RESOLVED, { language: q.language, referenceKind: q.kind, referenceName: q.name, filePath: 'f.dart', line: q.line, column: q.column }, context);
  // warm: the scopes are read and kept by the first question that reaches them
  R.isDartLocallyBound('f.dart', 'x', 0, context);
  return timeIt(() => { for (const q of qs) ask(q); });
}

function growth() {
  const rows = [];
  console.log('shape | ' + sizes.map((s) => `${s} MB ref / port (ms): scopes; questions`).join(' | '));
  for (const [shape, make] of Object.entries(SHAPES)) {
    if (only && !only.has(shape)) continue;
    const cells = [];
    const row = { shape, sizes: [] };
    // the probe: a sixteenth of the first size, held to the reference, and the first times to grow
    const probe = shapeText(make, sizes[0] / 16);
    checkText(probe, { questions: true, gateAlways: true });
    let lastRef = { ms: timeIt(() => refScopes(R, probe)), mb: sizes[0] / 16 };
    let lastQ = { ms: refQuestionsTime(probe, growthQuestions(probe)), mb: sizes[0] / 16 };
    let skip = false;
    let skipQ = false;
    for (const mb of sizes) {
      const text = shapeText(make, mb);
      // An engine is not run at a size its last time grown with the square would take past the cap.
      if (lastRef.ms * (mb / lastRef.mb) ** 2 > cap * 1000) skip = true;
      if (skip || lastQ.ms * (mb / lastQ.mb) ** 2 > cap * 1000) skipQ = true;
      const qs = growthQuestions(text);
      const r = [];
      const rq = [];
      const p = [];
      const pq = [];
      const frame = frameGate(text, 1, qs);
      for (let k = 0; k < 3; k++) {
        if (!skip) r.push(timeIt(() => R.readScopes(text)));
        if (!skipQ) rq.push(refQuestionsTime(text, qs));
        p.push(kernelTime(kernel, 'dartScopes', [text]));
        pq.push(kernelTimeOn(kernel, 'dartGate', frame, 'questions'));
      }
      if (!skip) {
        lastRef = { ms: median(r), mb };
        if (refScopes(R, text) !== kernelScopes(kernel, [text])[0]) diff(`growth ${shape} ${mb}`, {});
      }
      if (!skipQ) {
        lastQ = { ms: median(rq), mb };
        if (refGate(R, text, 1, qs) !== kernelGate(kernel, text, 1, qs)) diff(`growth gate ${shape} ${mb}`, {});
      }
      const cell = { mb, units: text.length, questions: qs.length, ref: skip ? null : median(r), refQuestions: skipQ ? null : median(rq), port: median(p), portQuestions: median(pq) };
      row.sizes.push(cell);
      const f = (x) => (x === null ? 'skipped' : x.toFixed(1));
      cells.push(`${f(cell.ref)} / ${f(cell.port)}; ${f(cell.refQuestions)} / ${f(cell.portQuestions)} (${qs.length})`);
    }
    rows.push(row);
    console.log(`${shape} | ${cells.join(' | ')}`);
  }
  return rows;
}

/** The reference alone at small sizes, for the shapes where it is not linear (the growth table skips it). */
function refGrowth() {
  const rows = [];
  for (const [shape, make] of Object.entries(SHAPES)) {
    if (only && !only.has(shape)) continue;
    const cells = [];
    for (const mb of sizes) {
      const text = shapeText(make, mb);
      const qs = growthQuestions(text);
      const r = [];
      const q = [];
      for (let k = 0; k < 3; k++) {
        r.push(timeIt(() => R.readScopes(text)));
        q.push(refQuestionsTime(text, qs));
      }
      cells.push({ mb, units: text.length, questions: qs.length, ref: median(r), refQuestions: median(q) });
    }
    rows.push({ shape, sizes: cells });
    console.log(`${shape} | ${cells.map((c) => `${c.mb} MB: ${c.ref.toFixed(1)}; ${c.refQuestions.toFixed(1)} (${c.questions})`).join(' | ')}`);
  }
  return rows;
}

// ---------------------------------------------------------------- speed

function speed() {
  const rows = [];
  for (const root of rest) {
    const texts = [];
    for (const f of walk(root)) if (statSync(f).size <= 4 * 1024 * 1024) texts.push(readFileSync(f, 'utf8'));
    const questions = texts.map((t) => gateQueries(t).filter((q, i) => i % 12 === 1));
    const frames = texts.map((t, i) => frameGate(t, 1, questions[i]));
    const ref = [];
    const refQ = [];
    const inside = [];
    const insideQ = [];
    const entry = [];
    const entryQ = [];
    for (let k = 0; k < 5; k++) {
      ref.push(timeIt(() => { for (const t of texts) R.readScopes(t); }));
      refQ.push(timeIt(() => { texts.forEach((t, i) => refGate(R, t, 1, questions[i])); }));
      inside.push(kernelTime(kernel, 'dartScopes', texts));
      insideQ.push(frames.reduce((s, f) => s + kernelTimeOn(kernel, 'dartGate', f), 0));
      entry.push(timeIt(() => { for (const t of texts) kernelScopes(kernel, [t]); }));
      entryQ.push(timeIt(() => { for (const f of frames) kernel.debugResolveLookup('dartGate', f, ''); }));
    }
    const nq = questions.reduce((s, q) => s + q.length, 0);
    const row = { root, files: texts.length, questions: nq, ref: median(ref), refQuestions: median(refQ), inside: median(inside), insideQuestions: median(insideQ), entry: median(entry), entryQuestions: median(entryQ) };
    rows.push(row);
    console.log(`${root}: ${texts.length} files; scopes: reference ${row.ref.toFixed(0)} ms, port inside the kernel ${row.inside.toFixed(0)} ms, through the debug entry ${row.entry.toFixed(0)} ms; ${fmt(nq)} gate questions (each text read again on both sides): reference ${row.refQuestions.toFixed(0)} ms, port inside ${row.insideQuestions.toFixed(0)} ms, through the debug entry ${row.entryQuestions.toFixed(0)} ms`);
  }
  return rows;
}

const t0 = Date.now();
let result;
if (mode === 'projects') result = projects();
else if (mode === 'enumerate') result = enumerateAll();
else if (mode === 'grammar') result = grammar();
else if (mode === 'random') result = random();
else if (mode === 'patterns') result = patterns();
else if (mode === 'growth') result = growth();
else if (mode === 'refgrowth') result = refGrowth();
else if (mode === 'speed') result = speed();
const summary = { mode, node: process.version, v8: process.versions.v8, flags: process.execArgv, seconds: Math.round((Date.now() - t0) / 1000), totals, result };
console.log(JSON.stringify({ mode, totals, seconds: summary.seconds }));
if (out) writeFileSync(out, JSON.stringify(summary, null, 1));
process.exit(totals.differences > 0 ? 1 : 0);
