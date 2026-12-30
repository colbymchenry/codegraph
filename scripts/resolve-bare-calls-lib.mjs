// isReceiverLessCall and isBarePhpCall (src/resolution/name-matcher.ts) held to their port in the
// native kernel (codegraph-kernel/src/resolve/bare_calls.rs), answer for answer
// (docs/design/kernel-resolution.md, "Whether a call is written bare").
//
// Shared by __tests__/kernel-resolve-bare-calls.test.ts. The reference's functions and the
// constants they read are cut out of name-matcher.ts BY NAME (the TypeScript compiler reads the
// source; the statements found are transpiled as the build compiles them, ES2022 CommonJS, and
// evaluated as one module), so the source's exports stay as they are.
//
// A text crosses to the kernel as UTF-16 units (a lone surrogate crosses as it is), a column as
// a double. A query is { calls, name, language, line, column }: `line` is the line the reference
// reads (a string, or null for no line); `calls` is the reference's kind being `calls`.

/** The reference's names the lib cuts out of name-matcher.ts (constants first, then the functions). */
export const REFERENCE_NAMES = [
  'JS_FAMILY', 'CALL_OPENER', 'JS_PEELED_CALLEE_TAIL', 'WHITESPACE', 'WORD_CHAR', 'RECEIVER_TAIL_CHAR', 'BARE_CALL_KEYWORDS',
  'isReceiverLessCall', 'isBarePhpCall', 'isGoBareName',
];

/** The reference module, from the TypeScript source of name-matcher.ts (its text, and the typescript module). */
export function referenceFromSource(tsText, typescript) {
  const sf = typescript.createSourceFile('name-matcher.ts', tsText, typescript.ScriptTarget.Latest, true);
  const pieces = new Map();
  for (const st of sf.statements) {
    if (typescript.isFunctionDeclaration(st) && st.name && REFERENCE_NAMES.includes(st.name.text)) {
      pieces.set(st.name.text, st.getText(sf));
    } else if (typescript.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (typescript.isIdentifier(d.name) && REFERENCE_NAMES.includes(d.name.text)) pieces.set(d.name.text, st.getText(sf));
      }
    }
  }
  const missing = REFERENCE_NAMES.filter((n) => !pieces.has(n));
  if (missing.length > 0) throw new Error(`name-matcher.ts has no ${missing.join(', ')}`);
  const source = [...new Set(pieces.values())].join('\n');
  const out = typescript.transpileModule(source, {
    compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS, strict: true },
  });
  const code = `${out.outputText}\nmodule.exports.__internals = { ${REFERENCE_NAMES.join(', ')} };\n`;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', code)(m.exports, undefined, m);
  return m.exports.__internals;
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
  optionalText(t) {
    if (t === null) {
      this.u8(0);
    } else {
      this.u8(1);
      this.text(t);
    }
  }
}

/** A frame of queries: a u32 count, then per query a u8 flags byte, the name, the optional line, the column. */
function frameQueries(rows) {
  let size = 4;
  for (const r of rows) size += 1 + sizeOfText(r.name) + 1 + (r.line === null ? 0 : sizeOfText(r.line)) + 8;
  const w = new Writer(size);
  w.u32(rows.length);
  for (const r of rows) {
    w.u8(r.flags);
    w.text(r.name);
    w.optionalText(r.line);
    w.f64(r.column);
  }
  return w.buf;
}

/**
 * The JS/TS family, written out by the lib and not read from the reference: a break of the
 * reference's set must reach the answers, not be carried into the port's flag. The test holds the
 * reference's JS_FAMILY to exactly this list.
 */
