// The supertypes a type's declarations name, asked by the type's name, for Dart, Scala, Swift and Objective-C
// (name-matcher.ts: dartSupertypesOf, dartHeadOf, scalaSupertypesOf, swiftDeclOf, swiftHeadOf, objcSupertypesOf)
// held to their port in the native kernel (codegraph-kernel/src/resolve/named_supertypes.rs), answer for answer,
// through the debug step `namedSupertypes`
// (docs/design/kernel-resolution.md).
//
// Shared by __tests__/kernel-resolve-named-supertypes.test.ts and the one-off proofs.
//
// The reference's functions and constants are cut out of src/resolution/name-matcher.ts by name
// (the TypeScript statements that declare them), transpiled as the build compiles them (ES2022,
// CommonJS), and evaluated as one module. Each model gets a NEW context object (`dataContext`, from
// scripts/kernel-resolve-cases.mjs, the reader the other kernel cases use), because the reference's
// memos are per context.
//
// A model is the data of data_context.rs: { nodes, files, lacks?, … }. A call is a list whose first
// item names it: ["dartHead", declId] (an object or null), ["dartSupers", name] and
// ["scalaSupers", name] (lists of names). The answers are compared as JSON. A reference call that
// throws, or whose answer is not of its shape, is recorded as "notAnswered".
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataContext } from './kernel-resolve-cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const require = createRequire(import.meta.url);
const ts = require('typescript');

export const NAME_MATCHER = join(repo, 'src', 'resolution', 'name-matcher.ts');

/** The statements of name-matcher.ts this part uses: the constants and the three functions. */
const CONSTANTS = [
  'DART_TYPE_KINDS', 'DART_SUPERS', 'DART_HEAD_WORDS', 'SCALA_TYPE_KINDS', 'SCALA_SUPERS',
  'SWIFT_STD_SUPERS', 'OBJC_SYSTEM_SUPERS', 'SWIFT_TYPE_KINDS', 'SWIFT_DECLS', 'OBJC_SUPERS',
];
const FUNCTIONS = ['dartSupertypesOf', 'dartHeadOf', 'scalaSupertypesOf', 'swiftDeclOf', 'swiftHeadOf', 'objcSupertypesOf'];

