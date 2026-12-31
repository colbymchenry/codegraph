// The head-reading branches of declaredSupertypes (src/resolution/name-matcher.ts) held to their
// port in the native kernel (codegraph-kernel/src/resolve/head_supertypes.rs), question for
// question: the names a class's own head gives for the eleven head languages (Pascal, Ruby, PHP,
// the TypeScript family, Python, Java, C# and Kotlin). Dart, Swift, Objective-C and Scala are
// answered by name in the port and are not asked of the reference.
//
// Shared by __tests__/kernel-resolve-head-supertypes.test.ts.
//
// The reference's functions are cut out of name-matcher.ts by name, with the TypeScript compiler's
// own syntax tree (their text is copied, not retyped), transpiled as the build compiles them
// (ES2022, CommonJS) and evaluated as one module. The module's inner `names` is taken the same way,
// as the initializer of the `names` constant inside readDeclaredSupertypes, so a change in it
// reaches the lib (nothing of it is written out here). classHeadSupertypes is cut out the same way,
// with the rest of the reference. The four by-name functions (dartSupertypesOf, swiftDeclOf,
// objcSupertypesOf, scalaSupertypesOf) are stubs that throw: the lib never asks the reference
// about the languages they serve.
//
// A batch crosses to the kernel as one debug frame (see frameSupers). Its reference side gets either
// getFileLines (each file crosses as its lines, split here as the resolver's getFileLines splits) or
// only readFile (each file crosses as its whole text, which the port splits itself with the splitter
// its lines_of uses). Each question names its file by index, so a question does not repeat its
// file's lines (20,000 questions on one file would be gigabytes of frame).
//
// Texts cross as UTF-16 units (a frame's text is its unit count and its units), so a lone surrogate
// crosses as it is: the port has no UTF-8 between the frame and its readers.

/** The reference functions the lib cuts out of name-matcher.ts, by name. */
export const REFERENCE_FUNCTIONS = ['readDeclaredSupertypes', 'declaredSupertypes', 'pythonBaseList', 'tsClassHead', 'classHeadSupertypes'];
/** The module-level constant those functions read. */
export const REFERENCE_CONSTANTS = ['DECLARED_SUPERS'];
/** Stubs for the by-name languages: the reference is never asked for them, and a call to one throws. */
export const STUBS = ['dartSupertypesOf', 'swiftDeclOf', 'objcSupertypesOf', 'scalaSupertypesOf'];

/** The languages answered by asking the project by name: the reference is not asked. */
export const BY_NAME = new Set(['dart', 'swift', 'objc', 'scala']);
/** The languages of the first block, whose head the names, Pascal, Ruby, PHP and TypeScript-family rules read (Python and the Java family are in the second block). */
export const HEAD_LANGUAGES = ['pascal', 'ruby', 'php', 'typescript', 'tsx', 'javascript', 'jsx'];

/**
 * The initializer of the inner `const names = …` of a function, taken from the source's syntax
 * tree (so a change inside the reference's `names` reaches the lib). Undefined when none.
 */
function innerNamesInitializer(fn, file, ts) {
  let found;
  const visit = (node) => {
    if (found !== undefined) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'names' && node.initializer) {
      found = node.initializer.getText(file);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/**
 * The functions and the constant, each as the source text of its declaration, read from the
 * TypeScript source by its syntax tree, and the initializer of readDeclaredSupertypes' inner
 * `names` (key 'names'). Throws when one is missing.
 */
export function cutReference(source, ts) {
  const file = ts.createSourceFile('name-matcher.ts', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const parts = new Map();
  for (const st of file.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && REFERENCE_FUNCTIONS.includes(st.name.text)) {
      parts.set(st.name.text, st.getText(file));
      if (st.name.text === 'readDeclaredSupertypes') {
        const init = innerNamesInitializer(st, file, ts);
        if (init === undefined) throw new Error('readDeclaredSupertypes has no inner names expression');
        parts.set('names', init);
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && REFERENCE_CONSTANTS.includes(d.name.text)) parts.set(d.name.text, st.getText(file));
      }
    }
  }
  // classHeadSupertypes' first statements, up to the `clause` one (steps 1 and 2: the head text), as a
  // function of their own: a change in them reaches the test through this text.
  const classHead = file.statements.find((st) => ts.isFunctionDeclaration(st) && st.name && st.name.text === 'classHeadSupertypes');
  if (classHead) {
    const stmts = classHead.body.statements;
    const k = stmts.findIndex((st) => ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'clause'));
    if (k < 0) throw new Error('classHeadSupertypes has no clause statement');
    parts.set('classHead', `function refClassHead(cls, context) {\n${stmts.slice(0, k).map((st) => st.getText(file)).join('\n')}\nreturn head;\n}`);
  }
  for (const n of [...REFERENCE_FUNCTIONS, ...REFERENCE_CONSTANTS, 'names', 'classHead']) {
    if (!parts.has(n)) throw new Error(`${n} is not a declaration of name-matcher.ts`);
  }
  return parts;
}