export const JS_FAMILY_LANGUAGES = ['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'mpx', 'svelte', 'astro'];
const JS_FAMILY_SET = new Set(JS_FAMILY_LANGUAGES);

/** The frame of `bareCall`: bit 0 is `calls`, bit 1 is the language's membership in the JS/TS family (JS_FAMILY_LANGUAGES). */
export function frameBareCall(R, queries) {
  return frameQueries(queries.map((q) => ({
    flags: (q.calls ? 1 : 0) | (JS_FAMILY_SET.has(q.language) ? 2 : 0),
    name: q.name, line: q.line, column: q.column,
  })));
}

/** The frame of `barePhpCall`: bit 0 is the language being `php`, bit 1 is `calls`. */
export function frameBarePhp(queries) {
  return frameQueries(queries.map((q) => ({
    flags: (q.language === 'php' ? 1 : 0) | (q.calls ? 2 : 0),
    name: q.name, line: q.line, column: q.column,
  })));
}

// ---------------------------------------------------------------- the two sides

/** The kernel's answers for `bareCall`, one boolean per query. */
export function kernelBareCall(kernel, queries, R) {
  return JSON.parse(kernel.debugResolveLookup('bareCall', frameBareCall(R, queries), ''));
}

/** The kernel's answers for `barePhpCall`, one boolean per query. */
export function kernelBarePhp(kernel, queries) {
  return JSON.parse(kernel.debugResolveLookup('barePhpCall', frameBarePhp(queries), ''));
}

/** The reference's isReceiverLessCall for each query. */
export function refBareCall(R, queries) {
  return queries.map((q) => {
    const ref = { referenceKind: q.calls ? 'calls' : 'references', referenceName: q.name, language: q.language, filePath: 'f', line: 1, column: q.column };
    const context = { getFileLines: () => (q.line === null ? undefined : [q.line]), readFile: () => null };
    return R.isReceiverLessCall(ref, context);
  });
}

/** The reference's isBarePhpCall for each query. */
export function refBarePhp(R, queries) {
  return queries.map((q) => {
    const ref = { referenceKind: q.calls ? 'calls' : 'references', referenceName: q.name, language: q.language, filePath: 'f', line: 1, column: q.column };
    const context = { getFileLines: () => (q.line === null ? undefined : [q.line]), readFile: () => null };
    return R.isBarePhpCall(ref, context);
  });
}

/** The kernel's milliseconds for `time:<step>` over a frame. */
export function kernelTime(kernel, step, frame) {
  return Number(kernel.debugResolveLookup(`time:${step}`, frame, ''));
}

/**
 * The first query the two sides disagree on, as a message, or null when they agree (both sides
 * as JSON). The message carries the query as JSON, so a failure names its input.
 */
export function firstDifference(queries, ref, port) {
  if (JSON.stringify(ref) === JSON.stringify(port)) return null;
  if (ref.length !== port.length) return `${ref.length} reference answers, ${port.length} port answers`;
  for (let i = 0; i < ref.length; i++) {
    if (ref[i] !== port[i]) return `query ${i} ${JSON.stringify(queries[i])}: reference ${ref[i]}, port ${port[i]}`;
  }
  return 'the answers differ';
}

/**
 * Every query of `queries` (an iterable) asked of both sides, in batches of `batch`. `kind` is
 * 'bare' (isReceiverLessCall / bareCall) or 'php' (isBarePhpCall / barePhpCall). Returns the count
 * compared and the first difference, or null.
 */
export function compareAll(R, kernel, queries, kind, batch = 20000) {
  let count = 0;
  let buf = [];
  const flush = () => {
    if (buf.length === 0) return null;
    const ref = kind === 'bare' ? refBareCall(R, buf) : refBarePhp(R, buf);
    const port = kind === 'bare' ? kernelBareCall(kernel, buf, R) : kernelBarePhp(kernel, buf);
    count += buf.length;
    const d = firstDifference(buf, ref, port);
    buf = [];
    return d;
  };
  for (const q of queries) {
    buf.push(q);
    if (buf.length === batch) {
      const d = flush();
      if (d !== null) return { count, difference: d };
    }
  }
  // The last batch first: an object literal reads `count` before `flush()` has run.
  const last = flush();
  return { count, difference: last };
}

// ---------------------------------------------------------------- the texts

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

/** The vocabulary of a line: the words and punctuation a call is written with, and the odd units. */
export const VOCAB = [
  'f', 'foo', 'Foo', 'x', 'as', 'satisfies', 'return', 'if', 'go', 'in', 'new', 'yield',
  '(', ')', '<', '[', ']', '{', '.', '?.', '...', '!', '$', '->', '::', '\\', '=>', ',', ';', '=',
  ' ', '  ', '\t', '\r', ' ', ' ', '﻿', 'é', '\ud800', '1', '_',
];

/** The names a reference may carry. */
export const NAMES = ['f', 'foo', 'Foo', 'as', 'x.f', '', '$f', 'f1', '_', 'é'];

/** The whole numbers from -2 to len + 2, then the columns that are not whole. */
export function COLUMNS(len) {
  const cols = [];
  for (let c = -2; c <= len + 2; c++) cols.push(c);
  cols.push(NaN, 0.5, 1.5, 2.5, 3.5, -0.5, Infinity, -Infinity, -0);
  return cols;
}

/** Every line of up to `maxTokens` tokens of `vocab` (the tokens joined as they are). */
export function enumerate(vocab, maxTokens) {
  const lines = [''];
  let level = [''];
  for (let n = 1; n <= maxTokens; n++) {
    const next = [];
    for (const l of level) for (const t of vocab) next.push(l + t);
    for (const l of next) lines.push(l);
    level = next;
  }
  return lines;
}

/** A random line of `n` tokens drawn from `VOCAB`. */
export function randomLine(rand, n) {
  let s = '';
  for (let i = 0; i < n; i++) s += VOCAB[Math.floor(rand() * VOCAB.length)];
  return s;
}

/** The small vocabulary of the 4-token lines: the tokens that matter to the rule. */
export const SMALL_VOCAB = ['f', '(', '.', ' ', ')', '...', 'return', 'as', 'x', '?.', ',', 'foo'];

/** The written lines of the bare-call rule: [line, name, column]. */
export const WRITTEN_BARE = [
  ['foo(x)', 'foo', 0], [' foo(x)', 'foo', 1], ['a.foo(x)', 'foo', 2], ['a?.foo(x)', 'foo', 3], ['a .foo(x)', 'foo', 3],
  ['return foo(x)', 'foo', 7], ['returnfoo(x)', 'foo', 6], ['go foo(x)', 'foo', 3], ['defer foo(x)', 'foo', 6], ['if foo(x) {', 'foo', 3],
  ['x := foo(x)', 'foo', 5], ['x = foo(x)', 'foo', 4], ['(foo)(x)', 'foo', 1], ['foo!(x)', 'foo', 0], ['(foo as F)(x)', 'foo', 1],
  ['(foo satisfies F)(x)', 'foo', 1], ['(foo asF)(x)', 'foo', 1], ['foo<T>(x)', 'foo', 0], ['foo?.(x)', 'foo', 0], ['foo ?. (x)', 'foo', 0],
  ['if (open) foo()', 'foo', 10], ['{...foo(x)}', 'foo', 4], ['a[0]foo(x)', 'foo', 4], ['$foo(x)', 'foo', 1], ['é foo(x)', 'foo', 2],
  ['a. foo(x)', 'foo', 3], ['foo', 'foo', 0], ['x.f(1)', 'x.f', 0], ['(x)', '', 0], [null, 'foo', 0],
  ['when foo(x)', 'foo', 5], ['foo (x)', 'foo', 0], ['f(x) f(y)', 'f', 5], ['  foo(x)', 'foo', 2],
];

/** The keywords of `BARE_CALL_KEYWORDS`, each written before the name. */
export const WRITTEN_KEYWORDS = ['return', 'await', 'yield', 'typeof', 'void', 'new', 'else', 'case', 'throw', 'in', 'of', 'instanceof', 'go', 'defer', 'if', 'switch', 'for', 'range', 'do'];

/** The written lines of the PHP rule: [line, name, column]. */
export const WRITTEN_PHP = [
  ['foo($x)', 'foo', 0], ['\\foo($x)', 'foo', 0], ['$this->foo($x)', 'foo', 0], ['$this->foo($x)', 'foo', 7], ['$obj ->foo(1)', 'foo', 6],
  ['Foo::foo(1)', 'foo', 5], ['Foo :: foo(1)', 'foo', 7], ["'size' => filesize($zip)", 'filesize', 10], ['$x ? a : foo()', 'foo', 9],
  ['$obj?->foo(1)', 'foo', 7], ['foo (1)', 'foo', 0], ['foo<1>', 'foo', 0], ['foo', 'foo', 0], ['f-x(1)', 'f-x', 0], ['$f(1)', '$f', 0],
  ['foo(1)', '', 0], ['foo(1)', 'foo', -1], ['foo(1)', 'foo', 0.5], ['foo(1)', 'foo', NaN], ['\\foo(1)', 'foo', 1],
  ['$this->foo($x)', 'foo', 6], ['a\\foo(1)', 'foo', 2], ['Foo::\\foo(1)', 'foo', 6], [null, 'foo', 0], ['  foo(1)', 'foo', 2],
  // A `-` two units before the name, with one unit between: `-!` and `-+` are not `->` or `::`.
  ['$x = -!foo();', 'foo', 7], ['return $a -+ bar($b);', 'bar', 13],
];

/** The written cases, each as bare-call or PHP queries: every case as a call and as a non-call, in the languages given. */
export function writtenQueries(cases, languages) {
  const out = [];
  for (const [line, name, column] of cases) {
    for (const language of languages) {
      for (const calls of [true, false]) out.push({ calls, name, language, line, column });
    }
  }
  return out;
}

/** The lines of (c): every line of up to 3 tokens of `VOCAB` and up to 4 of `SMALL_VOCAB`. */
export function gridLines() {
  return [...enumerate(VOCAB, 3), ...enumerate(SMALL_VOCAB, 4)];
}

/** Every line of the grid at every column of `COLUMNS(len)`, for each name, as a call, in each language. */
export function* gridQueries(lines, languages) {
  for (const line of lines) {
    const cols = COLUMNS(line.length);
    for (const name of ['f', 'foo', '', 'as']) {
      for (const column of cols) {
        for (const language of languages) yield { calls: true, name, language, line, column };
      }
    }
  }
}

/** The 20,000 random lines of (d): 1 to 12 tokens, a name, a column, a language, with a seed of 12. */
export function randomQueries(seed = 12, count = 20000) {
  const rand = rng(seed);
  const languages = ['typescript', 'go', 'php', 'python'];
  const out = [];
  for (let i = 0; i < count; i++) {
    const n = 1 + Math.floor(rand() * 12);
    const line = randomLine(rand, n);
    const name = NAMES[Math.floor(rand() * NAMES.length)];
    const cols = COLUMNS(line.length);
    const column = cols[Math.floor(rand() * cols.length)];
    const language = languages[Math.floor(rand() * languages.length)];
    out.push({ calls: rand() < 0.8, name, language, line, column });
  }
  return out;
}

/** A line of 200 units for the time check: a name, parentheses and a run of spaces. */
export function timedLine() {
  return (' '.repeat(90) + 'foo(x)' + ' '.repeat(87)).slice(0, 200);
}

/** Queries over `line` at whole columns 0 to 199 with a seed, for the time check. */
export function timedQueries(line, count, seed = 5, languages = ['typescript']) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      calls: true, name: 'foo', language: languages[i % languages.length], line,
      column: Math.floor(rand() * 200),
    });
  }
  return out;
}

