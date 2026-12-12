/**
 * The speed of the kernel's regular expressions against V8
 * (docs/design/kernel-js-semantics.md): for the patterns of the resolution
 * layer that run most, tier 1 (the `regex` crate, when the translator takes
 * the pattern), tier 2 (`regress`) and V8 on real source files, the median
 * of `--repeat` runs (7 by default) after one warm-up.
 *
 *   node scripts/jsre-speed.mjs --counts <counts.json> --repos <dir> [--repos <dir>…] [--top 20] [--repeat 7]
 *
 * `counts.json` comes from `scripts/jsre-count-preload.cjs` (an index run
 * that counts every RegExp execution by source and flags); only patterns of
 * the inventory of `src/resolution/` are taken, the most run first.
 *
 * Two shapes per pattern: `scan`, every match in a text of about 1 MB made
 * of the pattern's languages' files (a `g` loop from each match's end); and
 * `lines`, each line of that text tested alone (a text of its own each, as
 * the reference makes one per line). The kernel's times include building
 * its views of each text. Then the large-text rows: `\w+` over 4 MB with
 * non-ASCII characters throughout, and the same text with a lone surrogate.
 * Run it alone on the machine: it measures time.
 */
import fs from 'node:fs';
import { inventory } from './jsre-inventory.mjs';
import { loadKernel, toBuf, sourceFiles, languagesOf, v8Override } from './jsre-proof.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const multi = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const top = Number(opt('--top', '20'));
const repeat = Number(opt('--repeat', '7'));
const kernel = loadKernel();
if (!kernel) {
  console.error('no kernel binary: run scripts/build-kernel.sh');
  process.exit(2);
}
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const time = (f) => {
  f();
  const xs = [];
  for (let i = 0; i < repeat; i++) {
    const t0 = performance.now();
    f();
    xs.push(performance.now() - t0);
  }
  return median(xs);
};

function v8Scan(source, flags, text) {
  const re = new RegExp(source, flags.replace(/[gy]/g, '') + 'g');
  return () => {
    re.lastIndex = 0;
    let n = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      n++;
      if (m[0] === '') re.lastIndex++;
    }
    return n;
  };
}

function v8Lines(source, flags, lines) {
  const re = new RegExp(source, flags.replace(/[gy]/g, ''));
  return () => {
    let n = 0;
    for (const l of lines) if (re.test(l)) n++;
    return n;
  };
}

function kernelTime(source, flags, tier, text, op) {
  try {
    const buf = toBuf(text);
    kernel.debugJsRegexTime(source, flags, tier, buf, op, 1, v8Override());
    return median(kernel.debugJsRegexTime(source, flags, tier, buf, op, repeat, v8Override()));
  } catch {
    return null;
  }
}

const fmt = (x) => (x === null ? '-' : x < 10 ? x.toFixed(2) : x.toFixed(1));
const ratio = (a, b) => (a === null || b === null ? '-' : (a / b).toFixed(2));
const rows = [];

const counts = opt('--counts') ? JSON.parse(fs.readFileSync(opt('--counts'), 'utf8')) : [];
const inv = inventory();
const where = new Map();
for (const p of inv.patterns) {
  const k = p.source + '\u0000' + p.flags;
  if (!where.has(k)) where.set(k, p);
}
const chosen = counts.filter((c) => where.has(c.source + '\u0000' + c.flags)).slice(0, top);
const repos = multi('--repos');
const textCache = new Map();
const textFor = (exts) => {
  const key = String(exts);
  if (!textCache.has(key)) {
    const files = sourceFiles(repos, exts);
    let t = '';
    for (const f of files) {
      if (t.length > 1_000_000) break;
      t += fs.readFileSync(f, 'utf8') + '\n';
    }
    textCache.set(key, t);
  }
  return textCache.get(key);
};

console.log('| # | pattern | where | runs counted | tier | scan V8 ms | scan T1 ms | scan T2 ms | lines V8 ms | lines T1 ms | lines T2 ms | T1/V8 scan | T2/V8 scan |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
chosen.forEach((c, i) => {
  const p = where.get(c.source + '\u0000' + c.flags);
  const info = JSON.parse(kernel.debugJsRegexInfo(c.source, c.flags));
  let text = textFor(languagesOf(p.file));
  if (text.length < 100_000) text = textFor(null);
  const lines = text.split('\n');
  const sv = time(v8Scan(c.source, c.flags, text));
  const lv = time(v8Lines(c.source, c.flags, lines));
  const s1 = info.tier === 'translated' ? kernelTime(c.source, c.flags, 'translated', text, 'scan') : null;
  const s2 = kernelTime(c.source, c.flags, 'fallback', text, 'scan');
  const l1 = info.tier === 'translated' ? kernelTime(c.source, c.flags, 'translated', text, 'lines') : null;
  const l2 = kernelTime(c.source, c.flags, 'fallback', text, 'lines');
  const shown = `\`/${c.source.length > 60 ? c.source.slice(0, 57) + '...' : c.source}/${c.flags}\``.replace(/\|/g, '\\|');
  console.log(`| ${i + 1} | ${shown} | ${p.file.replace('src/resolution/', '')}:${p.line} | ${c.n} | ${info.tier} | ${fmt(sv)} | ${fmt(s1)} | ${fmt(s2)} | ${fmt(lv)} | ${fmt(l1)} | ${fmt(l2)} | ${ratio(s1, sv)} | ${ratio(s2, sv)} |`);
  rows.push({ ...c, file: p.file, line: p.line, tier: info.tier, sv, s1, s2, lv, l1, l2, textUnits: text.length, lineCount: lines.length });
});

// The large non-ASCII text (offsets convert by table, never by a scan from the start).
const unit = 'é αβγ foo_bar(x) — 😀 日本語 identifier_42\n';
const big = unit.repeat(Math.ceil(4_000_000 / unit.length)).slice(0, 4_000_000);
const lone = big.slice(0, 2_000_000) + '\ud800' + big.slice(2_000_001);
console.log('');
console.log('| text | pattern | matches | V8 ms | T1 ms | T2 ms |');
console.log('|---|---|---|---|---|---|');
for (const [name, text] of [
  ['4 MB, non-ASCII throughout', big],
  ['the same with one lone surrogate', lone],
]) {
  for (const [source, flags] of [
    ['\\w+', 'g'],
    ['\\w+', 'gu'],
  ]) {
    const scan = v8Scan(source, flags, text);
    const n = scan();
    const sv = time(scan);
    const s1 = kernelTime(source, flags, 'translated', text, 'scan');
    const s2 = kernelTime(source, flags, 'fallback', text, 'scan');
    console.log(`| ${name} (${text.length} units) | \`/${source}/${flags}\` | ${n} | ${fmt(sv)} | ${fmt(s1)} | ${fmt(s2)} |`);
  }
}
if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify(rows, null, 1));
