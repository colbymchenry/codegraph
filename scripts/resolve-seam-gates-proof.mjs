#!/usr/bin/env node
// The seam gates' readers of a text (RES-9), function against function: each
// reader of the port (`debugResolveStep`) held to the reference's own function
// (scripts/resolve-seam-gates-lib.mjs) on
//
//   enumerate [--tokens N]            every text of up to N tokens of each reader's vocabulary
//   random [--count N] [--seed S]     random texts of the vocabularies and odd units
//   projects <dir…>                   every file of real projects, as written, with CRLF and damaged
//   growth                            each reader's worst shapes at three sizes, four times apart
//   data                              every gate on the generated data contexts (resolve-seam-gates-data.mjs)
//
// Prints per reader the inputs compared and the differences (the first few
// shown); exits 1 on any difference. Run with the built dist/ and kernel.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { compareReaders, kernel, readers, rng, sequences, ODD, VOCAB } from './resolve-seam-gates-lib.mjs';

const args = process.argv.slice(2);
const mode = args.shift();
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const LANGS = [['scala', 'class'], ['java', 'method'], ['kotlin', 'function'], ['typescript', 'class'], ['go', 'method'], ['dart', 'class'], ['swift', 'struct'], ['rust', 'struct'], ['csharp', 'class'], ['vbnet', 'class'], ['arkts', 'class']];
const splitBoth = (t) => {
  const a = t.split(/\r?\n/);
  const b = t.split('\n');
  return a.length === b.length && a.every((x, i) => x === b[i]) ? [a] : [a, b];
};
const crlf = (t) => t.replace(/\r?\n/g, '\r\n');

function report(res, label) {
  let bad = false;
  for (const [name, r] of Object.entries(res)) {
    console.log(`${label} ${name}: ${r.compared} compared, ${r.skipped} skipped, ${r.threw} the reference threw on, ${r.differences.length} differences`);
    for (const d of r.differences.slice(0, 3)) console.log(`   ${JSON.stringify(d).slice(0, 600)}`);
    if (r.differences.length) bad = true;
  }
  return bad;
}

/** The inputs of every reader for one family of texts. */
function inputsFor(texts, family) {
  const out = {};
  const push = (k, v) => (out[k] ??= []).push(v);
  for (const t of texts) {
    if (family === 'typeHead') {
      for (const lines of splitBoth(`Foo${t}`)) for (const [l, k] of LANGS) {
        push('tpDeclared', [lines, 1, 40, 'Foo', l, k]);
        push('tpValues', [lines, 1, 40, 'Foo', l, k]);
      }
      for (const lines of splitBoth(`${t}Foo(x)`)) push('tpDeclared', [lines, 1, 40, 'Foo', 'java', 'method']);
      push('tpNameIndex', [t, 'Foo']);
      push('tpNameIndex', [t, '|+|']);
    } else if (family === 'goHead') push('tpDeclared', [[t], 1, 1, 'Get', 'go', 'method']);
    else if (family === 'cppAbove') push('tpDeclared', [[...t.split('\n'), 'class Foo {'], t.split('\n').length + 1, 99, 'Foo', 'cpp', 'class']);
    else if (family === 'scalaImport') push('tpScalaImports', [t, 'O', 'T']);
    else if (family === 'defaultType') push('tpDefaultType', t);
    else if (family === 'types') {
      for (const l of ['java', 'kotlin', 'csharp', 'scala']) {
        push('ovNormalize', [t, l]);
        push('ovLoose', [t, l]);
      }
      push('ovFits', ['List<T>', ['T'], t]);
      push('ovFits', [t, ['T', 'A'], 'List<String>']);
      push('ovFits', [t, [''], 'x']);
      push('ovFits', [t.repeat(60), ['', 'T'], 'x']);
      push('ovCompare', [t, ['T'], 'List<String>', 'java']);
    } else if (family === 'params') {
      push('ovStripAnnotations', t);
      push('ovSplit', t);
      push('ovParenGroups', t);
      push('ovTopLevel', [t, ',']);
      for (const l of ['java', 'kotlin', 'csharp', 'scala']) push('ovParamType', [t, l]);
      for (const l of ['java', 'kotlin', 'scala']) {
        push('ovSignatureTypes', [`Object (${t})`, l]);
        push('ovSignatureTypes', [`(${t}): Any`, l]);
      }
    } else if (family === 'csharp') {
      push('ovBlankCsharp', t);
      for (const lines of splitBoth(`void Put${t}`)) push('ovCsharpTypes', [lines, 1, 40, 0, 'Put']);
    } else if (family === 'decorator') {
      push('pyStub', [[t, 'def f(): ...'], 2, ['overload', 'ov'], ['typing', 't']]);
      push('pyStub', [['@overload', t, 'def f(): ...'], 3, ['overload'], ['typing']]);
    } else if (family === 'swift') {
      push('swBlank', t);
      push('swKeyword', t);
      push('swClause', t.replace(/\s+/g, ' '));
      push('swGenericArgs', t);
      for (const lines of splitBoth(t)) {
        push('swDeclaresExtension', [lines, 1, 0, 9]);
        push('swSupertypes', [lines, 1, 0, 9]);
        push('swExtendedPath', [lines, 1, 0]);
        push('swReducer', [lines, 1]);
      }
    } else if (family === 'qualifier') {
      for (let c = 0; c <= t.length; c += 1) push('swWritten', [t, 'Id', c]);
    }
  }
  return out;
}