/** The reference's functions, by name, from name-matcher.ts. */
export function loadReference(source = NAME_MATCHER, requireFn = require) {
  const text = readFileSync(source, 'utf8');
  const sf = ts.createSourceFile(source, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const want = new Set([...CONSTANTS, ...FUNCTIONS]);
  const pieces = [];
  const seen = new Set();
  for (const st of sf.statements) {
    let names = [];
    if (ts.isFunctionDeclaration(st) && st.name) names = [st.name.text];
    else if (ts.isVariableStatement(st)) names = st.declarationList.declarations.map((d) => d.name.getText(sf));
    if (names.some((n) => want.has(n))) {
      pieces.push(st.getText(sf));
      for (const n of names) seen.add(n);
    }
  }
  const missing = [...want].filter((n) => !seen.has(n));
  if (missing.length) throw new Error(`not in ${source}: ${missing.join(', ')}`);
  const out = ts.transpileModule(pieces.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const code = `${out.outputText}\nmodule.exports.__named = { ${[...FUNCTIONS, 'OBJC_SYSTEM_SUPERS', 'SWIFT_STD_SUPERS', 'DART_TYPE_KINDS'].join(', ')} };\n`;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', code)(m.exports, requireFn, m);
  return m.exports.__named;
}

/** The reference's head answer of a declaration, in the key order the port writes. */
function headAnswer(h) {
  return { supers: h.supers, extension: h.extension };
}

/** One call answered by the reference, on the context of its model. */
function refCall(R, model, ctx, call) {
  switch (call[0]) {
    case 'dartHead': {
      const decl = model.nodes.find((n) => n.id === call[1]);
      return decl ? headAnswer(R.dartHeadOf(decl, ctx)) : null;
    }
    case 'dartSupers':
      return R.dartSupertypesOf(call[1], ctx);
    case 'scalaSupers':
      return R.scalaSupertypesOf(call[1], ctx);
    case 'swiftHead': {
      const decl = model.nodes.find((n) => n.id === call[1]);
      return decl ? headAnswer(R.swiftHeadOf(decl, ctx)) : null;
    }
    case 'swiftDecl': {
      const d = R.swiftDeclOf(call[1], ctx);
      return { supers: d.supers, projectType: d.projectType };
    }
    case 'objcSupers':
      return R.objcSupertypesOf(call[1], ctx);
    case 'dartTypeKind':
      return R.DART_TYPE_KINDS.has(call[1]);
    default:
      throw new Error(`no call ${call[0]} in this part`);
  }
}

const isTextList = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Whether the reference's answer is of the call's shape (else it is `"notAnswered"`). */
function wellFormed(call, v) {
  if (call[0] === 'dartHead' || call[0] === 'swiftHead') {
    return v === null || (typeof v === 'object' && isTextList(v.supers) && typeof v.extension === 'boolean');
  }
  if (call[0] === 'dartTypeKind') {
    return typeof v === 'boolean';
  }
  if (call[0] === 'swiftDecl') {
    return typeof v === 'object' && v !== null && isTextList(v.supers) && typeof v.projectType === 'boolean';
  }
  return isTextList(v);
}

/** The reference's answers to `calls` on `model` (one NEW context for the model). */
export function refCalls(R, model, calls) {
  const ctx = dataContext(model);
  return calls.map((call) => {
    try {
      const v = refCall(R, model, ctx, call);
      return wellFormed(call, v) ? v : 'notAnswered';
    } catch {
      return 'notAnswered';
    }
  });
}

/** The port's answers to `calls` on `model`: one debug step, one JSON list. */
export function kernelCalls(kernel, model, calls) {
  return JSON.parse(kernel.debugResolveStep('namedSupertypes', JSON.stringify({ context: model, calls }), ''));
}

/** The milliseconds the port's calls took on `model` (the context is built before the clock starts). */
export function kernelTime(kernel, model, calls) {
  return Number(kernel.debugResolveStep('time:namedSupertypes', JSON.stringify({ context: model, calls }), ''));
}

/**
 * Asserts the port answers `calls` as the reference does, and returns how many calls were compared.
 * On a difference the message shows the model's files and the first differing call.
 */
export function compareCalls(R, kernel, model, calls, label) {
  const want = refCalls(R, model, calls);
  const got = kernelCalls(kernel, model, calls);
  const a = JSON.stringify(want);
  const b = JSON.stringify(got);
  if (a !== b) {
    const i = want.findIndex((w, k) => JSON.stringify(w) !== JSON.stringify(got[k]));
    const at = i < 0 ? 'the lengths differ' : `call ${i} ${JSON.stringify(calls[i])}: reference ${JSON.stringify(want[i])}, port ${JSON.stringify(got[i])}`;
    throw new Error(`${label}: ${at}\nfiles: ${JSON.stringify(model.files ?? {}, null, 1)}\nnodes: ${JSON.stringify(model.nodes, null, 1)}`);
  }
  return calls.length;
}

/** Seeded generator (mulberry32): `rng(seed)()` is in [0, 1). */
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

// ---------------------------------------------------------------- generated projects

/**
 * The vocabularies. A head is drawn from the language's keywords (also inside longer words and in
 * capitals), its names (the head words among them, names with `$`, dotted names, a name that starts
 * with a digit), and the punctuation the walks read. Node kinds are the ones the data reader accepts
 * (data_context.rs reads `static_kind`): Dart's `mixin` and `extension` are not among them, so the
 * nodes of those declarations are written as the engine writes them, `class`.
 */
const DART = {
  language: 'dart',
  kinds: ['class', 'interface', 'enum', 'struct', 'trait', 'function', 'method', 'variable', 'constant', 'module'],
  keywords: ['class', 'mixin', 'extension', 'enum', 'Class', 'CLASS', 'extends', 'with', 'implements', 'on', 'EXTENDS', 'With', 'myclass', 'classy', 'withdraw', 'onion', 'extendsX', 'enumerated', 'type', 'typedef', 'abstract', 'base', 'final'],
  clauseWords: ['extends', 'with', 'implements', 'on', '=', 'extends', 'with', 'EXTENDS', 'ON', 'extendsX'],
  names: ['Base', 'Widget', 'Comparable', 'Map', 'List', 'Object', '$Dollar', 'Ext$', 'C$D', 'pkg.Name', 'Outer.Inner', 'int', 'void', 'Function', '9abc', '_priv', 'xyz9', 'with', 'extends', 'on', 'implements', 'Map<String, List<int>>', 'Widget<T>', 'Other'],
  punct: ['<', '>', '<T>', '[', ']', '(', ')', ';', ',', '.', '=', '/*', '*/', '//', '/* x */', '// note', '/**/', '\r', ' ', '{', '<T extends B>', '$', '9', '_'],
  open: ' {',
  body: ['  var x = 1;', '  int get y => 2;'],
};

const SCALA = {
  language: 'scala',
  kinds: ['class', 'trait', 'interface', 'enum', 'struct', 'module', 'namespace', 'function', 'method', 'variable'],
  keywords: ['class', 'object', 'trait', 'enum', 'case', 'Class', 'OBJECT', 'extends', 'with', 'derives', 'final', 'sealed', 'abstract', 'extendsX', 'withX', 'derivesX', 'objects', 'classes', 'Extends', 'WITH'],
  clauseWords: ['extends', 'with', 'derives', 'extends', 'with', '=', 'EXTENDS', 'Extends', 'extendsX'],
  names: ['Bar', 'Baz', 'Eq', 'a.b.Bar', 'pkg.Foo', '9a.b', 'x9.Y', 'T', '_root_.Z', 'Foo.Inner', 'Bar[T]', 'Bar(1, 2)', 'with', 'derives', 'extends', 'Extends', 'Qux'],
  punct: ['[', ']', '(', ')', '=', ':', ',', '.', '/*', '*/', '//', '/**/', '\r', ' ', '{', 'x: Int', '[T]', '(x)', 'def x = 1', '}', '_'],
  open: ' {',
  body: ['  def x = 1'],
};

/** The name pool of a project of `size` declarations: names a declaration may carry or a clause name. */
function namePool(size) {
  const n = Math.max(4, Math.floor(size / 2));
  return Array.from({ length: n }, (_, i) => `Type${i}`);
}

/**
 * A generated project of `lang` (DART or SCALA) as data: `size` declarations (heads of several
 * lines, clauses, generic and bracketed parts, comments of both forms, lone CRs and U+2028, the
 * type's own name, long heads of over 40 lines in Dart and 13 in Scala), in files of one to four
 * declarations, plus nodes the texts do not explain (a start of 0, a start past the file, an end
 * before the start), nodes of the same name in the other language, and nodes of kinds outside the
 * list. The texts are written first, and each declaration's node is the lines the writer recorded.
 *
 * opts: { crlf } the line ends; { noGetFileLines } a model without the member (`lacks`).
 * Returns { model, names, absent, declarations }: the model, the names of its nodes, three names it
 * does not have, and the number of declarations.
 */
function project(lang, rand, size, opts = {}) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const nl = opts.crlf ? '\r\n' : '\n';
  const pool = namePool(size);
  const other = lang === DART ? SCALA : DART;
  const files = {};
  const nodes = [];
  let nodeNo = 0;
  let declarations = 0;
  let fileNo = 0;
  const ext = lang === DART ? 'dart' : 'scala';
  const typeNames = [...pool, ...lang.names];

  // A head: keyword, own name, optional generic and constructor parts, a clause, noise. Joined by
  // blanks, and by line breaks now and then; a long head holds 12 to 50 blank lines before its clause.
  function head(own) {
    let s = pick(lang.keywords);
    s += ' ' + (chance(0.85) ? own : pick(lang.names));
    if (chance(0.3)) s += pick(['<T>', '<T extends Comparable<T>>', '<Map<String, List<int>>>', '<', '>', '<T', 'T>', '[T]', '(x: Int)', '(1, 2)']);
    const longHead = chance(0.04);
    if (longHead) s += '\n'.repeat(12 + Math.floor(rand() * 39));
    if (chance(0.85)) {
      const count = 1 + Math.floor(rand() * 3);
      s += (chance(0.1) ? '\n' : ' ') + pick(lang.clauseWords);
      for (let k = 0; k < count; k++) {
        s += (chance(0.1) ? '\n' : ' ') + (chance(0.8) ? pick(typeNames) : pick(lang.names));
        if (k < count - 1) s += ', ';
      }
      if (chance(0.25)) s += pick(['<T>', '[T]', '(x)', '<Map<String, List<int>>>', '<', ' ']);
    }
    if (chance(0.3)) s += (chance(0.5) ? ' ' : '\n') + pick(lang.punct);
    if (chance(0.2)) s += ' ' + pick(lang.punct) + ' ' + pick(lang.keywords);
    return s;
  }

  // Writes one declaration into `lines`; returns its node (its lines are the ones written).
  function declaration(lines) {
    const own = pick(pool);
    const kind = pick(lang.kinds);
    const start = lines.length + 1;
    for (const physical of head(own).split('\n')) lines.push(physical);
    const last = lines.length - 1;
    lines[last] = `${lines[last]}${lang.open}`;
    for (const b of lang.body.slice(0, Math.floor(rand() * (lang.body.length + 1)))) lines.push(b);
    lines.push('}');
    declarations++;
    const node = { id: `n${nodeNo++}`, kind, name: own, qualifiedName: own, filePath: '', language: lang.language, startLine: start, endLine: lines.length, startColumn: 0, endColumn: 0, updatedAt: 0 };
    return node;
  }

  while (declarations < size) {
    const path = `lib/f${fileNo++}.${ext}`;
    const lines = [];
    const count = 1 + Math.floor(rand() * 4);
    for (let d = 0; d < count && declarations < size; d++) {
      if (d > 0) lines.push('');
      const node = declaration(lines);
      node.filePath = path;
      nodes.push(node);
    }
    // Nodes the text does not explain, in the same file.
    if (chance(0.15)) nodes.push({ id: `n${nodeNo++}`, kind: pick(lang.kinds), name: pick(pool), qualifiedName: 'x', filePath: path, language: lang.language, startLine: 0, endLine: 3, startColumn: 0, endColumn: 0, updatedAt: 0 });
    if (chance(0.15)) nodes.push({ id: `n${nodeNo++}`, kind: pick(lang.kinds), name: pick(pool), qualifiedName: 'x', filePath: path, language: lang.language, startLine: lines.length + 5, endLine: lines.length + 9, startColumn: 0, endColumn: 0, updatedAt: 0 });
    if (chance(0.15)) nodes.push({ id: `n${nodeNo++}`, kind: pick(lang.kinds), name: pick(pool), qualifiedName: 'x', filePath: path, language: lang.language, startLine: 3, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0 });
    // The same name in the other language, pointing at this file's text.
    if (chance(0.2)) nodes.push({ id: `n${nodeNo++}`, kind: 'class', name: pick(pool), qualifiedName: 'x', filePath: path, language: other.language, startLine: 1, endLine: lines.length, startColumn: 0, endColumn: 0, updatedAt: 0 });
    files[path] = lines.join(nl) + nl;
  }
  const model = { nodes, files };
  if (opts.noGetFileLines) model.lacks = ['getFileLines'];
  const names = [...new Set(nodes.map((n) => n.name))];
  return { model, names, absent: ['Absent0', 'Absent1', 'NoSuchType'], declarations };
}

/** A generated Dart project (see `project`). */
export function dartProject(rand, size, opts = {}) {
  return project(DART, rand, size, opts);
}

/** A generated Scala project (see `project`). */
export function scalaProject(rand, size, opts = {}) {
  return project(SCALA, rand, size, opts);
}

/**
 * Every call a generated project is held to: `dartHead` of every node (of any language), `dartSupers`
 * and `scalaSupers` of every name of the project and of its three absent names.
 */
export function projectCalls(project) {
  const calls = [];
  for (const n of project.model.nodes) calls.push(['dartHead', n.id]);
  for (const name of [...project.names, ...project.absent]) {
    calls.push(['dartSupers', name], ['scalaSupers', name]);
  }
  return calls;
}

/**
 * The written model of one declaration: a node of `name` in `file` from line 1 to `endLine`, holding
 * `text` (language, kind as the engine writes them).
 */
export function oneDecl(language, name, text, { kind = 'class', file, endLine, extra = {} } = {}) {
  const path = file ?? (language === 'dart' ? 'a.dart' : 'a.scala');
  const end = endLine ?? text.split('\n').length + 5;
  return {
    nodes: [{ id: 'd', kind, name, qualifiedName: name, filePath: path, language, startLine: 1, endLine: end, startColumn: 0, endColumn: 0, updatedAt: 0, ...extra }],
    files: { [path]: text },
  };
}

// ---------------------------------------------------------------- the leaf steps (binary frames)

/** The binary frame `dartHeadLines` and `scalaSupersLines` read (see named_supertypes.rs): a u32 count, then a question each. */
class FrameWriter {
  constructor() {
    this.buf = Buffer.alloc(1 << 16);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n > this.buf.length) {
      const b = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n));
      this.buf.copy(b, 0, 0, this.len);
      this.buf = b;
    }
  }
  u32(n) {
    this.ensure(4);
    this.buf.writeUInt32LE(n >>> 0, this.len);
    this.len += 4;
  }
  /** A text as its UTF-16 units (a lone surrogate is one unit). */
  text(s) {
    this.u32(s.length);
    this.ensure(2 * s.length);
    for (let i = 0; i < s.length; i++) {
      this.buf.writeUInt16LE(s.charCodeAt(i), this.len);
      this.len += 2;
    }
  }
  done() {
    return this.buf.subarray(0, this.len);
  }
}

