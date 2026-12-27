// Every reader of a text of pascal-scope.ts, held to the reference function or
// pattern (scripts/resolve-pascal-readers.mjs): every text of up to N tokens of
// the reader's vocabulary with every gap between them (nothing, a blank, a line
// feed, CRLF); the real files of projects (every .pas, .pp, .dpr, .dpk, .lpr and
// .inc file), as written, with CRLF and with LF, and three damaged copies of
// each (cut short, a unit removed, a token inserted); random texts.
//
//   node scripts/resolve-pascal-readers-proof.mjs [--readers a,b] [--size small|full] [--random N] [--seed S] [--files N] <project…>
//
// Prints per reader the texts compared and the differences; exits 1 on any.
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'node:module';
import { compare, READERS, STRIP_IDS, arity, frame, kernelModule, DIST } from './resolve-pascal-readers.mjs';

/** Each reader's vocabulary: the units and words its patterns turn on, and odd ones. */
const COMMON = ['x', 'A', ' ', '\n'];
export const VOCAB = {
  strip: ['//', '{', '}', '(*', '*)', "'", "''", 'x', ' ', '\r', ' ', '/', '*', '(', ':::'],
  parenless: ['{', '}', '.', '=', '@', 'call', 'read', 'ref', 'recv', 'args', 'x', '\n', 'reff', ':', ':::'],
  inherited: ['{inherited', '/', '1', '@', '}', '.', 'A', '_', '9', 'x', '-', ':::'],
  dotFollows: [' ', '^', '.', 'x', '\n', ' ', '\t', ':::'],
  groups: ['(', ')', '[', ']', ';', ',', ':', '=', "'", 'A', 'const', 'var', ' ', '[R]', "''", ':::'],
  range: ['(', ')', '[', ']', ';', ',', ':', '=', "'", 'A', 'const', 'out', ' ', 'constref', ':::'],
  types: ['(', ')', ';', ',', ':', '=', 'A', 'const', 'var', ' ', '\n', 'Integer', '[R]', 'É', ':::'],
  groupNames: ['[', ']', ',', ':', 'A', 'const', 'var', 'out', 'constref', ' ', 'varx', '_', ':::'],
  needsArgs: ['(', ')', ';', '=', 'A', ' ', '\t', ':', ',', ':::'],
  depthAfter: ['{$', 'IFDEF', 'ifndef', 'IF', 'ifopt', 'ENDIF', 'ifend', 'x', '}', ' ', 'IFDEFX', 'else', ':::'],
  headers: ['procedure', 'function', 'class', 'constructor', 'operator', 'end;', 'initialization', 'TFoo', '.', 'Bar', '<T>', '(', ':', ';', ' ', '\n', '\r\n', 'x', 'Finalization', ':::'],
  forwardHeader: [' ', 'class', 'procedure', 'function', 'Foo', ';', '\t', '(', 'x', 'destructor', '1', ':::'],
  saysForward: ['forward', 'Forward', ' ', ';', 'x', '\n', '_', ':::'],
  colonTypeAtEnd: [':', ' ', ';', 'TFoo', '.', ')', '(', 'x', '\t', '\n', '1', ':::'],
  resultType: [':', ' ', ';', 'TFoo', '.', ')', '(', 'x', '\t', '\n', '=', ':::'],
  stripFunctionHead: [' ', 'class', 'function', 'TFoo', '.', '<', '>', ',', '(', ':', 'x', '\t', ':::'],
  typeName: ['TFoo', '.', '&', ' ', '<', '>', ',', '1', '^', 'x', '_', ':::'],
  arrayElement: ['array', 'of', 'packed', '[', ']', ' ', 'TFoo', '&', '.', 'x', '1', ':::'],
  genericElement: ['TList', '<', '>', ',', ' ', 'TFoo', '&', '.', 'x', '(', ':::'],
  cast: ['Sender', ' ', 'as', 'AS', '&', 'TFoo', '.', 'x', '(', ')', '\t', 'has', '\n', ':::'],
  typeTextCore: ['^', ' ', 'x', '\t', '\n', ' ', ':::'],
  helperHead: ['class', 'record', ' ', 'helper', '(', ')', '&', 'TBase', 'for', 'TFoo', '.', 'x', ':::'],
  classParents: ['=', ' ', 'class', 'sealed', 'abstract', '(', ')', 'TBase', ',', 'x', ':::'],
  supertypeNames: ['TBase', ',', '.', '::', '\\', ':', 'object', 'metaclass', 'x', '1', ' ', '_', ':::'],
  interfaceParent: ['=', ' ', 'disp', 'interface', '(', '&', 'IFoo', '.', 'x', ')', ':::'],
  objectHead: ['=', ' ', 'packed', 'object', '(', 'x', 'class', ':::'],
  defaultProperty: ['property', ' ', 'Items', '[', ']', ';', 'default', 'x', ':', '\n', 'Default', ':::'],
  arrayProperty: ['property', ' ', 'Items', '[', 'x', ':', 'item', '\n', ':::'],
  proceduralType: ['reference', ' ', 'to', 'procedure', 'function', 'x', '\n', '(', '_', ':::'],
  verdictName: ['type', ' ', 'TFoo', '.', 'x', '1', '(', '_', ':::'],
  rtlName: ['t', 'event', 'proc', 'method', 'callback', 'x', '_', '.', ':::'],
  aliasTarget: ['=', ' ', '^', 'class', 'of', 'TFoo', '.', ';', 'x', 'ofx', ':::'],
  routineKeyword: ['function', 'procedure', 'constructor', 'destructor', 'operator', ' ', 'x', '\t', '_', '\n', ':::'],
  hasInclude: ['{$', 'I', 'INCLUDE', 'i', ' ', 'x', '}', 'nclude', '\n', ':::'],
  includesIn: ['{$', 'I', 'INCLUDE', ' ', "'", '"', 'a.inc', '}', '*', 'x', '\n', ':::'],
  usesClauses: ['uses', 'Uses', ' ', ';', 'x', '{$I a}', ',', '_', '\n', ':::'],
  directiveWord: ['{$', 'x', '}', ' ', '1', '{', '$', '_', ':::'],
  triviaEnd: ['{', '}', '(*', '*)', '//', '\n', "'", "''", 'x', '/', '(', ':::'],
  withStatements: ['with', 'do', 'begin', 'end', 'try', 'except', 'case', 'repeat', 'until', 'asm', 'if', 'else', ';', '(', ')', ',', 'A', '.', '&', ' ', '{c}', ':::'],
  withSubjectsAt: ['do', ',', ';', '(', ')', '[', ']', 'A', '&', '{c}', ' ', '\n', "'", 'D', ':::'],
  closingBracket: ['(', ')', '[', ']', "'", '{', '}', 'x', '(*', '*)', ':::'],
  subjectLinks: ['A', '&', '.', '(', ')', '[', ']', '^', '<', '>', ' ', '1', ':::'],
  localDeclaration: ['x', 'X', '.', ',', ':', '=', ' ', 'procedure', 'var', 'y', '&', '<', '>', 'a.', ':::'],
  routineDeclares: ['x', 'X', ',', ':', '=', ' ', 'procedure', 'function', 'y', '1', '.', ':::'],
  localDeclares: ['x', 'X', '.', ',', ':', '=', ' ', 'var', 'y', '&', ';', ')', 'T', ':::'],
  localCreated: ['var', 'x', ' ', ':=', ':', '=', 'TFoo', '.', 'Create', 'create', '&', 'y', ':::'],
  declaredProperty: ['property', 'x', ' ', '[', ']', ':', 'T', '\r', ';', 'X', ' ', ':::'],
  declaredValue: ['x', 'X', ',', ':', '=', ' ', 'T', 'y', '\r', ';', '1', ':::'],
  wordMatches: ['x', 'X', 'xx', ' ', '.', '_', '1', 'é', ':::'],
  callArgCount: ['Foo', '(', ')', ',', "'", "''", '{', '}', '(*', '*)', '//', '\n', '[', '<', '>', '.', '^', ' ', 'x', ':::'],
  saysWith: ['with', 'With', ' ', 'x', '_', '1', ':::'],
  endsSemi: [';', ',', ' ', '\n', 'x', ' ', ':::'],
  endsComma: [';', ',', ' ', '\n', 'x', '\t', ':::'],
  collapse: [' ', '\t', '\n', 'x', ' ', ' ', '﻿', ':::'],
  stripAngles: ['<', '>', 'x', ' ', ':::'],
  replacePassing: ['const', 'constref', 'var', 'out', 'x', ' ', '_', 'VAR', 'é', ':::'],
  passedKeyword: ['const', 'constref', 'var', 'out', '[', ']', ' ', 'x', '_', ':::'],
  isIdent: ['x', 'A', '_', '1', '.', ' ', 'é', ':::'],
  isDotted: ['x', 'A', '_', '1', '.', ' ', 'é', ':::'],
  doubledQuote: ["'", "''", 'x', '\n', ':::'],
};
for (const r of READERS) VOCAB[r] ??= COMMON;

