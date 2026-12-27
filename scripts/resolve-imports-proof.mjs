#!/usr/bin/env node
// extractImportMappings and extractReExports (src/resolution/import-resolver.ts) against their
// port in the native kernel (codegraph-kernel/src/resolve/import_mappings.rs), list for list
// (docs/design/kernel-resolution.md, "Import mappings and re-exports"). The reference's answer
// is computed in two child Nodes, one per V8 regexp engine (the interpreter and the compiled
// code); a text the two answer differently is reported, never compared.
//
//   node scripts/resolve-imports-proof.mjs projects [--out <file.json>] <project…>
//       Every file of each project whose extension names a language (see languageOf), both
//       functions, as written, with CRLF line ends, and five damaged copies.
//   node scripts/resolve-imports-proof.mjs enumerate [--max <count>] [--only <alphabet,…>]
//       Every text of up to N tokens over each alphabet, side by side and one space apart, N as
//       ENUMERATIONS sets it or the largest whose count stays within --max (default: no limit).
//   node scripts/resolve-imports-proof.mjs grammar [--only <family,…>]
//       Every statement of the import grammar, each gap as nothing, a space, two, a line end.
//   node scripts/resolve-imports-proof.mjs random [--count <n>] [--seed <s>] [--only <lang,…>]
//       Random texts of up to 60 tokens of the family's vocabulary and units a scanner might
//       mistake, --count per language (default 1,000,000), in every language.
//   node scripts/resolve-imports-proof.mjs growth [--sizes 0.3,1.2,3.9] [--cap <seconds>] [--only <lang,…>]
//       Each function on generated shapes at each size, the reference (this process) and the port
//       (inside the kernel), median of three interleaved; a size is skipped for an engine whose
//       last time grown with the square of the size passes --cap seconds (default 20).
//   node scripts/resolve-imports-proof.mjs speed <project…>
//       Each function over every file of each project: the reference, the port inside the
//       kernel, and the port through the debug entry (medians of five).
//
// Options: --dist <dist> (default ./dist). Exits 1 on any difference. Needs a build (npm run
// build) and the kernel (scripts/build-kernel.sh).
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALPHABETS, ENUMERATIONS, FAMILY_OF, FAMILY_VOCAB, FUNCTIONS, GRAMMAR, LANGUAGES, V8_ENGINES,
  crlf, damaged, enumerate, enumerationSize, grammarTexts, kernelAnswers, kernelTime, languageOf, randomText, refAnswer, rng, verdict,
} from './resolve-imports-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let only = null;
let max = Infinity;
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
  else if (i === 0 && ['projects', 'enumerate', 'grammar', 'random', 'growth', 'speed'].includes(a)) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
if (!existsSync(join(dist, 'resolution', 'import-resolver.js'))) {
  console.error(`no build at ${dist} (npm run build)`);
  process.exit(2);
}
const mod = require(join(dist, 'resolution', 'import-resolver.js'));
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}
const fmt = (n) => n.toLocaleString('en-US');

// ---------------------------------------------------------------------------
// The reference in two engines

class Worker {
  constructor(flag) {
    this.child = spawn(process.execPath, [flag, join(here, 'resolve-imports-v8-worker.mjs'), dist], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.buf = '';
    this.waiting = [];
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      this.buf += d;
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        this.waiting.shift()(JSON.parse(line));
      }
    });
  }
  ask(fn, lang, texts) {
    return new Promise((res) => {
      this.waiting.push(res);
      this.child.stdin.write(JSON.stringify({ fn, lang, texts }) + '\n');
    });
  }
  close() {
    this.child.stdin.end();
  }
}

let workers = null;
function refWorkers() {
  workers ??= Object.fromEntries(Object.entries(V8_ENGINES).map(([k, flag]) => [k, new Worker(flag)]));
  return workers;
}

/** The totals of one key (a language, an alphabet …). */
const totals = {};
const twoWays = [];
const differences = [];
function tally(key) {
  return (totals[key] ??= { texts: 0, nonEmpty: 0, same: 0, notExact: 0, differences: 0, twoWays: 0 });
}