/** The frame of `questions` ({ name (Scala), start, end, lines: string[] }). */
export function frameOf(questions, scala) {
  const w = new FrameWriter();
  w.u32(questions.length);
  for (const q of questions) {
    if (scala) w.text(q.name);
    w.u32(q.start);
    w.u32(q.end);
    w.u32(q.lines.length);
    for (const line of q.lines) w.text(line);
  }
  return w.done();
}

/**
 * The reference's answer to each question, one declaration alone: `dartHeadOf` on a declaration whose
 * file's lines are the question's, `scalaSupertypesOf` on a context that holds the one declaration.
 */
export function refLines(R, questions, scala) {
  return questions.map((q) => {
    const lines = q.lines;
    if (scala) {
      const decl = { kind: 'class', name: q.name, language: 'scala', filePath: 'f', startLine: q.start, endLine: q.end };
      return R.scalaSupertypesOf(q.name, { getNodesByName: () => [decl], getFileLines: () => lines });
    }
    const decl = { kind: 'class', name: 'A', language: 'dart', filePath: 'f', startLine: q.start, endLine: q.end };
    return headAnswer(R.dartHeadOf(decl, { getFileLines: () => lines }));
  });
}

/** The port's answers to `questions` through the frame step: one call, one JSON list. */
export function kernelLines(kernel, questions, scala) {
  const out = kernel.debugResolveLookup(scala ? 'scalaSupersLines' : 'dartHeadLines', frameOf(questions, scala), '');
  return JSON.parse(out);
}