/** The arguments a reader of two or more texts takes besides its text. */
export function argsFor(reader, text, rnd) {
  const ints = (n) => [0, 1, 2, n - 1, n, Math.floor(rnd() * (n + 1))].filter((x, i, a) => x >= 0 && a.indexOf(x) === i);
  switch (reader) {
    case 'depthAfter': return [['0'], ['1'], ['3']];
    case 'triviaEnd': case 'withSubjectsAt': case 'closingBracket': return ints(text.length).map((i) => [String(i)]);
    case 'withStatements': return [[''], ['0'], [String(text.length >> 1)], [`0,${text.length >> 1}`]];
    case 'arrayProperty': return [['Items'], ['item'], ['x'], [' x']];
    case 'localDeclaration': case 'routineDeclares': case 'localDeclares': case 'localCreated': case 'declaredProperty': case 'declaredValue':
      // A name that starts with a blank too: a `\s+` before it gives the blank back.
      return [['x'], ['X'], ['a.'], [' x'], ['\tx']];
    case 'wordMatches': return [['x', '0'], ['x', '1'], ['X', String(text.length)], ['xx', '2']];
    case 'callArgCount': return [['Foo', '1', '0'], ['A.Foo', '1', '0'], ['Foo', '2', '0'], ['x', '1', '3']];
    default: return [[]];
  }
}

