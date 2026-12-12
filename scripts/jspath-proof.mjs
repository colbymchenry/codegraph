// Node's `path` in the native kernel (codegraph-kernel/src/jspath.rs) against
// Node's own, function by function, both flavours (`path.posix` and
// `path.win32` exist on every platform):
//
//   node scripts/jspath-proof.mjs enumerate [--size N] [--only flavour.fn]
//   node scripts/jspath-proof.mjs random [--count N] [--seed S] [--only flavour.fn]
//   node scripts/jspath-proof.mjs all
//
// `enumerate`: every argument list over the alphabet below, up to N pieces
// (a unary function: every string of up to N pieces; `join` and `resolve`:
// every list of up to N arguments of one piece; `relative` and `basename`
// with a suffix: every pair of strings of up to ⌈N/2⌉ pieces each).
// `random`: N random calls a function (default a million), 0 to 4 arguments
// of 0 to 8 pieces of the alphabet and of random units.
//
// The kernel is given this process's working directory, its platform and its
// `process.env['=X:']` drive directories (none on macOS and Linux, where such a
// name cannot be set), and the running Unicode version's case tables, which is
// what Node's own functions read. Every answer is compared as the JSON text
// `JSON.stringify` writes (a lone surrogate as `\\uXXXX`). Exits 1 on a
// difference. See docs/design/kernel-js-semantics.md, "Node's path".
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

export const ALPHABET = ['/', '\\', '.', '..', 'a', 'C:', 'c:', '\\\\', '//', '?', '', ' ', 'é', '\uD800', 'İ', 'CON:'];

export const FUNCTIONS = ['join', 'resolve', 'relative', 'normalize', 'isAbsolute', 'dirname', 'basename', 'basenameSuffix', 'sep'];

/** Node's answer for one call. */
export function nodeAnswer(flavour, fn, args) {
  const p = path[flavour];
  switch (fn) {
    case 'join': return p.join(...args);
    case 'resolve': return p.resolve(...args);
    case 'relative': return p.relative(args[0] ?? '', args[1] ?? '');
    case 'normalize': return p.normalize(args[0] ?? '');
    case 'isAbsolute': return p.isAbsolute(args[0] ?? '');
    case 'dirname': return p.dirname(args[0] ?? '');
    case 'basename': return p.basename(args[0] ?? '');
    case 'basenameSuffix': return p.basename(args[0] ?? '', args[1] ?? '');
    case 'sep': return p.sep;
  }
  throw new Error(`no function ${fn}`);
}

/** The drive directories `process.env` holds (Windows only: `=C:` and the like). */
function drives() {
  return Object.keys(process.env).filter((k) => /^=[A-Za-z]:$/.test(k)).map((k) => [k.slice(1), process.env[k]]);
}

/** The kernel's answers for a batch of calls of one function (`basenameSuffix` is `basename` with two arguments). */
export function kernelAnswers(kernel, flavour, fn, calls) {
  const name = fn === 'basenameSuffix' ? 'basename' : fn;
  const out = kernel.debugJsPath(flavour, name, JSON.stringify(calls), JSON.stringify(process.cwd()), JSON.stringify(drives()), process.platform === 'win32', '');
  return JSON.parse(out);
}

/** Compare one batch: the differences, as text (at most `limit`). */
export function compareBatch(kernel, flavour, fn, calls, limit = 5) {
  const got = kernelAnswers(kernel, flavour, fn, calls);
  const diffs = [];
  for (let i = 0; i < calls.length; i++) {
    const want = JSON.stringify(nodeAnswer(flavour, fn, calls[i]));
    const have = JSON.stringify(got[i]);
    if (want !== have) {
      diffs.push(`${flavour}.${fn}(${calls[i].map((a) => JSON.stringify(a)).join(', ')}): node ${want}, kernel ${have}`);
      if (diffs.length >= limit) break;
    }
  }
  return diffs;
}