/** The first question on which two answer lists differ (-1 when they agree). */
export function firstLinesDiff(want, got) {
  if (want.length !== got.length) return Math.min(want.length, got.length);
  return want.findIndex((w, i) => JSON.stringify(w) !== JSON.stringify(got[i]));
}

/** The specials a leaf question may carry: lone surrogates, a NUL, U+2028 and a lone CR, between tokens, in names and in comments. */
const SPECIAL = ['\uD800', '\uDC00', '\u0000', ' ', '\r', 'A\uD800B', 'Foo\u0000', 'x\rY', '/* \uD800 */', '//   note', 'Ba\uD800r'];

/**
 * `count` generated leaf questions for `lang` ('dart' or 'scala'). An even question (the TIGHT half) is a
 * real head: a declaration keyword, a name, a clause of one to three names, optional generics, with at most
 * one odd token put in, over one or two lines. An odd question (the LOOSE half) is drawn from the whole
 * vocabulary and the specials: 0 to 12 lines, one question in ten up to 50 (a Dart head past 41 lines, a
 * Scala one past 13), starts of 0 and past the lines, ends before the starts. A Scala type name is from the
 * names or the specials in both halves.
 */
export function leafQuestions(rand, count, lang) {
  const scala = lang === 'scala';
  const voc = scala ? SCALA : DART;
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const tokens = [...voc.keywords, ...voc.names, ...voc.punct, ...voc.clauseWords, ...SPECIAL];
  const seps = [' ', ' ', '  ', '\t', '', ' \u2028 ', '\r ', ' \uD800', '\u0000'];
  const heads = scala ? ['class', 'object', 'trait', 'enum', 'case class'] : ['class', 'mixin', 'enum', 'extension', 'struct', 'trait'];
  const out = [];
  for (let q = 0; q < count; q++) {
    if (q % 2 === 0) {
      let head = `${pick(heads)} ${pick(voc.names)}`;
      if (chance(0.3)) head += pick(['<T>', '[T]', '(x: Int)', '(1, 2)']);
      head += ` ${pick(voc.clauseWords)}`;
      const names = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < names; k++) head += ` ${pick(voc.names)}${k < names - 1 ? ', ' : ''}`;
      if (chance(0.5)) {
        const at = Math.floor(rand() * (head.length + 1));
        head = head.slice(0, at) + pick([...voc.punct, ...SPECIAL]) + head.slice(at);
      }
      let lines = [head];
      if (chance(0.3)) {
        const idx = head.indexOf(' ', Math.floor(head.length / 2));
        if (idx > 0) lines = [head.slice(0, idx), head.slice(idx + 1)];
      }
      const question = { start: 1, end: lines.length + Math.floor(rand() * 40), lines };
      if (scala) question.name = chance(0.2) ? pick(SPECIAL) : pick(voc.names);
      out.push(question);
      continue;
    }
    const lineCount = chance(0.1) ? 13 + Math.floor(rand() * 38) : Math.floor(rand() * 13);
    const lines = [];
    for (let l = 0; l < lineCount; l++) {
      const n = Math.floor(rand() * 6);
      let s = '';
      for (let k = 0; k < n; k++) s += (k > 0 ? pick(seps) : '') + pick(tokens);
      lines.push(chance(0.15) ? `${s} ${pick(['//', '/**/'])}` : s);
    }
    const r = rand();
    const start = r < 0.05 ? 0 : r < 0.1 ? lineCount + 3 + Math.floor(rand() * 5) : 1 + Math.floor(rand() * Math.max(1, lineCount));
    const end = chance(0.1) ? start - 1 - Math.floor(rand() * 3) : start + Math.floor(rand() * 45);
    const question = { start: Math.max(0, start), end: Math.max(0, end), lines };
    if (scala) question.name = chance(0.2) ? pick(SPECIAL) : pick(voc.names);
    out.push(question);
  }
  return out;
}