/** Compare one batch: the reference in both engines, the port. */
async function check(key, fn, lang, texts, version) {
  const w = refWorkers();
  const [a, b] = await Promise.all([w.interp.ask(fn, lang, texts), w.native.ask(fn, lang, texts)]);
  const port = kernelAnswers(kernel, fn, lang, texts, version);
  const t = tally(key);
  for (let i = 0; i < texts.length; i++) {
    t.texts++;
    if (a[i] !== b[i]) {
      t.twoWays++;
      if (twoWays.length < 50) twoWays.push({ key, fn, lang, text: texts[i], interp: a[i], native: b[i] });
      continue;
    }
    if (a[i] !== '[]') t.nonEmpty++;
    const v = verdict(a[i], port[i]);
    if (v === 'same') t.same++;
    else if (v === 'notExact') t.notExact++;
    else {
      t.differences++;
      if (differences.length < 50) differences.push({ key, fn, lang, verdict: v, text: texts[i], ref: a[i], port: port[i] });
    }
  }
}

/** Batches of texts no larger than `chars` units together. */
function* batches(texts, chars = 2_000_000, most = 5000) {
  let b = [];
  let size = 0;
  for (const t of texts) {
    if (b.length && (size + t.length > chars || b.length >= most)) {
      yield b;
      b = [];
      size = 0;
    }
    b.push(t);
    size += t.length;
  }
  if (b.length) yield b;
}

function report() {
  const bad = Object.values(totals).some((t) => t.differences > 0);
  for (const [k, t] of Object.entries(totals)) {
    console.log(`${k.padEnd(34)} texts ${fmt(t.texts).padStart(12)}  non-empty ${fmt(t.nonEmpty).padStart(11)}  not exact ${fmt(t.notExact).padStart(7)}  two ways ${fmt(t.twoWays).padStart(5)}  differences ${fmt(t.differences)}`);
  }
  const sum = (f) => Object.values(totals).reduce((s, t) => s + t[f], 0);
  console.log(`ALL texts ${fmt(sum('texts'))} non-empty ${fmt(sum('nonEmpty'))} not exact ${fmt(sum('notExact'))} two ways ${fmt(sum('twoWays'))} differences ${fmt(sum('differences'))}`);
  for (const d of differences.slice(0, 10)) console.log('DIFF', JSON.stringify(d).slice(0, 2000));
  for (const d of twoWays.slice(0, 10)) console.log('TWO WAYS', JSON.stringify(d).slice(0, 2000));
  if (out) writeFileSync(out, JSON.stringify({ mode, totals, differences, twoWays }, null, 1));
  return bad;
}

// ---------------------------------------------------------------------------

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

async function projects() {
  const r = rng(seed);
  const files = { count: 0, bytes: 0 };
  for (const root of rest) {
    const byLang = {};
    for (const f of walk(root)) {
      const lang = languageOf(f);
      if (!lang) continue;
      const st = statSync(f);
      if (st.size > 4 * 1024 * 1024) continue;
      const text = readFileSync(f, 'utf8');
      files.count++;
      files.bytes += st.size;
      (byLang[lang] ??= []).push(text, crlf(text), ...damaged(r, text));
    }
    for (const [lang, texts] of Object.entries(byLang)) {
      for (const fn of FUNCTIONS) for (const b of batches(texts)) await check(`${lang} ${fn}`, fn, lang, b);
    }
    console.error(`${root}: ${Object.entries(byLang).map(([l, t]) => `${l} ${t.length / 7}`).join(', ')}`);
  }
  console.log(`files ${fmt(files.count)} (${fmt(files.bytes)} bytes), each as written, CRLF and five damaged copies`);
}