// ---------------------------------------------------------------- isGoBareName

/**
 * The frame of `goBareName`: a u8 flags byte (bit 0 is the language being `go`, bit 1 is `calls`),
 * the name, the optional call line, the optional line, the column.
 */
export function frameGoBare(queries) {
  let size = 4;
  for (const q of queries) {
    size += 1 + sizeOfText(q.name) + 1 + (q.callLine === null ? 0 : sizeOfText(q.callLine)) + 1 + (q.line === null ? 0 : sizeOfText(q.line)) + 8;
  }
  const w = new Writer(size);
  w.u32(queries.length);
  for (const q of queries) {
    w.u8((q.language === 'go' ? 1 : 0) | (q.calls ? 2 : 0));
    w.text(q.name);
    w.optionalText(q.callLine);
    w.optionalText(q.line);
    w.f64(q.column);
  }
  return w.buf;
}

/** The kernel's answers for `goBareName`, one boolean per query. */
export function kernelGoBare(kernel, queries) {
  return JSON.parse(kernel.debugResolveLookup('goBareName', frameGoBare(queries), ''));
}

/**
 * The reference's isGoBareName for each query. When the query's two lines are the same (or both
 * null) the context hands out the one line; when they differ the query was made by fromText, and
 * the context is its text alone, so the reference splits it as it does a real file.
 */