// ---------------------------------------------------------------- Swift and Objective-C: heads and superclasses by name, and their generators

/** The twelve names every JavaScript object inherits (the reference's plain-object lookups find them). */
export const INHERITED = [
  'constructor', '__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__', 'hasOwnProperty',
  'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf',
];
const SWIFT_TABLE_NAMES = [
  'RandomAccessCollection', 'BidirectionalCollection', 'MutableCollection', 'RangeReplaceableCollection', 'Collection', 'LazySequenceProtocol',
  'LazyCollectionProtocol', 'StringProtocol', 'Array', 'ArraySlice', 'ContiguousArray', 'String', 'Substring', 'Dictionary', 'Set', 'Range',
  'ClosedRange',
];
const OBJC_TABLE_NAMES = [
  'UIResponder', 'UIView', 'UIViewController', 'UIWindow', 'UIControl', 'UIButton', 'UITextField', 'NSResponder', 'NSView', 'NSControl',
  'NSButton', 'NSObject', 'MKMapView', 'UITableView', 'NSWindow', 'NSTextField',
];

/** The Swift vocabulary: the six keywords (also inside longer words and in capitals), attributes with arguments, modifiers, generics, `where`, both comment forms. */
const SWIFT = {
  keywords: ['class', 'struct', 'enum', 'protocol', 'extension', 'actor', 'classy', 'structure', 'enumerate', 'protocols', 'extensionX', 'actors', 'Class', 'PROTOCOL'],
  names: ['Bar', 'Baz', 'Codable', 'Hashable', 'NSUIView', 'ChartDataProvider', 'MyProto', 'Swift.Error', 'Foo.Bar', '9Bar', 'Element', 'T', 'Array',
    'String', 'Sequence', 'UIButton', 'whereabouts', 'where', 'Equatable', 'Int', 'AnyObject', 'CaseIterable', 'constructor', 'toString'],
  punct: [':', ',', '<', '>', '(', ')', '{', '}', '/*', '*/', '//', '/**/', '<T: Equatable>', '@objc(ChartViewBase)', '@available(iOS 13, *)', '[', ']', '.', '='],
};

