// pascal-scope.ts' readers of a text and its patterns, both engines: the
// reference's own function or pattern (the compiled module, dist/) and the
// kernel's step (codegraph-kernel/src/resolve/pascal_steps.rs,
// `debugResolveLookup('pascal:<reader>')`), each answer written as the same
// JSON. Used by scripts/resolve-pascal-readers-proof.mjs and
// __tests__/kernel-resolve-pascal-scope.test.ts.
//
// The module's functions that src/ does not export are reached in a second,
// test-only load of the compiled module with one line appended that hands its
// own bindings out (`reach`): src/ exports nothing more than before. An
// inline pattern is read out of the compiled text (`literal`), where it must
// occur; a pattern built from a name is built with the reference's own
// `escapeRegExp` from the same template, whose text is checked to be in the
// compiled module (`template`). So the reference side is the reference.
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const DIST = process.env.CODEGRAPH_PASCAL_DIST ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

/** The compiled module `rel` loaded afresh, with `names` (its own top-level bindings) handed out. */
export function reach(rel, names) {
  const file = path.join(DIST, rel);
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(`${readFileSync(file, 'utf8')}\n;module.exports.__reach = { ${names.join(', ')} };\n`, file);
  return m.exports.__reach;
}

const texts = {};
function compiled(rel) {
  return (texts[rel] ??= readFileSync(path.join(DIST, rel), 'utf8'));
}
/** A regular-expression literal of the compiled module `rel` (it must be there). */
export function literal(needle, rel = 'resolution/pascal-scope.js') {
  if (!compiled(rel).includes(needle)) throw new Error(`${needle} is not in ${rel}`);
  return new Function(`return ${needle};`)();
}
/** A template of a pattern built from a name, as the compiled module writes it (it must be there). */
function template(needle, rel = 'resolution/pascal-scope.js') {
  if (!compiled(rel).includes(needle)) throw new Error(`${needle} is not in ${rel}`);
}

const INTERNALS = [
  'PARENLESS', 'INHERITED', 'pascalParameterGroups', 'pascalParameterRange', 'pascalParameterTypes', 'groupNames', 'needsArguments',
  'conditionDepthAfter', 'triviaEnd', 'scanWithStatements', 'withSubjectsAt', 'closingBracket', 'subjectLinks', 'helperHead',
  'pascalCallArgumentCount', 'escapeRegExp', 'memos', 'headerClassAt', 'PROCEDURAL_TYPE', 'declaredAsLocal', 'declaredInRoutine',
  'localTypeText', 'resultTypeText', 'routineHeaderAt', 'declaredTypeText', 'aliasedTypeText', 'routineKeyword', 'declaredUnderCondition',
  'declaredForward', 'classNamed', 'usedUnitFiles', 'unitFilesOf', 'interfaceRoutineNames', 'unitsIncludedInUses', 'isBareCall',
  'withStatementsAt',
];

let ps;
/** The reference module's own bindings (loaded once). */
export function internals() {
  return (ps ??= reach('resolution/pascal-scope.js', INTERNALS));
}

const numJ = (x) => (x === 0 && 1 / x < 0 ? '"-0"' : JSON.stringify(String(x)));
const b = (x) => (x ? '1' : '0');
const J = (s) => (s === undefined || s === null ? 'null' : JSON.stringify(s));
const list = (a) => `[${a.join(',')}]`;
const group = (re, k = 1) => (t) => J(re.exec(t)?.[k]);
const lines = (t) => t.split(/\r?\n/);