/** Every text of up to `n` tokens, each gap one of `gaps`. */
export function* enumerate(vocab, n, gaps = ['', ' ', '\n', '\r\n']) {
  for (let len = 0; len <= n; len++) {
    const idx = new Array(len).fill(0);
    const gidx = new Array(Math.max(0, len - 1)).fill(0);
    for (;;) {
      let t = '';
      for (let i = 0; i < len; i++) t += (i > 0 ? gaps[gidx[i - 1]] : '') + vocab[idx[i]];
      yield t;
      // next: gaps fastest, then tokens.
      let i = gidx.length - 1;
      while (i >= 0 && gidx[i] === gaps.length - 1) gidx[i--] = 0;
      if (i >= 0) {
        gidx[i]++;
        continue;
      }
      let j = len - 1;
      while (j >= 0 && idx[j] === vocab.length - 1) idx[j--] = 0;
      if (j < 0) break;
      idx[j]++;
    }
  }
}

/** A seeded generator (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ODD = [':::', '::', ' ', ' ', '\0', '\ud800', '\udc00', '😀', '\r', '\r\n', '﻿', ' ', '　', 'é', 'İ', 'K'];

/** A random text of up to 60 tokens of the vocabulary and odd units. */
export function randomText(vocab, rnd) {
  const n = Math.floor(rnd() * 60);
  let t = '';
  for (let i = 0; i < n; i++) t += rnd() < 0.85 ? vocab[Math.floor(rnd() * vocab.length)] : ODD[Math.floor(rnd() * ODD.length)];
  return t;
}