/** The Objective-C vocabulary: `@interface`, categories, protocols, macros above a class, two declarations on a line, and `@end`. */
const OBJC = {
  names: ['Foo', 'Bar', 'Baz', 'MyBase', 'NSObject', 'UIView', 'UIResponder', 'NSView', 'toString', 'constructor', '__proto__', 'Cat', 'Proto'],
  supers: ['NSObject', 'Bar', 'Baz', 'MyBase', 'UIResponder', 'NSView', 'UIView', 'NSControl', 'Foo.Bar'],
  punct: ['<Proto>', '<Proto, Other>', '(Cat)', 'NS_SWIFT_NAME(X)', '@class Foo;', '@end', '@interface', ':', ' : ', '  ', '\r', ' ', '/* c */', '//', '/**/'],
};

/**
 * One Swift head: a keyword, a name, optional attributes, modifiers and generics, a clause of one to
 * three names with an optional `where`, and an optional comment, joined by blanks and sometimes split over
 * lines. `own` is the declaration's name.
 */
const SWIFT_REAL = ['class', 'struct', 'enum', 'protocol', 'extension', 'actor'];

function swiftHead(rand, own, names, real = false) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  let s = `${chance(0.3) ? pick(['@objc ', '@objc(ChartViewBase) ', '@available(iOS 13, *) ']) : ''}${chance(0.3) ? pick(['open ', 'final ', 'public ']) : ''}`;
  s += `${pick(real ? SWIFT_REAL : SWIFT.keywords)} ${chance(0.8) ? own : pick(SWIFT.names)}`;
  if (chance(0.3)) s += pick(['<T>', '<T: Equatable>', '<Int>', '<T, U>']);
  if (chance(0.75)) {
    const count = 1 + Math.floor(rand() * 3);
    s += `:${chance(0.5) ? ' ' : ''}`;
    for (let k = 0; k < count; k++) s += pick(names) + (chance(0.2) ? '<Int>' : '') + (k < count - 1 ? ', ' : '');
    if (chance(0.25)) s += ` where ${pick(names)}: ${pick(names)}`;
  }
  if (chance(0.2)) s += ` ${pick(['/* c */', '// note', '/* open'])}`;
  return s;
}

/** One Objective-C declaration's lines: an optional macro line, the `@interface` line, and `@end`. */
function objcDeclLines(rand, own, supers) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const lines = [];
  if (chance(0.3)) lines.push(`NS_SWIFT_NAME(${own})`);
  const r = rand();
  if (r < 0.25) lines.push(`@interface ${own} (${pick(['Cat', 'Ext'])})`);
  else if (r < 0.35) lines.push(`@interface ${own} : ${pick(supers)} @interface ${pick(OBJC.names)} : ${pick(supers)}`);
  else lines.push(`@interface ${own}${chance(0.2) ? ':' : ' : '}${pick(supers)}${chance(0.3) ? ` <${pick(['Proto', 'Proto, Other'])}>` : ''}`);
  if (chance(0.2)) lines[lines.length - 1] += '\r';
  lines.push('@end');
  return lines;
}

/**
 * The reference's answer to a Swift head (`swiftHeadOf`) on one declaration whose file's lines are the
 * question's: a context of that one file.
 */
export function refSwiftLines(R, questions) {
  return questions.map((q) => {
    const decl = { kind: 'class', name: 'A', language: 'swift', filePath: 'f', startLine: q.start, endLine: q.end };
    return headAnswer(R.swiftHeadOf(decl, { getFileLines: () => q.lines }));
  });
}

/**
 * The reference's superclass of one Objective-C declaration (`objcSupertypesOf` on a context of that one
 * declaration, whose name is in no table: its answer is the superclass the first `@interface` line names,
 * or nothing), answered as the name or `null`.
 */
export function refObjcLines(R, questions) {
  return questions.map((q) => {
    const decl = { kind: 'class', name: 'Zed', language: 'objc', filePath: 'f', startLine: q.start, endLine: q.end };
    const supers = R.objcSupertypesOf('Zed', { getNodesByName: () => [decl], getFileLines: () => q.lines });
    return supers.length > 0 ? supers[0] : null;
  });
}

/** The port's answers to `questions` through a frame step (`swiftHeadLines` or `objcSuperLines`). */
export function kernelFrame(kernel, step, questions) {
  return JSON.parse(kernel.debugResolveLookup(step, frameOf(questions, false), ''));
}

/**
 * `count` generated leaf questions for Swift (`swiftHeadLines`) or Objective-C (`objcSuperLines`). An
 * even question (the TIGHT half) is a real declaration with at most one odd unit put in; an odd question
 * (the LOOSE half) is drawn from the vocabulary and the specials, up to 30 lines (a Swift head past 21, one
 * in ten), starts of 0 and past the lines, ends before the starts.
 */
