#!/usr/bin/env node
// The text leaves of resolution (strip-comments.ts, jsx-code.ts,
// cpp-raw-strings.ts) against their ports in the native kernel, unit for unit
// (docs/design/kernel-resolution.md, "The text leaves").
//
//   node scripts/resolve-leaves-parity.mjs [--dist <dist>] [--out <file.json>] <project…>
//       Every source file of each project through every function (a text is a
//       text: every stripper, whatever the file's language), as written, three
//       damaged copies (cut, spliced, a quote or comment opener dropped or
//       added) and four scrambled ones (lines shuffled, tokens of the
//       functions' vocabulary inserted). Per function: texts, texts it
//       changes, differences.
//   node scripts/resolve-leaves-parity.mjs enumerate [--only <fn,…>] [--max <count>]
//       Every text of up to N tokens over each function's own alphabet, N the
//       largest whose count stays within --max (default 40,000,000).
//   node scripts/resolve-leaves-parity.mjs random [--only <fn,…>] [--count <n>] [--seed <s>]
//       Random texts of up to 60 tokens (the alphabet, and units a scanner
//       might mistake), --count per function (default 1,000,000).
//   node scripts/resolve-leaves-parity.mjs growth [--only <fn,…>] [--sizes 0.3,1.2,3.9] [--cap <seconds>]
//       Each function on generated shapes at each size, the reference and the
//       port (median of three, interleaved); a size is skipped for an engine
//       whose last time grown with the square of the size passes --cap seconds
//       (default 20): it is not linear there.
//
// Exits 1 on any difference. Needs a build (npm run build) and the kernel
// (scripts/build-kernel.sh).
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALPHABETS, damaged, enumerate, enumerationSize, makeLeaves, randomText, rng, scrambled } from './resolve-leaves-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let only = null;
let max = 40_000_000;
let count = 1_000_000;
let seed = 1;
let sizes = [0.3, 1.2, 3.9];
let cap = 20;
let mode = 'projects';
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--only') only = new Set(args[++i].split(','));
  else if (a === '--max') max = Number(args[++i]);
  else if (a === '--count') count = Number(args[++i]);
  else if (a === '--seed') seed = Number(args[++i]);
  else if (a === '--sizes') sizes = args[++i].split(',').map(Number);
  else if (a === '--cap') cap = Number(args[++i]);
  else if (i === 0 && ['enumerate', 'random', 'growth', 'projects'].includes(a)) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
if (!existsSync(join(dist, 'resolution', 'strip-comments.js'))) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const strip = require(join(dist, 'resolution', 'strip-comments.js'));
const jsx = require(join(dist, 'resolution', 'jsx-code.js'));
const cpp = require(join(dist, 'resolution', 'cpp-raw-strings.js'));
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveStep) {
  console.error('no kernel with debugResolveStep (scripts/build-kernel.sh)');
  process.exit(2);
}
const stripSource = readFileSync(join(here, '..', 'src', 'resolution', 'strip-comments.ts'), 'utf8');
const leaves = makeLeaves({ strip, jsx, cpp, stripSource, kernel });
const NAMES = Object.keys(leaves.FUNCTIONS).filter((n) => !only || only.has(n));

let bad = false;
const report = { mode, functions: {} };
const fmt = (n) => n.toLocaleString('en-US');

function add(name, r) {
  const f = (report.functions[name] ??= { texts: 0, changed: 0, differences: 0, examples: [] });
  f.texts += r.texts;
  f.changed += r.changed;
  f.differences += r.differenceCount;
  for (const d of r.differences) if (f.examples.length < 5) f.examples.push(d);
  if (r.differenceCount > 0) bad = true;
}

function compareAll(name, inputs) {
  for (const step of leaves.FUNCTIONS[name]) add(name, leaves.compare(step, inputs));
}

function printTable(extra = {}) {
  console.log(`${'function'.padEnd(34)} ${'texts'.padStart(14)} ${'changed'.padStart(14)} ${'differences'.padStart(12)}`);
  for (const [name, f] of Object.entries(report.functions)) {
    console.log(`${name.padEnd(34)} ${fmt(f.texts).padStart(14)} ${fmt(f.changed).padStart(14)} ${fmt(f.differences).padStart(12)}${extra[name] ? `  ${extra[name]}` : ''}`);
    for (const e of f.examples) console.log(`    DIFFERENCE ${JSON.stringify(e).slice(0, 600)}`);
  }
}

// ---------------------------------------------------------------------------