let refs;
/** The reference side of each reader: `(case texts, arg) => JSON text`. */
export function referenceReaders() {
  if (refs) return refs;
  const p = internals();
  const STRIPS = {
    locals: [literal("/\\/\\/.*$|\\{[^}]*\\}|\\(\\*.*?\\*\\)|'(?:[^']|'')*'/g"), ' '],
    routine: [literal("/\\/\\/.*$|\\{[^}]*\\}|'[^']*'/g"), ' '],
    comments: [literal('/\\/\\/.*$|\\{[^}]*\\}|\\(\\*.*?\\*\\)/g'), ' '],
    property: [literal('/\\/\\/.*$|\\{[^}]*\\}/gm'), ' '],
    result: [literal('/\\/\\/.*$|\\{[^}]*\\}/g'), ' '],
    head: [literal('/\\{[^}]*\\}|\\/\\/.*$/gm'), ' '],
    alias: [literal('/\\/\\/.*$|\\{[^}]*\\}/g'), ''],
    clean: [literal('/\\{[^}]*\\}|\\(\\*[\\s\\S]*?\\*\\)|\\/\\/[^\\n]*/g'), ' '],
  };
  const ROUTINE_KW = literal('/\\b(function|procedure|constructor|destructor|operator)\\s/i');
  const nameAt = (re, k) => (t) => J(re.exec(t)?.[k]);
  // The name matcher's Pascal branch of `declaredSupertypes`.
  const CLASS_PARENTS = literal('/=\\s*class\\s*(?:sealed|abstract)?\\s*\\(([^)]*)\\)/i', 'resolution/name-matcher.js');
  const NAMES = literal('/([A-Za-z_][\\w.:\\\\]*)/g', 'resolution/name-matcher.js');
  const SPLIT = literal('/::|\\.|\\\\/', 'resolution/name-matcher.js');
  const META = literal('/^(?:metaclass|object)$/', 'resolution/name-matcher.js');
  // The patterns built from a name, from the reference's templates.
  template('(?<![.\\\\w])(?<!\\\\b(?:procedure|function|constructor|destructor|operator)\\\\s+(?:[\\\\w<>]+\\\\s*\\\\.\\\\s*)*)${name}(?:\\\\s*,\\\\s*&?[A-Za-z_]\\\\w*)*\\\\s*:(?!=)');
  template('\\\\b(?:procedure|function)\\\\s+${name}\\\\b|\\\\b${name}\\\\s*(?:,\\\\s*[A-Za-z_]\\\\w*\\\\s*)*:(?!=)');
  template('(?:^|[^.\\\\w])${name}(?:\\\\s*,\\\\s*&?[A-Za-z_]\\\\w*)*\\\\s*:(?!=)\\\\s*([^;=)]*)');
  template('\\\\bvar\\\\s+${name}\\\\s*:=\\\\s*&?([A-Za-z_][\\\\w.]*)\\\\s*\\\\.\\\\s*create\\\\b');
  template('\\\\bproperty\\\\s+${name}\\\\s*(?:\\\\[[^\\\\]]*\\\\])?\\\\s*:\\\\s*(.*)$');
  template('\\\\b${name}\\\\b(?:\\\\s*,\\\\s*[A-Za-z_]\\\\w*)*\\\\s*,?\\\\s*:(?!=)\\\\s*(.*)$');
  template('\\\\bproperty\\\\s+${escapeRegExp(member.name)}\\\\s*\\\\[');
  template('\\\\b${escapeRegExp(name)}\\\\b');
  const esc = p.escapeRegExp;
  const built = {
    localDeclaration: (n) => new RegExp(`(?<![.\\w])(?<!\\b(?:procedure|function|constructor|destructor|operator)\\s+(?:[\\w<>]+\\s*\\.\\s*)*)${esc(n)}(?:\\s*,\\s*&?[A-Za-z_]\\w*)*\\s*:(?!=)`, 'i'),
    routineDeclares: (n) => new RegExp(`\\b(?:procedure|function)\\s+${esc(n)}\\b|\\b${esc(n)}\\s*(?:,\\s*[A-Za-z_]\\w*\\s*)*:(?!=)`, 'i'),
    localDeclares: (n) => new RegExp(`(?:^|[^.\\w])${esc(n)}(?:\\s*,\\s*&?[A-Za-z_]\\w*)*\\s*:(?!=)\\s*([^;=)]*)`, 'i'),
    localCreated: (n) => new RegExp(`\\bvar\\s+${esc(n)}\\s*:=\\s*&?([A-Za-z_][\\w.]*)\\s*\\.\\s*create\\b`, 'i'),
    declaredProperty: (n) => new RegExp(`\\bproperty\\s+${esc(n)}\\s*(?:\\[[^\\]]*\\])?\\s*:\\s*(.*)$`, 'i'),
    declaredValue: (n) => new RegExp(`\\b${esc(n)}\\b(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*,?\\s*:(?!=)\\s*(.*)$`, 'i'),
    arrayProperty: (n) => new RegExp(`\\bproperty\\s+${esc(n)}\\s*\\[`, 'i'),
    word: (n) => new RegExp(`\\b${esc(n)}\\b`, 'gi'),
  };
  // A name outside ASCII: the port does not read it (not exact).
  const ascii = (s) => /^[\x00-\x7f]*$/.test(s);
  const withName = (f) => (c) => (ascii(c[1]) ? f(c) : '{"notExact":true}');
  const one = (f) => (c) => f(c[0]);
  refs = {
    strip: (c, arg) => J(c[0].replace(STRIPS[arg][0], STRIPS[arg][1])),
    parenless: one((t) => {
      const m = p.PARENLESS.exec(t);
      return m ? list([J(m[1]), J(m[2]), J(m[3]), J(m[4])]) : 'null';
    }),
    inherited: one((t) => {
      const m = p.INHERITED.exec(t);
      return m ? list([J(m[1]), J(m[2]), J(m[3])]) : 'null';
    }),
    dotFollows: one((t) => b(literal('/^\\s*(?:\\^\\s*)?\\./').test(t))),
    groups: one((t) => J(p.pascalParameterGroups(t))),
    range: one((t) => {
      const r = p.pascalParameterRange(t);
      return r ? list([numJ(r[0]), numJ(r[1])]) : 'null';
    }),
    types: one((t) => J(p.pascalParameterTypes(t))),
    groupNames: one((t) => numJ(p.groupNames(t).length)),
    needsArgs: one((t) => b(p.needsArguments({ signature: t }))),
    depthAfter: (c) => numJ(p.conditionDepthAfter(c[0], Number(c[1]))),
    headers: one((t) => {
      const ctx = { getFileLines: () => lines(t) };
      p.headerClassAt('f', 1, ctx);
      return list((p.memos(ctx).headerClasses.get('f') ?? []).map((h) => list([numJ(h.line), J(h.classQn), b(h.routine), J(h.qn)])));
    }),
    forwardHeader: one((t) => {
      const m = literal('/^(\\s*)(?:class\\s+)?(?:procedure|function|constructor|destructor)\\s+([A-Za-z_]\\w*)/i').exec(t);
      return m ? list([numJ(m[1].length), J(m[2])]) : 'null';
    }),
    saysForward: one((t) => b(literal('/\\bforward\\s*;/i').test(t))),
    colonTypeAtEnd: one(group(literal('/:\\s*([A-Za-z_][\\w.]*)\\s*;?\\s*$/'))),
    resultType: one(group(literal('/(?:^|\\))\\s*:\\s*([^;]+?)\\s*;?\\s*$/'))),
    stripFunctionHead: one((t) => J(t.replace(literal('/^\\s*(?:class\\s+)?function\\s+[\\w.<>, ]*?(?=[(:])/i'), ''))),
    typeName: one(group(literal('/^&?([A-Za-z_][\\w.]*)(?![\\w.]|\\s*<)/'))),
    arrayElement: one(group(literal('/^(?:packed\\s+)?array\\s*(?:\\[[^\\]]*\\]\\s*)?of\\s+&?([A-Za-z_][\\w.]*)/i'))),
    genericElement: one(group(literal('/^[A-Za-z_][\\w.]*\\s*<\\s*(?:[^<>]*,\\s*)?&?([A-Za-z_][\\w.]*)\\s*>/'))),
    cast: one(group(literal('/^(?:.*\\S)\\s+as\\s+&?([A-Za-z_][\\w.]*)$/i'))),
    typeTextCore: one((t) => J(t.trim().replace(literal('/^\\^\\s*/'), ''))),
    helperHead: one((t) => {
      const h = p.helperHead({ signature: t });
      return h ? list([J(h.parent), J(h.helped)]) : 'null';
    }),
    classParents: one(group(CLASS_PARENTS)),
    supertypeNames: one((t) => J([...t.matchAll(NAMES)].map((m) => m[1].split(SPLIT).pop()).filter((w) => !META.test(w)))),
    interfaceParent: one(group(literal('/=\\s*(?:disp)?interface\\s*\\(\\s*&?([A-Za-z_][\\w.]*)/i'))),
    objectHead: one((t) => b(literal('/=\\s*(?:packed\\s+)?object\\s*\\(/i').test(t))),
    defaultProperty: one((t) => b(literal('/\\bproperty\\s+\\w+\\s*\\[[^\\]]*\\][^;]*;\\s*default\\s*;/i').test(t))),
    arrayProperty: withName((c) => b(built.arrayProperty(c[1]).test(c[0]))),
    proceduralType: one((t) => b(p.PROCEDURAL_TYPE.test(t))),
    verdictName: one(group(literal('/^(?:type\\s+)?([A-Za-z_][\\w.]*)/i'))),
    rtlName: one((t) => b(literal('/^t\\w*(?:event|proc|method|callback)$/').test(t))),
    aliasTarget: one(group(literal('/=\\s*(?:\\^|class\\s+of\\b)?\\s*([A-Za-z_][\\w.]*)\\s*;/i'))),
    routineKeyword: one((t) => J(ROUTINE_KW.exec(t)?.[1]?.toLowerCase())),
    hasInclude: one((t) => {
      const a = literal('/\\{\\$I(?:NCLUDE)?\\s/i').test(t);
      const c = literal('/\\{\\$i(?:nclude)?\\s/i').test(t);
      if (a !== c) throw new Error('the two include tests differ');
      return b(a);
    }),
    includesIn: one((t) => J([...t.matchAll(literal("/\\{\\$(?:I|INCLUDE)\\s+['\"]?([^'\"}\\s*]+)/gi"))].map((m) => m[1]))),
    usesClauses: one((t) => J([...t.matchAll(literal('/\\buses\\b([^;]*);/gi'))].map((m) => m[1]))),
    directiveWord: one(group(literal('/^\\{\\$(\\w+)/'))),
    triviaEnd: (c) => numJ(p.triviaEnd(c[0], Number(c[1]))),
    withStatements: (c) => {
      const resets = c[1] === '' ? [] : c[1].split(',').map(Number);
      return list(p.scanWithStatements(c[0], resets).map((s) => list([J(s.subjects), numJ(s.start), numJ(s.end), numJ(s.parent)])));
    },
    withSubjectsAt: (c) => {
      const r = p.withSubjectsAt(c[0], Number(c[1]));
      return r ? list([J(r.subjects), numJ(r.end)]) : 'null';
    },
    closingBracket: (c) => numJ(p.closingBracket(c[0], Number(c[1]))),
    subjectLinks: one((t) => {
      const l = p.subjectLinks(t);
      return l ? list(l.map((x) => list([J(x.name), b(x.called), b(x.indexed)]))) : 'null';
    }),
    localDeclaration: withName((c) => b(built.localDeclaration(c[1]).test(c[0]))),
    routineDeclares: withName((c) => b(built.routineDeclares(c[1]).test(c[0]))),
    localDeclares: withName((c) => J(built.localDeclares(c[1]).exec(c[0])?.[1])),
    localCreated: withName((c) => J(built.localCreated(c[1]).exec(c[0])?.[1])),
    declaredProperty: withName((c) => J(built.declaredProperty(c[1]).exec(c[0])?.[1])),
    declaredValue: withName((c) => J(built.declaredValue(c[1]).exec(c[0])?.[1])),
    wordMatches: withName((c) => {
      const re = built.word(c[1]);
      re.lastIndex = Number(c[2]);
      const m = re.exec(c[0]);
      return numJ(m ? m.index : -1);
    }),
    callArgCount: (c) => {
      const r = { referenceName: c[1], line: Number(c[2]), column: Number(c[3]), filePath: 'f', language: 'pascal', referenceKind: 'calls', fromNodeId: '' };
      const v = p.pascalCallArgumentCount(r, { getFileLines: () => lines(c[0]) });
      return v === null ? 'null' : numJ(v);
    },
    saysWith: one((t) => b(literal('/\\bwith\\b/i').test(t))),
    endsSemi: one((t) => b(literal('/;\\s*$/').test(t))),
    endsComma: one((t) => b(literal('/,\\s*$/').test(t))),
    collapse: one((t) => J(t.replace(/\s+/g, ' '))),
    stripAngles: one((t) => J(t.replace(literal('/<[^>]*>/g'), ''))),
    replacePassing: one((t) => J(t.replace(literal('/\\b(?:const|constref|var|out)\\b/gi'), ' '))),
    passedKeyword: one(group(literal('/^\\s*(?:\\[[^\\]]*\\]\\s*)*(const|constref|var|out)\\b/i'))),
    isIdent: one((t) => b(literal('/^[A-Za-z_]\\w*$/').test(t))),
    isDotted: one((t) => b(literal('/^[A-Za-z_][\\w.]*$/').test(t))),
    doubledQuote: one((t) => {
      if (t[0] !== "'") return numJ(-1);
      const src = literal("/\\/\\/.*$|\\{[^}]*\\}|\\(\\*.*?\\*\\)|'(?:[^']|'')*'/g").source;
      const re = new RegExp(src.slice(src.indexOf("'(?:")), 'y');
      re.lastIndex = 0;
      const m = re.exec(t);
      return numJ(m ? m[0].length : -1);
    }),
  };
  return refs;
}

