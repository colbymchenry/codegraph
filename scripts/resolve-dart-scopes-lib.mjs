// dart-local-scope.ts (src/resolution/) held to its port in the native kernel
// (codegraph-kernel/src/resolve/dart_local_scope.rs), function for function
// (docs/design/kernel-resolution.md, "Dart's local scopes").
//
// Shared by scripts/resolve-dart-scopes-proof.mjs (real projects, every short text, the scope
// grammar, random texts, the patterns, growth, speed) and
// __tests__/kernel-resolve-dart-local-scope.test.ts.
//
// The reference's functions are reached from the compiled module without changing what src/
// exports: the module's JavaScript (the build's dist/resolution/dart-local-scope.js, or the
// TypeScript source transpiled the same way) is evaluated as a CommonJS module with one line
// appended that hands out its inner functions (`readScopes`, `nameColumn`, `blankDartLiterals`,
// `blankTypeArguments`). Its exported `gateDartLocal` and `isDartLocallyBound` are called as a
// caller calls them, with a context object made per text.
//
// A text crosses to the kernel as UTF-16 units (`debugResolveLookup('dart…', frame, arg)`), so a
// lone surrogate crosses as it is; numbers cross as doubles.

const INTERNALS = ['readScopes', 'nameColumn', 'blankDartLiterals', 'blankTypeArguments'];

/** The reference module from its CommonJS text, with its inner functions handed out. */
export function referenceFrom(js, requireFn) {
  const code = `${js}\nmodule.exports.__internals = { ${INTERNALS.join(', ')} };\n`;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', code)(m.exports, requireFn, m);
  return { ...m.exports.__internals, gateDartLocal: m.exports.gateDartLocal, isDartLocallyBound: m.exports.isDartLocallyBound };
}

/** The reference from the TypeScript source, transpiled as the build compiles it (ES2022, CommonJS). */
export function referenceFromSource(ts, typescript, requireFn) {
  const out = typescript.transpileModule(ts, { compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS, strict: true } });
  return referenceFrom(out.outputText, requireFn);
}

/** The reference's scopes as the kernel writes them, or 'throw' (a RangeError: V8's stack). */
export function refScopes(R, text) {
  let s;
  try {
    s = R.readScopes(text);
  } catch (e) {
    if (e instanceof RangeError) return 'throw';
    throw e;
  }
  const names = [];
  for (const [k, v] of s.names) {
    names.push([k, v.map((x) => {
      const keys = Object.keys(x).join(',');
      if (keys !== 'start,end' && !(keys === 'start,end,fn' && x.fn === true)) throw new Error(`a scope of another shape: ${keys}`);
      return [x.start, x.end, x.fn ? 1 : 0];
    })]);
  }
  return JSON.stringify({ lineStarts: s.lineStarts, names });
}

// ---------------------------------------------------------------- frames

function sizeOfText(t) {
  return 4 + 2 * t.length;
}

class Writer {
  constructor(size) {
    this.buf = Buffer.allocUnsafe(size);
    this.k = 0;
  }
  u32(x) {
    this.buf.writeUInt32LE(x, this.k);
    this.k += 4;
  }
  u8(x) {
    this.buf.writeUInt8(x, this.k);
    this.k += 1;
  }
  f64(x) {
    this.buf.writeDoubleLE(x, this.k);
    this.k += 8;
  }
  text(t) {
    this.u32(t.length);
    for (let i = 0; i < t.length; i++, this.k += 2) this.buf.writeUInt16LE(t.charCodeAt(i), this.k);
  }
}

/** Texts framed: per text its length in units (u32 LE), then its units (UTF-16LE). */
export function frameTexts(texts) {
  let size = 0;
  for (const t of texts) size += sizeOfText(t);
  const w = new Writer(size);
  for (const t of texts) w.text(t);
  return w.buf;
}

export function frameBound(text, queries) {
  let size = sizeOfText(text) + 4;
  for (const [n] of queries) size += sizeOfText(n) + 8;
  const w = new Writer(size);
  w.text(text);
  w.u32(queries.length);
  for (const [n, at] of queries) {
    w.text(n);
    w.f64(at);
  }
  return w.buf;
}

