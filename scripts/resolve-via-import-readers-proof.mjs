// The hand-written readers of resolveViaImport's port against the reference's
// own functions (scripts/resolve-via-import-readers.mjs says how each is
// reached), on:
//   - every text of up to N tokens of the reader's vocabulary, every gap
//     between two tokens nothing, a blank, a line end or CRLF (N per reader in
//     READERS, or --n); and after each of the reader's prefixes (joined by each
//     gap), every text of up to N - 1 tokens; for a reader marked `lineEnds`,
//     the same with a `\r` alone, U+2028 and U+2029 added to the vocabulary,
//     one token fewer;
//   - every file of the projects named that the reader's first test lets in:
//     as written, with CRLF line ends, and as damaged copies (cut short, a unit
//     removed, a token of the vocabulary inserted; three of each, seeded);
//   - random texts (tokens, gaps and stray units, seeded).
//
//   npm run build && node scripts/resolve-via-import-readers-proof.mjs [--only name,…] [--n N] [--random K] [--seed S] [--prefixed-only] [--line-ends-only] [--all-differences] [project…]
//
// With `--only` (how a planted fault is checked) the run ends at the first
// source that holds a difference, unless `--all-differences`.
//
// Prints a line per reader and source; exits 1 on any difference. A kernel
// answer that is "not exact" (a name with a lone surrogate) is counted apart.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { GAPS, LINE_ENDS, READERS, compareReader, enumerate } from './resolve-via-import-readers.mjs';

const require = createRequire(import.meta.url);

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

function gitFiles(root) {
  let listed;
  try {
    listed = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0');
  } catch {
    // Not a repository: every file under the root but node_modules and .git.
    listed = readdirSync(root, { recursive: true }).map(String).filter((f) => !/(?:^|[\\/])(?:node_modules|\.git)(?:[\\/]|$)/.test(f));
  }
  return listed.filter(Boolean).filter((f) => {
    try {
      const s = statSync(path.join(root, f));
      return s.isFile() && s.size < 4 << 20;
    } catch {
      return false;
    }
  });
}

/** Damaged copies of `text`: cut short, a unit removed, a token inserted; three of each. */
function damaged(text, vocab, rand) {
  const out = [];
  for (let k = 0; k < 3; k++) {
    const at = Math.floor(rand() * (text.length + 1));
    out.push(text.slice(0, at));
    if (text.length) {
      const r = Math.floor(rand() * text.length);
      out.push(text.slice(0, r) + text.slice(r + 1));
    }
    const tok = vocab[Math.floor(rand() * vocab.length)];
    out.push(text.slice(0, at) + tok + text.slice(at));
  }
  return out;
}

const STRAY = [' ', ' ', '\r', '\t', ' ', '﻿', '\ud800', 'é', '😀', '\\', '"', "'", '`', '/', '*', '#', '\n'];