const SOURCE = new Set(['.py', '.rb', '.rs', '.erl', '.hrl', '.php', '.go', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.java', '.cs', '.swift', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.inl', '.ipp']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.codegraph']);

function* sourceFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* sourceFiles(join(dir, e.name));
    } else if (e.isFile() && SOURCE.has(extname(e.name).toLowerCase())) {
      const p = join(dir, e.name);
      if (statSync(p).size <= 4 * 1024 * 1024) yield p;
    }
  }
}

function projects(dirs) {
  const perProject = {};
  for (const dir of dirs) {
    const rand = rng(seed);
    let files = 0;
    let real = 0;
    let copies = 0;
    const t0 = Date.now();
    const pending = [];
    const flush = () => {
      for (const name of NAMES) compareAll(name, pending.flatMap((t) => leaves.inputsFor(name, t)));
      pending.length = 0;
    };
    let pendingSize = 0;
    for (const file of sourceFiles(dir)) {
      const t = readFileSync(file, 'utf8');
      files++;
      real++;
      const texts = [t, ...damaged(rand, t), ...scrambled(rand, t)];
      copies += texts.length - 1;
      pending.push(...texts);
      pendingSize += t.length * texts.length;
      if (pendingSize > 8 << 20) {
        flush();
        pendingSize = 0;
      }
    }
    flush();
    perProject[basename(dir)] = { files, real, copies, ms: Date.now() - t0 };
    console.error(`${basename(dir)}: ${fmt(files)} files, ${fmt(copies)} copies, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
  report.projects = perProject;
  printTable();
}

// ---------------------------------------------------------------------------

/** The inputs of a short or random text: the text itself, or a predicate's window, or cppLiteralsBlanked's lines. */
function textInputs(name, t) {
  if (name === 'cppLiteralsBlanked') return [...leaves.cppLineInputs(t), [t, 1, []]];
  return [t];
}

function alphabetOf(name) {
  return ALPHABETS[name] ?? ALPHABETS.stripCStyleSingleQuotes;
}

function enumerateAll() {
  const lengths = {};
  for (const name of NAMES) {
    const alphabet = alphabetOf(name);
    // stripCommentsForRegex runs each text in all its languages.
    const limit = name === 'stripCommentsForRegex' ? max / leaves.FUNCTIONS[name].length : max;
    let n = 0;
    while (enumerationSize(alphabet.length, n + 1) <= limit) n++;
    const t0 = Date.now();
    const total = enumerate(alphabet, n, 20000, (texts) => compareAll(name, texts.flatMap((t) => textInputs(name, t))));
    lengths[name] = `alphabet ${alphabet.length}, up to ${n} tokens, ${fmt(total)} texts, ${((Date.now() - t0) / 1000).toFixed(0)} s`;
    console.error(`${name}: ${lengths[name]}`);
  }
  report.enumeration = lengths;
  printTable(lengths);
}

function randomAll() {
  for (const name of NAMES) {
    const rand = rng(seed * 1000 + NAMES.indexOf(name));
    const alphabet = alphabetOf(name);
    const t0 = Date.now();
    for (let done = 0; done < count; ) {
      const batch = [];
      for (let k = 0; k < 5000 && done < count; k++, done++) batch.push(randomText(rand, alphabet, 60));
      const inputs = batch.flatMap((t) => textInputs(name, t));
      if (name === 'cppLiteralsBlanked') {
        // Raw ranges of no file: any order, overlapping, past the end.
        for (const t of batch.slice(0, 1000)) {
          const ranges = [];
          for (let r = Math.floor(rand() * 4); r > 0; r--) {
            const a = Math.floor(rand() * (t.length + 4)) - 2;
            ranges.push([a, a + Math.floor(rand() * 8) - 2]);
          }
          inputs.push([t.split('\n')[0], 3, [[3, ranges]]]);
        }
      }
      compareAll(name, inputs);
    }
    console.error(`${name}: ${fmt(count)} random texts, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  printTable();
}

// ---------------------------------------------------------------------------

/** Shapes for the growth table: each a unit of text repeated to the size. */
const SHAPES = {
  'comment-lines': '// note /* x */ \'q\' "s" # % ;\n',
  'block-comments-one-line': '/* c */ x; ',
  strings: 'f("abc", \'d\', `e`);\n',
  'open-strings': 's = "abc\n',
  'templates-nested': 'x = `a${`b${`c${d}`}`}`;\n',
  'one-line': 'a = b + c; ',
  'open-comment': { head: '/* ', unit: 'x y z ' },
  'raw-long-delimiters': 'R"0123456789abcdef(x)0123456789abcdef" f();\n',
  'raw-open': { head: 'R"0123456789abcdef(', unit: 'x y z\n' },
  'regex-classes-one-line': '(/[ ',
  'jsx-elements': { head: 'const x = <div>\n', unit: '<a href="x">{b}</a>\n', tail: '</div>;\n' },
  'jsx-open-regex-one-line': 'x = /[ ',
  'python-docstrings': '"""doc # x"""\n',
  'ruby-begin': '=begin\nx\n=end\n',
  'quote-in-comment-one-line': '\'/**/\' ',
  'raw-prefix-no-paren': 'R"',
};

function shapeText(shape, mb) {
  const target = Math.round(mb * 1024 * 1024);
  const { head = '', unit, tail = '' } = typeof shape === 'string' ? { unit: shape } : shape;
  return head + unit.repeat(Math.max(1, Math.floor((target - head.length - tail.length) / unit.length))) + tail;
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function growth() {
  const rows = [];
  const shapes = Object.entries(SHAPES);
  // A warm-up so neither engine's first run pays for loading.
  for (const name of NAMES) for (const step of leaves.FUNCTIONS[name]) leaves.compare(step, leaves.inputsFor(name, 'a = "b" /* c */ <x/>\n'));
  for (const name of NAMES) {
    if (name === 'regexStartBefore' || name === 'regexAfterKeyword' || name === 'stripCommentsForRegex' || name === 'blankStringContents') continue;
    const step = leaves.FUNCTIONS[name][0];
    for (const [shapeName, shape] of shapes) {
      const row = { fn: name, shape: shapeName, ref: [], port: [] };
      let refSkip = false;
      let portSkip = false;
      for (const mb of sizes) {
        let t = shapeText(shape, mb);
        // cppLiteralsBlanked reads one line: the shape's first line, with its file's raw ranges.
        let input = t;
        if (name === 'cppLiteralsBlanked') {
          const line = t.split('\n')[0];
          const m = cpp.cppNonCodeLines('g.cc', { readFile: () => line });
          input = [line, 1, m.has(1) ? [[1, m.get(1)]] : []];
          t = line;
        }
        const json = JSON.stringify(input);
        // A size is skipped for an engine whose last time, grown with the square of
        // the size, would pass --cap seconds: it is not linear there, and the
        // measurement would only take long.
        const k = row.ref.length;
        const projected = (xs) => (k === 0 || xs[k - 1] === null ? 0 : xs[k - 1] * (mb / sizes[k - 1]) ** 2);
        if (projected(row.ref) > cap * 1000) refSkip = true;
        if (projected(row.port) > cap * 1000) portSkip = true;
        const refTimes = [];
        const portTimes = [];
        // Three runs, interleaved, or one when a run takes more than two seconds.
        for (let r = 0; r < 3; r++) {
          if (!refSkip) {
            const t0 = process.hrtime.bigint();
            step.ref(input);
            refTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
          }
          if (!portSkip) portTimes.push(Number(kernel.debugResolveStep(`time:${step.step}`, json, step.arg)));
          if ((refTimes[0] ?? 0) > 2000 || (portTimes[0] ?? 0) > 2000) break;
        }
        row.ref.push(refSkip ? null : median(refTimes));
        row.port.push(portSkip ? null : median(portTimes));
      }
      // The growth from the first size to the last measured one, and the sizes' ratio.
      const ratio = (xs) => {
        let last = xs.length - 1;
        while (last > 0 && xs[last] === null) last--;
        if (last === 0 || !(xs[0] > 0.2)) return '–';
        return `${(xs[last] / xs[0]).toFixed(1)}/${(sizes[last] / sizes[0]).toFixed(0)}`;
      };
      row.refGrowth = ratio(row.ref);
      row.portGrowth = ratio(row.port);
      rows.push(row);
      const ms = (xs) => xs.map((x) => (x === null ? 'skipped' : x.toFixed(1))).join(' / ');
      console.log(`${name.padEnd(32)} ${shapeName.padEnd(26)} ref ${ms(row.ref).padEnd(30)} x${row.refGrowth.padEnd(6)} port ${ms(row.port).padEnd(26)} x${row.portGrowth}`);
    }
  }
  report.growth = { sizes, rows };
}

const t0 = Date.now();
if (mode === 'projects') {
  if (rest.length === 0) {
    console.error('usage: resolve-leaves-parity.mjs [--dist <dist>] [--out <file>] <project…> | enumerate | random | growth');
    process.exit(2);
  }
  projects(rest);
} else if (mode === 'enumerate') enumerateAll();
else if (mode === 'random') randomAll();
else growth();
report.seconds = (Date.now() - t0) / 1000;
if (out) writeFileSync(out, JSON.stringify(report, null, 1));
console.log(bad ? 'DIFFERENCES FOUND' : `no difference (${report.seconds.toFixed(0)} s)`);
process.exit(bad ? 1 : 0);