export function leafSwiftOrObjc(rand, count, lang) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const out = [];
  const specials = SPECIAL;
  for (let q = 0; q < count; q++) {
    if (q % 2 === 0) {
      let lines;
      if (lang === 'swift') {
        const own = pick(SWIFT.names);
        lines = [swiftHead(rand, own, SWIFT.names, true)];
      } else {
        lines = objcDeclLines(rand, pick(OBJC.names), OBJC.supers);
      }
      if (chance(0.5)) {
        const li = Math.floor(rand() * lines.length);
        const at = Math.floor(rand() * (lines[li].length + 1));
        lines[li] = lines[li].slice(0, at) + pick([...(lang === 'swift' ? SWIFT.punct : OBJC.punct), ...specials]) + lines[li].slice(at);
      }
      const start = 1;
      out.push({ start, end: lines.length + Math.floor(rand() * 25), lines });
      continue;
    }
    const tokens = lang === 'swift' ? [...SWIFT.keywords, ...SWIFT.names, ...SWIFT.punct, ...specials] : [...OBJC.names, ...OBJC.supers, ...OBJC.punct, ...specials];
    const lineCount = chance(0.1) ? 22 + Math.floor(rand() * 9) : Math.floor(rand() * 12);
    const lines = [];
    for (let l = 0; l < lineCount; l++) {
      let s = '';
      const n = Math.floor(rand() * 6);
      for (let k = 0; k < n; k++) s += (k > 0 ? pick([' ', '  ', '', '\t', '   ', '\r ']) : '') + pick(tokens);
      lines.push(chance(0.15) ? `${s} ${pick(['//', '/**/'])}` : s);
    }
    const r = rand();
    const start = r < 0.05 ? 0 : r < 0.1 ? lineCount + 3 : 1 + Math.floor(rand() * Math.max(1, lineCount));
    const end = chance(0.1) ? start - 1 - Math.floor(rand() * 3) : start + Math.floor(rand() * 25);
    out.push({ start: Math.max(0, start), end: Math.max(0, end), lines });
  }
  return out;
}

/**
 * A generated Swift project as data: `size` declarations of a few names (the table's names among them, the
 * type's own, the twelve inherited ones now and then), several declarations of one name in several files
 * (types, extensions of the type itself and of outside types, a protocol kind), and nodes the texts do not
 * explain (start 0, past the file, end before the start), another language's node of the name, and kinds
 * outside the list. opts: { crlf }, { noGetFileLines }.
 */
export function swiftProject(rand, size, opts = {}) {
  return declaredProject('swift', rand, size, opts);
}

/** A generated Objective-C project as data (see `swiftProject`). */
export function objcProject(rand, size, opts = {}) {
  return declaredProject('objc', rand, size, opts);
}

function declaredProject(lang, rand, size, opts) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const nl = opts.crlf ? '\r\n' : '\n';
  const table = lang === 'swift' ? SWIFT_TABLE_NAMES : OBJC_TABLE_NAMES;
  const pool = [...table.slice(0, 8), ...INHERITED.slice(0, 3), ...Array.from({ length: Math.max(4, Math.floor(size / 2)) }, (_, i) => `Type${i}`)];
  const supers = lang === 'swift' ? [...table, 'Codable', 'Hashable', 'MyProto', 'Equatable', 'Swift.Error', 'AnyObject'] : [...OBJC.supers, ...table.slice(0, 4)];
  const kinds = lang === 'swift' ? ['class', 'struct', 'enum', 'interface', 'function', 'variable'] : ['class', 'class', 'interface', 'function'];
  const ext = lang === 'swift' ? 'swift' : 'h';
  const other = lang === 'swift' ? 'objc' : 'swift';
  const files = {};
  const nodes = [];
  let nodeNo = 0;
  let declarations = 0;
  let fileNo = 0;
  while (declarations < size) {
    const path = `lib/f${fileNo++}.${ext}`;
    const lines = [];
    const count = 1 + Math.floor(rand() * 4);
    for (let d = 0; d < count && declarations < size; d++) {
      if (d > 0) lines.push('');
      const own = pick(pool);
      const start = lines.length + 1;
      let decl;
      if (lang === 'swift') {
        decl = swiftHead(rand, own, supers).split('\n');
        decl.push(`{`, `  var x = 1`, `}`);
      } else {
        decl = objcDeclLines(rand, own, supers);
      }
      for (const l of decl) lines.push(l);
      declarations++;
      nodes.push({ id: `n${nodeNo++}`, kind: pick(kinds), name: own, qualifiedName: own, filePath: path, language: lang, startLine: start, endLine: lines.length, startColumn: 0, endColumn: 0, updatedAt: 0 });
    }
    if (chance(0.15)) nodes.push({ id: `n${nodeNo++}`, kind: pick(kinds), name: pick(pool), qualifiedName: 'x', filePath: path, language: lang, startLine: 0, endLine: 3, startColumn: 0, endColumn: 0, updatedAt: 0 });
    if (chance(0.15)) nodes.push({ id: `n${nodeNo++}`, kind: pick(kinds), name: pick(pool), qualifiedName: 'x', filePath: path, language: lang, startLine: lines.length + 5, endLine: lines.length + 9, startColumn: 0, endColumn: 0, updatedAt: 0 });
    if (chance(0.2)) nodes.push({ id: `n${nodeNo++}`, kind: 'class', name: pick(pool), qualifiedName: 'x', filePath: path, language: other, startLine: 1, endLine: lines.length, startColumn: 0, endColumn: 0, updatedAt: 0 });
    files[path] = lines.join(nl) + nl;
  }
  const model = { nodes, files };
  if (opts.noGetFileLines) model.lacks = ['getFileLines'];
  const names = [...new Set(nodes.map((n) => n.name))];
  return { model, names, absent: ['Absent0', 'Absent1', 'NoSuchType'], declarations, lang };
}