function* strings(pieces) {
  // Every concatenation of 0..pieces tokens.
  const a = ALPHABET;
  function* rec(prefix, left) {
    yield prefix;
    if (left === 0) return;
    for (const t of a) yield* rec(prefix + t, left - 1);
  }
  yield* rec('', pieces);
}

function* lists(n) {
  // Every list of 0..n arguments of one token each.
  function* rec(list) {
    yield list;
    if (list.length === n) return;
    for (const t of ALPHABET) yield* rec([...list, t]);
  }
  yield* rec([]);
}

/** Every argument list of a function, up to `size` pieces. */
export function* enumeration(fn, size) {
  if (fn === 'sep') {
    yield [];
    return;
  }
  if (fn === 'join' || fn === 'resolve') {
    yield* lists(size);
    return;
  }
  if (fn === 'relative' || fn === 'basenameSuffix') {
    const half = Math.ceil(size / 2);
    const all = [...strings(half)];
    for (const a of all) for (const b of all) yield [a, b];
    return;
  }
  for (const s of strings(size)) yield [s];
}

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

const EXTRA_UNITS = [' ', '\u0000', '\uDC00', '😀', 'ß', 'K', 'ﬁ', 'x', 'Z', ':', 'LPT1', 'COM¹', 'nul'];

/** A random call of a function. */
export function randomCall(fn, rand) {
  const piece = () => (rand() < 0.85 ? ALPHABET[Math.floor(rand() * ALPHABET.length)] : EXTRA_UNITS[Math.floor(rand() * EXTRA_UNITS.length)]);
  const str = () => {
    const n = Math.floor(rand() * 9);
    let s = '';
    for (let i = 0; i < n; i++) s += piece();
    return s;
  };
  if (fn === 'sep') return [];
  if (fn === 'join' || fn === 'resolve') return Array.from({ length: Math.floor(rand() * 5) }, str);
  if (fn === 'relative' || fn === 'basenameSuffix') return [str(), str()];
  return [str()];
}

function main() {
  const args = process.argv.slice(2);
  const mode = args[0] ?? 'all';
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const size = Number(opt('--size', '5'));
  const count = Number(opt('--count', '1000000'));
  const seed = Number(opt('--seed', '1'));
  const only = opt('--only', null);
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const kernel = getKernel();
  if (!kernel?.debugJsPath) {
    console.error('no kernel with debugJsPath (build the kernel and npm run build)');
    process.exit(2);
  }
  console.log(`Node ${process.version}, Unicode ${process.versions.unicode}, platform ${process.platform}, cwd ${JSON.stringify(process.cwd())}`);
  let bad = 0;
  const BATCH = 20000;
  for (const flavour of ['posix', 'win32']) {
    for (const fn of FUNCTIONS) {
      if (only && only !== `${flavour}.${fn}`) continue;
      for (const kind of mode === 'all' ? ['enumerate', 'random'] : [mode]) {
        const t0 = Date.now();
        let calls = 0;
        let diffs = 0;
        let batch = [];
        const flush = () => {
          if (batch.length === 0) return;
          const d = compareBatch(kernel, flavour, fn, batch);
          for (const line of d) console.log('  DIFF ' + line);
          diffs += d.length;
          calls += batch.length;
          batch = [];
        };
        if (kind === 'enumerate') {
          for (const call of enumeration(fn, size)) {
            batch.push(call);
            if (batch.length >= BATCH) flush();
          }
        } else {
          const rand = rng(seed * 7919 + FUNCTIONS.indexOf(fn) * 31 + (flavour === 'win32' ? 17 : 0));
          for (let i = 0; i < count; i++) {
            batch.push(randomCall(fn, rand));
            if (batch.length >= BATCH) flush();
          }
        }
        flush();
        bad += diffs;
        console.log(`${flavour}.${fn} ${kind}: ${calls} calls, ${diffs} differences (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      }
    }
  }
  console.log(bad === 0 ? 'JSPATH: no difference' : `JSPATH: ${bad} differences`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