function merge(into, more) {
  for (const [k, v] of Object.entries(more)) (into[k] ??= []).push(...v);
  return into;
}

function runInBatches(gen, family, label, max = 200_000) {
  let batch = [];
  let bad = false;
  const totals = {};
  const flush = () => {
    const res = compareReaders(inputsFor(batch, family), { limit: 5 });
    for (const [n, r] of Object.entries(res)) {
      const t = (totals[n] ??= { compared: 0, skipped: 0, threw: 0, differences: [] });
      t.compared += r.compared;
      t.skipped += r.skipped;
      t.threw += r.threw;
      t.differences.push(...r.differences.slice(0, 5 - t.differences.length));
    }
    batch = [];
  };
  let n = 0;
  for (const t of gen) {
    batch.push(t);
    if (batch.length >= 5000) flush();
    if (++n >= max) break;
  }
  flush();
  bad = report(totals, `${label} ${family}`) || bad;
  return bad;
}

let bad = false;
if (mode === 'enumerate') {
  const N = Number(opt('--tokens', '4'));
  const sizes = { typeHead: Math.min(N, 4), goHead: N + 1, cppAbove: N, scalaImport: N, defaultType: N + 1, types: N, params: Math.min(N, 3), csharp: N, decorator: N, swift: Math.min(N, 3), qualifier: N };
  for (const [family, n] of Object.entries(sizes)) {
    const texts = (function* () {
      for (const t of sequences(VOCAB[family], n)) {
        yield t;
        if (/\n/.test(t)) yield crlf(t);
      }
    })();
    bad = runInBatches(texts, family, `enumerate(${n})`, 3_000_000) || bad;
  }
} else if (mode === 'random') {
  const count = Number(opt('--count', '100000'));
  const r = rng(Number(opt('--seed', '1')));
  for (const family of Object.keys(VOCAB)) {
    const vocab = VOCAB[family];
    const texts = (function* () {
      for (let i = 0; i < count; i++) {
        let s = '';
        const k = Math.floor(r() * 40);
        for (let j = 0; j < k; j++) s += r() < 0.15 ? ODD[Math.floor(r() * ODD.length)] : vocab[Math.floor(r() * vocab.length)];
        yield s;
      }
    })();
    bad = runInBatches(texts, family, 'random', count) || bad;
  }
} else if (mode === 'projects') {
  const EXT = { '.scala': 'scala', '.java': 'java', '.kt': 'kotlin', '.cs': 'csharp', '.ts': 'typescript', '.tsx': 'typescript', '.swift': 'swift', '.rs': 'rust', '.dart': 'dart', '.go': 'go', '.cc': 'cpp', '.cpp': 'cpp', '.h': 'cpp', '.hpp': 'cpp', '.py': 'python', '.pyi': 'python', '.vb': 'vbnet', '.ets': 'arkts' };
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (EXT[extname(e.name)] && statSync(p).size < 400_000) files.push([p, EXT[extname(e.name)]]);
    }
  };
  for (const d of args) walk(d);
  const r = rng(7);
  const damage = (t) => {
    const k = Math.floor(r() * (t.length + 1));
    const ops = [() => t.slice(0, k), () => t.slice(0, k) + t.slice(k + 1), () => t.slice(0, k) + ['<', '{', '"', '/*', '(', '[', '\n'][Math.floor(r() * 7)] + t.slice(k), () => t.slice(k) + t.slice(0, k)];
    return ops[Math.floor(r() * ops.length)]();
  };
  const totals = {};
  let nfiles = 0;
  for (const [file, lang] of files) {
    const text = readFileSync(file, 'utf8');
    nfiles++;
    for (const t of [text, crlf(text), damage(text), damage(text)]) {
      const lines = t.split(/\r?\n/);
      const linesLf = t.split('\n');
      const ins = {};
      const push = (k, v) => (ins[k] ??= []).push(v);
      const kind = lang === 'scala' ? 'class' : 'method';
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /([A-Za-z_$][\w$]*)\s*[<[(]/.exec(line);
        if (m && ['scala', 'java', 'kotlin', 'csharp', 'typescript', 'swift', 'rust', 'dart', 'go', 'cpp', 'vbnet', 'arkts'].includes(lang)) {
          // A window of the file's lines around the declaration (every line a reader can reach), its first line renumbered.
          const w0 = Math.max(0, i - 3);
          const win = lines.slice(w0, i + 45);
          push('tpDeclared', [win, i + 1 - w0, i + 40 - w0, m[1], lang, lang === 'go' && /^\s*func\s*\(/.test(line) ? 'method' : kind]);
          if (lang === 'scala') push('tpValues', [win, i + 1 - w0, i + 40 - w0, m[1], lang, 'method']);
          if (lang === 'csharp') {
            push('ovCsharpTypes', [win, i + 1 - w0, i + 40 - w0, 0, m[1]]);
            push('ovCsharpTypes', [linesLf.slice(w0, i + 45), i + 1 - w0, i + 40 - w0, 0, m[1]]);
          }
          const close = line.indexOf(')', m.index);
          if (close > 0) {
            const list = line.slice(line.indexOf('(', m.index) + 1, close);
            push('ovSplit', list);
            push('ovStripAnnotations', list);
            for (const l of ['java', 'kotlin', 'csharp', 'scala']) push('ovParamType', [list, l]);
          }
        }
        if (lang === 'python' && /^\s*def\s/.test(line)) {
          const w0 = Math.max(0, i - 30);
          push('pyStub', [lines.slice(w0, i + 1), i + 1 - w0, ['overload'], ['typing', 'typing_extensions', 't']]);
        }
        if (lang === 'swift' && /\b(extension|class|struct|enum|actor|protocol)\b/.test(line)) {
          const w0 = Math.max(0, i - 3);
          const win = lines.slice(w0, i + 10);
          push('swDeclaresExtension', [win, i + 1 - w0, 0, i + 9 - w0]);
          push('swSupertypes', [win, i + 1 - w0, 0, i + 9 - w0]);
          push('swExtendedPath', [win, i + 1 - w0, 0]);
          push('swReducer', [win, i + 1 - w0]);
        }
        if (lang === 'swift') for (const w of line.matchAll(/[A-Z]\w*/g)) push('swWritten', [line, w[0], w.index]);
        if (lang === 'cpp' && /template\s*</.test(line)) push('tpDeclared', [lines.slice(Math.max(0, i - 3), i + 4), Math.min(i, 3) + 2, Math.min(i, 3) + 3, 'X', 'cpp', 'class']);
        for (const d of line.matchAll(/=\s*([^,>;)]+)/g)) if (lang === 'cpp') push('tpDefaultType', d[1].trim());
        if (/[<\[]/.test(line) && ['java', 'kotlin', 'csharp', 'scala'].includes(lang)) for (const l of [lang]) {
          push('ovNormalize', [line.trim().slice(0, 200), l]);
          push('ovLoose', [line.trim().slice(0, 200), l]);
        }
      }
      if (lang === 'csharp') push('ovBlankCsharp', t);
      if (lang === 'swift') push('swBlank', t);
      if (lang === 'scala') {
        for (const m of t.matchAll(/import\s+[\w.]*?(\w+)\.(?:\{[^}]*?(\w+)|(\w+))/g)) push('tpScalaImports', [t, m[1], m[2] ?? m[3] ?? 'X']);
      }
      const res = compareReaders(ins, { limit: 3, batch: 300 });
      for (const [n, x] of Object.entries(res)) {
        const tt = (totals[n] ??= { compared: 0, skipped: 0, threw: 0, differences: [] });
        tt.compared += x.compared;
        tt.skipped += x.skipped;
        tt.threw += x.threw;
        tt.differences.push(...x.differences.slice(0, 3 - Math.min(3, tt.differences.length)).map((d) => ({ file, ...d })));
      }
    }
  }
  console.log(`${nfiles} files`);
  bad = report(totals, 'projects') || bad;
} else if (mode === 'data') {
  const { typeParameterCases, pythonCases, swiftCases, runAll } = await import('./resolve-seam-gates-data.mjs');
  for (const [label, make] of [['gateTypeParameter', typeParameterCases], ['preferPythonImplementation', pythonCases], ['gateSwiftTypeTarget and resolveSwiftTypePathCall', swiftCases]]) {
    const r = runAll(make());
    console.log(`data ${label}: ${r.cases} cases, ${r.calls} calls, ${r.differences.length} differences`);
    for (const d of r.differences) console.log(`   ${d}`);
    if (r.differences.length) bad = true;
  }
} else if (mode === 'growth') {
  const k = kernel();
  const all = readers();
  const timeRef = (name, input) => {
    const t0 = process.hrtime.bigint();
    all[name].ref(input);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  const timePort = (name, input) => Number(k.debugResolveStep(`time:${all[name].step}`, JSON.stringify(input), ''));
  const rep = (s, n) => s.repeat(Math.max(1, Math.round(n / s.length)));
  const SHAPES = [
    ['tpDeclared', 'nested < before the name', (n) => [[`${rep('( < ', n)}Foo(x)`], 1, 40, 'Foo', 'java', 'method']],
    ['tpDeclared', 'a list of many parameters', (n) => [[`class Foo<${rep('T, ', n)}T>`], 1, 40, 'Foo', 'java', 'class']],
    ['tpDeclared', 'nested brackets after the name', (n) => [[`class Foo<${rep('<', n / 2)}${rep('>', n / 2)}>`], 1, 40, 'Foo', 'kotlin', 'class']],
    ['tpDeclared', 'a head of 40 lines, one long', (n) => [[`class Foo<A,`, ...Array(38).fill(' B,'), `${rep('x', n)}>`], 1, 40, 'Foo', 'kotlin', 'class']],
    ['tpDeclared', 'C++ templates nested above', (n) => [[`${rep('template <class A = template <', n)}`, 'x', 'class Foo {'], 3, 9, 'Foo', 'cpp', 'class']],
    ['tpValues', 'many value parameters', (n) => [[`def Foo(${rep('a: Int, ', n)}b: Int)`], 1, 40, 'Foo', 'scala', 'method']],
    ['tpNameIndex', 'the name everywhere, never a word', (n) => [rep('Foox', n), 'Foo']],
    ['tpScalaImports', 'imports inside one open brace', (n) => [`import a.O.{${rep('import a.O.{x, ', n)}`, 'O', 'T']],
    ['tpScalaImports', 'a run of dots after import', (n) => [`import ${rep('a.', n)}O.x`, 'O', 'T']],
    ['tpDefaultType', 'words then an angle', (n) => `${rep('a b ', n)}<`],
    ['ovSplit', 'many parameters', (n) => rep('String a, ', n)],
    ['ovStripAnnotations', 'many annotations', (n) => rep('@A ', n)],
    ['ovNormalize', 'a dollar run with no dot', (n) => [rep('a$', n), 'java']],
    ['ovNormalize', 'a long qualified name', (n) => [`${rep('a.', n)}B`, 'java']],
    ['ovLoose', 'nested angles', (n) => [`${rep('<', n / 2)}${rep('>', n / 2)}`, 'java']],
    ['ovBlankCsharp', 'strings and comments', (n) => rep('"a\\"b" /* c */ // d\n', n)],
    ['ovCsharpTypes', 'a head of attributes', (n) => [[`${rep('[A] ', n)} void Put(int a)`], 1, 40, 0, 'Put']],
    ['ovParamType', 'a Java parameter of many brackets', (n) => [`int a${rep('[ ] ', n)}x`, 'java']],
    ['pyStub', 'a decorator line of a megabyte', (n) => [[`@${rep('a.', n)}overload`, 'def f(): ...'], 2, ['overload'], ['typing']]],
    ['swBlank', 'many quotes, never closed', (n) => rep('"\\"', n)],
    ['swDeclaresExtension', 'a line of quotes, no close', (n) => [[`extension ${rep('"\\"', n)}`], 1, 0, 9]],
    ['swSupertypes', 'a clause of many types', (n) => [[`struct S: ${rep('A, ', n)}B {`], 1, 0, 9]],
    ['swSupertypes', 'many > before the brace', (n) => [[`struct S<${rep('>', n)}`], 1, 0, 9]],
    ['swGenericArgs', 'pairs with no close', (n) => `<${rep('a<b>', n)}<<`],
    ['swExtendedPath', 'a long path', (n) => [[`extension ${rep('A.', n)}B {`], 1, 0]],
  ];
  const sizes = [Number(opt('--size', '100000')), 0, 0];
  sizes[1] = sizes[0] * 4;
  sizes[2] = sizes[0] * 16;
  for (const [name, label, make] of SHAPES) {
    const port = [];
    const ref = [];
    let refSkip = false;
    for (const n of sizes) {
      const input = make(n);
      const p = Math.min(timePort(name, input), timePort(name, input), timePort(name, input));
      port.push(p);
      if (!refSkip) {
        const last = ref[ref.length - 1];
        if (last !== undefined && last * 16 > 20_000) refSkip = true;
        else ref.push(Math.min(timeRef(name, input), ...(n === sizes[0] ? [timeRef(name, input)] : [])));
      }
    }
    const fmt = (xs) => xs.map((x) => x.toFixed(2)).join(' / ');
    console.log(`${name} | ${label} | port ${fmt(port)} (x${(port[2] / port[0]).toFixed(1)}) | reference ${fmt(ref)}${ref.length === 3 ? ` (x${(ref[2] / ref[0]).toFixed(1)})` : ' (skipped)'}`);
  }
}
process.exit(bad ? 1 : 0);