async function enumerateAll() {
  for (const e of ENUMERATIONS) {
    if (only && !only.has(e.alphabet)) continue;
    const alpha = ALPHABETS[e.alphabet];
    for (const [join, most] of Object.entries(e.n)) {
      // The entry's size, or less when --max holds it lower.
      let n = 0;
      while (n < most && enumerationSize(alpha.length, n + 1) <= max) n++;
      const t0 = Date.now();
      const name = `${e.alphabet}${e.wrap ? `(${e.wrap('').slice(0, 9)})` : ''}${join ? ' spaced' : ''}`;
      for (const lang of e.langs) {
        for (const fn of e.fns) {
          for (const b of enumerate(alpha, n, 20000, join)) await check(`enum ${name} ${lang} ${fn}`, fn, lang, e.wrap ? b.map(e.wrap) : b);
        }
      }
      console.error(`${name}: ${alpha.length} tokens, up to ${n} (${fmt(enumerationSize(alpha.length, n))} texts a function) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
  }
  // Each family's languages beyond the first: the dispatch, at a small size.
  for (const lang of LANGUAGES) {
    const fam = FAMILY_OF[lang];
    const alpha = fam === 'js' ? ALPHABETS.jsImport : ALPHABETS[fam];
    for (const fn of FUNCTIONS) for (const b of enumerate(alpha, 3)) await check(`enum dispatch ${lang} ${fn}`, fn, lang, b);
  }
}

async function grammar() {
  for (const [family, g] of Object.entries(GRAMMAR)) {
    if (only && !only.has(family)) continue;
    for (const lang of g.langs) for (const fn of g.fns) for (const b of grammarTexts(family)) await check(`grammar ${family} ${lang} ${fn}`, fn, lang, b);
  }
}

async function random() {
  for (const lang of LANGUAGES) {
    if (only && !only.has(lang)) continue;
    const r = rng(seed * 7919 + LANGUAGES.indexOf(lang));
    const vocab = FAMILY_VOCAB[FAMILY_OF[lang]];
    for (const fn of FUNCTIONS) {
      for (let done = 0; done < count; done += 10000) {
        const texts = Array.from({ length: Math.min(10000, count - done) }, () => randomText(r, vocab));
        await check(`random ${lang} ${fn}`, fn, lang, texts);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Growth and speed

/** Shapes per family: one unit of text, repeated to the size. */
const SHAPES = {
  js: {
    imports: (k) => `import { a${k}, b${k} as c${k} } from './m${k % 97}';\nimport d${k} from "e";\nconst f${k} = require('g');\n`,
    unclosed: (k) => `import { a${k}, b${k}\n`,
    blankRun: () => `import${' \n'.repeat(200)}{ a } from 'm';\n`,
    exportNoReexport: (k) => `export const a${k} = 1;\nexport { b${k} };\nexport default c;\n`,
    commentOpen: () => `/* import { a } from 'm'\n`,
    oneLine: (k) => `import a${k} from 'm'; export * from 'n'; `,
  },
  python: {
    imports: (k) => `from .m${k} import (a, b as c)\nimport d${k}.e as f\n`,
    unclosed: (k) => `from m import (a${k}, b\n`,
    blankRun: () => `from m import${' \\\n'.repeat(100)} a\n`,
    exportNoReexport: (k) => `x${k} = 1\n`,
    commentOpen: () => `"""from m import a\n`,
    oneLine: (k) => `from m import a${k}; `,
  },
  go: {
    imports: (k) => `import a${k} "x/y${k}"\nimport (\n\t"fmt"\n\tb "c/v2"\n)\n`,
    unclosed: (k) => `import (\n\t"a${k}"\n`,
    blankRun: () => `import${' \n'.repeat(200)}"m"\n`,
    exportNoReexport: (k) => `var x${k} = 1\n`,
    commentOpen: () => `/* import "m"\n`,
    oneLine: (k) => `import "m${k}"; `,
  },
  java: {
    imports: (k) => `import a.b.C${k};\nimport static d.E.f${k};\nimport g.*;\n`,
    unclosed: (k) => `import a.b${k}\n`,
    blankRun: () => `import${' \n'.repeat(200)}a.B;\n`,
    exportNoReexport: (k) => `class A${k} {}\n`,
    commentOpen: () => `/* import a.B;\n`,
    oneLine: (k) => `import a.B${k}; `,
  },
  php: {
    imports: (k) => `use A\\B\\C${k};\nuse D${k} as E;\n`,
    unclosed: (k) => `use A\\{B${k}, C\n`,
    blankRun: () => `use${' \n'.repeat(200)}A\\B;\n`,
    exportNoReexport: (k) => `$x${k} = 1;\n`,
    commentOpen: () => `/* use A\\B;\n`,
    oneLine: (k) => `use A\\B${k}; `,
  },
  c: {
    imports: (k) => `#include <a/b${k}.h>\n#include "c${k}.hpp"\n`,
    unclosed: (k) => `#include <a${k}\n`,
    blankRun: () => `${' \n'.repeat(200)}#include <a.h>\n`,
    exportNoReexport: (k) => `int x${k} = 1;\n`,
    commentOpen: () => `/* #include <a.h>\n`,
    oneLine: (k) => `#include <a${k}.h> `,
  },
};
const GROWTH_LANGS = { typescript: 'js', python: 'python', go: 'go', java: 'java', php: 'php', cpp: 'c' };

function shapeText(make, mb) {
  const want = Math.round(mb * 1024 * 1024);
  const parts = [];
  let size = 0;
  for (let k = 0; size < want; k++) {
    const p = make(k);
    parts.push(p);
    size += p.length;
  }
  return parts.join('').slice(0, want);
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function timeRef(fn, lang, text) {
  const t0 = process.hrtime.bigint();
  refAnswer(mod, fn, lang, text);
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

async function growth() {
  console.log('function | language | shape | ' + sizes.map((s) => `${s} MB ref / port (ms)`).join(' | '));
  for (const [lang, fam] of Object.entries(GROWTH_LANGS)) {
    if (only && !only.has(lang)) continue;
    for (const fn of FUNCTIONS) {
      if (fn === 'extractReExports' && !['typescript', 'python'].includes(lang)) continue;
      for (const [shape, make] of Object.entries(SHAPES[fam])) {
        const cells = [];
        let skipRef = false;
        // A probe at a sixteenth of the first size: the reference is not run at a size its time
        // grown with the square would take past the cap.
        const probeMb = sizes[0] / 16;
        let lastRef = { ms: timeRef(fn, lang, shapeText(make, probeMb)), mb: probeMb };
        {
          const probe = shapeText(make, probeMb);
          const v = verdict(refAnswer(mod, fn, lang, probe), kernelAnswers(kernel, fn, lang, [probe])[0]);
          if (v !== 'same' && v !== 'notExact') {
            console.log(`DIFF growth ${fn} ${lang} ${shape} probe`);
            tally(`growth ${lang} ${fn}`).differences++;
          }
        }
        for (const mb of sizes) {
          const text = shapeText(make, mb);
          // The port's answer is held to the reference's at every size the reference runs.
          let refMs = null;
          if (lastRef && lastRef.ms * (mb / lastRef.mb) ** 2 > cap * 1000) skipRef = true;
          const r = [];
          const p = [];
          for (let k = 0; k < 3; k++) {
            if (!skipRef) r.push(timeRef(fn, lang, text));
            p.push(kernelTime(kernel, fn, lang, [text]));
          }
          if (!skipRef) {
            refMs = median(r);
            lastRef = { ms: refMs, mb };
            const want = refAnswer(mod, fn, lang, text);
            const got = kernelAnswers(kernel, fn, lang, [text])[0];
            if (verdict(want, got) !== 'same' && verdict(want, got) !== 'notExact') {
              console.log(`DIFF growth ${fn} ${lang} ${shape} ${mb}`);
              tally(`growth ${lang} ${fn}`).differences++;
            }
          }
          cells.push(`${refMs === null ? 'skipped' : refMs.toFixed(1)} / ${median(p).toFixed(1)}`);
        }
        console.log(`${fn} | ${lang} | ${shape} | ${cells.join(' | ')}`);
      }
    }
  }
}

async function speed() {
  for (const root of rest) {
    const byLang = {};
    for (const f of walk(root)) {
      const lang = languageOf(f);
      if (!lang || lang === 'ruby') continue;
      if (statSync(f).size > 4 * 1024 * 1024) continue;
      (byLang[lang] ??= []).push(readFileSync(f, 'utf8'));
    }
    for (const fn of FUNCTIONS) {
      const ref = [];
      const inside = [];
      const entry = [];
      for (let k = 0; k < 5; k++) {
        let t0 = process.hrtime.bigint();
        for (const [lang, texts] of Object.entries(byLang)) for (const t of texts) refAnswer(mod, fn, lang, t);
        ref.push(Number(process.hrtime.bigint() - t0) / 1e6);
        let ms = 0;
        for (const [lang, texts] of Object.entries(byLang)) ms += kernelTime(kernel, fn, lang, texts);
        inside.push(ms);
        t0 = process.hrtime.bigint();
        for (const [lang, texts] of Object.entries(byLang)) for (const t of texts) kernelAnswers(kernel, fn, lang, [t]);
        entry.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      const files = Object.values(byLang).reduce((s, t) => s + t.length, 0);
      console.log(`${root} ${fn}: ${files} files; reference ${median(ref).toFixed(0)} ms, port inside the kernel ${median(inside).toFixed(0)} ms, port through the debug entry ${median(entry).toFixed(0)} ms`);
    }
  }
}

const t0 = Date.now();
if (mode === 'projects') await projects();
else if (mode === 'enumerate') await enumerateAll();
else if (mode === 'grammar') await grammar();
else if (mode === 'random') await random();
else if (mode === 'growth') await growth();
else if (mode === 'speed') await speed();
if (workers) for (const w of Object.values(workers)) w.close();
const bad = report();
console.log(`${mode} done in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(bad ? 1 : 0);