/**
 * Every call a generated Swift or Objective-C project is held to: `swiftHead` of every node; `swiftDecl`
 * and `objcSupers` of every name of the project, the three absent names, five names of each table and the
 * twelve inherited names.
 */
export function declaredProjectCalls(project) {
  const calls = [];
  for (const n of project.model.nodes) calls.push(['swiftHead', n.id]);
  const names = [...new Set([...project.names, ...project.absent, ...SWIFT_TABLE_NAMES.slice(0, 5), ...OBJC_TABLE_NAMES.slice(0, 5), ...INHERITED])];
  for (const name of names) calls.push(['swiftDecl', name], ['objcSupers', name]);
  return calls;
}

// ---------------------------------------------------------------- growth: the readers at growing sizes, the port's time and the reference's

/** A node as the data model writes it. */
function node(id, kind, name, language, file, startLine, endLine) {
  return { id, kind, name, qualifiedName: name, filePath: file, language, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0 };
}

/** The reference's answers to `calls` on `model`, with the milliseconds they took (the context is built before the clock starts). */
export function timedRefCalls(R, model, calls) {
  const ctx = dataContext(model);
  const t0 = performance.now();
  const answers = calls.map((call) => {
    try {
      const v = refCall(R, model, ctx, call);
      return wellFormed(call, v) ? v : 'notAnswered';
    } catch {
      return 'notAnswered';
    }
  });
  return { ms: performance.now() - t0, answers };
}

/** The line-form languages of the growth shapes: the file, a one-line declaration, the question asked of it, and a filler line. */
const GROWTH_LANG = {
  dart: { file: 'lib/many.dart', ask: 'dartSupers', language: 'dart', line: (name) => `class ${name} extends Base`, filler: '  // filler' },
  scala: { file: 'lib/many.scala', ask: 'scalaSupers', language: 'scala', line: (name) => `class ${name} extends Base`, filler: '  // filler' },
  swift: { file: 'lib/many.swift', ask: 'swiftDecl', language: 'swift', line: (name) => `class ${name}: Base {`, filler: '  // filler' },
  objc: { file: 'lib/many.h', ask: 'objcSupers', language: 'objc', line: (name) => `@interface ${name} : Base`, filler: '  // filler' },
};

/**
 * The growth cases of one language (a size n):
 *  'one': n one-line declarations of different names in one file, each name asked once;
 *  'same': n declarations of ONE name, one line each, in n files, the name asked once;
 *  'head': one declaration whose head is n lines (its clause on the first line, the rest filler), its name
 *    asked 2,000 times (the head is read to its line limit, or to the whole span where the reader has none).
 * Returns { model, calls }.
 */
export function growthCase(lang, shape, n) {
  const g = GROWTH_LANG[lang];
  if (shape === 'one') {
    const lines = [];
    const nodes = [];
    const calls = [];
    for (let i = 0; i < n; i++) {
      const name = `C${i}`;
      lines.push(g.line(name));
      nodes.push(node(`c${i}`, 'class', name, g.language, g.file, i + 1, i + 1));
      calls.push([g.ask, name]);
    }
    return { model: { nodes, files: { [g.file]: `${lines.join('\n')}\n` } }, calls };
  }
  if (shape === 'same') {
    const nodes = [];
    const files = {};
    for (let i = 0; i < n; i++) {
      const file = `lib/f${i}.${g.file.split('.').pop()}`;
      files[file] = `${g.line('Same')}\n`;
      nodes.push(node(`s${i}`, 'class', 'Same', g.language, file, 1, 1));
    }
    return { model: { nodes, files }, calls: [[g.ask, 'Same']] };
  }
  if (shape === 'head') {
    const lines = [g.line('Long')];
    for (let i = 1; i < n; i++) lines.push(g.filler);
    if (lang === 'objc') lines[lines.length - 1] = '@end';
    const nodes = [node('long', 'class', 'Long', g.language, g.file, 1, lines.length)];
    const calls = [];
    for (let k = 0; k < 2000; k++) calls.push([g.ask, 'Long']);
    return { model: { nodes, files: { [g.file]: `${lines.join('\n')}\n` } }, calls };
  }
  throw new Error(`no growth shape ${shape}`);
}

/** Writes a project's files under `dir` (for a reader to look at). */
export function writeProjectFiles(project, dir, writeFile, mkdir) {
  for (const [path, text] of Object.entries(project.model.files)) {
    const full = join(dir, path);
    mkdir(dirname(full));
    writeFile(full, text);
  }
}