export function refGoBare(R, queries) {
  return queries.map((q) => {
    const ref = { referenceKind: q.calls ? 'calls' : 'references', referenceName: q.name, language: q.language, filePath: 'f', line: 1, column: q.column };
    const context = q.callLine === q.line
      ? { getFileLines: () => (q.line === null ? undefined : [q.line]), readFile: () => null }
      : { readFile: () => q.text };
    return R.isGoBareName(ref, context);
  });
}

/**
 * A text's two lines as the reference reads them: `callLine` (split on `\n`, so a `\r` stays at
 * its end) and `line` (split on `\r?\n`).
 */
export function fromText(text) {
  return { text, callLine: text.split('\n')[0], line: text.split(/\r?\n/)[0] };
}

/** Every query of `queries` asked of both sides for isGoBareName, in batches of `batch`. Returns the count and the first difference, or null. */
export function compareGoBare(R, kernel, queries, batch = 20000) {
  let count = 0;
  let buf = [];
  const flush = () => {
    if (buf.length === 0) return null;
    const ref = refGoBare(R, buf);
    const port = kernelGoBare(kernel, buf);
    count += buf.length;
    const d = firstDifference(buf, ref, port);
    buf = [];
    return d;
  };
  for (const q of queries) {
    buf.push(q);
    if (buf.length === batch) {
      const d = flush();
      if (d !== null) return { count, difference: d };
    }
  }
  // The last batch first: an object literal reads `count` before `flush()` has run.
  const last = flush();
  return { count, difference: last };
}