/** `mode`: 0 the lines split('\n') (no getFileLines), 1 split(/\r?\n/) (the resolver's getFileLines), 3 the lines given. */
export function frameGate(text, mode, queries, given) {
  let size = sizeOfText(text) + 1 + 4;
  if (mode === 3) {
    size += 4;
    for (const l of given) size += sizeOfText(l);
  }
  for (const q of queries) size += sizeOfText(q.language) + sizeOfText(q.kind) + sizeOfText(q.name) + 16;
  const w = new Writer(size);
  w.text(text);
  w.u8(mode);
  if (mode === 3) {
    w.u32(given.length);
    for (const l of given) w.text(l);
  }
  w.u32(queries.length);
  for (const q of queries) {
    w.text(q.language);
    w.text(q.kind);
    w.text(q.name);
    w.f64(q.line);
    w.f64(q.column);
  }
  return w.buf;
}

export function frameNameColumn(queries) {
  let size = 0;
  for (const [line, name] of queries) size += sizeOfText(line) + sizeOfText(name) + 8;
  const w = new Writer(size);
  for (const [line, name, column] of queries) {
    w.text(line);
    w.text(name);
    w.f64(column);
  }
  return w.buf;
}

// ---------------------------------------------------------------- the two sides

/** The kernel's scopes per text (JSON text, or 'null': not exact). */
export function kernelScopes(kernel, texts) {
  return JSON.parse(kernel.debugResolveLookup('dartScopes', frameTexts(texts), '')).map((x) => (x === null ? 'null' : JSON.stringify(x)));
}

export function kernelBound(kernel, text, queries) {
  return JSON.parse(kernel.debugResolveLookup('dartLocallyBound', frameBound(text, queries), ''));
}

export function kernelGate(kernel, text, mode, queries, given) {
  return JSON.parse(kernel.debugResolveLookup('dartGate', frameGate(text, mode, queries, given), ''));
}

export function kernelNameColumn(kernel, queries) {
  return JSON.parse(kernel.debugResolveLookup('dartNameColumn', frameNameColumn(queries), ''));
}

export function kernelBlank(kernel, which, texts) {
  return JSON.parse(kernel.debugResolveLookup(which === 'literals' ? 'dartBlankLiterals' : 'dartBlankTypeArguments', frameTexts(texts), ''));
}

export function kernelPattern(kernel, id, texts) {
  return JSON.parse(kernel.debugResolveLookup('dartPattern', frameTexts(texts), id)).map((x) => JSON.stringify(x));
}

/** The kernel's milliseconds over `texts` for a step taking texts. */
export function kernelTime(kernel, step, texts) {
  return Number(kernel.debugResolveLookup(`time:${step}`, frameTexts(texts), ''));
}

export function kernelTimeOn(kernel, step, frame, arg = '') {
  return Number(kernel.debugResolveLookup(`time:${step}`, frame, arg));
}

/** The reference's isDartLocallyBound for each query on one text: '1'/'0' each, or 'throw'. */
export function refBound(R, text, queries) {
  const context = { readFile: () => text };
  let out = '';
  try {
    for (const [n, at] of queries) out += R.isDartLocallyBound('f.dart', n, at, context) ? '1' : '0';
  } catch (e) {
    if (e instanceof RangeError) return 'throw';
    throw e;
  }
  return out;
}

const RESOLVED = Object.freeze({ resolved: true });

/** The reference's gateDartLocal for each query: 'k' kept, 'd' dropped, or 'throw'. */
export function refGate(R, text, mode, queries, given) {
  // The resolver's getFileLines splits a file once and keeps the lines (fileLinesCache).
  const lines = mode === 1 ? text.split(/\r?\n/) : given;
  const context = mode === 0 ? { readFile: () => text } : { readFile: () => text, getFileLines: () => lines };
  let out = '';
  try {
    for (const q of queries) {
      const ref = { language: q.language, referenceKind: q.kind, referenceName: q.name, filePath: 'f.dart', line: q.line, column: q.column };
      const r = R.gateDartLocal(RESOLVED, ref, context);
      if (r !== RESOLVED && r !== null) throw new Error('gate answered another value');
      out += r === RESOLVED ? 'k' : 'd';
    }
  } catch (e) {
    if (e instanceof RangeError) return 'throw';
    throw e;
  }
  return out;
}

export function numberText(x) {
  return Object.is(x, -0) ? '-0' : String(x);
}

export function refNameColumn(R, queries) {
  return queries.map(([line, name, column]) => numberText(R.nameColumn(line, name, column)));
}