/** The readers that take a whole file, the rest a line. */
const FILE_READERS = new Set(['headers', 'withStatements', 'includesIn', 'usesClauses', 'hasInclude', 'callArgCount', 'saysWith', 'triviaEnd', 'withSubjectsAt', 'closingBracket']);

/** Damaged copies of a text: cut short, a unit removed, a token of the vocabulary inserted. */
export function damaged(t, vocab, rnd) {
  if (t.length === 0) return [];
  const at = Math.floor(rnd() * t.length);
  const at2 = Math.floor(rnd() * t.length);
  return [t.slice(0, at), t.slice(0, at2) + t.slice(at2 + 1), t.slice(0, at) + vocab[Math.floor(rnd() * vocab.length)] + t.slice(at)];
}

/** The Pascal files of a project. */
export function pascalFiles(root, limit = Infinity) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir)) {
      if (e === '.git' || e === '.codegraph' || e === 'node_modules') continue;
      const p = path.join(dir, e);
      // A link is not followed (a clone may hold broken ones).
      const s = lstatSync(p);
      if (s.isDirectory()) walk(p);
      else if (!s.isFile()) continue;
      else if (/\.(?:pas|pp|dpr|dpk|lpr|inc)$/i.test(e) && s.size < 4_000_000 && out.length < limit) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** The cases of a reader from texts: each text with its arguments. */
function casesOf(reader, textsIn, rnd) {
  const out = [];
  for (const t of textsIn) for (const a of argsFor(reader, t, rnd)) out.push([t, ...a]);
  return out;
}

/** Run one reader over a set of texts, in chunks; add to `tally`. */
export function runReader(reader, textsIn, tally, rnd, ids = reader === 'strip' ? STRIP_IDS : ['']) {
  for (const id of ids) {
    const key = id ? `${reader}:${id}` : reader;
    const t = (tally[key] ??= { texts: 0, differences: 0, notExact: 0, examples: [] });
    let chunk = [];
    const flush = () => {
      if (chunk.length === 0) return;
      const r = compare(reader, chunk, id, 3);
      t.texts += r.count;
      t.differences += r.differences;
      t.notExact += r.notExact;
      if (t.examples.length < 3) t.examples.push(...r.bad.slice(0, 3 - t.examples.length));
      chunk = [];
    };
    for (const c of casesOf(reader, textsIn, rnd)) {
      chunk.push(c);
      if (chunk.length >= 4000) flush();
    }
    flush();
  }
}

/**
 * The port's own indexes against the reference's loops it replaces
 * (`pascalFastSlow`: routineHeaderAt, localTypeText, declaredAsLocal,
 * declaredInRoutine at every line of a file, for each name it writes): each
 * file of the projects (up to `maxBytes`) as a context of its own nodes and
 * text, as written and with CRLF.
 */
export function fastSlow(files, maxBytes = 60000, names = 24) {
  const { createRequire } = Module;
  const req = createRequire(path.join(DIST, 'index.js'));
  const { extractFromSource } = req(path.join(DIST, 'extraction/tree-sitter.js'));
  const k = kernelModule();
  let questions = 0;
  let differences = 0;
  const bad = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (text.length > maxBytes) continue;
    for (const t of [text, text.replace(/\r?\n/g, '\r\n')]) {
      const rel = path.basename(f);
      const nodes = extractFromSource(rel, t).nodes.map((n) => ({ id: n.id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName, filePath: rel, language: 'pascal', startLine: n.startLine, endLine: n.endLine, startColumn: n.startColumn, endColumn: n.endColumn, signature: n.signature, updatedAt: 0 }));
      const ctx = JSON.stringify({ nodes, files: { [rel]: t } });
      const [q, d] = JSON.parse(k.debugResolveLookup('pascalFastSlow', frame([[ctx]]), String(names)));
      questions += q;
      differences += d;
      if (d && bad.length < 5) bad.push(f);
    }
  }
  return { questions, differences, bad };
}