/** The tokens a Go line is built from: the bare-call vocabulary and the tokens Go's types and literals add. */
export const GO_VOCAB = [...VOCAB, 'Node', '"', '`', '*', '&'];

/** Every line of the grid at every column of COLUMNS(len), for the names Node, f and foo, as a call and as a non-call, in go. */
export function* goGridQueries(lines) {
  for (const line of lines) {
    const cols = COLUMNS(line.length);
    for (const name of ['Node', 'f', 'foo']) {
      for (const column of cols) {
        for (const calls of [true, false]) yield { language: 'go', calls, name, callLine: line, line, column };
      }
    }
  }
}

/**
 * 20,000 random lines of 1 to 12 tokens of GO_VOCAB (seed 13), a name from Node, f, foo, as and _,
 * a column of COLUMNS(len), a call or not, the language go three times in four and typescript otherwise.
 */
export function goRandomQueries(seed = 13, count = 20000) {
  const rand = rng(seed);
  const names = ['Node', 'f', 'foo', 'as', '_'];
  const out = [];
  for (let i = 0; i < count; i++) {
    const n = 1 + Math.floor(rand() * 12);
    let line = '';
    for (let k = 0; k < n; k++) line += GO_VOCAB[Math.floor(rand() * GO_VOCAB.length)];
    const name = names[Math.floor(rand() * names.length)];
    const cols = COLUMNS(line.length);
    const column = cols[Math.floor(rand() * cols.length)];
    const language = rand() < 0.75 ? 'go' : 'typescript';
    const calls = rand() < 0.5;
    out.push({ language, calls, name, callLine: line, line, column });
  }
  return out;
}