function randomTexts(vocab, count, rand) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const len = 1 + Math.floor(rand() * 24);
    let s = '';
    for (let k = 0; k < len; k++) {
      const r = rand();
      if (r < 0.15) s += STRAY[Math.floor(rand() * STRAY.length)];
      else s += vocab[Math.floor(rand() * vocab.length)];
      const g = rand();
      s += g < 0.4 ? '' : g < 0.7 ? ' ' : g < 0.85 ? '\n' : g < 0.95 ? '\r\n' : '  \t';
    }
    out.push(s);
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    if (i < 0) return dflt;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const only = opt('--only', null)?.split(',');
  const ai = args.indexOf('--all-differences');
  const allDifferences = ai >= 0;
  if (allDifferences) args.splice(ai, 1);
  const nOverride = opt('--n', null);
  const randomCount = Number(opt('--random', '200000'));
  const seed = Number(opt('--seed', '1'));
  // `--prefixed-only`: only the enumerations after the readers' prefixes.
  const pi = args.indexOf('--prefixed-only');
  const prefixedOnly = pi >= 0;
  if (prefixedOnly) args.splice(pi, 1);
  // `--line-ends-only`: only the enumerations with the line terminators the gaps do not hold.
  const li = args.indexOf('--line-ends-only');
  const lineEndsOnly = li >= 0;
  if (lineEndsOnly) args.splice(li, 1);
  const projects = args.map((a) => path.resolve(a));
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const kernel = getKernel();
  if (!kernel?.debugResolveStep) throw new Error('no kernel with debugResolveStep');
  let bad = 0;
  const total = {};
  const line = (reader, source, r, ms) => {
    console.log(`${reader.padEnd(30)} ${source.padEnd(22)} texts ${String(r.texts).padStart(11)}  not exact ${String(r.notExact).padStart(6)}  differences ${r.differences}  (${(ms / 1000).toFixed(1)} s)`);
    for (const d of r.diffs) console.log(`  DIFF ${d}`);
    bad += r.differences;
    // With --only (a planted fault's check), the first difference ends the run.
    if (only && !allDifferences && bad > 0) {
      console.log(`READERS PROOF: ${bad} DIFFERENCES (stopped at the first source that holds one)`);
      process.exit(1);
    }
    const t = (total[reader] ??= { texts: 0, notExact: 0, differences: 0 });
    t.texts += r.texts;
    t.notExact += r.notExact;
    t.differences += r.differences;
  };
  const run = (name, arg, texts) => {
    const acc = { texts: 0, differences: 0, notExact: 0, diffs: [] };
    for (let i = 0; i < texts.length; i += 4000) {
      const r = compareReader(kernel, name, texts.slice(i, i + 4000), arg);
      acc.texts += r.texts;
      acc.differences += r.differences;
      acc.notExact += r.notExact;
      if (acc.diffs.length < 5) acc.diffs.push(...r.diffs.slice(0, 5 - acc.diffs.length));
    }
    return acc;
  };
  // The projects' files, read once.
  const files = [];
  for (const root of projects) for (const f of gitFiles(root)) {
    try {
      files.push([f, readFileSync(path.join(root, f), 'utf8')]);
    } catch {
      /* unreadable: skipped */
    }
  }
  for (const [name, spec] of Object.entries(READERS)) {
    if (only && !only.includes(name)) continue;
    const n = nOverride ? Number(nOverride) : spec.n;
    for (const arg of spec.args) {
      const label = arg ? `${name}(${arg})` : name;
      // 1. Enumeration, every count from 1 to n; after each prefix, to n - 1; with the line
      // terminators the gaps do not hold, one fewer again.
      let t0 = Date.now();
      const passes = [];
      for (const prefix of spec.prefixes ?? ['']) passes.push([prefix, spec.vocab, prefix ? n - 1 : n, '']);
      // A statement around the tokens (`frames`), one token fewer, the joins every gap.
      for (const [before, after] of spec.frames ?? []) passes.push([[before, after], spec.vocab, n - 1, ` in ${JSON.stringify(`${before}…${after}`)}`]);
      if (spec.lineEnds) for (const prefix of spec.prefixes ?? ['']) passes.push([prefix, [...spec.vocab, ...LINE_ENDS], prefix ? n - 2 : n - 1, ' with line ends']);
      for (const [prefix, vocab, upTo, tag] of passes) {
        if (prefixedOnly && !prefix && !tag) continue;
        if (lineEndsOnly && !tag) continue;
        t0 = Date.now();
        const acc = { texts: 0, differences: 0, notExact: 0, diffs: [] };
        for (let count = 1; count <= upTo; count++) {
          let batch = [];
          const flush = () => {
            const r = run(name, arg, batch);
            acc.texts += r.texts;
            acc.differences += r.differences;
            acc.notExact += r.notExact;
            if (acc.diffs.length < 5) acc.diffs.push(...r.diffs.slice(0, 5 - acc.diffs.length));
            batch = [];
            if (only && !allDifferences && acc.differences > 0) {
              line(label, `${prefix ? `after ${JSON.stringify(prefix)}` : 'enumeration'} (to the first difference)`, acc, Date.now() - t0);
            }
          };
          for (const s of enumerate(vocab, count)) {
            if (Array.isArray(prefix)) for (const gap of GAPS) batch.push(`${prefix[0]}${gap}${s}${gap}${prefix[1]}`, `${prefix[0]}${gap}${s}${prefix[1]}`);
            else for (const gap of prefix ? GAPS : ['']) batch.push(prefix + gap + s);
            if (batch.length >= 20000) flush();
          }
          flush();
        }
        line(label, `${Array.isArray(prefix) ? 'framed' : prefix ? `after ${JSON.stringify(prefix)}` : 'enumeration'}${tag} n=${upTo}`, acc, Date.now() - t0);
      }
      const written = [...(spec.written ?? []), ...(spec.witnesses ?? []).filter(([a]) => a === arg).map(([, t]) => t)];
      if (written.length) {
        t0 = Date.now();
        line(label, 'written', run(name, arg, written), Date.now() - t0);
      }
      if (prefixedOnly || lineEndsOnly) continue;
      // 2. The projects' files the reader's first test lets in: as written, CRLF, damaged.
      if (files.length) {
        t0 = Date.now();
        const rand = rng(seed);
        const picked = spec.path ? files.map(([f]) => f) : files.filter(([f, t]) => spec.test(t, f)).map(([, t]) => t);
        const texts = [];
        for (const t of picked) {
          texts.push(t);
          if (!spec.path) {
            texts.push(t.replace(/\r?\n/g, '\r\n'));
            texts.push(...damaged(t, spec.vocab, rand));
          }
        }
        line(label, `files (${picked.length})`, run(name, arg, texts), Date.now() - t0);
      }
      // 3. Random texts.
      t0 = Date.now();
      line(label, 'random', run(name, arg, randomTexts(spec.vocab, randomCount, rng(seed + 11))), Date.now() - t0);
    }
  }
  console.log('');
  for (const [k, v] of Object.entries(total)) console.log(`TOTAL ${k.padEnd(30)} texts ${v.texts}  not exact ${v.notExact}  differences ${v.differences}`);
  console.log(bad ? `READERS PROOF: ${bad} DIFFERENCES` : 'READERS PROOF: no difference');
  process.exit(bad ? 1 : 0);
}

await main();