/** The texts each reader takes per case. */
export const ARITY = {
  depthAfter: 2, triviaEnd: 2, withSubjectsAt: 2, closingBracket: 2, withStatements: 2, arrayProperty: 2, localDeclaration: 2,
  routineDeclares: 2, localDeclares: 2, localCreated: 2, declaredProperty: 2, declaredValue: 2, wordMatches: 3, callArgCount: 4,
};
export const arity = (reader) => ARITY[reader] ?? 1;

/** Cases framed for the kernel's step: each text as a u32 count of UTF-16 units, then the units. */
export function frame(cases) {
  let size = 0;
  for (const c of cases) for (const t of c) size += 4 + 2 * t.length;
  const buf = Buffer.alloc(size);
  let at = 0;
  for (const c of cases) {
    for (const t of c) {
      buf.writeUInt32LE(t.length, at);
      at += 4;
      for (let i = 0; i < t.length; i++) {
        buf.writeUInt16LE(t.charCodeAt(i), at);
        at += 2;
      }
    }
  }
  return buf;
}

let kernel;
/** The kernel module (loaded through the engine's own loader). */
export function kernelModule() {
  if (kernel) return kernel;
  const { getKernel } = require(path.join(DIST, 'extraction/kernel/loader.js'));
  kernel = getKernel();
  if (!kernel?.debugResolveLookup) throw new Error('no kernel with debugResolveLookup');
  return kernel;
}

