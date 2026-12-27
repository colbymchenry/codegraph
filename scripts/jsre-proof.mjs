/**
 * The proof that the kernel's JavaScript regular expressions give V8's
 * answers (docs/design/kernel-js-semantics.md): shared by the bounded test
 * (`__tests__/kernel-jsre.test.ts`) and the longer sweep
 * (`scripts/jsre-sweep.mjs`).
 *
 * For a pattern and a list of texts, `runOne` applies the ten operations of
 * `codegraph-kernel/src/jsre/debug.rs` with V8 and serializes the answers
 * the way the kernel does; the kernel's `debugJsRegexRun` does the same in
 * Rust, through the tier asked for. The two lines must be equal, text for
 * text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The kernel binary: `CODEGRAPH_KERNEL_PATH` when set (a build with a planted fault), else the staged one. */
export function kernelPath() {
  return process.env.CODEGRAPH_KERNEL_PATH || path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
}

/**
 * The kernel, told the running Node's Unicode version before anything is
 * compiled (`k.unicodeHeld`: whether it holds that version's tables; when it
 * does not, every \p{…} pattern has no exact tier and a case mapping of a
 * text outside ASCII answers REFUSED).
 */
export function loadKernel() {
  const p = kernelPath();
  if (!fs.existsSync(p)) return undefined;
  const k = require(p);
  if (typeof k.debugJsRegexRun !== 'function') return undefined;
  k.unicodeHeld = typeof k.setUnicodeVersion === 'function' ? k.setUnicodeVersion(process.versions.unicode) : false;
  k.v8Proven = typeof k.setV8Version === 'function' ? k.setV8Version(process.versions.v8) : false;
  // Proving a V8 version not on the kernel's list (`v8Override`): the
  // pattern entries are given the running V8's version explicitly, as if it
  // were listed. The process's own version is never changed.
  for (const name of ['debugJsRegexInfo', 'debugJsRegexRun', 'debugJsRegexMatchStarts']) {
    const f = k[name];
    const arity = { debugJsRegexInfo: 2, debugJsRegexRun: 4, debugJsRegexMatchStarts: 3 }[name];
    k[name] = (...a) => f(...a.slice(0, arity), a[arity] ?? v8Override());
  }
  return k;
}

/**
 * The running V8's version when the proof is asked to run against it as if
 * the kernel listed it (`CODEGRAPH_JSRE_PROVE_V8=1`, or the sweep's
 * `--prove-v8`); undefined otherwise.
 */
export function v8Override() {
  return process.env.CODEGRAPH_JSRE_PROVE_V8 === '1' ? process.versions.v8 : undefined;
}

/** The proof runs: the running V8 is on the kernel's list, or asked for explicitly. */
export function proofRuns(k) {
  return Boolean(k && (k.v8Proven || v8Override()));
}

/** The line a run prints when the proof does not run for the running V8. */
export function proofSkippedLine(k) {
  return `the proof did not run for V8 ${process.versions.v8}: the kernel's list holds ${k.debugJsV8Proven().join(', ')}, so it refuses every pattern here; set CODEGRAPH_JSRE_PROVE_V8=1 (sweep: --prove-v8) to run the proof against this V8, then add it to jsre::engine::V8_PROVEN`;
}

// ---------------------------------------------------------------------------
// The serialization (jsre::debug::ser).

function serStr(s) {
  let o = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c < 0x7f && c !== 0x22 && c !== 0x5c) o += s[i];
    else o += '\\u' + c.toString(16).padStart(4, '0');
  }
  return o + '"';
}

export function ser(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return serStr(v);
  if (Array.isArray(v)) return '[' + v.map(ser).join(',') + ']';
  throw new Error('ser: ' + typeof v);
}

export const TEMPLATE = "[$&|$1|$2|$10|$01|$00|$<a>|$<b>|$`|$'|$$|$0|$<x|$9]";
/** Without $` and $' (quadratic output) for a text longer than LONG_TEXT. */
export const TEMPLATE_LONG = '[$&|$1|$2|$10|$01|$00|$<a>|$<b>|$$|$0|$<x|$9]';
export const LONG_TEXT = 1000;