async function main() {
  const args = process.argv.slice(2);
  let readers = READERS;
  let size = 'full';
  let randomCount = 20000;
  let seed = 1;
  let fileLimit = Infinity;
  let enumCap = 2_000_000;
  const projects = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--readers') readers = args[++i] === 'none' ? [] : args[i].split(',');
    else if (args[i] === '--size') size = args[++i];
    else if (args[i] === '--random') randomCount = Number(args[++i]);
    else if (args[i] === '--seed') seed = Number(args[++i]);
    else if (args[i] === '--files') fileLimit = Number(args[++i]);
    else if (args[i] === '--enum-cap') enumCap = Number(args[++i]);
    else if (args[i] === '--fastslow') continue;
    else projects.push(path.resolve(args[i]));
  }
  const rnd = rng(seed);
  const tally = {};
  const files = projects.flatMap((p) => pascalFiles(p, fileLimit));
  const fileTexts = files.map((f) => readFileSync(f, 'utf8'));
  console.log(`${files.length} files of ${projects.length} project(s)`);
  for (const reader of readers) {
    const vocab = VOCAB[reader];
    const t0 = Date.now();
    // Enumeration: every text of up to n tokens, n as far as the cap allows.
    let n = 1;
    const per = (k) => (vocab.length * 4) ** k;
    while (n < 8 && per(n + 1) / (arity(reader) > 1 ? 1 : 1) <= enumCap) n++;
    if (size === 'small') n = Math.min(n, 3);
    const enumTexts = [];
    for (const t of enumerate(vocab, n)) {
      enumTexts.push(t);
      if (enumTexts.length >= 50000) {
        runReader(reader, enumTexts, tally, rnd);
        enumTexts.length = 0;
      }
    }
    runReader(reader, enumTexts, tally, rnd);
    // Real files, as written, with CRLF, with LF, damaged.
    for (const text of fileTexts) {
      const variants = [text, text.replace(/\r?\n/g, '\r\n'), text.replace(/\r\n/g, '\n')];
      const units = [];
      for (const v of variants) {
        if (FILE_READERS.has(reader)) units.push(v, ...damaged(v, vocab, rnd));
        else for (const line of v.split('\n')) units.push(line, ...(rnd() < 0.05 ? damaged(line, vocab, rnd) : []));
      }
      // A file's lines may be many: the line readers take every line once a variant.
      runReader(reader, FILE_READERS.has(reader) ? units : [...new Set(units)], tally, rnd);
    }
    // Random texts.
    const random = [];
    for (let i = 0; i < randomCount; i++) random.push(randomText(vocab, rnd));
    runReader(reader, random, tally, rnd);
    const keys = Object.keys(tally).filter((k) => k === reader || k.startsWith(`${reader}:`));
    for (const k of keys) {
      const t = tally[k];
      console.log(`${k.padEnd(24)} n=${n} texts ${t.texts} differences ${t.differences} not exact ${t.notExact} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      for (const ex of t.examples) console.log(`   ${JSON.stringify(ex).slice(0, 400)}`);
    }
  }
  if (args.includes('--fastslow')) {
    const r = fastSlow(files);
    console.log(`fastSlow: ${r.questions} questions, ${r.differences} differences ${JSON.stringify(r.bad)}`);
    if (r.differences) process.exit(1);
  }
  const total = Object.values(tally).reduce((a, t) => a + t.texts, 0);
  const diff = Object.values(tally).reduce((a, t) => a + t.differences, 0);
  console.log(`\nALL: ${total} cases, ${diff} differences`);
  process.exit(diff ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