/** `count` non-call queries for the name Node on `line` (which does not hold Node: the last branch reads it whole), at whole columns 0 to 199. */
export function goTimedQueries(line, count, seed = 5) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({ language: 'go', calls: false, name: 'Node', callLine: line, line, column: Math.floor(rand() * 200) });
  }
  return out;
}

// ---------------------------------------------------------------- growth (the proof's growth mode and the test's growth checks)

/** The queries of a growth row: 20,000, one query each time (the cost is the line's). */
export const GROWTH_QUERIES = 20000;

/** The largest frame the growth row sends (bytes): a line of 200,000 units is 400 KB a query, so the queries go in batches. */
const GROWTH_FRAME_BYTES = 256 * 1024 * 1024;

/** The language each step's queries carry: JS family for bareCall, PHP for barePhpCall, Go for goBareName. */
export const STEP_LANGUAGE = { bareCall: 'typescript', barePhpCall: 'php', goBareName: 'go' };

/**
 * The growth shapes, each a function of the size in units. (i) the name at its column with an
 * opener after it, at the end of a line of x units; (ii) the same in the middle; (iii) a non-call
 * whose name is not at the column, on `a.b ` repeated; (iv) a non-call on one unclosed double quote
 * followed by `a ` repeated.
 */
export const GROWTH_SHAPES = [
  // A size is a count of repeats of `x ` (two UTF-16 units each): the word before the name is one letter.
  { id: 'i', what: 'the name at the column with an opener after it, at the end of a line of `x ` repeats', make: (n) => ({ line: `${'x '.repeat(n)}foo(`, name: 'foo', column: 2 * n, calls: true }) },
  {
    id: 'ii', what: 'the same in the middle of the line',
    make: (n) => {
      const h = Math.floor(n / 2);
      return { line: `${'x '.repeat(h)}foo(${'x '.repeat(n - h)}`, name: 'foo', column: 2 * h, calls: true };
    },
  },
  { id: 'iii', what: 'a non-call, the name not at the column, the line a.b repeated', make: (n) => ({ line: 'a.b '.repeat(Math.ceil(n / 4)).slice(0, n), name: 'Node', column: 0, calls: false }) },
  { id: 'iv', what: 'a non-call on one unclosed double quote followed by a repeated', make: (n) => ({ line: `"${'a '.repeat(Math.ceil(n / 2))}`.slice(0, n), name: 'Node', column: 0, calls: false }) },
  // The word before the name is the whole line: a line of x with no space.
  { id: 'v', what: 'the word before the name is the whole line: the name at the end of a line of x units', make: (n) => ({ line: `${'x'.repeat(n)}foo(`, name: 'foo', column: n, calls: true }), sizes: [200, 2000, 20000], steps: ['bareCall', 'goBareName'] },
  // Blanks before the name: a line of spaces, the name at its end.
  { id: 'vi', what: 'blanks before the name: the name at the end of a line of spaces', make: (n) => ({ line: `${' '.repeat(n)}foo(`, name: 'foo', column: n, calls: true }), sizes: [200, 2000, 20000] },
];

/** The reference function of a step, called with a reference and a context. */
export function refFunctionOf(R, step) {
  if (step === 'bareCall') return (r, c) => R.isReceiverLessCall(r, c);
  if (step === 'barePhpCall') return (r, c) => R.isBarePhpCall(r, c);
  return (r, c) => R.isGoBareName(r, c);
}