const matchV = (m) => (m === null ? null : [m.index, ...Array.from(m, (g) => (g === undefined ? null : g))]);

/** How many capturing groups `re` has. */
export function groupCount(re) {
  return new RegExp(re.source + '|', re.flags.replace(/[gy]/g, '')).exec('').length - 1;
}

/** The ten operations of `jsre::debug::run_one`, with V8. */
export function runOne(re, text) {
  const len = text.length;
  const gy = re.global || re.sticky;
  const out = [];
  // 1.
  const starts = [0, 1, len >> 1, len, len + 1].filter((p, i, a) => i === 0 || p !== a[i - 1]);
  const ex = [];
  for (const p of starts) {
    re.lastIndex = p;
    const m = re.exec(text);
    ex.push([matchV(m), re.lastIndex]);
  }
  out.push(ex);
  // 2.
  const lp = [];
  re.lastIndex = 0;
  for (let k = 0; k < (gy ? 200 : 1); k++) {
    const m = re.exec(text);
    if (m === null) {
      lp.push(null);
      break;
    }
    lp.push(matchV(m));
    if (m[0] === '') re.lastIndex++;
  }
  out.push(lp);
  // 3.
  re.lastIndex = 0;
  const b = re.test(text);
  out.push([b, re.lastIndex]);
  // 4.
  re.lastIndex = 0;
  const mm = text.match(re);
  out.push([mm === null ? null : re.global ? Array.from(mm) : matchV(mm), re.lastIndex]);
  // 5.
  re.lastIndex = 0;
  try {
    out.push(Array.from(text.matchAll(re), matchV));
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    out.push('TypeError');
  }
  // 6.
  const tpl = len > LONG_TEXT ? TEMPLATE_LONG : TEMPLATE;
  re.lastIndex = 0;
  const r1 = text.replace(re, tpl);
  out.push([r1, re.lastIndex]);
  // 7.
  const n = groupCount(re);
  re.lastIndex = 0;
  const r2 = text.replace(re, (...args) => {
    const caps = args.slice(0, n + 1).map((g) => (g === undefined ? '~' : g));
    return `{${args[n + 1]}:${caps.join('|')}}`;
  });
  out.push([r2, re.lastIndex]);
  // 8.
  re.lastIndex = 0;
  try {
    out.push(text.replaceAll(re, tpl));
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    out.push('TypeError');
  }
  // 9.
  out.push([text.split(re), text.split(re, 2), text.split(re, 0)].map((a) => a.map((x) => (x === undefined ? null : x))));
  // 10.
  re.lastIndex = 0;
  out.push(text.search(re));
  return ser(out);
}

export const toBuf = (s) => Buffer.from(s, 'utf16le');
export const fromBuf = (b) => Buffer.from(b).toString('utf16le');

// ---------------------------------------------------------------------------
// Texts.

/** A small deterministic generator. */
export function rngOf(seed) {
  let x = BigInt(seed) * 0x9e3779b97f4a7c15n + 1n;
  const mask = (1n << 64n) - 1n;
  return {
    next() {
      x ^= x >> 12n;
      x ^= (x << 25n) & mask;
      x ^= x >> 27n;
      x &= mask;
      return Number(((x * 0x2545f4914f6cdd1dn) & mask) >> 11n) / 2 ** 53;
    },
    below(n) {
      return Math.floor(this.next() * n);
    },
    pick(a) {
      return a[Math.floor(this.next() * a.length)];
    },
  };
}

/** Every character of JavaScript's white space and line terminators. */
export const JS_SPACES = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff].map((c) => String.fromCharCode(c));

