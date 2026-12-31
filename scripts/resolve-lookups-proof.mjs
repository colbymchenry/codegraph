#!/usr/bin/env node
// The lookup leaves of resolution in the native kernel against their TypeScript
// references (nodes-around.ts, synth-utils.ts, import-lookup.ts,
// object-members.ts): the same answers, in the same order, on the same lists.
// See docs/design/kernel-resolution.md, "The lookup leaves".
//
//   node scripts/resolve-lookups-proof.mjs random [--seed N] [--lists N] [--imports N] [--texts N] [--out file]
//   node scripts/resolve-lookups-proof.mjs real [--out file] <indexed project…>
//   node scripts/resolve-lookups-proof.mjs growth [--out file]
//
// `random`: generated node lists (overlapping, nested, equal, reversed and
// zero-length spans; line 0, lines at every block edge and lines of four
// billion; names that repeat, differ by case only, are empty or hold
// characters outside ASCII; lists below and above FEW_NODES), each list asked
// every lookup at its block edges, before its first line and past its last,
// at lines that are not integers, NaN and Infinity, with its own names and
// others; generated import mappings; generated texts (CRLF, lone CR, U+2028,
// no newline, only newlines, lone surrogates, now and then a megabyte) at
// every kind of index. A node list crosses as the route writes it
// (`writeNodes`), so the kernel decodes what it would decode; a list the
// kernel cannot hold (a lone surrogate, a line that is not a row's integer)
// must be refused, never answered.
// `real`: every file of each project (indexed: `.codegraph/` present), its
// node list and its import mappings as the resolver's own context hands them
// out, every lookup at every line that starts or ends a node (and the lines
// beside), on every name, owner and lowered name in the file and on names
// that are not.
// `growth`: building each index and a lookup at 1,000, 10,000 and 100,000
// nodes (imports, newlines), the reference and the port, medians of five.
//
// Every answer is compared as text: `L` for the very list the lookup was
// asked of, else the places of the nodes (imports) returned, in order. Exits
// 1 on any difference. `--dist` names another build; CODEGRAPH_KERNEL_PATH
// another kernel binary (a planted fault).
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const mode = args.shift();
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const DIST = resolve(opt('--dist', join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')));
const OUT = opt('--out', null);
const SEED = Number(opt('--seed', '1'));
const LISTS = Number(opt('--lists', '20000'));
const IMPORTS = Number(opt('--imports', '20000'));
const TEXTS = Number(opt('--texts', '5000'));
const ONLY = opt('--only', null); // nodes | imports | texts

const { getKernel } = require(join(DIST, 'extraction/kernel/loader.js'));
const { writeNodes } = require(join(DIST, 'resolution/kernel-route.js'));
const NA = require(join(DIST, 'resolution/nodes-around.js'));
const SU = require(join(DIST, 'resolution/synth-utils.js'));
const IL = require(join(DIST, 'resolution/import-lookup.js'));
const OM = require(join(DIST, 'resolution/object-members.js'));
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error('no kernel with debugResolveLookup (scripts/build-kernel.sh)');
  process.exit(2);
}

/** mulberry32: a small repeatable generator, so a failure names inputs that run again. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A number as the kernel reads it back (`String` loses -0). */
const num = (x) => (Object.is(x, -0) ? '-0' : String(x));

const counts = {};
const diffs = [];
function count(fn, key, n = 1) {
  counts[fn] ??= {};
  counts[fn][key] = (counts[fn][key] ?? 0) + n;
}
function differ(what, detail) {
  if (diffs.length < 40) diffs.push({ what, ...detail });
  count(what, 'differences');
}

// ---------------------------------------------------------------------------
// Node lists

/** The reference's answer to one query on `nodes`, as the kernel writes its own. */
function referenceNodeAnswer(nodes, place, step, q) {
  const ctx = { getNodesInFile: () => nodes };
  const picked = (r) => (r === nodes ? 'L' : r.map((n) => place.get(n)).join(','));
  const at = (n) => (n === null ? 'null' : String(place.get(n)));
  switch (step) {
    case 'nodesAroundLineIn': return picked(NA.nodesAroundLineIn(nodes, q));
    case 'nodesNamedIn': return picked(NA.nodesNamedIn(nodes, q));
    case 'nodesUnder': return picked(NA.nodesUnder(ctx, 'f', q));
    case 'nodesNamedLower': return picked(NA.nodesNamedLower(ctx, 'f', q));
    case 'enclosingFn': return at(SU.enclosingFn(nodes, q));
    case 'enclosingValue': return at(SU.enclosingValue(nodes, q));
    case 'isObjectDataMember': return nodes.map((n, i) => (OM.isObjectDataMember(n) ? i : -1)).filter((i) => i >= 0).join(',');
  }
  throw new Error(`no step ${step}`);
}

const LINE_STEPS = new Set(['nodesAroundLineIn', 'enclosingFn', 'enclosingValue']);
const queryText = (step, q) => (LINE_STEPS.has(step) ? num(q) : step === 'isObjectDataMember' ? '' : JSON.stringify(q));

let handle = 1;
/** Every query of `queries` ([step, q]) on `nodes`, both engines; the differences counted under `label`. */
function compareNodes(nodes, queries, label, reuseHandle = false) {
  if (!reuseHandle) handle++;
  const buf = writeNodes(nodes, handle);
  const place = new Map(nodes.map((n, i) => [n, i]));
  const want = queries.map(([step, q]) => referenceNodeAnswer(nodes, place, step, q));
  const CHUNK = 4000;
  for (let from = 0; from < queries.length; from += CHUNK) {
    const part = queries.slice(from, from + CHUNK);
    let got;
    try {
      got = kernel.debugResolveLookup('nodeSteps', buf, part.map(([s, q]) => `${s}\t${queryText(s, q)}`).join('\n')).split('\n');
    } catch (e) {
      differ('nodeSteps', { label, error: String(e.message ?? e) });
      return;
    }
    if (part.length === 0) got = [];
    for (let i = 0; i < part.length; i++) {
      const [step, q] = part[i];
      count(step, 'queries');
      if (got[i] !== want[from + i]) differ(step, { label, query: queryText(step, q), reference: want[from + i]?.slice(0, 300), port: got[i]?.slice(0, 300), nodes: nodes.length });
    }
  }
}

const NAMES = ['index', 'Index', 'INDEX', 'show', 'x1', 'x10', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'größe', 'Größe', 'GRÖSSE',
  'ΣΑΣ', 'σας', 'Σ', 'İstanbul', 'istanbul', 'ß', 'ẞ', '日本', '😀', 'ǅ', 'ǆ', 'Ǆ', 'a.b', '$', '_', 'K', 'k', 'Å', 'å', 'ﬀ', 'ΌΣΟΣ'];
const OWNERS = ['App', 'App::Users', 'App::Users::Admin', 'Other', 'app', 'App::User', 'a:', '::lead', 'x:::y', 'Ünï', 'App::', 'Σ::ς', ':'];
const KINDS = ['method', 'function', 'component', 'constant', 'variable', 'class', 'field', 'property', 'file', 'interface', 'module'];
const LANGS = ['typescript', 'tsx', 'javascript', 'jsx', 'java', 'python', 'csharp'];
const MAX_LINE = 4294967294; // the largest line a node row holds (NONE is 0xFFFFFFFF)

function randomNodes(next, i) {
  const pick = (a) => a[Math.floor(next() * a.length)];
  const r = next();
  const count = r < 0.3 ? Math.floor(next() * 64) : r < 0.42 ? 62 + Math.floor(next() * 4) : r < 0.9 ? 64 + Math.floor(next() * 340) : r < 0.995 ? 400 + Math.floor(next() * 1600) : 2000 + Math.floor(next() * 4000);
  const shape = next();
  const line = () => {
    const s = next();
    if (s < 0.35) return Math.floor(next() * 500);
    if (s < 0.6) return Math.max(0, 64 * Math.floor(next() * 60) + Math.floor(next() * 3) - 1);
    if (s < 0.72) return Math.floor(next() * 20000);
    if (s < 0.8) return 0;
    if (s < 0.9) return next() < 0.5 ? MAX_LINE - Math.floor(next() * 30000) : 2 ** 31 + Math.floor(next() * 2000) - 1000;
    return Math.floor(next() * 1e9);
  };
  const span = () => {
    const s = next();
    return s < 0.3 ? 0 : s < 0.6 ? Math.floor(next() * 6) : s < 0.85 ? Math.floor(next() * 200) : s < 0.97 ? Math.floor(next() * 3000) : Math.floor(next() * 20000);
  };
  const nodes = [];
  let cursor = Math.floor(next() * 100);
  for (let k = 0; k < count; k++) {
    let start;
    let end;
    if (shape < 0.25) {
      // As a parser leaves them: a file around all, types around members, in line order.
      start = k === 0 ? 0 : cursor;
      end = k === 0 ? count * 3 + 50 : start + span();
      if (k > 0 && next() < 0.7) cursor += Math.floor(next() * 4);
    } else if (shape < 0.35) {
      // A script minified to a line or three.
      start = 1 + Math.floor(next() * 3);
      end = start + (next() < 0.8 ? 0 : Math.floor(next() * 2));
    } else if (shape < 0.45 && k > 0 && next() < 0.5) {
      // Equal spans: a copy of an earlier node's.
      const o = nodes[Math.floor(next() * nodes.length)];
      start = o.startLine;
      end = o.endLine;
    } else {
      start = line();
      end = Math.min(MAX_LINE, start + span());
    }
    const name = next() < 0.6 ? pick(NAMES) : `n${k % 37}`;
    const owner = next() < 0.75 ? pick(OWNERS) : '';
    const sep = next() < 0.1 ? ':::' : '::';
    nodes.push({
      id: `n${i}:${k}`, kind: pick(KINDS), name, qualifiedName: owner ? `${owner}${sep}${name}` : name, filePath: 'f.ts', language: pick(LANGS),
      startLine: start, endLine: end, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
  }
  // A node the block index refuses: it ends before it starts (BLOCKS holds null).
  if (nodes.length > 0 && next() < 0.06) {
    const o = nodes[Math.floor(next() * nodes.length)];
    o.endLine = Math.max(0, o.startLine - 1 - Math.floor(next() * 40));
    if (o.endLine === o.startLine) o.startLine += 1;
  }
  return nodes;
}

/** The queries one list is asked: every step, at the lines and names that decide. */
function nodeQueries(nodes, next) {
  const q = [];
  const lines = new Set([0, -1, -0, NaN, Infinity, -Infinity, 1e300, 0.5, 63, 63.999, 64, 64.0001, 127, 128, MAX_LINE, MAX_LINE + 1, 2 ** 32, -64, -1e-9]);
  const sample = nodes.length <= 8 ? nodes : Array.from({ length: 8 }, () => nodes[Math.floor(next() * nodes.length)]);
  let lo = Infinity;
  let hi = -Infinity;
  for (const n of nodes) {
    lo = Math.min(lo, n.startLine);
    hi = Math.max(hi, n.endLine);
  }
  if (nodes.length) for (const l of [lo - 1, lo, hi, hi + 1, hi + 64, hi + 65]) lines.add(l);
  for (const n of sample) {
    for (const l of [n.startLine - 1, n.startLine, n.startLine + 1, n.endLine - 1, n.endLine, n.endLine + 1, n.startLine + 0.5, n.endLine - 0.25]) lines.add(l);
    const b = 64 * Math.floor(n.startLine / 64);
    for (const l of [b - 1, b, b + 63, b + 64, b + 63.5]) lines.add(l);
  }
  for (const l of lines) {
    q.push(['nodesAroundLineIn', l]);
    q.push(['enclosingFn', l]);
    q.push(['enclosingValue', l]);
  }
  // Asked again: a kept answer is the answer.
  for (const l of [...lines].slice(0, 6)) q.push(['enclosingFn', l], ['enclosingValue', l]);
  const names = new Set(['nothing', '', 'INDEX', 'ss', 'σας', 'ς']);
  for (const n of sample) names.add(n.name).add(n.name.toUpperCase()).add(n.name.toLowerCase());
  for (const name of names) q.push(['nodesNamedIn', name], ['nodesNamedLower', name]);
  q.push(['nodesNamedIn', null], ['nodesNamedLower', 'index']);
  const owners = new Set(['', 'App::', 'nothing', 'App', ':', 'a']);
  for (const n of sample) {
    for (let at = n.qualifiedName.indexOf('::'); at >= 0; at = n.qualifiedName.indexOf('::', at + 1)) owners.add(n.qualifiedName.slice(0, at));
    owners.add(n.qualifiedName);
  }
  for (const o of owners) q.push(['nodesUnder', o]);
  q.push(['isObjectDataMember', null]);
  // In a random order: one index built for every lookup, whatever came first.
  for (let i = q.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [q[i], q[j]] = [q[j], q[i]];
  }
  return q;
}

/** A list the kernel cannot hold must be refused, never answered. */
function unreadableList(next, i) {
  const nodes = randomNodes(next, i).slice(0, 80);
  if (nodes.length === 0) nodes.push({ id: 'x', kind: 'function', name: 'x', qualifiedName: 'x', filePath: 'f', language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 0, updatedAt: 0 });
  const o = nodes[Math.floor(next() * nodes.length)];
  const how = Math.floor(next() * 4);
  if (how === 0) o.name = 'a\ud800';
  else if (how === 1) o.startLine = NaN;
  else if (how === 2) o.endLine = 2.5;
  else o.startLine = -3;
  let refused = false;
  try {
    kernel.debugResolveLookup('nodeSteps', writeNodes(nodes, ++handle), 'nodesAroundLineIn\t5');
  } catch (e) {
    refused = /cannot read exactly/.test(String(e.message ?? e));
  }
  count('unreadable lists', refused ? 'refused' : 'answered');
  if (!refused) differ('unreadable lists', { label: `list ${i}`, how });
}

function randomNodeRuns(seed, lists) {
  const next = rng(seed);
  for (let i = 0; i < lists; i++) {
    if (next() < 0.01) {
      unreadableList(next, i);
      continue;
    }
    const nodes = randomNodes(next, i);
    count('node lists', nodes.length < 64 ? 'below FEW_NODES' : 'from FEW_NODES');
    if (nodes.some((n) => !(n.endLine >= n.startLine))) count('node lists', 'without a block index');
    if (nodes.some((n) => n.startLine > 1e9)) count('node lists', 'with lines past a billion');
    // A handle used before: an index kept by handle past its list would answer for the old one.
    compareNodes(nodes, nodeQueries(nodes, next), `seed ${seed} list ${i}`, next() < 0.1);
    if ((i + 1) % 100000 === 0) process.stderr.write(`  nodes ${i + 1}/${lists}\n`);
  }
}

// ---------------------------------------------------------------------------
// Import mappings

function referenceImportAnswer(imports, place, step, a) {
  const picked = (r) => (r === imports ? 'L' : r.map((m) => place.get(m)).join(','));
  switch (step) {
    case 'importsBoundTo': return picked(IL.importsBoundTo(imports, a[0]));
    case 'importsFrom': return picked(IL.importsFrom(imports, a[0]));
    case 'importsReadBy': return picked(IL.importsReadBy(imports, a[0]));
    case 'pythonMemberImports': return picked(IL.pythonMemberImports(imports, a[0], a[1]));
  }
  throw new Error(`no step ${step}`);
}

function compareImports(imports, queries, label) {
  const json = Buffer.from(JSON.stringify(imports), 'utf8');
  const place = new Map(imports.map((m, i) => [m, i]));
  const byStep = new Map();
  for (const [step, a] of queries) {
    if (!byStep.has(step)) byStep.set(step, []);
    byStep.get(step).push(a);
  }
  for (const [step, list] of byStep) {
    const want = list.map((a) => referenceImportAnswer(imports, place, step, a));
    let got;
    try {
      got = kernel.debugResolveLookup(step, json, list.map((a) => JSON.stringify(a)).join('\n')).split('\n');
    } catch (e) {
      differ(step, { label, error: String(e.message ?? e) });
      continue;
    }
    for (let i = 0; i < list.length; i++) {
      count(step, 'queries');
      if (got[i] !== want[i]) differ(step, { label, query: JSON.stringify(list[i]), reference: want[i], port: got[i], imports: imports.length });
    }
  }
}

const LOCALS = ['a', 'b', 'a.b', 'pkg', 'pkg.mod', 'mod', '', 'x1', 'x10', 'React', '$', '.', 'a.', '..', 'größe', '😀', 'A', 'os', 'os.path'];
const SOURCES = ['pkg', 'pkg.mod', './a', './b', 'react', 'pkg.mod.deep', 'a', '', 'os', 'os.path', 'größe.mod', '.'];

function randomImports(next) {
  const pick = (a) => a[Math.floor(next() * a.length)];
  const r = next();
  const count = r < 0.4 ? Math.floor(next() * 16) : r < 0.5 ? 15 + Math.floor(next() * 3) : r < 0.97 ? 17 + Math.floor(next() * 200) : 200 + Math.floor(next() * 2000);
  return Array.from({ length: count }, (_, i) => {
    const local = next() < 0.6 ? pick(LOCALS) : `name${i % 23}`;
    const source = next() < 0.6 ? pick(SOURCES) : `./mod${i % 19}`;
    const m = { localName: local, exportedName: next() < 0.3 ? 'default' : local, source, isDefault: next() < 0.2, isNamespace: next() < 0.3 };
    if (next() < 0.2) m.resolvedPath = `src/${source}.ts`;
    return m;
  });
}

function importQueries(imports, next) {
  const names = new Set(['a', 'b', 'a.b', 'a.b.c', 'pkg.mod.func', 'pkg.mod.deep.x', 'mod', '.hidden', '', 'x1', 'x10.y', 'React.useState', '$.get', 'nothing', 'pkg', 'a..b', 'x.', '.', 'größe.f', 'os.path.join']);
  for (let k = 0; k < 6 && imports.length; k++) {
    const m = imports[Math.floor(next() * imports.length)];
    names.add(m.localName).add(`${m.localName}.x`).add(`${m.localName}.x.y`).add(m.source).add(`${m.source}.f`);
  }
  const q = [];
  for (const n of names) {
    q.push(['importsBoundTo', [n]], ['importsFrom', [n]], ['importsReadBy', [n]]);
    const receiver = n.includes('.') ? n.slice(0, n.lastIndexOf('.')) : n;
    q.push(['pythonMemberImports', [receiver, n]], ['pythonMemberImports', [n, `${n}.attr`]]);
  }
  return q;
}

function randomImportRuns(seed, lists) {
  const next = rng(seed ^ 0x9e3779b9);
  for (let i = 0; i < lists; i++) {
    const imports = randomImports(next);
    count('import lists', imports.length < 16 ? 'below FEW_IMPORTS' : 'from FEW_IMPORTS');
    compareImports(imports, importQueries(imports, next), `seed ${seed} imports ${i}`);
    if ((i + 1) % 100000 === 0) process.stderr.write(`  imports ${i + 1}/${lists}\n`);
  }
}

// ---------------------------------------------------------------------------
// Texts

function textInput(text, names = null) {
  const parts = [];
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    parts.push(b);
  };
  const units = (s) => {
    const b = Buffer.alloc(s.length * 2);
    for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
    parts.push(b);
  };
  u32(text.length);
  units(text);
  if (names) {
    u32(names.length);
    for (const n of names) {
      u32(n.length);
      units(n);
    }
  }
  return Buffer.concat(parts);
}

const PIECES = ['a', 'b', 'xyz', ' ', '\n', '\r', '\r\n', '\u2028', '\u2029', 'é', '😀', '\ud800', '\udc00', '\t', 'on', 'Press', '\n\n'];

function randomText(next) {
  const r = next();
  if (r < 0.03) return '';
  if (r < 0.06) return '\n'.repeat(Math.floor(next() * 5000));
  if (r < 0.09) return 'x'.repeat(Math.floor(next() * 5000));
  const len = r < 0.5 ? Math.floor(next() * 400) : r < 0.97 ? 2000 + Math.floor(next() * 6000) : r < 0.998 ? 20000 + Math.floor(next() * 40000) : 1_000_000 + Math.floor(next() * 1_500_000);
  const piece = () => PIECES[Math.floor(next() * PIECES.length)];
  let s = '';
  if (len > 100000) {
    // A megabyte: lines of code, not one character at a time.
    const line = Array.from({ length: 40 }, piece).join('');
    s = (line + '\n').repeat(Math.ceil(len / (line.length + 1))).slice(0, len);
  } else {
    while (s.length < len) s += piece();
  }
  return s;
}

function textIndexes(text, next) {
  const L = text.length;
  const out = new Set([0, 1, -0, -1, NaN, Infinity, -Infinity, L, L + 1, L + 5, L - 1, -L, -L - 3, 0.5, -0.5, 1e21, -1e21, 2 ** 53, L + 0.5, L - 0.5, 2047, 2048, 2049]);
  for (let k = 0; k < 40; k++) {
    const i = Math.floor(next() * (L + 2));
    out.add(i).add(i + 0.5).add(-i).add(i - 0.25);
  }
  // Every kind of place around a newline: on it, before it, after it, and halfway past it.
  let seen = 0;
  for (let i = text.indexOf('\n'); i >= 0 && seen < 60; i = text.indexOf('\n', i + 1 + Math.floor(next() * 200)), seen++) {
    out.add(i).add(i + 1).add(i - 1).add(i + 0.5).add(i - 0.5).add(-(L - i)).add(-(L - i) + 0.5);
  }
  return [...out];
}

const BASES = [1, 0, -5, 2.5, 1e9, NaN, -0];

function randomTextRuns(seed, texts) {
  const next = rng(seed ^ 0x51ed270b);
  for (let i = 0; i < texts; i++) {
    const text = randomText(next);
    count('texts', text.length < 2048 ? 'below 2,048 units' : text.length >= 1_000_000 ? 'of a megabyte or more' : 'from 2,048 units');
    const label = `seed ${seed} text ${i} (${text.length} units)`;
    const input = textInput(text);
    const idx = textIndexes(text, next);
    const line = (a) => a.map(num).join(',');
    const want = idx.map((x) => SU.lineAt(text, x));
    const got = kernel.debugResolveLookup('lineAt', input, line(idx)).split(',');
    for (let k = 0; k < idx.length; k++) {
      count('lineAt', 'queries');
      if (got[k] !== String(want[k])) differ('lineAt', { label, query: num(idx[k]), reference: want[k], port: got[k] });
    }
    const base = BASES[Math.floor(next() * BASES.length)];
    const at = SU.makeLineAt(text, base);
    const wantAt = idx.map((x) => String(at(x)));
    const gotAt = kernel.debugResolveLookup('makeLineAt', input, `${num(base)};${line(idx)}`).split(',');
    for (let k = 0; k < idx.length; k++) {
      count('makeLineAt', 'queries');
      if (gotAt[k] !== wantAt[k]) differ('makeLineAt', { label, query: `${num(base)} ${num(idx[k])}`, reference: wantAt[k], port: gotAt[k] });
    }
    count('linesOf', 'queries');
    const wantLines = JSON.stringify(SU.linesOf(text));
    if (kernel.debugResolveLookup('linesOf', input, '') !== wantLines) differ('linesOf', { label });
    count('linesOf', 'queries');
    const wantKept = SU.linesOf(text) === SU.linesOf(text) ? 'kept' : 'split';
    const gotKept = kernel.debugResolveLookup('linesOf', input, 'twice');
    if (gotKept !== wantKept) differ('linesOf', { label, query: 'twice', reference: wantKept, port: gotKept });
    // Names: starts, middles and ends of the text and of one another, absent ones, the empty name, halves of a pair.
    const names = ['', 'missing', '\ud83d', '\ude00', 'on', 'onPress', '\r\n', '\n'];
    for (let k = 0; k < 30 && text.length; k++) {
      const a = Math.floor(next() * text.length);
      names.push(text.slice(a, a + 1 + Math.floor(next() * 8)));
    }
    if (names.length > 3) names.push(names[3], names[9] ?? 'x');
    for (let k = names.length - 1; k > 0; k--) {
      const j = Math.floor(next() * (k + 1));
      [names[k], names[j]] = [names[j], names[k]];
    }
    count('firstIndexOfEach', 'queries');
    const wantFirst = JSON.stringify([...SU.firstIndexOfEach(text, names)]);
    const gotFirst = kernel.debugResolveLookup('firstIndexOfEach', textInput(text, names), '');
    if (gotFirst !== wantFirst) differ('firstIndexOfEach', { label, reference: wantFirst.slice(0, 300), port: gotFirst.slice(0, 300) });
    if ((i + 1) % 10000 === 0) process.stderr.write(`  texts ${i + 1}/${texts}\n`);
  }
}

// ---------------------------------------------------------------------------
// Real projects

async function realRuns(projects) {
  const { DatabaseConnection } = require(join(DIST, 'db/index.js'));
  const { QueryBuilder } = require(join(DIST, 'db/queries.js'));
  const { createResolver } = require(join(DIST, 'resolution/index.js'));
  const perProject = {};
  for (const root of projects) {
    const db = DatabaseConnection.open(join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
    const resolver = createResolver(root, new QueryBuilder(db.getDb()));
    const ctx = resolver.getResolutionContext();
    const stats = { files: 0, nodes: 0, queries: 0, importLists: 0, imports: 0, importQueries: 0, unreadable: 0, largest: 0 };
    for (const file of ctx.getAllFiles()) {
      const nodes = ctx.getNodesInFile(file);
      stats.files++;
      stats.nodes += nodes.length;
      stats.largest = Math.max(stats.largest, nodes.length);
      const q = [];
      const lines = new Set([-1, NaN, 1e9]);
      for (const n of nodes) for (const l of [n.startLine - 1, n.startLine, n.startLine + 1, n.endLine - 1, n.endLine, n.endLine + 1]) lines.add(l);
      for (const l of lines) q.push(['nodesAroundLineIn', l], ['enclosingFn', l], ['enclosingValue', l]);
      const names = new Set(['zz_absent', '']);
      for (const n of nodes) names.add(n.name).add(n.name.toUpperCase());
      for (const name of names) q.push(['nodesNamedIn', name], ['nodesNamedLower', name.toLowerCase()], ['nodesNamedLower', name]);
      q.push(['nodesNamedIn', null]);
      const owners = new Set(['zz_absent', '']);
      for (const n of nodes) {
        for (let at = n.qualifiedName.indexOf('::'); at >= 0; at = n.qualifiedName.indexOf('::', at + 1)) owners.add(n.qualifiedName.slice(0, at));
        owners.add(n.qualifiedName);
      }
      for (const o of owners) q.push(['nodesUnder', o]);
      q.push(['isObjectDataMember', null]);
      const wellFormed = nodes.every((n) => [n.name, n.qualifiedName, n.id, n.filePath].every((s) => typeof s !== 'string' || s.isWellFormed()));
      if (!wellFormed) {
        stats.unreadable++;
        continue;
      }
      compareNodes(nodes, q.filter(([s, x]) => typeof x !== 'string' || x.isWellFormed()), `${root} ${file}`);
      stats.queries += q.length;
      const fileNode = nodes.find((n) => n.kind === 'file');
      const imports = ctx.getImportMappings(file, fileNode?.language ?? 'unknown');
      stats.importLists++;
      stats.imports += imports.length;
      if (imports.length) {
        const iq = [];
        const keys = new Set(['zz_absent', '']);
        for (const m of imports) keys.add(m.localName).add(`${m.localName}.member`).add(m.source).add(`${m.source}.attr`);
        for (const k of keys) {
          iq.push(['importsBoundTo', [k]], ['importsFrom', [k]], ['importsReadBy', [k]]);
          const receiver = k.includes('.') ? k.slice(0, k.lastIndexOf('.')) : k;
          iq.push(['pythonMemberImports', [receiver, k]]);
        }
        compareImports(imports, iq, `${root} ${file} imports`);
        stats.importQueries += iq.length;
      }
    }
    db.close();
    perProject[root] = stats;
    process.stderr.write(`  ${root}: ${JSON.stringify(stats)}\n`);
  }
  return perProject;
}

// ---------------------------------------------------------------------------
// Growth

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function fileShaped(count, seed) {
  const next = rng(seed);
  const nodes = [{ id: 'n0', kind: 'file', name: 'f', qualifiedName: 'f', filePath: 'f.ts', language: 'typescript', startLine: 0, endLine: count * 4 + 10, startColumn: 0, endColumn: 0, updatedAt: 0 }];
  let line = 2;
  let cls = 0;
  while (nodes.length < count) {
    const span = 20 + Math.floor(next() * 400);
    const owner = `C${cls++}`;
    nodes.push({ id: `n${nodes.length}`, kind: 'class', name: owner, qualifiedName: owner, filePath: 'f.ts', language: 'typescript', startLine: line, endLine: line + span, startColumn: 0, endColumn: 0, updatedAt: 0 });
    for (let inner = line + 1; inner < line + span && nodes.length < count; inner += 2 + Math.floor(next() * 6)) {
      const name = `m${nodes.length % 5000}`;
      nodes.push({ id: `n${nodes.length}`, kind: next() < 0.8 ? 'method' : 'constant', name, qualifiedName: `${owner}::${name}`, filePath: 'f.ts', language: 'typescript', startLine: inner, endLine: inner + 1 + Math.floor(next() * 4), startColumn: 0, endColumn: 0, updatedAt: 0 });
    }
    line += span + 1;
  }
  return nodes;
}

function growthRuns() {
  const rows = [];
  const STEPS = ['nodesAroundLineIn', 'nodesNamedIn', 'nodesUnder', 'nodesNamedLower', 'enclosingFn', 'enclosingValue'];
  for (const n of [1000, 10000, 100000]) {
    const nodes = fileShaped(n, n);
    const next = rng(n + 7);
    const hi = nodes[0].endLine;
    const lines = Array.from({ length: 2000 }, () => Math.floor(next() * hi));
    const names = Array.from({ length: 2000 }, () => nodes[1 + Math.floor(next() * (nodes.length - 1))].name);
    const owners = Array.from({ length: 2000 }, () => `C${Math.floor(next() * 400)}`);
    const queriesOf = (step) => (LINE_STEPS.has(step) ? lines : step === 'nodesUnder' ? owners : step === 'nodesNamedLower' ? names.map((x) => x.toLowerCase()) : names);
    const buf = writeNodes(nodes, ++handle);
    for (const step of STEPS) {
      const qs = queriesOf(step);
      const passes = 25;
      const refBuild = [];
      const refLook = [];
      const portBuild = [];
      const portLook = [];
      for (let round = 0; round < 5; round++) {
        // The reference: a fresh array (its memo is by the array), the first query, then the passes.
        const arr = nodes.slice();
        const ctx = { getNodesInFile: () => arr };
        const ask = (q) => {
          switch (step) {
            case 'nodesAroundLineIn': return NA.nodesAroundLineIn(arr, q).length;
            case 'nodesNamedIn': return NA.nodesNamedIn(arr, q).length;
            case 'nodesUnder': return NA.nodesUnder(ctx, 'f', q).length;
            case 'nodesNamedLower': return NA.nodesNamedLower(ctx, 'f', q).length;
            case 'enclosingFn': return SU.enclosingFn(arr, q) ? 1 : 0;
            case 'enclosingValue': return SU.enclosingValue(arr, q) ? 1 : 0;
          }
        };
        let sink = 0;
        let t0 = process.hrtime.bigint();
        sink += ask(qs[0]);
        refBuild.push(Number(process.hrtime.bigint() - t0));
        t0 = process.hrtime.bigint();
        for (let p = 0; p < passes; p++) for (const q of qs) sink += ask(q);
        refLook.push(Number(process.hrtime.bigint() - t0) / (passes * qs.length));
        if (sink < 0) console.log(sink);
        const [b, t, c] = kernel.debugResolveLookup('nodeLookupTimes', buf, [step, String(passes), ...qs.map((q) => queryText(step, q))].join('\n')).split(' ').map(Number);
        portBuild.push(b);
        portLook.push(t / c);
      }
      rows.push({ what: step, size: n, referenceBuildMs: median(refBuild) / 1e6, portBuildMs: median(portBuild) / 1e6, referenceLookupNs: median(refLook), portLookupNs: median(portLook) });
      process.stderr.write(`  ${step} ${n}: ${JSON.stringify(rows[rows.length - 1])}\n`);
    }
  }
  // Imports: the index built on the first lookup, then lookups.
  for (const n of [1000, 10000, 100000]) {
    const next = rng(n + 11);
    const imports = Array.from({ length: n }, (_, i) => ({ localName: `name${i}`, exportedName: `name${i}`, source: `pkg${i % 500}.mod`, isDefault: false, isNamespace: false }));
    const json = Buffer.from(JSON.stringify(imports), 'utf8');
    const qs = Array.from({ length: 2000 }, () => `name${Math.floor(next() * n)}.attr.x`);
    for (const step of ['importsBoundTo', 'importsReadBy']) {
      const refBuild = [];
      const refLook = [];
      const portBuild = [];
      const portLook = [];
      const passes = 25;
      for (let round = 0; round < 5; round++) {
        const arr = imports.slice();
        const ask = step === 'importsBoundTo' ? (q) => IL.importsBoundTo(arr, q).length : (q) => IL.importsReadBy(arr, q).length;
        let t0 = process.hrtime.bigint();
        ask(qs[0]);
        refBuild.push(Number(process.hrtime.bigint() - t0));
        t0 = process.hrtime.bigint();
        let sink = 0;
        for (let p = 0; p < passes; p++) for (const q of qs) sink += ask(q);
        refLook.push(Number(process.hrtime.bigint() - t0) / (passes * qs.length));
        if (sink < 0) console.log(sink);
        const [b, t, c] = kernel.debugResolveLookup('importLookupTimes', json, [step, String(passes), ...qs.map((q) => JSON.stringify([q]))].join('\n')).split(' ').map(Number);
        portBuild.push(b);
        portLook.push(t / c);
      }
      rows.push({ what: step, size: n, referenceBuildMs: median(refBuild) / 1e6, portBuildMs: median(portBuild) / 1e6, referenceLookupNs: median(refLook), portLookupNs: median(portLook) });
      process.stderr.write(`  ${step} ${n}: ${JSON.stringify(rows[rows.length - 1])}\n`);
    }
  }
  // lineAt: texts of 1,000, 10,000 and 100,000 lines.
  for (const n of [1000, 10000, 100000]) {
    const next = rng(n + 13);
    const text = Array.from({ length: n }, (_, i) => `  const value${i} = call(${i});`).join('\n');
    const input = textInput(text);
    const idx = Array.from({ length: 2000 }, () => Math.floor(next() * text.length));
    const refBuild = [];
    const refLook = [];
    const portBuild = [];
    const portLook = [];
    const passes = 25;
    for (let round = 0; round < 5; round++) {
      SU.releaseLineAtTexts();
      let t0 = process.hrtime.bigint();
      SU.lineAt(text, idx[0]);
      refBuild.push(Number(process.hrtime.bigint() - t0));
      t0 = process.hrtime.bigint();
      let sink = 0;
      for (let p = 0; p < passes; p++) for (const i of idx) sink += SU.lineAt(text, i);
      refLook.push(Number(process.hrtime.bigint() - t0) / (passes * idx.length));
      if (sink < 0) console.log(sink);
      const [b, t, c] = kernel.debugResolveLookup('lineAtTimes', input, `${passes};${idx.join(',')}`).split(' ').map(Number);
      portBuild.push(b);
      portLook.push(t / c);
    }
    rows.push({ what: 'lineAt', size: n, referenceBuildMs: median(refBuild) / 1e6, portBuildMs: median(portBuild) / 1e6, referenceLookupNs: median(refLook), portLookupNs: median(portLook) });
    process.stderr.write(`  lineAt ${n}: ${JSON.stringify(rows[rows.length - 1])}\n`);
  }
  return rows;
}

// ---------------------------------------------------------------------------

const t0 = Date.now();
let result;
if (mode === 'random') {
  if (!ONLY || ONLY === 'nodes') randomNodeRuns(SEED, LISTS);
  if (!ONLY || ONLY === 'imports') randomImportRuns(SEED, IMPORTS);
  if (!ONLY || ONLY === 'texts') randomTextRuns(SEED, TEXTS);
  result = { mode, seed: SEED, counts };
} else if (mode === 'real') {
  const projects = args.map((p) => resolve(p));
  if (projects.length === 0) {
    console.error('usage: resolve-lookups-proof.mjs real <indexed project…>');
    process.exit(2);
  }
  result = { mode, projects: await realRuns(projects), counts };
} else if (mode === 'growth') {
  result = { mode, rows: growthRuns() };
} else {
  console.error('usage: resolve-lookups-proof.mjs random|real|growth [options]');
  process.exit(2);
}
const total = Object.values(counts).reduce((a, c) => a + (c.differences ?? 0), 0);
result.differences = total;
result.firstDifferences = diffs;
result.seconds = Math.round((Date.now() - t0) / 1000);
const text = JSON.stringify(result, null, 1);
if (OUT) writeFileSync(OUT, text);
console.log(text.length > 20000 ? JSON.stringify({ ...result, firstDifferences: diffs.slice(0, 5) }, null, 1) : text);
process.exit(total ? 1 : 0);