/** One query of a growth row as the frame holds it (a go query carries its call line). */
export function growthQuery(step, q) {
  const base = { language: STEP_LANGUAGE[step], calls: q.calls, name: q.name, line: q.line, column: q.column };
  return step === 'goBareName' ? { ...base, callLine: q.line } : base;
}

/** The divisor of `count` that keeps each batch's frame under the limit for a line of `units` units. */
export function batchesFor(units, count = GROWTH_QUERIES) {
  const perQuery = 2 * units + 64;
  for (let d = 1; d < count; d++) {
    if (count % d === 0 && (count / d) * perQuery <= GROWTH_FRAME_BYTES) return d;
  }
  return count;
}

/**
 * The port's milliseconds for `count` copies of the query `q` (`{ name, line, column, calls }`) on
 * its line, and the answers of one batch. A batch is one frame (least of three `time:<step>`); the
 * batches are the same queries, so their times add up to `count`. The frame's building is not timed.
 */
export function portGrowth(R, kernel, step, q, count = GROWTH_QUERIES) {
  const d = batchesFor(q.line.length, count);
  const k = count / d;
  const qs = Array.from({ length: k }, () => growthQuery(step, q));
  const frame = step === 'bareCall' ? frameBareCall(R, qs) : step === 'barePhpCall' ? frameBarePhp(qs) : frameGoBare(qs);
  let best = Infinity;
  for (let r = 0; r < 3; r++) best = Math.min(best, kernelTime(kernel, step, frame));
  const answers = JSON.parse(kernel.debugResolveLookup(step, frame, ''));
  return { ms: best * d, batches: d, answers };
}

/**
 * The reference's milliseconds for `count` calls on the query `q`, least of three, and its answer
 * (`true`, `false`, or 'mixed' if the calls disagree). The reference reads the line through its
 * context (`getFileLines`), as it reads a line of a file it has read.
 */
export function refGrowth(R, step, q, count = GROWTH_QUERIES) {
  const refObj = {
    referenceKind: q.calls ? 'calls' : 'references', referenceName: q.name, language: STEP_LANGUAGE[step], filePath: 'f', line: 1, column: q.column,
  };
  const lines = [q.line];
  const ctx = { getFileLines: () => lines, readFile: () => null };
  const fn = refFunctionOf(R, step);
  let best = Infinity;
  let answer = null;
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    let n = 0;
    for (let i = 0; i < count; i++) if (fn(refObj, ctx)) n++;
    best = Math.min(best, performance.now() - t0);
    answer = n === 0 ? false : n === count ? true : 'mixed';
  }
  return { ms: best, answer };
}

// ---------------------------------------------------------------- the JS/TS family, odd columns, lines read without getFileLines

/** The four shapes whose answer depends on the JS/TS family: a `!` after the name, a `)` around it, a `)` before it, a spread. */
export const FAMILY_SHAPES = [
  ['fn!()', 'fn', 0],
  ['(fn)()', 'fn', 1],
  ['if (open) setOpen()', 'setOpen', 10],
  ["{...register('email')}", 'register', 4],
];

/** The languages the family shapes are written in: the seven of the JS/TS family, then go and python. */
export const FAMILY_LANGUAGES = [...JS_FAMILY_LANGUAGES, 'go', 'python'];

/** The columns a line is asked at besides its own whole ones: not whole, out of range, infinite, its length and one past it. */
export function oddColumns(len) {
  return [NaN, 0.5, 1.5, -1, -0.5, Infinity, len, len + 1];
}

/** The [line, name, column] cases with the odd columns of each string line added (a null line has none). */
export function withOddColumns(cases) {
  const out = [...cases];
  for (const [line, name] of cases) {
    if (typeof line !== 'string') continue;
    for (const column of oddColumns(line.length)) out.push([line, name, column]);
  }
  return out;
}

/**
 * A text read through a context that gives `readFile` only (no getFileLines): the reference's
 * answer for query `q` (`q.n` is its line, 1-based) on `text`.
 */