/** The edges a pattern's texts always hold besides its own vocabulary. */
export const EDGE_TOKENS = [
  ...JS_SPACES,
  '\r\n', '\u0085', '\u180e', '\u200b', '\u0000',
  'é', 'É', 'ß', 'Σ', 'σ', 'ς', 'İ', 'ı', 'ſ', '\u212a', 'ǅ', 'ﬀ', 'Ω', 'ω', 'ñ', 'ü', '日本', 'я',
  '😀', '\u{10400}', '\ud800', '\udc00', '\udbff', '\udfff', '\ud83d',
  // Characters whose properties or case mappings differ between Unicode 16 and 17.
  '\u088f', '\ua7ce', '\ua7cf', '\ua7d2', '\ua7d4', '\u{10940}', '\u{11de0}', '\u{16ea0}', '\u{16ebb}', '\u{187f8}',
  'a', 'Z', 'k', 'K', 's', 'S', '_', '$', '0', '9', '.', '-', ',', ';', ':', '(', ')', '[', ']', '{', '}', '<', '>', '"', "'", '`', '/', '\\', '#', '@', '=', '*', '+', '?', '|', '^', '!', '&', '%', '~',
  'foo', 'Bar', 'x1', 'import', 'return', 'function', 'class', 'def', 'self', 'this.', '::', '->', '=>', '//', '/*', '*/',
];

/**
 * Random texts for a pattern: the kernel's samples from the pattern's tree
 * (most of them match), each also with edge tokens dropped in, and
 * concatenations of the pattern's vocabulary with the edge tokens.
 */
export function randomTexts(kernel, source, flags, rng, count) {
  const gen = kernel.debugJsRegexTexts(source, flags, rng.below(2 ** 31), Math.max(4, count >> 1)).map(fromBuf);
  const nSamples = Math.max(4, count >> 1);
  const samples = gen.slice(0, nSamples);
  const vocab = gen.slice(nSamples);
  const pool = [...vocab, ...vocab, ...EDGE_TOKENS];
  const out = [''];
  // Loops made to go round: the pattern's own literal runs two, three and
  // six times, then another of its runs (a quantified group's continuation).
  const runs = vocab.filter((v) => v.length > 0).slice(0, 4);
  for (const v of runs) for (const k of [2, 3, 6]) for (const w of runs.slice(0, 3)) out.push(v.repeat(k) + w);
  for (const s of samples) {
    out.push(s);
    // A sample with tokens at its edges and inside.
    const k = rng.below(s.length + 1);
    out.push(rng.pick(pool) + s.slice(0, k) + rng.pick(pool) + s.slice(k) + rng.pick(pool));
  }
  while (out.length < count * 1.5) {
    const n = 1 + rng.below(12);
    let t = '';
    for (let i = 0; i < n; i++) t += rng.next() < 0.3 && samples.length ? rng.pick(samples) : rng.pick(pool);
    out.push(t);
  }
  // Half of the texts kept all ASCII (the kernel reads those as bytes).
  return out.map((t, i) => (i % 2 === 1 ? t.replace(/[^\x00-\x7f]/g, ' ') : t));
}

/** The source-file extensions a resolution file's patterns read. */
export function languagesOf(file) {
  const f = file.toLowerCase();
  const table = [
    [/pascal|delphi/, ['pas', 'dpr', 'inc']],
    [/vbnet|vb-/, ['vb']],
    [/ruby|rails/, ['rb']],
    [/python|django|flask|fastapi/, ['py']],
    [/dart|flutter/, ['dart']],
    [/swift|vapor/, ['swift', 'm', 'mm', 'h']],
    [/objc/, ['m', 'mm', 'h', 'swift']],
    [/kotlin|ktor/, ['kt']],
    [/java|spring/, ['java', 'kt']],
    [/go-|goframe|gin|\bgo\b/, ['go']],
    [/rust|axum|cargo|tauri/, ['rs', 'ts']],
    [/(^|[^a-z])c-|cpp|c-fnptr|c-macro|c-feature/, ['c', 'h', 'cpp', 'cc', 'hpp']],
    [/csharp|aspnet/, ['cs']],
    [/php|laravel|drupal|codeigniter|symfony|shopify/, ['php', 'liquid']],
    [/scala/, ['scala']],
    [/erlang|elixir/, ['erl', 'ex']],
    [/react|next|expo|jsx|svelte|vue|angular|express|nestjs|elysia|tanstack|js-|event-emitter|tier-synth|import-resolver|path-aliases|workspace/, ['ts', 'tsx', 'js', 'jsx', 'vue', 'svelte', 'mjs', 'cjs']],
  ];
  for (const [re, exts] of table) if (re.test(f)) return exts;
  return null; // every language
}

