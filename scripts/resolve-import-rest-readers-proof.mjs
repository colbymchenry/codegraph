// The rest of the import resolver's hand-written readers, each against the reference's own (the compiled
// module; a binding src/ does not export is reached as resolve-via-import-readers.mjs
// reaches it, a literal read out of the compiled text): every text of up to N
// tokens of the reader's vocabulary with every gap, the texts real projects
// hold (names, paths and lines read from their files), as written, with CRLF and
// damaged, and random texts. Prints the counts per reader; exits 1 on a difference.
//
//   node scripts/resolve-import-rest-readers-proof.mjs [--size N] [--random N] [--seed S] [--skip a,b] [--sha N] [project…]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reach } from './resolve-via-import-readers.mjs';

const require = createRequire(import.meta.url);
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

export function references() {
  const ir = reach('resolution/import-resolver.js', ['IDENTIFIER', 'MEMBER_RECEIVER', 'TS_JS_FILE', 'pythonModulePath', 'typeQualifier']);
  const nm = reach('resolution/name-matcher.js', ['isInPythonModulePath', 'arrayElementType']);
  const tail = require(path.join(DIST, 'db/reference-tail.js'));
  const src = readFileSync(path.join(DIST, 'resolution/import-resolver.js'), 'utf8');
  const literal = (needle) => {
    if (!src.includes(needle)) throw new Error(`${needle} is not in the compiled reference`);
    return new Function(`return ${needle};`)();
  };
  const PHP_STATIC = literal('/^(\\w+)\\.(\\w+)$/');
  const PHP_NEW = literal('/^\\(\\s*new\\s/i');
  const PHP_CALL = literal('/^(.*\\\\[^\\\\.:]+)(?:\\.|::)(\\w+)$/');
  // typeQualifier reads the line its context hands it: a context of one line.
  const qualifier = (line, [name, column]) =>
    ir.typeQualifier({ referenceName: name, referenceKind: 'references', filePath: 'f.ts', line: 1, column, fromNodeId: '', language: 'typescript' }, { getFileLines: () => [line], readFile: () => line });
  return {
    restIdentifier: { ref: (t) => ir.IDENTIFIER.test(t), vocab: ['a', 'Z', '_', '$', '1', '.', 'é', '-', ' '], size: 6 },
    restMemberReceiver: { ref: (t) => ir.MEMBER_RECEIVER.exec(t)?.[1] ?? null, vocab: ['a', '$', '1', '.', '_', 'é', ' ', 'B'], size: 6 },
    restTsJsFile: { ref: (t) => ir.TS_JS_FILE.test(t), vocab: ['.', 't', 'T', 's', 'S', 'x', 'X', 'j', 'c', 'm', 'M', 'a', '/', 'é'], size: 5 },
    restArrayElementType: { ref: (t) => nm.arrayElementType(t) ?? null, vocab: ['a', '[', ']', ' ', '\n', '\u2028', '\u2029', '\t', '<', '\r'], size: 6 },
    restPhpStaticCall: { ref: (t) => { const m = PHP_STATIC.exec(t); return m ? [m[1], m[2]] : null; }, vocab: ['a', '1', '_', '.', ':', 'é', '$', '\\'], size: 6 },
    restPhpNewReceiver: { ref: (t) => PHP_NEW.test(t), vocab: ['(', 'new', 'NEW', 'nEw', ' ', '\t', ' ', 'x', '\n', ' ', 'ne', 'w'], size: 5 },
    restPhpClassCall: { ref: (t) => { const m = PHP_CALL.exec(t); return m ? [m[1], m[2]] : null; }, vocab: ['a', '\\', '.', ':', '::', 'b1', '\n', '\u2028', '\u2029', 'é', '_', '\r'], size: 6 },
    restModuleTail: { ref: (t) => tail.moduleTail(t), vocab: ['a', '.', '/', 'b.c', '..', 'é'], size: 7 },
    restModuleReferenceKeys: { ref: (t) => tail.moduleReferenceKeys(t), vocab: ['a', '/', '__init__.py', '.ts', 'b', '.'], size: 7 },
    restPythonModulePath: { ref: (t, a) => ir.pythonModulePath(t, a), vocab: ['.', 'a', '..', 'b.c', '/'], size: 7, args: ['x.py', 'app/sub/views.py', '', 'a/b/c/d.py', '../x.py', '/abs/x.py'] },
    restInPythonModulePath: { ref: (t, a) => nm.isInPythonModulePath(t, a), vocab: ['a', '/', 'b', '.py', '.pyi', 'helpers', 'base', '.'], size: 5, args: ['helpers.base', 'a', 'a.b', '', 'x.', 'b.py'] },
    restTypeQualifier: {
      ref: (t, a) => qualifier(t, JSON.parse(a)),
      vocab: ['A', 'b', '.', ' ', '\t', '$', '1', '(', ')', 'X', '..'],
      size: 5,
      args: ['["X",0]', '["X",2]', '["X",4]', '["X",6]', '["b",3]', '["X",1.5]', '["X",-1]', '["",9]', '["X",null]'],
    },
  };
}