// ---------------------------------------------------------------- the patterns

/**
 * Each hand-written matcher's pattern, run by V8 as the reference runs it, answered in the form
 * the kernel's `dartPattern` step answers (see `pattern_answer` in the port).
 */
export const PATTERNS = {
  name: (t) => (/^[A-Za-z_$][\w$]*$/.test(t) ? '1' : '0'),
  dotEnd: (t) => (/\.\s*$/.test(t) ? '1' : '0'),
  lineComment: (t) => JSON.stringify(t.replace(/\/\/.*$/, '')),
  async: (t) => {
    const m = /^(?:async\s*\*?|sync\s*\*)/.exec(t.slice(0, 8));
    return m ? String(m[0].length) : '-1';
  },
  annotations: (t) => JSON.stringify(t.replace(/@[\w$.]+(?:\s*\([^()]*\))?/g, ' ')),
  lastName: (t) => {
    const m = /([A-Za-z_$][\w$]*)$/.exec(t);
    return m ? JSON.stringify(m[1]) : 'null';
  },
  forIn: (t) => {
    const m = /^([^;]*?)\bin\b/.exec(t);
    return m ? String(m[1].length) : '-1';
  },
  destructuredFor: (t) => {
    const m = /^(?:final|var)\s*(?:[\w$.]+\s*)?([([{][\s\S]*)$/.exec(t);
    return m ? String(t.length - m[1].length) : '-1';
  },
  declaredFor: (t) => {
    const m = /^(?:(?:final|var|const)\s+(?:[\w$.]+\s*\??\s+)?|[\w$.]+\s*\??\s+)([A-Za-z_$][\w$]*)$/.exec(t);
    return m ? JSON.stringify(m[1]) : 'null';
  },
  initDeclares: (t) => (/^\s*(?:(?:final|var|const|late)\b|[\w$.]+\s*\??\s+[A-Za-z_$][\w$]*\s*=)/.test(t) ? '1' : '0'),
  // The match opens with the name (`^`) or with one unit before it (`,` or a blank).
  initNames: (t) => JSON.stringify([...t.matchAll(/(?:^|,|\s)([A-Za-z_$][\w$]*)\s*=(?![=>])/g)].map((m) => {
    const s = m.index + (/^[A-Za-z_$]/.test(m[0]) ? 0 : 1);
    return [s, s + m[1].length];
  })),
  binders: (t) => JSON.stringify([...t.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$])(?!\s*[:(])(?!\s+[A-Za-z_$(])/g)].map((m) => [m.index, m.index + m[1].length])),
  locals: (t) => JSON.stringify([...t.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?=\s*(?:=(?![=>])|;))/g)].map((m) => [m.index, m.index + m[1].length])),
  patternVariables: (t) => JSON.stringify([...t.matchAll(/(?<![\w$.])(?:final|var)\s+(?:[\w$.]+\s*\??\s+)?([A-Za-z_$][\w$]*)(?=\s*(?:[)\]},:]|\?(?!\s*[\w$])|=>|\bwhen\b|&&|\|\|))/g)]
    .map((m) => [m.index, m.index + m[0].length - m[1].length, m.index + m[0].length])),
  destructurings: (t) => JSON.stringify([...t.matchAll(/(?<![\w$.])(?:final|var)\s*(?:[A-Z][\w$]*\s*)?([([{])/g)].map((m) => [m.index, m.index + m[0].length - 1])),
  assigned: (t) => (/^\s*=(?![=>])/.test(t.slice(0, 3)) ? '1' : '0'),
  typeBodyHead: (t) => (/^\s*(?:@[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*(?:(?:abstract|base|final|sealed|interface|mixin|augment)\s+)*(?:class|mixin|enum|extension)\b/.test(t) ? '1' : '0'),
  constructorType: (t) => (/^_*[A-Z$]/.test(t) ? '1' : '0'),
};

/** The vocabulary each pattern's random texts are drawn from (with the common units below). */
export const PATTERN_VOCAB = {
  name: ['a', 'Z', '_', '$', '9', ' ', '.', 'é', '\n'],
  dotEnd: ['.', ' ', '\t', '\n', '\r', ' ', '﻿', 'a', '..'],
  lineComment: ['//', '/', 'a', ' ', '\n', '\r', ' ', ' ', '.', "'"],
  async: ['async', 'sync', '*', ' ', '\t', '\n', 'a', 'syn', 'asyn', '{'],
  annotations: ['@', 'a', '.', '$', '(', ')', ' ', '\n', 'x', ',', '@a', '@a.b(x)'],
  lastName: ['a', '9', '$', '_', ' ', '(', ')', '.', 'é', 'Z'],
  forIn: ['in', 'i', 'n', ';', ' ', '$', 'a', '_', 'x in y', 'int'],
  destructuredFor: ['final', 'var', ' ', '(', '[', '{', 'a', '.', '$', 'x', 'Foo', '\n'],
  declaredFor: ['final', 'var', 'const', ' ', '?', 'a', 'Foo', '.', '$', '9', '\t', 'x'],
  initDeclares: ['final', 'var', 'const', 'late', ' ', '?', 'a', 'Foo', '.', '=', '$', 'x', '9', 'finally'],
  initNames: ['a', 'b', ' ', ',', '=', '==', '=>', '$', '9', 'int', '\n', 'x'],
  binders: ['a', 'b', ' ', ',', ':', '(', ')', '.', '$', '9', '_', '[', 'final', '\n', 'Foo'],
  locals: ['a', ' ', '=', ';', '==', '=>', '.', '$', '9', 'final', 'x', '\n', 'b'],
  patternVariables: ['final', 'var', ' ', 'a', 'Foo', '?', ')', ']', '}', ',', ':', '=>', 'when', '$', '&&', '||', '.', '\n', 'x$', 'whenx', '$when'],
  destructurings: ['final', 'var', ' ', '(', '[', '{', 'Foo', 'a', '$', '.', 'x', 'F', '\n'],
  assigned: [' ', '=', '==', '=>', '>', 'a', '\t', '\n'],
  typeBodyHead: ['@', 'a', '.', 'class', 'mixin', 'enum', 'extension', 'abstract', 'base', 'final', 'sealed', 'interface', 'augment', ' ', '(', ')', 'x', '$', '\n', '@fooclass', 'classy', ',', '(x)'],
  constructorType: ['_', 'A', 'a', '$', '9', 'Z'],
};

// ---------------------------------------------------------------- texts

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

/** The scope vocabulary of Dart: what a scope turns on, a name outside ASCII and a name with `$`. */
export const VOCAB = [
  'void', 'int', 'Foo?', 'f', 'x', '_', '(', ')', '{', '}', '[', ']', '<', '>', '=>', ';', ',', ':', '=', '.', '..', '?.', '!',
  'final', 'var', 'const', 'late', 'required', 'this.x', 'super.x', 'for', 'in', 'if', 'case', 'when', 'switch', 'while', 'do',
  'try', 'catch', 'on', 'class', 'mixin', 'enum', 'extension', 'typedef', 'Function', 'async', 'await', '@a', "'s'", '"s"',
  "'''", "r's'", "'${", '$x', '//', '/*', '*/', 'é', 'a$b',
];

/** Larger pieces of the places the reader looks, for random texts that bind. */
export const FRAGMENTS = [
  'void f(', 'int a', ', ', 'b', '{required int c}', '[int? d = 1]', ') {', '}', ') => a();', ') async {', ') sync* {', 'final x = 1;',
  'var (p, q) = r;', 'for (final y in ys) ', 'for (var i = 0; i < n; i++) ', 'if (v case final z?) ', 'case Foo(:final w): ', 'catch (e, s) ',
  'C(this.a) : b = a ', 'super(a) ', 'g((u) { ', '(v) => v', 'class K { ', 'int k = 0; ', 'mixin M { ', 'switch (v) { ', 'when ', '=> ',
  'Foo? o; ', 'void Function() h = f; ', 'int make() => 2; ', '@A(1) ', "'${", "'", '/*', '*/', '//', '\n', 'List<int> l = []; ', '<T>(T t) ',
];

/** Units a scanner might mistake, mixed into random texts. */
export const ODD = [' ', ' ', '\0', '\ud800', '\udc00', '😀', '\r', '\r\n', '﻿', '　', '\t', '\\', 'r"', '"""', '${', '}', '\n', ' '];

export function randomText(rand, vocab, maxTokens, odd = ODD) {
  const n = Math.floor(rand() * maxTokens);
  let s = '';
  for (let i = 0; i < n; i++) {
    const r = rand();
    if (r < 0.12) s += odd[Math.floor(rand() * odd.length)];
    else {
      s += vocab[Math.floor(rand() * vocab.length)];
      const g = rand();
      if (g < 0.45) s += ' ';
      else if (g < 0.55) s += '\n';
    }
  }
  return s;
}

/** Every sequence of `n` tokens of `vocab` with `gap` between them, passed to `f`. */
export function enumerate(vocab, n, gap, f) {
  const idx = new Array(n).fill(0);
  if (n === 0) {
    f('');
    return;
  }
  for (;;) {
    let s = vocab[idx[0]];
    for (let i = 1; i < n; i++) s += gap + vocab[idx[i]];
    f(s);
    let k = n - 1;
    while (k >= 0 && ++idx[k] === vocab.length) idx[k--] = 0;
    if (k < 0) return;
  }
}

export function crlf(t) {
  return t.replace(/\r?\n/g, '\r\n');
}

/** Damaged copies of a text: cut, a brace dropped, a quote dropped, openers inserted, halves swapped. */
export function damaged(text, rand) {
  const out = [];
  const at = (n) => Math.floor(rand() * (n + 1));
  const drop = (re) => {
    const ps = [];
    for (let i = 0; i < text.length; i++) if (re.test(text[i])) ps.push(i);
    if (ps.length === 0) return null;
    const p = ps[Math.floor(rand() * ps.length)];
    return text.slice(0, p) + text.slice(p + 1);
  };
  const ins = (s) => {
    const p = at(text.length);
    return text.slice(0, p) + s + text.slice(p);
  };
  out.push(text.slice(0, at(text.length)));
  for (const d of [drop(/[{}]/), drop(/['"]/)]) if (d !== null) out.push(d);
  out.push(ins('/*'), ins("'''"), ins('${'));
  const h = at(text.length);
  out.push(text.slice(h) + text.slice(0, h));
  return out;
}

/** The identifiers of a text: [start, end] of each maximal `[\w$]` run that starts with `[A-Za-z_$]`. */
export function identifiers(text) {
  const out = [];
  const re = /[\w$]+/g;
  let m;
  while ((m = re.exec(text)) !== null) if (/^[A-Za-z_$]/.test(m[0])) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** The offsets that start a token (a unit after white space, or where `[\w$]` starts or ends). */
export function tokenStarts(text) {
  const out = [];
  const w = (c) => /[\w$]/.test(c);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (/\s/.test(c)) continue;
    if (i === 0 || /\s/.test(text[i - 1]) || !w(c) || !w(text[i - 1])) out.push(i);
  }
  return out;
}

/** UTF-8 bytes of the units before `k` on a line. */
export function utf8Column(line, k) {
  return Buffer.byteLength(line.slice(0, k), 'utf8');
}

/**
 * The gate's questions for a text (every `every`-th identifier): each as a call and as a function value, the
 * column at the name, just past it, in UTF-8 bytes (start and past), negative and past the
 * line's end, the line numbers as the reference counts them (from 1). `lines` is the text split
 * as the questions' lines are; the identifier's line and column come from `split('\n')`.
 */
export function gateQueries(text, extra = [], every = 1) {
  const qs = [];
  let nth = 0;
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  let li = 0;
  // The UTF-8 bytes of the line up to `at`, counted on from the last place asked on the line.
  let bytesAt = 0;
  let bytes = 0;
  const bytesTo = (at) => {
    bytes += Buffer.byteLength(text.slice(starts[li] + bytesAt, starts[li] + at), 'utf8');
    bytesAt = at;
    return bytes;
  };
  for (const [s, e] of identifiers(text)) {
    while (li + 1 < starts.length && starts[li + 1] <= s) {
      li++;
      bytesAt = 0;
      bytes = 0;
    }
    if (nth++ % every !== 0) continue;
    const lineLength = (li + 1 < starts.length ? starts[li + 1] - 1 : text.length) - starts[li];
    const c = s - starts[li];
    const name = text.slice(s, e);
    const b0 = bytesTo(c);
    const b1 = bytesTo(c + (e - s));
    const cols = [c, c + (e - s), b0, b1, -1, lineLength + 3];
    for (const kind of ['calls', 'function_ref']) {
      for (const column of cols) qs.push({ language: 'dart', kind, name, line: li + 1, column });
    }
  }
  for (const q of extra) qs.push(q);
  return qs;
}