/** The kernel's answers to cases of a reader, each as JSON text. */
export function kernelAnswers(reader, cases, arg = '') {
  const out = JSON.parse(kernelModule().debugResolveLookup(`pascal:${reader}`, frame(cases), arg));
  return out.map((x) => JSON.stringify(x));
}

/** The reference's answers, each as JSON text (normalized as the kernel's are). */
export function referenceAnswers(reader, cases, arg = '') {
  const f = referenceReaders()[reader];
  return cases.map((c) => JSON.stringify(JSON.parse(f(c, arg))));
}

/** Compare a reader on cases: the cases that differ, `[case, reference, kernel]`, at most `limit`. */
export function compare(reader, cases, arg = '', limit = 5) {
  const want = referenceAnswers(reader, cases, arg);
  const got = kernelAnswers(reader, cases, arg);
  const bad = [];
  for (let i = 0; i < cases.length && bad.length < limit; i++) if (want[i] !== got[i]) bad.push([cases[i], want[i], got[i]]);
  let notExact = 0;
  for (const g of got) if (g === '{"notExact":true}') notExact++;
  return { bad, notExact, count: cases.length, differences: want.reduce((n, w, i) => n + (w !== got[i] ? 1 : 0), 0) };
}

/** Every reader, with the strip's ids. */
export const READERS = Object.keys({
  strip: 1, parenless: 1, inherited: 1, dotFollows: 1, groups: 1, range: 1, types: 1, groupNames: 1, needsArgs: 1, depthAfter: 1,
  headers: 1, forwardHeader: 1, saysForward: 1, colonTypeAtEnd: 1, resultType: 1, stripFunctionHead: 1, typeName: 1, arrayElement: 1,
  genericElement: 1, cast: 1, typeTextCore: 1, helperHead: 1, classParents: 1, supertypeNames: 1, interfaceParent: 1, objectHead: 1,
  defaultProperty: 1, arrayProperty: 1, proceduralType: 1, verdictName: 1, rtlName: 1, aliasTarget: 1, routineKeyword: 1, hasInclude: 1,
  includesIn: 1, usesClauses: 1, directiveWord: 1, triviaEnd: 1, withStatements: 1, withSubjectsAt: 1, closingBracket: 1, subjectLinks: 1,
  localDeclaration: 1, routineDeclares: 1, localDeclares: 1, localCreated: 1, declaredProperty: 1, declaredValue: 1, wordMatches: 1,
  callArgCount: 1, saysWith: 1, endsSemi: 1, endsComma: 1, collapse: 1, stripAngles: 1, replacePassing: 1, passedKeyword: 1, isIdent: 1,
  isDotted: 1, doubledQuote: 1,
});
export const STRIP_IDS = ['locals', 'routine', 'comments', 'property', 'result', 'head', 'alias', 'clean'];