function* enumerate(vocab, n, gaps) {
  function* go(prefix, k) {
    yield prefix;
    if (k === 0) return;
    for (const t of vocab) for (const g of prefix === '' ? [''] : ['', ...gaps]) yield* go(prefix + g + t, k - 1);
  }
  yield* go('', n);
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

/** The real texts of a project each reader reads: names, paths, lines with their qualified names. */
function realTexts(root) {
  const names = new Set();
  const paths = [];
  const lines = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules', '.codegraph'].includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else {
        paths.push(r);
        if (statSync(path.join(dir, e.name)).size > 512 * 1024 || !/\.(ts|tsx|js|jsx|mjs|php|py|java|kt)$/.test(e.name)) continue;
        const t = readFileSync(path.join(dir, e.name), 'utf8');
        for (const m of t.matchAll(/[\w$\\.:]+/g)) if (names.size < 20000) names.add(m[0]);
        if (/\.[cm]?[jt]sx?$/.test(e.name)) {
          for (const l of t.split(/\r?\n/)) {
            for (const m of l.matchAll(/[A-Za-z_$][\w$]*/g)) if (lines.length < 20000) lines.push([l, JSON.stringify([m[0], m.index])]);
          }
        }
      }
    }
  };
  walk(root, '');
  return { names: [...names], paths, lines };
}