/** The reference's module: the cut functions, transpiled, with the stubs; evaluated once per source. */
export function referenceFromSource(source, ts, requireFn) {
  const parts = cutReference(source, ts);
  const inner = `const names = ${parts.get('names')};`;
  const body = [...REFERENCE_FUNCTIONS, ...REFERENCE_CONSTANTS, 'classHead'].map((k) => parts.get(k)).join('\n\n');
  const out = ts.transpileModule(`${body}\n${inner}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true } });
  const stubs = STUBS.map((s) => `function ${s}() { throw new Error('${s} is not in the lib: the reference is not asked for it'); }`).join('\n');
  const code = `${out.outputText}\n${stubs}\nmodule.exports = { readDeclaredSupertypes, declaredSupertypes, pythonBaseList, tsClassHead, classHeadSupertypes, refClassHead, DECLARED_SUPERS, names };\n`;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', code)(m.exports, requireFn, m);
  return m.exports;
}

// ---------------------------------------------------------------- the reference, per question

const LINES = new Map();

/** A file's lines as the reference's getFileLines gives them (split on /\r?\n/), kept per text as a resolver keeps them. */
function linesOf(text) {
  let l = LINES.get(text);
  if (!l) {
    l = text.split(/\r?\n/);
    LINES.set(text, l);
  }
  return l;
}

export function clearLinesCache() {
  LINES.clear();
}

/**
 * The reference's declaredSupertypes for one question, on a NEW plain context (the reference's
 * memo is per context). A question: { language, name, startLine, endLine, text (the file's text,
 * or null for a file the context does not have), hasGetFileLines }. A by-name language answers
 * 'byName' without the reference being asked.
 */
export function refSupers(R, q) {
  if (BY_NAME.has(q.language)) return 'byName';
  const cls = { id: 'q', kind: 'class', name: q.name, qualifiedName: q.name, filePath: 'f', language: q.language, startLine: q.startLine, endLine: q.endLine };
  let context;
  if (q.text === null) {
    context = q.hasGetFileLines ? { getFileLines: () => undefined, readFile: () => undefined } : { readFile: () => undefined };
  } else if (q.hasGetFileLines) {
    context = { getFileLines: () => linesOf(q.text), readFile: () => q.text };
  } else {
    context = { readFile: () => q.text };
  }
  return R.declaredSupertypes(cls, context);
}

/** The reference's `tsClassHead(lines, cls)` for a file's lines and a class's start line and name, as its text. */
export function refTsClassHead(R, lines, name, startLine) {
  return R.tsClassHead(lines, { name, startLine });
}

/** The reference's inner names on one text (undefined for no text): the function `REF_NAMES`. */
export function refNames(R, text) {
  return R.names(text);
}

// ---------------------------------------------------------------- frames

function sizeOfText(s) {
  return 4 + 2 * s.length;
}

class Writer {
  constructor(size) {
    this.buf = Buffer.allocUnsafe(size);
    this.k = 0;
  }
  u8(x) {
    this.buf.writeUInt8(x, this.k);
    this.k += 1;
  }
  u32(x) {
    this.buf.writeUInt32LE(x, this.k);
    this.k += 4;
  }
  text(s) {
    this.u32(s.length);
    for (let i = 0; i < s.length; i++, this.k += 2) this.buf.writeUInt16LE(s.charCodeAt(i), this.k);
  }
}

const NO_FILE = 0xffffffff;

/**
 * The headSupertypes frame of a batch. A batch's reference side either gets getFileLines (the
 * flag is 1) or only readFile (0). Each file of the batch then crosses once: with the flag, as its
 * lines (the text split on /\r?\n/, the lines getFileLines gives); without it, as its whole text,
 * which the port splits itself. The frame: u8 the flag, u32 the file count and the files, u32 the
 * question count and per question its language text, name text, u32 start line, u32 end line and
 * u32 file index (NO_FILE: the context has no file, so the port has no lines for it).
 */
export function frameSupers(questions, hasGetFileLines) {
  const index = new Map();
  const files = [];
  const qs = questions.map((q) => {
    if (q.text === null) return { ...q, file: NO_FILE };
    let i = index.get(q.text);
    if (i === undefined) {
      i = files.length;
      index.set(q.text, i);
      files.push(q.text);
    }
    return { ...q, file: i };
  });
  // With the flag a file is its lines; without it, its text.
  const content = hasGetFileLines ? files.map((t) => t.split(/\r?\n/)) : files;
  let size = 1 + 4;
  for (const c of content) size += hasGetFileLines ? 4 + c.reduce((s, l) => s + sizeOfText(l), 0) : sizeOfText(c);
  size += 4;
  for (const q of qs) size += sizeOfText(q.language) + sizeOfText(q.name) + 12;
  const w = new Writer(size);
  w.u8(hasGetFileLines ? 1 : 0);
  w.u32(content.length);
  for (const c of content) {
    if (hasGetFileLines) {
      w.u32(c.length);
      for (const l of c) w.text(l);
    } else {
      w.text(c);
    }
  }
  w.u32(qs.length);
  for (const q of qs) {
    w.text(q.language);
    w.text(q.name);
    w.u32(q.startLine);
    w.u32(q.endLine);
    w.u32(q.file);
  }
  return w.buf;
}

/** The names frame: per text u8 1 (a text) or 0 (no text), then the text (empty for none). */
export function frameNames(texts) {
  let size = 0;
  for (const t of texts) size += 1 + sizeOfText(t ?? '');
  const w = new Writer(size);
  for (const t of texts) {
    w.u8(t === null ? 0 : 1);
    w.text(t ?? '');
  }
  return w.buf;
}

/** The tsClassHead frame: per question u32 line count, the lines, the name text and u32 start line. */
export function frameTsHead(items) {
  let size = 0;
  for (const it of items) {
    size += 4;
    for (const l of it.lines) size += sizeOfText(l);
    size += sizeOfText(it.name) + 4;
  }
  const w = new Writer(size);
  for (const it of items) {
    w.u32(it.lines.length);
    for (const l of it.lines) w.text(l);
    w.text(it.name);
    w.u32(it.startLine);
  }
  return w.buf;
}

// ---------------------------------------------------------------- the kernel, per question

/** The kernel's answers to a batch (every question sharing one getFileLines form): the parsed JSON, one entry a question. */
export function kernelSupers(kernel, questions, hasGetFileLines) {
  return JSON.parse(kernel.debugResolveLookup('headSupertypes', frameSupers(questions, hasGetFileLines), ''));
}

/** The kernel's milliseconds for a batch's questions (the frame already read). */
export function kernelTimeSupers(kernel, questions, hasGetFileLines) {
  return Number(kernel.debugResolveLookup('time:headSupertypes', frameSupers(questions, hasGetFileLines), ''));
}

/** The kernel's names of each text (null: no text), as the reference's inner names gives them. */
export function kernelNames(kernel, texts) {
  return JSON.parse(kernel.debugResolveLookup('headNames', frameNames(texts), ''));
}

/** The kernel's tsClassHead for each item, as the list of its unit numbers. */
export function kernelTsHead(kernel, items) {
  return JSON.parse(kernel.debugResolveLookup('tsClassHead', frameTsHead(items), ''));
}

/** The reference's head as the list of its unit numbers. */
export function unitList(s) {
  return Array.from(s, (c) => c.charCodeAt(0));
}

// ---------------------------------------------------------------- generated texts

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

const pick = (rand, xs) => xs[Math.floor(rand() * xs.length)];
const int = (rand, n) => Math.floor(rand() * n);

/** Tokens every head is built of: the separators the reference reads, both comment openers and closers, a lone `\r`, U+2028. */
// The lone `\r`, U+2028, a lone surrogate and NUL are odd units a head can hold.
const COMMON = ['=', '<', '>', '(', ')', '{', '}', ',', ':', ';', ' ', ' ', ' ', '  ', '\t', '\n', '\r\n', '\r', ' ', '\ud800', '\u0000', '/*', '*/', '//', '.', '\\', '::', '$'];
/** Names: `object` and `metaclass` among them, with `$`, `.`, `::` and `\` between them. */
const NAMES = ['Foo', 'Bar', 'Base', 'Composite', 'x', 'A', 'B', 'B$', 'C$x', 'object', 'metaclass', 'Object', 'a.b', 'A::B', 'App\\Models\\User', 'ns.Base', 'Unit1.TBase', 'Struct.new(:a)', '_a', '9', 'K'];

const KEYWORDS = {
  pascal: ['class', 'CLASS', 'Class', 'sealed', 'SEALED', 'abstract', 'Abstract', 'helper', 'of', 'classy', 'xclass', 'sealedx', 'TFoo', 'TBase', 'IFoo', 'TObject'],
  ruby: ['class', 'CLASS', 'Class', '<', '<<', 'self', 'subclass', 'classy', 'Foo', 'Bar', '::Base', 'extends', 'end'],
  php: ['extends', 'EXTENDS', 'Extends', 'implements', 'myextends', 'extendsx', 'extends(', 'class', 'interface', 'Foo', 'Bar', 'App\\Base', 'use'],
  ts: ['class', 'CLASS', 'interface', 'extends', 'EXTENDS', 'implements', 'const', 'export', 'classy', 'interfaces', 'where', '=>', 'f(', 'f()', 'T', 'M', 'where', 'abstract'],
};

const TEMPLATES = {
  pascal: [
    (n, b) => `${n} = class(${b})`,
    (n, b) => `${n} = CLASS SEALED (${b})`,
    (n, b) => `${n} = class abstract(${b}) `,
    (n, b) => `${n} = class helper(${b}) for ${n}`,
    (n, b) => `${n} = class of ${b}`,
    (n, b) => `x = y; ${n} = class (${b}`,
  ],
  ruby: [
    (n, b) => `class ${n} < ${b}`,
    (n, b) => `class ${n}<${b}`,
    (n, b) => `class << self; end; class ${n} < ${b}`,
    (n, b) => `class ${n}`,
    (n, b) => `subclass ${n} < ${b}`,
  ],
  php: [
    (n, b) => `class ${n} extends ${b}`,
    (n, b) => `class ${n} extends \\App\\${b} implements X`,
    (n, b) => `interface ${n} extends ${b}, C`,
    (n, b) => `class ${n} implements ${b}`,
    (n, b) => `extends( A) extends  ${b}`,
  ],
  ts: [
    (n, b) => `export class ${n}<M extends object = object> extends ${b}<M> {`,
    (n, b) => `class ${n}<T = () => void> extends ${b} {`,
    (n, b) => `@Component({selector: 'x'}) class ${n} extends ${b} {`,
    (n, b) => `class ${n} {`,
    (n, b) => `interface ${n} extends ${b}, K {`,
    (n, b) => `const x = class extends ${b} {`,
    (n, b) => `class A {} class ${n} extends ${b} {`,
    (n, b) => `class ${n} extends f(() => 1) {`,
  ],
};

function languageKey(language) {
  return language === 'pascal' || language === 'ruby' || language === 'php' ? language : 'ts';
}

// The templates that hold a name (indexes into TEMPLATES). The tighter population repeats them
// three times over and keeps each non-holding template once, so its heads hold a name more often.
const HOLDS = { pascal: [0, 1, 2], ruby: [0, 1, 2], php: [0, 1, 2, 4], ts: [0, 1, 2, 4, 5, 6, 7] };
const TIGHT_TEMPLATES = Object.fromEntries(
  Object.entries(HOLDS).map(([key, holds]) => {
    const t = TEMPLATES[key];
    return [key, [...holds.flatMap((i) => [t[i], t[i], t[i]]), ...t.filter((_, i) => !holds.includes(i))]];
  }),
);

/**
 * A generated head for `language`, as a file's text: a template with its names and some tokens of
 * the language's keywords put in or taken away, or a run of tokens, with blanks, line breaks,
 * comment openers and closers, a lone `\r`, U+2028, a lone surrogate and NUL among them. Two
 * populations: the looser one (`tight` false: templates in six heads of ten, up to two tokens put
 * in, some heads over two lines) and the tighter one (`tight` true: templates in nine heads of ten,
 * the templates that hold a name repeated three times over, one token put in a quarter of the
 * time, one line each).
 * The templates include heads the reference reads no name from, in both.
 */
export function headText(rand, language, tight = true) {
  const kw = KEYWORDS[languageKey(language)];
  const vocab = [...COMMON, ...kw, ...NAMES];
  if (rand() < (tight ? 0.9 : 0.6)) {
    const tpl = pick(rand, tight ? TIGHT_TEMPLATES[languageKey(language)] : TEMPLATES[languageKey(language)]);
    const n = rand() < 0.5 ? 'Foo' : pick(rand, NAMES);
    const b = rand() < 0.7 ? pick(rand, NAMES) : `${pick(rand, NAMES)}, ${pick(rand, NAMES)}`;
    let s = tpl(n, b);
    const extra = tight ? (rand() < 0.25 ? 1 : 0) : int(rand, 3);
    for (let i = 0; i < extra; i++) {
      const at = int(rand, s.length + 1);
      s = s.slice(0, at) + pick(rand, rand() < 0.5 ? COMMON : vocab) + s.slice(at);
    }
    // The looser population has some heads over two lines; the tighter one keeps each head on one line.
    if (!tight && rand() < 0.2) s = s.replace(' ', '\n');
    return s;
  }
  const n = 1 + int(rand, 12);
  let s = '';
  for (let i = 0; i < n; i++) {
    s += pick(rand, vocab);
    if (rand() < 0.45) s += ' ';
  }
  return s;
}

/** The identifiers of a text, for a question's name (one from the text, or a name the text does not hold). */
export function nameFromText(rand, text) {
  const ids = text.match(/[A-Za-z_$][\w$]*/g) ?? [];
  const r = rand();
  if (r < 0.1) return '';
  if (ids.length === 0 || r < 0.2) return pick(rand, NAMES);
  return pick(rand, ids);
}

/** Three start lines (0, one in the file, past the file) and a few end lines around them. */
export function startsOf(rand, text) {
  const nlines = text.split(/\r?\n/).length;
  return [0, 1 + int(rand, nlines), nlines + 2];
}

/** The questions for one text: each start line with three names: one from the text, one with `$` at its end, and the empty name. */
export function questionsFor(rand, language, text, hasGetFileLines) {
  const out = [];
  const starts = startsOf(rand, text);
  const from = nameFromText(rand, text);
  const names = [from, from === '' ? 'Foo$' : `${from}$`, ''];
  for (const startLine of starts) {
    for (const name of names) {
      const endLine = Math.max(0, startLine + int(rand, 3) - 1);
      out.push({ language, name, startLine, endLine, text, hasGetFileLines });
    }
  }
  return out;
}

/** Whether a reference answer holds at least one name. */
export function holdsName(answer) {
  return Array.isArray(answer) && answer.length > 0;
}

/** CRLF line ends (a lone `\r` stays). */
export function crlf(t) {
  return t.replace(/\r?\n/g, '\r\n');
}

/** A seeded text of names for the names step: identifiers, separators, `object`, `metaclass`, a lone surrogate, and nothing. */
export function nameText(rand) {
  const toks = ['a', 'Foo', 'object', 'metaclass', '.', '::', ':', ':::', '\\', '$', '9', '_', '-', ' ', ',', 'x.y', 'A::B', 'lives', 'é', ' ', '\r', '=', '<', '\ud800', 'Object.', ''];
  if (rand() < 0.05) return null;
  const n = int(rand, 12);
  let s = '';
  for (let i = 0; i < n; i++) s += pick(rand, toks);
  return s;
}

/** The lines and name and start line of a generated tsClassHead question. */
export function tsItem(rand, language) {
  const text = headText(rand, language);
  const lines = text.split(/\r?\n/);
  return { lines, name: nameFromText(rand, text), startLine: int(rand, lines.length + 3) };
}

// ---------------------------------------------------------------- Python and the Java family

/**
 * The reference's pythonBaseList for a Python class at `startLine` whose file's lines are `lines`,
 * as the unit list (null for undefined). The reference gets the lines through getFileLines.
 */
export function refPythonBaseList(R, lines, startLine, endLine) {
  const cls = { id: 'q', kind: 'class', name: 'A', qualifiedName: 'A', filePath: 'f', language: 'python', startLine, endLine };
  const s = R.pythonBaseList(cls, { getFileLines: () => lines, readFile: () => lines.join('\n') });
  return s === undefined ? null : unitList(s);
}

/** The reference's classHead (steps 1 and 2 of classHeadSupertypes: the head text), as the unit list. */
export function refClassHeadText(R, lines, startLine) {
  const cls = { id: 'q', kind: 'class', name: 'A', qualifiedName: 'A', filePath: 'f', language: 'java', startLine, endLine: startLine };
  return unitList(R.refClassHead(cls, { getFileLines: () => lines, readFile: () => lines.join('\n') }));
}

/** The leaf frame: per item its start and end lines (u32), its line count (u32) and its lines (texts). */
export function frameLeaves(items) {
  let size = 0;
  for (const it of items) {
    size += 12;
    for (const l of it.lines) size += sizeOfText(l);
  }
  const w = new Writer(size);
  for (const it of items) {
    w.u32(it.startLine);
    w.u32(it.endLine);
    w.u32(it.lines.length);
    for (const l of it.lines) w.text(l);
  }
  return w.buf;
}

/** The kernel's pythonBaseList per item (the unit list, or null). */
export function kernelPyBaseList(kernel, items) {
  return JSON.parse(kernel.debugResolveLookup('pythonBaseList', frameLeaves(items), ''));
}

/** The kernel's classHead per item (the head as its unit list). */
export function kernelClassHeadText(kernel, items) {
  return JSON.parse(kernel.debugResolveLookup('classHead', frameLeaves(items), ''));
}

/** The kernel's milliseconds for a leaf step on the items (`time:<step>`). */
export function kernelTimeLeaf(kernel, step, items) {
  return Number(kernel.debugResolveLookup(`time:${step}`, frameLeaves(items), ''));
}

const CAPS = ['Bar', 'Baz', 'Base', 'Shape', 'Other', 'IBaz', 'List', 'Qux', 'Model', 'Generic', 'Protocol', 'X'];
const PY_CAPS = ['B', 'C', 'Base', 'models.Model', 'BaseManager.from_queryset(QuerySet)', 'Generic[T]', 'b.c.D', 'E', 'object', 'x', 'e'];

/** Python heads: a base list in one to four lines, with comments, brackets, `=`, calls, `**`, a stray `]`. */
const PY_TEMPLATES = [
  (n, b, c) => `class ${n}(${b}):`,
  (n, b, c) => `class ${n}(${b}, ${c}):`,
  (n, b, c) => `class ${n}(${b}, metaclass=${c}):`,
  (n, b, c) => `class ${n}(\n    ${b},  # note\n    ${c},\n):`,
  (n, b, c) => `class ${n}(${b}[T], ${c}):`,
  (n, b, c) => `class ${n}:`,
  (n, b, c) => `class ${n}(object):`,
  (n, b, c) => `class ${n} (${b}):`,
  (n, b, c) => `class Repo[T: (int, str)](${b}[T]):`,
  (n, b, c) => `    class ${n}(${b}):`,
  (n, b, c) => `# class ${n}(${b}):`,
  (n, b, c) => `class ${n}(${b}[${c}]):`,
];
/** Java-family heads (the templates of each language, the names of the class and its supertypes). */
const JAVA_TEMPLATES = {
  java: [
    (n, b, c) => `public class ${n} extends ${b} implements ${c}, Qux {`,
    (n, b, c) => `class ${n}<T extends Comparable<T>> extends ${b}<T> {`,
    (n, b, c) => `interface ${n} extends ${b}, ${c} {`,
    (n, b, c) => `class ${n} extends myList, ${b} {`,
    (n, b, c) => `class ${n} /* note */ extends ${b} {`,
    (n, b, c) => `class ${n} extends ${b} // note\nimplements ${c} {`,
    (n, b, c) => `record ${n}(int x, int y) implements ${b} {`,
    (n, b, c) => `class ${n} {`,
    (n, b, c) => `class ${n} extends ${b} implementsX {`,
  ],
  csharp: [
    (n, b, c) => `public class ${n} : ${b}, I${c} where T : class {`,
    (n, b, c) => `public sealed class ${n} : ${b}<int>, I${c}`,
    (n, b, c) => `struct ${n} : I${b}<${n}> {`,
    (n, b, c) => `class ${n} : ${b}`,
    (n, b, c) => `class ${n} {`,
  ],
  kotlin: [
    (n, b, c) => `class ${n}(val x: Int) : ${b}(), ${c} {`,
    (n, b, c) => `data class ${n}(x: Int)`,
    (n, b, c) => `object ${n} : ${b}()`,
    (n, b, c) => `class ${n} : ${b}.Baz, Qux`,
    (n, b, c) => `class ${n} : ${b} where T : Any {`,
    (n, b, c) => `class ${n} {`,
  ],
};
// The tighter population: the templates that hold a name (indexes into each list) repeated three times
// over, the non-holding ones once, and the multi-line ones left out (one line a head).
const H2_HOLDS = { python: [0, 1, 2, 4, 7, 8, 9, 11], csharp: [0, 1, 2, 3], kotlin: [0, 2, 3, 4], java: [0, 1, 2, 3, 4, 6, 8] };
const H2_MULTI = { python: [3], java: [5], csharp: [], kotlin: [] };
const H2_SOURCE = { python: PY_TEMPLATES, java: JAVA_TEMPLATES.java, csharp: JAVA_TEMPLATES.csharp, kotlin: JAVA_TEMPLATES.kotlin };
const TIGHT_H2 = Object.fromEntries(
  Object.keys(H2_SOURCE).map((key) => {
    const t = H2_SOURCE[key];
    const holds = H2_HOLDS[key];
    const multi = H2_MULTI[key];
    const one = (i) => !multi.includes(i);
    return [key, [...holds.filter(one).flatMap((i) => [t[i], t[i], t[i]]), ...t.filter((_, i) => !holds.includes(i) && one(i))]];
  }),
);

const PY_TOKENS = ['(', ')', '[', ']', '=', '==', ',', ':', '#', '**', '.', ' ', ' ', '\n', '\r', ' ', '\ud800', '\u0000', 'class', 'x', 'B', 'Base', 'metaclass', 'object', '\\', '  '];
const JAVA_TOKENS = ['{', '}', '<', '>', '(', ')', ',', ':', ';', ' ', ' ', '  ', '\t', '\n', '\r', ' ', '\ud800', '\u0000', '/*', '*/', '//', 'extends', 'implements', 'where', 'class', 'interface', '\\', '$', 'x', 'Bar', 'Baz', 'myList', 'Foo', 'EXTENDS', 'classy'];

/**
 * A generated head of `language` ('python', 'java', 'csharp' or 'kotlin'), as a file's text: a template
 * with its names, or a run of tokens; the two populations as headText's (`tight` true: templates in nine
 * heads of ten, one token put in a quarter of them, one line each; false: templates in six of ten, up
 * to two tokens put in, some over two lines). Lone surrogates and NUL are among the tokens of both.
 */
export function headTextH2(rand, language, tight = true) {
  const pyLike = language === 'python';
  const templates = tight ? TIGHT_H2[language] : pyLike ? PY_TEMPLATES : JAVA_TEMPLATES[language];
  const tokens = pyLike ? PY_TOKENS : JAVA_TOKENS;
  const caps = pyLike ? PY_CAPS : CAPS;
  if (rand() < (tight ? 0.9 : 0.6)) {
    const tpl = pick(rand, templates);
    const n = pick(rand, ['Foo', 'A', 'Point', 'S', 'Repo']);
    let s = tpl(n, pick(rand, caps), pick(rand, caps));
    const extra = tight ? (rand() < 0.25 ? 1 : 0) : int(rand, 3);
    for (let i = 0; i < extra; i++) {
      const at = int(rand, s.length + 1);
      s = s.slice(0, at) + pick(rand, rand() < 0.5 ? COMMON : tokens) + s.slice(at);
    }
    if (!tight && rand() < 0.2) s = s.replace(' ', '\n');
    return s;
  }
  const n = 1 + int(rand, 12);
  let s = '';
  for (let i = 0; i < n; i++) {
    s += pick(rand, tokens);
    if (rand() < 0.45) s += ' ';
  }
  return s;
}