export function refTextAnswer(R, step, text, q) {
  const ref = {
    referenceKind: q.calls ? 'calls' : 'references', referenceName: q.name, language: q.language, filePath: 'f', line: q.n, column: q.column,
  };
  const context = { readFile: () => text };
  return refFunctionOf(R, step)(ref, context);
}

const lineOrNull = (x) => (x === undefined ? null : x);

/**
 * The port's answers for the same queries on their texts. The lines come from the lib's own split,
 * as the specification says and never from the reference: isReceiverLessCall and isBarePhpCall
 * read a line split on `\n` (a CRLF line keeps its `\r`); isGoBareName reads its call line split on
 * `\n` and its line split on `/\r?\n/`. Returns the count and the first difference, or null.
 */
export function compareText(R, kernel, step, cases) {
  const ref = cases.map((q) => refTextAnswer(R, step, q.text, q));
  const qs = cases.map((q) => {
    const base = { calls: q.calls, name: q.name, language: q.language, column: q.column };
    if (step === 'goBareName') {
      return { ...base, callLine: lineOrNull(q.text.split('\n')[q.n - 1]), line: lineOrNull(q.text.split(/\r?\n/)[q.n - 1]) };
    }
    return { ...base, line: lineOrNull(q.text.split('\n')[q.n - 1]) };
  });
  const port = step === 'bareCall' ? kernelBareCall(kernel, qs, R)
    : step === 'barePhpCall' ? kernelBarePhp(kernel, qs)
      : kernelGoBare(kernel, qs);
  return { count: cases.length, difference: firstDifference(cases, ref, port) };
}

/**
 * The texts of the lines-without-getFileLines check, per step. Each text has three lines or more;
 * its queries are [line (1-based), name, column, calls]. Each is run as LF and as CRLF, in the
 * languages of the step, at its column and at the odd columns of its line.
 */
export const TEXT_STEPS = {
  bareCall: {
    languages: ['typescript', 'jsx'],
    texts: [
      { lines: ['const a = 1;', 'foo(x);', 'if (open) foo()'], queries: [[2, 'foo', 0, true], [3, 'foo', 10, true], [3, 'foo', 0, false]] },
      { lines: ['x', '  return foo(y)', 'z'], queries: [[2, 'foo', 9, true], [3, 'z', 0, false]] },
      { lines: ['a', 'a.foo(1)', 'foo(2)'], queries: [[2, 'foo', 2, true], [3, 'foo', 0, true]] },
    ],
  },
  barePhpCall: {
    languages: ['php'],
    texts: [
      { lines: ['<?php', 'foo(1);', 'bar(2);'], queries: [[2, 'foo', 0, true], [3, 'bar', 0, true]] },
      { lines: ['<?php', '$a = 1;', '$b = foo(1);', 'bar(2);'], queries: [[3, 'foo', 5, true], [4, 'bar', 0, true]] },
    ],
  },
  goBareName: {
    languages: ['go'],
    texts: [
      { lines: ['package main', 'var n Node', 'x := Node{}'], queries: [[2, 'Node', 6, false], [3, 'Node', 5, false], [3, 'Node', 5, true]] },
      { lines: ['package main', 'r.Handle("", Index, "x")', 'r.Handle(``, Index, `x`)'], queries: [[2, 'Index', 13, false], [3, 'Index', 13, false]] },
    ],
  },
};

/** Every text case of a step: each text as LF and CRLF, each query in each language, at its column and the odd columns of its line. */
export function textCases(step) {
  const spec = TEXT_STEPS[step];
  const out = [];
  for (const t of spec.texts) {
    for (const eol of ['\n', '\r\n']) {
      const text = t.lines.join(eol);
      for (const [n, name, column, calls] of t.queries) {
        const len = (text.split('\n')[n - 1] ?? '').length;
        for (const language of spec.languages) {
          for (const c of [column, ...oddColumns(len)]) out.push({ text, n, name, column: c, calls, language });
        }
      }
    }
  }
  return out;
}