export function proveReaders({ size = null, random = 100000, seed = 1, projects = [], step, log = null, skip = [] }) {
  const refs = references();
  const rand = rng(seed);
  const GAPS = [' ', '\n', '\r\n', '\t', ' '];
  const out = {};
  const diffs = [];
  const compare = (name, t, a = '') => {
    if (!t.isWellFormed() || !a.isWellFormed()) return;
    const r = refs[name];
    const w = JSON.stringify(r.ref(t, a) ?? null);
    const g = step(name, t, a);
    out[name].texts++;
    if (w !== g && diffs.length < 20) diffs.push(`${name} ${JSON.stringify(t)} ${a}: reference ${w}, kernel ${g}`);
    if (w !== g) out[name].differences++;
  };
  const real = projects.map(realTexts);
  for (const [name, r] of Object.entries(refs)) {
    if (skip.includes(name)) continue;
    out[name] = { texts: 0, differences: 0, enumerated: 0, real: 0, random: 0 };
    for (const a of r.args ?? ['']) {
      const before = out[name].texts;
      for (const t of enumerate(r.vocab, size ?? r.size, GAPS)) compare(name, t, a);
      out[name].enumerated += out[name].texts - before;
      const b2 = out[name].texts;
      for (const p of real) {
        const pool = name === 'restTsJsFile' || name === 'restModuleTail' || name === 'restModuleReferenceKeys' || name === 'restInPythonModulePath' ? p.paths : name === 'restTypeQualifier' ? [] : p.names;
        // Real texts once per reader (the first argument), each as written, with CRLF, cut and damaged.
        if (a === (r.args ?? [''])[0]) for (const t of pool) for (const v of [t, t.replace(/\n/g, '\r\n'), t.slice(0, Math.floor(rand() * (t.length + 1))), t.slice(1)]) compare(name, v, a);
        if (name === 'restTypeQualifier' && a === '') for (const [l, arg] of p.lines) for (const v of [l, `${l}\r`, l.slice(0, Math.floor(rand() * (l.length + 1)))]) compare(name, v, arg);
      }
      out[name].real += out[name].texts - b2;
      const b3 = out[name].texts;
      const units = [...r.vocab, ' ', ' ', '\0', '\uD800', '\uDC00', '😀', '\r', '﻿', 'İ'];
      for (let i = 0; i < random / (r.args?.length ?? 1); i++) {
        let t = '';
        const n = Math.floor(rand() * 20);
        for (let k = 0; k < n; k++) t += units[Math.floor(rand() * units.length)];
        // A string with a lone surrogate never reaches these readers through the route (a
        // reference or an argument holding one defers); the step takes a Rust string.
        if (!t.isWellFormed()) continue;
        compare(name, t, a);
      }
      out[name].random += out[name].texts - b3;
    }
    if (log) log(name, out[name]);
  }
  return { out, diffs };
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
  const size = opt('--size', null);
  const random = Number(opt('--random', '100000'));
  const seed = Number(opt('--seed', '1'));
  const skip = (opt('--skip', '') ?? '').split(',').filter(Boolean);
  const { getKernel } = require(path.join(DIST, 'extraction/kernel/loader.js'));
  const kernel = getKernel();
  const step = (name, t, a) => {
    try {
      return kernel.debugResolveStep(name, t, a);
    } catch (e) {
      return `threw ${String(e)}`;
    }
  };
  const t0 = Date.now();
  // SHA-1 against Node's crypto: `--sha N` inputs of every length 0..300 (seeded), and inputs of 1, 2 and 5 MB.
  const shaPer = Number(opt('--sha', '0'));
  let shaBad = 0;
  if (shaPer > 0) {
    const crypto = require('node:crypto');
    let x = seed >>> 0 || 1;
    const rnd = () => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296);
    let n = 0;
    const one = (b) => {
      n++;
      if (step('restSha1Hex', b.toString('hex'), '') !== crypto.createHash('sha1').update(b).digest('hex')) shaBad++;
    };
    for (let len = 0; len <= 300; len++) {
      for (let j = 0; j < shaPer; j++) {
        const b = Buffer.alloc(len);
        for (let i = 0; i < len; i++) b[i] = Math.floor(rnd() * 256);
        one(b);
      }
    }
    for (const mb of [1, 2, 5]) one(crypto.randomBytes(mb << 20));
    console.log(`sha1: ${n} inputs, ${shaBad} differences`);
  }
  const { out, diffs } = proveReaders({ size: size === null ? null : Number(size), random, seed, projects: args.map((a) => path.resolve(a)), step, skip, log: (n, c) => console.log(`done ${n} ${JSON.stringify(c)}`) });
  for (const [name, c] of Object.entries(out)) console.log(`${name.padEnd(26)} texts ${String(c.texts).padStart(10)}  enumerated ${String(c.enumerated).padStart(10)}  real ${String(c.real).padStart(9)}  random ${String(c.random).padStart(8)}  differences ${c.differences}`);
  for (const d of diffs) console.log(`DIFF ${d}`);
  console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(diffs.length === 0 && shaBad === 0 ? 'READERS: no difference' : 'READERS: DIFFERENCES');
  process.exit(diffs.length === 0 && shaBad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