/** Files under `dirs` with one of `exts` (null: any source file), sorted. */
export function sourceFiles(dirs, exts, maxBytes = 200_000) {
  const any = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|rb|go|java|kt|scala|rs|c|h|cc|cpp|hpp|cs|php|swift|m|mm|dart|pas|dpr|inc|vb|erl|ex|lua|r|sol|tf|nix|liquid)$/i;
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const ext = path.extname(e.name).slice(1).toLowerCase();
        if (exts ? exts.includes(ext) : any.test(e.name)) {
          try {
            if (fs.statSync(p).size <= maxBytes) out.push(p);
          } catch {}
        }
      }
    }
  };
  for (const d of dirs) walk(d);
  return out.sort();
}

/** Real texts: `whole` files whole (cut at `cap` units) and `lines` of their lines. */
export function realTexts(files, rng, whole, lines, cap = 40_000) {
  const out = [];
  if (!files.length) return out;
  for (let k = 0; k < whole; k++) {
    const text = fs.readFileSync(rng.pick(files), 'utf8');
    out.push(text.length > cap ? text.slice(0, cap) : text);
    const ls = text.split('\n');
    for (let j = 0; j < lines / whole; j++) out.push(rng.pick(ls));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The comparison.

/** The tiers a pattern is compared in: the one `JsRegex::new` picks, and tier 2 beside 1 and 3 (a guard hands a text to it). */
export function tiersOf(info) {
  // Tier 2 beside tiers 1 and 3 where it is exact: a pattern it is not
  // exact for never reaches it (`JsRegex::new` refuses such a pattern when a
  // guard could send a text there).
  if (info.tier === 'translated' || info.tier === 'hand') return info.inexact ? ['auto'] : ['auto', 'fallback'];
  if (info.tier === 'fallback') return ['auto'];
  return [];
}

// ---------------------------------------------------------------------------
// V8 in both its engines.

const WORKER = path.join(REPO, 'scripts', 'jsre-v8-worker.mjs');

/**
 * V8 12.4 runs a pattern's first executions in its bytecode interpreter and
 * the later ones in compiled code, and the two can answer differently
 * (docs/design/kernel-js-semantics.md, "V8 answering two ways"). The proof
 * takes V8's answers from both, each in a child Node started on that engine
 * alone, so that every text's answer is that engine's whatever ran before.
 */
export const V8_ENGINES = { interp: '--regexp-interpret-all', native: '--regexp-tier-up-ticks=0' };

function runEngine(flag, jobs, timeout) {
  const r = spawnSync(process.execPath, [flag, WORKER], { input: JSON.stringify(jobs), maxBuffer: 2 ** 31 - 1, timeout, encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return JSON.parse(r.stdout);
}

/**
 * V8's answers for each job ({ source, flags, texts }) in both engines:
 * `{ interp, native }`, each an array of `runOne` lines, `{ error }`, or
 * `{ stalled: true }` (no answer within `jobTimeoutMs`: V8 itself can
 * backtrack for ever).
 */
export function v8Both(jobs, { batchTimeoutMs = 180_000, jobTimeoutMs = 15_000 } = {}) {
  const res = {};
  for (const [name, flag] of Object.entries(V8_ENGINES)) {
    let out = jobs.length ? runEngine(flag, jobs, batchTimeoutMs) : [];
    if (!out) out = jobs.map((j) => runEngine(flag, [j], jobTimeoutMs)?.[0] ?? { stalled: true });
    res[name] = out;
  }
  return jobs.map((_, i) => ({ interp: res.interp[i], native: res.native[i] }));
}

/**
 * The kernel against V8 on every text, in each tier, with V8's answers from
 * both engines (`v8`, from v8Both). A text on which the two engines answer
 * differently is counted (`twoWays`), and is a difference unless the kernel
 * refuses the pattern (no tier). Otherwise the kernel must give the one
 * answer both engines give. `{ runs, diffs, twoWays, stalled }`.
 */
export function provePattern(kernel, source, flags, texts, tiers, maxDiffs = 3, v8 = undefined) {
  v8 ??= v8Both([{ source, flags, texts }])[0];
  if (v8.interp?.stalled || v8.native?.stalled) return { runs: 0, diffs: [], twoWays: 0, stalled: true };
  if (v8.interp?.error || v8.native?.error) return { runs: 0, diffs: [{ tier: 'v8', text: '', kernel: '', v8: v8.interp.error ?? v8.native.error }], twoWays: 0 };
  const diffs = [];
  let twoWays = 0;
  for (let i = 0; i < texts.length; i++) {
    if (v8.interp[i] === v8.native[i]) continue;
    twoWays++;
    if (tiers.length && diffs.length < maxDiffs) diffs.push({ tier: 'v8 answers two ways, the kernel keeps a tier', text: texts[i], kernel: v8.interp[i], v8: v8.native[i] });
  }
  const bufs = texts.map(toBuf);
  let runs = 0;
  for (const tier of tiers) {
    let got;
    try {
      got = kernel.debugJsRegexRun(source, flags, tier, bufs);
    } catch (e) {
      got = texts.map(() => `THROW: ${e.message}`);
    }
    for (let i = 0; i < texts.length; i++) {
      runs++;
      if (v8.interp[i] !== v8.native[i]) continue;
      if (got[i] !== v8.interp[i] && diffs.length < maxDiffs) diffs.push({ tier, text: texts[i], kernel: got[i], v8: v8.interp[i] });
    }
  }
  return { runs, diffs, twoWays };
}

/** provePattern for many patterns at once (one pair of V8 children): items `{ source, flags, texts, tiers }`. */
export function provePatterns(kernel, items, maxDiffs = 3) {
  const v8 = v8Both(items.map(({ source, flags, texts }) => ({ source, flags, texts })));
  return items.map((it, k) => provePattern(kernel, it.source, it.flags, it.texts, it.tiers, maxDiffs, v8[k]));
}

// ---------------------------------------------------------------------------
// The differential fuzz of the translator: random patterns from a grammar of
// every construct the translator reads or refuses.

const FUZZ_CHARS = ['a', 'b', 'A', 'B', 'k', 'K', 's', 'S', 'x', '_', '0', '9', ' ', '-', ',', '.', 'é', 'É', 'ſ', '\u212a', 'Σ', 'ς', '😀', '\u2028', '\u00a0', '\ufeff', '\u0085', '$', ']', '}', '{'];
const FUZZ_ESCAPES = ['\\p{Nope}', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\n', '\\r', '\\t', '\\v', '\\f', '\\0', '\\cJ', '\\c', '\\x41', '\\x4', '\\u00e9', '\\u212A', '\\uD83D', '\\uDE00', '\\uD83D\\uDE00', '\\u{1F600}', '\\.', '\\-', '\\/', '\\$', '\\a', '\\8', '\\12', '\\101', '\\k', '\\p{Lu}', '\\P{L}'];
const FUZZ_CLASS_ATOMS = ['a', 'z', 'A', 'Z', '0', '9', '_', '-', ' ', '.', 'é', 'ſ', '\u212a', '😀', '\\d', '\\w', '\\s', '\\S', '\\W', '\\b', '\\B', '\\-', '\\]', '\\u00e0', '\\uD800', '\\uDFFF', '\\x7f', '\\x80', '\\c1', '\\c_', '\\0', '\\12', '\\u2028', '^', '['];

function fuzzClass(rng) {
  let s = '[';
  if (rng.next() < 0.35) s += '^';
  const n = rng.below(4);
  for (let i = 0; i < n; i++) {
    const a = rng.pick(FUZZ_CLASS_ATOMS);
    if (rng.next() < 0.3) s += a + '-' + rng.pick(FUZZ_CLASS_ATOMS);
    else s += a;
  }
  return s + ']';
}

function fuzzAtom(rng, depth, st) {
  const r = rng.next();
  if (r < 0.28) return rng.pick(FUZZ_CHARS);
  if (r < 0.42) return rng.pick(FUZZ_ESCAPES);
  if (r < 0.5) return '.';
  if (r < 0.62) return fuzzClass(rng);
  if (r < 0.66 && st.groups > 0) return '\\' + (1 + rng.below(st.groups));
  if (r < 0.68 && st.named) return '\\k<a>';
  if (depth > 3) return rng.pick(FUZZ_CHARS);
  const body = fuzzAlt(rng, depth + 1, st);
  const g = rng.next();
  if (g < 0.4) {
    st.groups++;
    return '(' + body + ')';
  }
  if (g < 0.5 && !st.named) {
    st.named = true;
    st.groups++;
    return '(?<a>' + body + ')';
  }
  if (g < 0.75) return '(?:' + body + ')';
  if (g < 0.85) return '(?=' + body + ')';
  if (g < 0.9) return '(?!' + body + ')';
  if (g < 0.95) return '(?<=' + body + ')';
  return '(?<!' + body + ')';
}

const QUANTS = ['*', '+', '?', '{2}', '{0,2}', '{1,}', '{2,3}', '{0}', '{,2}', '{1'];

function fuzzTerm(rng, depth, st) {
  const r = rng.next();
  if (r < 0.06) return '^';
  if (r < 0.12) return '$';
  if (r < 0.17) return '\\b';
  if (r < 0.2) return '\\B';
  let a = fuzzAtom(rng, depth, st);
  if (rng.next() < 0.4) {
    a += rng.pick(QUANTS);
    if (rng.next() < 0.3) a += '?';
  }
  return a;
}

function fuzzAlt(rng, depth, st) {
  const parts = [];
  const n = 1 + (rng.next() < 0.3 ? rng.below(3) : 0);
  for (let i = 0; i < n; i++) {
    let s = '';
    const m = rng.below(4) + (depth === 0 ? 1 : 0);
    for (let j = 0; j < m; j++) s += fuzzTerm(rng, depth, st);
    parts.push(s);
  }
  return parts.join('|');
}

const FUZZ_FLAGS = ['', '', 'g', 'g', 'i', 'gi', 'm', 'gm', 'y', 's', 'u', 'gu', 'iu', 'giu', 'gimu', 'gmi', 'gy', 'su', 'my'];

/**
 * The traps an automaton falls into where a backtracking engine does not,
 * as templates over small atoms: a quantified group's captures reset at each
 * iteration, an iteration past the minimum that matches empty, line anchors
 * beside \r and U+2028, \b and \B beside non-ASCII letters, a lone astral
 * character under u, a negated class around the surrogate block.
 */
export const TRAPS = [
  '(?:(A)|B)+', '(A|(B))+', '(?:(A)|B){2,}', '(?:(A)?B)+', '((A)|B)*C', '(?:(A)|(B))*?C', '(?:A(B)?)+',
  '(?:|A)*', '(?:A|)*', '(A*)*', '(A*)+', '(?:A?)+', '(?:A*?)+B', '(|A){2,3}', '(?:\\b|A)+',
  '^A$', '^$', '^\\s*A', 'A$|^B', '\\bA\\b', '\\BA', 'A\\B', '[^A]+', '[^\\S]', '[^\\w]B', '.A.', '[^\\uD800-\\uDBFF]+',
  // A Unicode property escape (a pattern the parser does not read) beside
  // the classes `i` with `u` changes (U+017F, U+212A fold to s and k).
  '\\p{L}[\\W.]', '\\p{L}\\wA', '\\p{Lu}\\bA', '\\P{L}\\BA', '[\\p{L}\\W]A', '\\p{L}[cA\\W]', '\\p{Ll}+\\W',
  // A positive lookahead inside a quantifier: V8's interpreter and its compiled code can answer it two ways.
  '(?:(?=a)ax)+\\t ', '(?:(?=A)AB){0,5}\\t ', '((?=A)A){1,3}C', '(?:(?=A)A|B){1,5}C',
  // A numeric reference, forward and backward, directly before a raw astral literal, an escaped
  // one, a class, a group (V8 reads the raw one after a forward reference as its trail unit, under u).
  '\\1😀()', '()\\2😀()', '\\1😀+()', '\\1A😀()', '\\1\\u{1F600}()', '\\1[😀]()', '\\1(?:😀)()', '(?:\\1😀)()', '(A)\\1😀', '\\1x\\2😀()()',
  // What differs between V8 profiles: modifier groups and a group name used twice (12.4 throws,
  // 13.6 reads), and a lone astral atom read from inside a pair (12.4 does not step back).
  '(?i:A)B', '(?-i:A)B', '(?i-m:A)', '(?<a>A)|(?<a>B)', '(?:(?<a>A)|(?<a>B))\\k<a>', '😀', '\\u{1F600}', '😀|A',
];
const TRAP_ATOMS = ['a', 'b', 'ab', '.', '\\w', '\\s', '[ab]', 'a?', '\u00e9', '\u{1F600}', 'k', 'S'];

/** A random pattern and flags: a trap one time in five, else from the grammar. */
export function fuzzPattern(rng) {
  if (rng.next() < 0.2) {
    const t = rng.pick(TRAPS).replace(/[ABC]/g, () => rng.pick(TRAP_ATOMS));
    return { source: t, flags: rng.pick(FUZZ_FLAGS) };
  }
  const st = { groups: 0, named: false };
  return { source: fuzzAlt(rng, 0, st), flags: rng.pick(FUZZ_FLAGS) };
}

/** Random texts for the fuzz. */
export function fuzzTexts(kernel, source, flags, rng, count) {
  const out = randomTexts(kernel, source, flags, rng, count);
  for (let i = 0; i < count / 2; i++) {
    let t = '';
    const n = rng.below(10);
    for (let j = 0; j < n; j++) t += rng.next() < 0.6 ? rng.pick(FUZZ_CHARS) : rng.pick(EDGE_TOKENS);
    out.push(t);
  }
  return out;
}

/**
 * One fuzzed pattern, before V8 runs it: V8's verdict on its syntax against
 * the kernel's, then its texts and tiers. `{ kind, info, diffs, texts?, tiers? }`;
 * a pattern V8 throws on and the kernel refuses (a property name the
 * kernel does not hold: it does not carry V8's list) is `syntax-refused`,
 * apart from a disagreement (V8 throws and the kernel compiles, or the
 * kernel says error where V8 compiles).
 */
export function fuzzPrepare(kernel, source, flags, rng, textCount) {
  let v8Error = null;
  try {
    new RegExp(source, flags);
  } catch (e) {
    v8Error = e.message;
  }
  let info;
  try {
    info = JSON.parse(kernel.debugJsRegexInfo(source, flags));
  } catch (e) {
    return { kind: 'throw', info: { tier: 'throw' }, diffs: [{ tier: 'info', text: '', kernel: `THROW: ${e.message}`, v8: v8Error ?? 'ok' }] };
  }
  if (v8Error !== null && info.tier === 'none') return { kind: 'syntax-refused', info, diffs: [] };
  if (v8Error !== null || info.tier === 'error') {
    const agree = (v8Error !== null) === (info.tier === 'error');
    return { kind: 'syntax', info, diffs: agree ? [] : [{ tier: 'syntax', text: '', kernel: info.tier === 'error' ? info.error : info.tier, v8: v8Error ?? 'ok' }] };
  }
  return { kind: info.tier, info, diffs: [], texts: fuzzTexts(kernel, source, flags, rng, textCount), tiers: tiersOf(info) };
}

/** fuzzPrepare then provePattern, for patterns `{ source, flags, rng }`, V8's two engines run once for all. */
export function fuzzBatch(kernel, patterns, textCount) {
  const prepared = patterns.map(({ source, flags, rng }) => ({ source, flags, ...fuzzPrepare(kernel, source, flags, rng, textCount) }));
  const runnable = prepared.filter((p) => p.texts);
  const v8 = v8Both(runnable.map(({ source, flags, texts }) => ({ source, flags, texts })));
  runnable.forEach((p, k) => {
    p.v8 = v8[k];
  });
  return prepared;
}

/** The kernel's side of a prepared pattern: `{ kind, info, runs, diffs, twoWays, stalled }`. */
export function fuzzCompare(kernel, p) {
  if (!p.texts) return { kind: p.kind, info: p.info, runs: 0, diffs: p.diffs, twoWays: 0 };
  const r = provePattern(kernel, p.source, p.flags, p.texts, p.tiers, 3, p.v8);
  return { kind: p.kind, info: p.info, runs: r.runs, diffs: r.diffs, twoWays: r.twoWays, stalled: r.stalled };
}

/** One fuzzed pattern, alone. */
export function fuzzOne(kernel, source, flags, rng, textCount) {
  const [p] = fuzzBatch(kernel, [{ source, flags, rng }], textCount);
  return fuzzCompare(kernel, p);
}
