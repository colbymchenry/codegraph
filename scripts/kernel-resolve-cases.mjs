// The cases the native kernel's resolution functions are held to
// (docs/design/kernel-resolution.md): writes __tests__/fixtures/kernel-resolve/cases.json,
// read by the Rust unit tests (codegraph-kernel/src/resolve/mod.rs) and by
// __tests__/kernel-resolve-parity.test.ts. Every expectation is the answer of
// the TypeScript reference function, run here; none is written by hand.
//
//   npm run build && node scripts/kernel-resolve-cases.mjs [--tmp <folder>]
//
// Two kinds of case:
//  - written: a reference and a small context given as data (nodes, files,
//    superclasses, the answers of resolveCppAliasedType), for the shapes the
//    reference's own tests and its edges call for;
//  - recorded: small projects shaped like the reference modules' own tests are
//    indexed, and every reference of their files is run through the reference
//    function on the resolver's own context, wrapped to record each answer it
//    gives; the case is the reference, the recorded answers and the result.
//
// `dataContext(data)` is the context a case's data makes, for the reference;
// codegraph-kernel/src/resolve/data_context.rs makes the same for the port.
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const OUT = join(repo, '__tests__/fixtures/kernel-resolve/cases.json');
const SEP = '\u0001';

/** The context a case's data makes (the mirror of data_context.rs). */
export function dataContext(data) {
  const answers = data.answers ?? {};
  const has = (k) => Object.prototype.hasOwnProperty.call(answers, k);
  const recorded = (member, args) => {
    const k = [member, ...args].join(SEP);
    return has(k) ? { value: answers[k] } : null;
  };
  const nodes = data.nodes ?? [];
  const files = data.files ?? {};
  const exists = new Set(data.exists ?? []);
  const supers = data.superclasses ?? {};
  const byId = (id) => nodes.find((n) => n.id === id);
  const superList = (id) => (supers[id] ?? []).map(byId).filter(Boolean);
  const readFile = (f) => {
    const r = recorded('readFile', [f]);
    if (r) return r.value;
    return Object.prototype.hasOwnProperty.call(files, f) ? files[f] : null;
  };
  const nodesOf = (member, args, model) => recorded(member, args)?.value ?? model();
  const ctx = {
    getNodesInFile: (f) => nodesOf('getNodesInFile', [f], () => nodes.filter((n) => n.filePath === f)),
    getNodesByName: (name) => nodesOf('getNodesByName', [name], () => nodes.filter((n) => n.name === name)),
    getNodesByQualifiedName: (q) => nodesOf('getNodesByQualifiedName', [q], () => nodes.filter((n) => n.qualifiedName === q)),
    getNodesByKind: (k) => nodes.filter((n) => n.kind === k),
    getNodesByLowerName: (l) => nodes.filter((n) => n.name.toLowerCase() === l.toLowerCase()),
    fileExists: (f) => {
      const r = recorded('fileExists', [f]);
      return r ? r.value : exists.has(f) || Object.prototype.hasOwnProperty.call(files, f);
    },
    readFile,
    getFileLines: (f) => {
      const r = recorded('getFileLines', [f]);
      if (r) return r.value;
      const t = readFile(f);
      return t === null ? null : t.split(/\r?\n/);
    },
    getSuperclassNodes: (id) => nodesOf('getSuperclassNodes', [id], () => superList(id)),
    getSupertypeNodes: (id) => superList(id),
    getNodeById: (id) => {
      const r = recorded('getNodeById', [id]);
      return r ? r.value : byId(id) ?? null;
    },
    getProjectRoot: () => '/project',
    getAllFiles: () => Object.keys(files).sort(),
    // `importMappings` and `reExports` by file, as data_context.rs reads them (resolveViaImport's cases).
    getImportMappings: (f) => (data.importMappings?.[f] ?? []).map((m) => ({ isDefault: false, isNamespace: false, ...m })),
    getReExports: (f) => data.reExports?.[f] ?? [],
    getExportedNodesInFile: (f) => nodes.filter((n) => n.filePath === f && n.isExported === true),
    getNodesInFileNamed: (f, name) => nodes.filter((n) => n.filePath === f && n.name === name),
    fileContains: (f, needle) => Object.prototype.hasOwnProperty.call(files, f) && files[f].includes(needle),
    getPhpWebRoot: () => null,
    // pascal-scope.ts reads: the names of a language's nodes of some kinds, a kind's nodes as a stream, and the node cache's hand-over (nothing kept here).
    getNodeNamesOfKinds: (language, kinds) => nodes.filter((n) => n.language === language && kinds.includes(n.kind)).map((n) => n.name),
    iterateNodesByKind: (k) => nodes.filter((n) => n.kind === k),
    rememberNode: () => {},
  };
  for (const m of data.lacks ?? []) delete ctx[m];
  return ctx;
}

/** A context that records what `inner` answers, by member and arguments (a node's `updatedAt`, the time it was indexed, as 0: no function reads it, and the cases stay the same from one run to the next). */
function recording(inner, answers) {
  const out = {};
  for (const key of Object.keys(inner)) {
    const f = inner[key];
    if (typeof f !== 'function') continue;
    out[key] = (...args) => {
      const value = f(...args);
      const k = [key, ...args].join(SEP);
      if (!(k in answers) && args.every((a) => typeof a === 'string')) answers[k] = value === undefined ? null : JSON.parse(JSON.stringify(value, (field, v) => (field === 'updatedAt' ? 0 : v)));
      return value;
    };
  }
  return out;
}

/** The expectation an answer of the reference makes. */
export function outcomeJson(v) {
  if (v === undefined) return { outcome: 'undefined' };
  if (v === null) return { outcome: 'null' };
  if (typeof v === 'boolean') return { outcome: String(v) };
  const { original: _original, ...result } = v;
  // `edgeKind` and `metadata` since pascal-scope.ts: a paren-less name links a call or a method pointer.
  const extra = Object.keys(result).filter((k) => !['targetNodeId', 'confidence', 'resolvedBy', 'edgeKind', 'metadata'].includes(k));
  if (extra.length) throw new Error(`a result field the fixtures do not carry: ${extra}`);
  return { outcome: 'result', result };
}

function node(id, kind, name, qualifiedName, filePath, language, startLine, endLine, extra = {}) {
  return { id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0, ...extra };
}

function ref(referenceName, filePath, language, line, column, fromNodeId, referenceKind = 'calls') {
  return { fromNodeId, referenceName, referenceKind, line, column, filePath, language };
}

/** The written cases: [function, title, reference, context data]. */
function writtenCases() {
  const cases = [];
  // ---- isJsSuperCallSite / matchJsSuperCall ----
  const base = node('class:base', 'class', 'Base', 'Base', 'src/a.ts', 'typescript', 1, 8);
  const run = node('method:base.run', 'method', 'run', 'Base::run', 'src/a.ts', 'typescript', 2, 2);
  const runOverload = node('method:base.run0', 'method', 'run', 'Base::run', 'src/a.ts', 'typescript', 2, 2, { startColumn: 0 });
  const runBody = node('method:base.run1', 'method', 'run', 'Base::run', 'src/a.ts', 'typescript', 3, 3, { startColumn: 2 });
  const sRun = node('method:base.srun', 'method', 'run', 'Base::run', 'src/a.ts', 'typescript', 4, 4, { isStatic: true });
  const child = node('class:child', 'class', 'Child', 'Child', 'src/a.ts', 'typescript', 10, 20);
  const childRun = node('method:child.run', 'method', 'run', 'Child::run', 'src/a.ts', 'typescript', 11, 13);
  const childStatic = node('method:child.make', 'method', 'make', 'Child::make', 'src/a.ts', 'typescript', 14, 14, { isStatic: true });
  const arrow = node('function:child.run.go', 'function', 'go', 'Child::run::go', 'src/a.ts', 'typescript', 12, 12);
  const field = node('property:child.later', 'property', 'later', 'Child::later', 'src/a.ts', 'typescript', 15, 15);
  const text = [
    'class Base {', '  run() {}', '  run(x) {}', '  static run() {}', '', '', '', '}', '',
    'class Child extends Base {', '  run() {', '    const go = () => super.run(); return super.run();', '  }',
    '  static make() { return super.run(); }', '  later = () => super.run();', '  s = "class" /* class */; x() { super.run(); }',
    '  y() {', '    super', '      .run();', '  }', '  make2() { return class extends Base { run() { super.run(); } }; }', '',
  ].join('\n');
  /** The column of the `nth` `super` written on `line`. */
  const col = (line, nth = 0) => {
    let at = -1;
    for (let i = 0; i <= nth; i++) at = text.split('\n')[line - 1].indexOf('super', at + 1);
    return at;
  };
  const jsCtx = (extra = {}) => ({ nodes: [base, run, child, childRun, childStatic, arrow, field], files: { 'src/a.ts': text }, superclasses: { 'class:child': ['class:base'] }, ...extra });
  const sup = (name, line, column, from, extra = {}) => ['matchJsSuperCall', name, ref('run', 'src/a.ts', 'typescript', line, column, from), jsCtx(extra)];
  cases.push(sup('a super call in an override reaches the parent', 12, col(12, 1), 'method:child.run'));
  cases.push(sup('an arrow function in a member is the member\'s', 12, col(12), 'function:child.run.go'));
  cases.push(sup('a static member reaches a static method (none here: null)', 14, col(14), 'method:child.make'));
  cases.push(sup('a static member reaches the static method', 14, col(14), 'method:child.make', { nodes: [base, run, sRun, child, childRun, childStatic] }));
  cases.push(sup('an arrow field', 15, col(15), 'property:child.later'));
  cases.push(sup('a column that does not start `super`', 12, col(12, 1) - 1, 'method:child.run'));
  cases.push(sup('a line past the file', 99, 0, 'method:child.run'));
  cases.push(sup('line 0', 0, 0, 'method:child.run'));
  cases.push(sup('a negative column', 12, -5, 'method:child.run'));
  cases.push(sup('a fractional line', 12.5, col(12, 1), 'method:child.run'));
  cases.push(sup('no getSuperclassNodes', 12, col(12, 1), 'method:child.run', { lacks: ['getSuperclassNodes'] }));
  cases.push(sup('no getNodeById', 12, col(12, 1), 'method:child.run', { lacks: ['getNodeById'] }));
  cases.push(sup('no getFileLines: readFile split', 12, col(12, 1), 'method:child.run', { lacks: ['getFileLines'] }));
  cases.push(sup('an unknown caller', 12, col(12, 1), 'method:nobody'));
  cases.push(sup('no superclass edge: null', 12, col(12, 1), 'method:child.run', { superclasses: {} }));
  cases.push(sup('the body of an overload, which comes last', 12, col(12, 1), 'method:child.run', { nodes: [base, runOverload, runBody, child, childRun] }));
  cases.push(sup('a member after a string and a comment holding `class`', 16, col(16), 'method:child.x', {
    nodes: [base, run, child, node('method:child.x', 'method', 'x', 'Child::x', 'src/a.ts', 'typescript', 16, 16, { startColumn: 27 })],
  }));
  cases.push(['matchJsSuperCall', 'a string and a comment holding `class` in the member\'s span', ref('run', 'src/a.ts', 'typescript', 16, col(16), 'method:child.x2'), jsCtx({
    nodes: [base, run, child, node('method:child.x2', 'method', 'x2', 'Child::x2', 'src/a.ts', 'typescript', 16, 16, { startColumn: 0 })],
  })]);
  cases.push(sup('a class expression\'s super call is not the member\'s', 21, col(21), 'method:child.make2', {
    nodes: [base, run, child, node('method:child.make2', 'method', 'make2', 'Child::make2', 'src/a.ts', 'typescript', 21, 21, { startColumn: 2 })],
  }));
  cases.push(sup('a call split over two lines', 18, col(18), 'method:child.y', {
    nodes: [base, run, child, node('method:child.y', 'method', 'y', 'Child::y', 'src/a.ts', 'typescript', 17, 20)],
  }));
  cases.push(['matchJsSuperCall', 'a cycle in the ancestry ends', ref('run', 'src/a.ts', 'typescript', 12, col(12, 1), 'method:child.run'), jsCtx({
    nodes: [base, child, childRun], superclasses: { 'class:child': ['class:base'], 'class:base': ['class:child'] },
  })]);
  const chain = [child, childRun];
  const supersChain = { 'class:child': ['class:c0'] };
  for (let i = 0; i < 10; i++) {
    chain.push(node(`class:c${i}`, 'class', `C${i}`, `C${i}`, 'src/a.ts', 'typescript', 30 + i, 30 + i));
    if (i < 9) supersChain[`class:c${i}`] = [`class:c${i + 1}`];
  }
  chain.push(node('method:c7.run', 'method', 'run', 'C7::run', 'src/a.ts', 'typescript', 37, 37));
  chain.push(node('method:c9.run', 'method', 'run', 'C9::run', 'src/a.ts', 'typescript', 39, 39));
  cases.push(['matchJsSuperCall', 'an ancestor eight levels up', ref('run', 'src/a.ts', 'typescript', 12, col(12, 1), 'method:child.run'), jsCtx({ nodes: chain, superclasses: supersChain })]);
  cases.push(['matchJsSuperCall', 'past eight levels: null', ref('run', 'src/a.ts', 'typescript', 12, col(12, 1), 'method:child.run'), jsCtx({ nodes: chain.filter((n) => n.id !== 'method:c7.run'), superclasses: supersChain })]);
  cases.push(['matchJsSuperCall', 'a parent of another language is no parent', ref('run', 'src/a.ts', 'typescript', 12, col(12, 1), 'method:child.run'), jsCtx({
    nodes: [{ ...base, language: 'python' }, run, child, childRun],
  })]);
  cases.push(['matchJsSuperCall', 'CRLF lines', ref('run', 'src/b.js', 'javascript', 3, 4, 'method:b.run'), {
    nodes: [node('class:b', 'class', 'B', 'B', 'src/b.js', 'javascript', 1, 5), node('method:b.run', 'method', 'run', 'B::run', 'src/b.js', 'javascript', 2, 4), node('class:a', 'class', 'A', 'A', 'src/a.js', 'javascript', 1, 3), node('method:a.run', 'method', 'run', 'A::run', 'src/a.js', 'javascript', 2, 2)],
    files: { 'src/b.js': 'class B extends A {\r\n  run() {\r\n    super\r\n .run();\r\n  }\r\n}\r\n' },
    superclasses: { 'class:b': ['class:a'] },
  }]);
  cases.push(['matchJsSuperCall', 'not a call', { ...ref('run', 'src/a.ts', 'typescript', 12, col(12, 1), 'method:child.run'), referenceKind: 'references' }, jsCtx()]);
  cases.push(['matchJsSuperCall', 'not an identifier', ref('a.run', 'src/a.ts', 'typescript', 12, 49, 'method:child.run'), jsCtx()]);
  cases.push(['matchJsSuperCall', 'not a JS language', { ...ref('run', 'src/a.ts', 'python', 12, 49, 'method:child.run') }, jsCtx()]);
  cases.push(['matchJsSuperCall', 'a non-ASCII line before the call', ref('run', 'src/u.ts', 'typescript', 3, 8, 'method:u.run'), {
    nodes: [node('class:u', 'class', 'U', 'U', 'src/u.ts', 'typescript', 1, 5), node('method:u.run', 'method', 'run', 'U::run', 'src/u.ts', 'typescript', 2, 4), node('class:a', 'class', 'A', 'A', 'src/a.ts', 'typescript', 1, 3), node('method:a.run', 'method', 'run', 'A::run', 'src/a.ts', 'typescript', 2, 2)],
    files: { 'src/u.ts': 'class U extends A {\n  run() { const s = "é😀";\n  /*😀*/super.run();\n  }\n}\n' },
    superclasses: { 'class:u': ['class:a'] },
  }]);
  for (const [title, line, column] of [['super at the column', 12, col(12, 1)], ['no super at the column', 12, 0], ['split over lines', 18, col(18)], ['an empty line', 9, 0], ['a line past the end', 50, 0]]) {
    cases.push(['isJsSuperCallSite', title, ref('run', 'src/a.ts', 'typescript', line, column, 'method:child.run'), jsCtx()]);
  }
  cases.push(['isJsSuperCallSite', 'a file that cannot be read', ref('run', 'src/none.ts', 'typescript', 1, 0, 'x'), jsCtx()]);

  // ---- isCppConstructorRef / matchCppConstructor ----
  const cpp = (id, kind, name, qn, extra = {}) => node(id, kind, name, qn, 'w.cpp', 'cpp', 1, 1, extra);
  for (const name of ['ns::T::T/1', '::T::T/0', 'T/1', 'a::b/c/12', 'ns::T::/1', 'a:::b/1', 'ns::T::T/', 'x::y']) {
    cases.push(['isCppConstructorRef', name, ref(name, 'w.cpp', 'cpp', 1, 0, 'f'), {}]);
  }
  cases.push(['isCppConstructorRef', 'not C++', ref('ns::T::T/1', 'w.c', 'c', 1, 0, 'f'), {}]);
  cases.push(['isCppConstructorRef', 'not a call', { ...ref('ns::T::T/1', 'w.cpp', 'cpp', 1, 0, 'f'), referenceKind: 'instantiates' }, {}]);
  const widget = cpp('struct:w', 'struct', 'Widget', 'Widget');
  const ctor = (id, sig, qn = 'Widget::Widget', line = 1) => node(id, 'method', qn.split('::').pop(), qn, 'w.cpp', 'cpp', line, line, sig === undefined ? {} : { signature: sig });
  const caller = cpp('function:use', 'function', 'use', 'use');
  const ctx = (nodes, extra = {}) => ({ nodes: [caller, ...nodes], ...extra });
  const mk = (title, name, nodes, extra) => ['matchCppConstructor', title, ref(name, 'w.cpp', 'cpp', 1, 0, 'function:use'), ctx(nodes, extra)];
  cases.push(mk('the one admitting overload', 'Widget::Widget/1', [widget, ctor('m:0', '()', undefined, 1), ctor('m:1', '(int value)', undefined, 2), ctor('m:2', '(int a, int b)', undefined, 3)]));
  cases.push(mk('defaults widen a range: two admit', 'Widget::Widget/1', [widget, ctor('m:1', '(int value)', undefined, 2), ctor('m:2', '(int a, int b = 2)', undefined, 3)]));
  cases.push(mk('a default constructor', 'Widget::Widget/0', [widget, ctor('m:0', '()'), ctor('m:1', '(int value)', undefined, 2)]));
  cases.push(mk('void parameters', 'Widget::Widget/0', [widget, ctor('m:0', '(void)')]));
  cases.push(mk('a variadic constructor', 'Widget::Widget/5', [widget, ctor('m:0', '(const char* f, ...)')]));
  cases.push(mk('a prototype and its definition merge; the definition wins', 'Widget::Widget/0', [widget, ctor('m:p', '(int v = 7);', undefined, 1), ctor('m:d', '(int renamed)', undefined, 2)]));
  cases.push(mk('two prototypes, no definition', 'Widget::Widget/1', [widget, ctor('m:p', '(int v);', undefined, 1), ctor('m:q', '(int w);', undefined, 2)]));
  cases.push(mk('an initializer_list overload declines', 'Widget::Widget/1', [widget, ctor('m:0', '(std::initializer_list<int> l)'), ctor('m:1', '(int v)', undefined, 2)]));
  cases.push(mk('a signature that cannot be read declines', 'Widget::Widget/1', [widget, ctor('m:0', 'int v')]));
  cases.push(mk('a constructor without a signature', 'Widget::Widget/1', [widget, ctor('m:0', undefined)]));
  cases.push(mk('a comparison in a default declines', 'Widget::Widget/1', [widget, ctor('m:0', '(bool b = a == c)')]));
  cases.push(mk('an aggregate: no constructor', 'Widget::Widget/0', [widget]));
  cases.push(mk('no type of the name', 'Widget::Widget/0', []));
  cases.push(mk('a name that is not its type\'s', 'Widget::Other/0', [widget]));
  cases.push(mk('nested template commas', 'Widget::Widget/2', [widget, ctor('m:0', '(std::map<K, V> m, int (*cb)(int, int))'), ctor('m:1', '(int a)', undefined, 2)]));
  cases.push(mk('unnamed built-in types', 'Widget::Widget/1', [widget, ctor('m:0', '(unsigned int)'), ctor('m:1', '(unsigned int value)', undefined, 2)]));
  cases.push(mk('a quoted comma in a default', 'Widget::Widget/1', [widget, ctor('m:0', "(char c = ',', int d = 1)")]));
  cases.push(mk('a type of another language', 'Widget::Widget/0', [{ ...widget, language: 'c' }, ctor('m:0', '()')]));
  const ns = (id, kind, qn, extra) => node(id, kind, qn.split('::').pop(), qn, 'ns.cpp', 'cpp', 1, 1, extra);
  const nsCaller = ns('function:second.use', 'function', 'second::local_use');
  cases.push(['matchCppConstructor', 'the lexical namespace first', ref('Widget::Widget/0', 'ns.cpp', 'cpp', 1, 0, 'function:second.use'), {
    nodes: [nsCaller, ns('s:1', 'struct', 'first::Widget'), ns('m:1', 'method', 'first::Widget::Widget', { signature: '()' }), ns('s:2', 'struct', 'second::Widget'), ns('m:2', 'method', 'second::Widget::Widget', { signature: '()' })],
  }]);
  cases.push(['matchCppConstructor', 'a global spelling is global only', ref('::Widget::Widget/0', 'ns.cpp', 'cpp', 1, 0, 'function:second.use'), {
    nodes: [nsCaller, ns('s:0', 'struct', 'Widget'), ns('m:0', 'method', 'Widget::Widget', { signature: '()' }), ns('s:2', 'struct', 'second::Widget'), ns('m:2', 'method', 'second::Widget::Widget', { signature: '()' })],
  }]);
  cases.push(['matchCppConstructor', 'a union', ref('Value::Value/0', 'ns.cpp', 'cpp', 1, 0, 'function:second.use'), {
    nodes: [nsCaller, ns('u:0', 'union', 'Value'), ns('m:0', 'method', 'Value::Value', { signature: '()' })],
  }]);
  const alias = ['typedef Wide Table;', 'struct Wide { Wide() {} Wide(int a) {} };', 'void use() { Table t(1); }', ''].join('\n');
  cases.push(['matchCppConstructor', 'a type named through a typedef', ref('Table::Table/1', 'al.cpp', 'cpp', 3, 13, 'function:al.use'), {
    nodes: [
      node('type_alias:table', 'type_alias', 'Table', 'Table', 'al.cpp', 'cpp', 1, 1, { startColumn: 0, endColumn: 19 }),
      node('struct:wide', 'struct', 'Wide', 'Wide', 'al.cpp', 'cpp', 2, 2, { endColumn: 41 }),
      node('method:wide0', 'method', 'Wide', 'Wide::Wide', 'al.cpp', 'cpp', 2, 2, { startColumn: 14, signature: '()' }),
      node('method:wide1', 'method', 'Wide', 'Wide::Wide', 'al.cpp', 'cpp', 2, 2, { startColumn: 25, signature: '(int a)' }),
      node('function:al.use', 'function', 'use', 'use', 'al.cpp', 'cpp', 3, 3),
    ],
    files: { 'al.cpp': alias },
  }]);
  cases.push(['matchCppConstructor', 'a name with a line feed before its last `::`', ref('a\nb::T::T/0', 'w.cpp', 'cpp', 1, 0, 'function:use'), ctx([widget])]);

  // ---- matchShopifyThemeFile ----
  const liquidFile = (path) => node(`file:${path}`, 'file', path.split('/').pop(), path, path, 'liquid', 1, 1);
  const theme = {
    nodes: [liquidFile('snippets/price.liquid'), liquidFile('themes/a/snippets/price.liquid'), liquidFile('themes/a/sections/header.liquid'), liquidFile('themes/b/sections/header-group.json')],
    exists: ['layout/theme.liquid', 'themes/a/config/settings_schema.json', 'themes/b/layout/theme.liquid'],
  };
  const sh = (title, name, from, extra = {}) => ['matchShopifyThemeFile', title, { ...ref(name, from, 'liquid', 1, 0, `file:${from}`), referenceKind: 'references' }, { ...theme, ...extra }];
  cases.push(sh('a snippet of the root theme', 'snippets/price.liquid', 'sections/main.liquid'));
  cases.push(sh('a snippet of a nested theme', 'snippets/price.liquid', 'themes/a/sections/main.liquid'));
  cases.push(sh('a theme missing the snippet: null', 'snippets/price.liquid', 'themes/b/sections/main.liquid'));
  cases.push(sh('a section group', 'sections/header-group.json', 'themes/b/templates/index.json'));
  cases.push(sh('a file in no theme', 'snippets/price.liquid', 'other/x.liquid'));
  cases.push(sh('not a section or snippet', 'blocks/x.liquid', 'sections/main.liquid'));
  cases.push(sh('upper-case folders count', 'snippets/price.liquid', 'themes/a/SECTIONS/main.liquid'));
  cases.push(sh('the nearest folder first', 'snippets/price.liquid', 'themes/a/snippets/sections/x.liquid'));
  cases.push(['matchShopifyThemeFile', 'not Liquid', { ...ref('snippets/price.liquid', 'sections/main.liquid', 'json', 1, 0, 'f'), referenceKind: 'references' }, theme]);

  // ---- resolveViaImport (the shapes of its reference tests that call no host helper) ----
  const fileOf = (path, language) => node(`file:${path}`, 'file', path.split('/').pop(), path, path, language, 1, 1);
  const fn = (name, path, language, line = 1, extra = {}) => node(`function:${path}:${name}`, 'function', name, name, path, language, line, line, { isExported: true, ...extra });
  const imp = (localName, exportedName, source, extra = {}) => ({ localName, exportedName, source, isDefault: false, isNamespace: false, ...extra });
  const ts = {
    nodes: [
      fileOf('src/util.ts', 'typescript'), fn('helper', 'src/util.ts', 'typescript'), fn('other', 'src/util.ts', 'typescript', 2),
      fileOf('src/index.ts', 'typescript'), fileOf('src/barrel.ts', 'typescript'),
      fileOf('src/page.ts', 'typescript'), fn('loader', 'src/page.ts', 'typescript', 1), fn('Page', 'src/page.ts', 'typescript', 2),
      fileOf('src/use.ts', 'typescript'),
    ],
    files: {
      'src/util.ts': 'export function helper() {}\nexport function other() {}\n',
      'src/index.ts': "export * from './util';\n",
      'src/barrel.ts': "export { helper as aid } from './util';\n",
      'src/page.ts': 'export function loader() {}\nexport default function Page() {}\n',
      'src/use.ts': "import { helper } from './util';\nimport { other } from './index';\nimport { aid } from './barrel';\nimport Page from './page';\nimport * as u from './util';\n",
    },
    importMappings: {
      'src/use.ts': [imp('helper', 'helper', './util'), imp('other', 'other', './index'), imp('aid', 'aid', './barrel'), imp('Page', 'default', './page', { isDefault: true }), imp('u', '*', './util', { isNamespace: true })],
    },
    reExports: {
      'src/index.ts': [{ kind: 'wildcard', source: './util' }],
      'src/barrel.ts': [{ kind: 'named', exportedName: 'aid', originalName: 'helper', source: './util' }],
    },
  };
  const v = (title, name, kind = 'calls', data = ts, from = 'src/use.ts', language = 'typescript') => ['resolveViaImport', title, ref(name, from, language, 1, 0, `file:${from}`, kind), data];
  cases.push(v('a named import', 'helper'));
  cases.push(v('through an `export *` barrel', 'other'));
  cases.push(v('through a renamed re-export', 'aid'));
  cases.push(v("a default import: the statement's declaration, not the first export", 'Page'));
  cases.push(v("a namespace import's member", 'u.other'));
  cases.push(v('a namespace import, as an import: the module file', 'u', 'imports'));
  cases.push(v('a module path, as an import: its file', './util', 'imports'));
  cases.push(v('a name nothing binds: null', 'nothing'));
  cases.push(v('a member the module does not export: null', 'u.missing'));
  const c = {
    nodes: [fileOf('src/util.h', 'c'), fileOf('src/main.c', 'c'), fileOf('lib/util.h', 'c')],
    files: { 'src/util.h': 'int util(void);\n', 'src/main.c': '#include "util.h"\n', 'lib/util.h': 'int util(void);\n' },
  };
  cases.push(v('a C include: the header beside the file first', 'util.h', 'imports', c, 'src/main.c', 'c'));
  cases.push(v('a C include of no project file: null', 'stdio.h', 'imports', c, 'src/main.c', 'c'));
  const lua = { nodes: [fileOf('lua/a/b.lua', 'lua'), fileOf('lua/init.lua', 'lua')], files: { 'lua/a/b.lua': 'return {}\n', 'lua/init.lua': 'local b = require("a.b")\n' } };
  cases.push(v('a Lua require by a dotted path', 'a.b', 'imports', lua, 'lua/init.lua', 'lua'));
  const php = { nodes: [fileOf('web/inc/db.php', 'php'), fileOf('web/index.php', 'php')], files: { 'web/inc/db.php': '<?php\n', 'web/index.php': '<?php\n' } };
  cases.push(v('a PHP include beside the file', './inc/db.php', 'imports', php, 'web/index.php', 'php'));
  cases.push(v('a PHP include anchored to its folder takes no extension: null', './inc/db', 'imports', php, 'web/index.php', 'php'));
  const nix = { nodes: [fileOf('nix/x.nix', 'nix'), fileOf('nix/default.nix', 'nix')], files: { 'nix/x.nix': '{ }: { }\n', 'nix/default.nix': 'import ./x.nix\n' } };
  cases.push(v('a Nix path import', './x.nix', 'imports', nix, 'nix/default.nix', 'nix'));
  cases.push(v('a Nix channel is no path: null', '<nixpkgs>', 'imports', nix, 'nix/default.nix', 'nix'));
  // A class's static member in a namespace merged with an imported function (`typeMemberIn` to
  // `containerMember`). An index settles `f.K.sm()` before resolveViaImport is asked, so only data reaches it.
  const merged = {
    nodes: [
      fileOf('src/merged.ts', 'typescript'), fn('f', 'src/merged.ts', 'typescript', 1),
      node('class:src/merged.ts:K', 'class', 'K', 'K', 'src/merged.ts', 'typescript', 3, 5, { isExported: true }),
      node('method:src/merged.ts:K.sm', 'method', 'sm', 'K::sm', 'src/merged.ts', 'typescript', 4, 4, { isStatic: true }),
      node('method:src/merged.ts:K.im', 'method', 'im', 'K::im', 'src/merged.ts', 'typescript', 5, 5),
      fileOf('src/use.ts', 'typescript'),
    ],
    files: {
      'src/merged.ts': 'export function f() { return 1; }\nexport namespace f {\n  export class K {\n    static sm() { return 2; }\n    im() { return 3; } }\n}\n',
      'src/use.ts': "import { f } from './merged';\nf.K.sm();\n",
    },
    importMappings: { 'src/use.ts': [imp('f', 'f', './merged')] },
  };
  cases.push(v("a class's static member in a namespace merged with an imported function (containerMember)", 'f.K.sm', 'calls', merged));
  cases.push(v('the same class, an instance member', 'f.K.im', 'calls', merged));
  cases.push(v('the same class, a member it does not have: null', 'f.K.none', 'calls', merged));
  cases.push(v('the class itself', 'f.K', 'calls', merged));
  // An import mapping that names `default` without being a default import (`hasEsmDefaultExport`, at the
  // top of the walk). The extractor writes `import { default as X }` as a default import, so only data reaches it.
  const namedDefault = (text) => ({
    nodes: [fileOf('src/m.ts', 'typescript'), fn('helper', 'src/m.ts', 'typescript', 1), fn('Main', 'src/m.ts', 'typescript', 2), fileOf('src/use.ts', 'typescript')],
    files: { 'src/m.ts': text, 'src/use.ts': "import { default as Main } from './m';\nMain();\n" },
    importMappings: { 'src/use.ts': [imp('Main', 'default', './m')] },
  });
  cases.push(v("`default` named, not a default import: the module's own `export default` (hasEsmDefaultExport)", 'Main', 'calls', namedDefault('export function helper() { return 0; }\nexport default function Main() { return 1; }\n')));
  cases.push(v('the same, a module that writes no `export default`: null', 'Main', 'calls', namedDefault('export function helper() { return 0; }\nexport function Main() { return 1; }\n')));
  // ---- resolveSwiftTypePathCall ----
  // A path of nested types, an extension's member, a module qualifier, a reducer's generated
  // `State` / `Action`, and paths that fit nothing or two types.
  for (const reducer of ['@Reducer\n', '']) {
    const files = {
      'S/API.swift': 'enum API {\n  enum PackageController {\n    enum GetRoute {\n      static func query() {}\n      struct Model {}\n    }\n  }\n}\n',
      'S/Ext.swift': 'extension API.PackageController.GetRoute {\n  static func helper() {}\n}\n',
      'S/Feature.swift': `${reducer}enum Path {\n  case detail(D)\n}\n`,
      'S/Status.swift': 'struct HTTPStatus {\n  static let ok = 1\n}\n',
    };
    const at = reducer ? 1 : 0;
    const nodes = [
      node('enum:api', 'enum', 'API', 'API', 'S/API.swift', 'swift', 1, 8), node('enum:pc', 'enum', 'PackageController', 'API::PackageController', 'S/API.swift', 'swift', 2, 7),
      node('enum:gr', 'enum', 'GetRoute', 'API::PackageController::GetRoute', 'S/API.swift', 'swift', 3, 6), node('method:query', 'method', 'query', 'API::PackageController::GetRoute::query', 'S/API.swift', 'swift', 4, 4),
      node('struct:model', 'struct', 'Model', 'API::PackageController::GetRoute::Model', 'S/API.swift', 'swift', 5, 5),
      node('class:gr.ext', 'class', 'GetRoute', 'GetRoute', 'S/Ext.swift', 'swift', 1, 3), node('method:helper', 'method', 'helper', 'GetRoute::helper', 'S/Ext.swift', 'swift', 2, 2),
      node('enum:path', 'enum', 'Path', 'Path', 'S/Feature.swift', 'swift', 1 + at, 3 + at), node('member:detail', 'enum_member', 'detail', 'Path::detail', 'S/Feature.swift', 'swift', 2 + at, 2 + at),
      node('struct:status', 'struct', 'HTTPStatus', 'HTTPStatus', 'S/Status.swift', 'swift', 1, 3), node('property:ok', 'property', 'ok', 'HTTPStatus::ok', 'S/Status.swift', 'swift', 2, 2),
    ];
    const other = [...nodes, node('method:other.query', 'method', 'query', 'Other::GetRoute::query', 'S/Other.swift', 'swift', 1, 1)];
    const call = (title, name, data = { nodes, files }) => cases.push(['resolveSwiftTypePathCall', `${title}${reducer ? ' (@Reducer)' : ''}`, ref(name, 'S/Use.swift', 'swift', 1, 0, ''), data]);
    call('a static method on a path of nested types', 'API.PackageController.GetRoute.query');
    call('a nested type constructed', 'API.PackageController.GetRoute.Model');
    call('a path shortened by its namespace', 'PackageController.GetRoute.query');
    call('a member of an extension of the path', 'API.PackageController.GetRoute.helper');
    call('a module qualifier', 'Vapor.HTTPStatus.ok');
    call('a reducer\'s State case', 'Path.State.detail');
    call('a reducer\'s Action case', 'Path.Action.detail');
    call('nothing on the path', 'API.Missing.call');
    call('two types on the path', 'GetRoute.query', { nodes: other, files });
  }

  // ---- The matchers of the rest of the import resolver (no host helper on these shapes) ----
  const jvm = {
    nodes: [
      node('class:Strings', 'class', 'Strings', 'com.acme::Strings', 'lib/Strings.java', 'java', 1, 3),
      node('file:lib/Utils.kt', 'file', 'Utils.kt', 'lib/Utils.kt', 'lib/Utils.kt', 'kotlin', 1, 3),
      node('ns:lib/Utils.kt', 'namespace', 'com.acme', 'com.acme', 'lib/Utils.kt', 'kotlin', 1, 3),
      node('class:Clock:common', 'class', 'Clock', 'com.k::Clock', 'k/src/commonMain/kotlin/Clock.kt', 'kotlin', 1, 1, { decorators: ['expect'] }),
      node('class:Clock:android', 'class', 'Clock', 'com.k::Clock', 'k/src/androidMain/kotlin/Clock.kt', 'kotlin', 1, 1, { decorators: ['actual'] }),
      node('class:Clock:ios', 'class', 'Clock', 'com.k::Clock', 'k/src/iosMain/kotlin/Clock.kt', 'kotlin', 1, 1, { decorators: ['actual'] }),
      node('class:Inner', 'class', 'Inner', 'com.acme.util::Inner', 'lib/util/Inner.java', 'java', 1, 1),
    ],
  };
  const j = (title, name, language = 'java', from = 'app/App.java', kind = 'imports') => ['resolveJvmImport', title, ref(name, from, language, 1, 0, `file:${from}`, kind), jvm];
  cases.push(j('a Java import of a class by its FQN', 'com.acme.Strings'));
  cases.push(j('a Kotlin import of the same', 'com.acme.Strings', 'kotlin', 'app/Main.kt'));
  cases.push(j("Java's import of a Kotlin file's facade (`UtilsKt`)", 'com.acme.UtilsKt'));
  cases.push(j('a facade from Kotlin is no facade: null', 'com.acme.UtilsKt', 'kotlin', 'app/Main.kt'));
  cases.push(j('a wildcard punts: null', 'com.acme.*'));
  cases.push(j('a name with no package: null', 'Strings'));
  cases.push(j('a common source set reads the expect', 'com.k.Clock', 'kotlin', 'k/src/commonMain/kotlin/Use.kt'));
  cases.push(j('an Android source set reads its actual', 'com.k.Clock', 'kotlin', 'k/src/androidMain/kotlin/Use.kt'));
  cases.push(j('Java reads the JVM actual', 'com.k.Clock', 'java', 'sample/src/main/java/S.java'));
  cases.push(j('a call is no import: null', 'com.acme.Strings', 'java', 'app/App.java', 'calls'));
  cases.push(j("a facade whose file declares another package: null", 'com.other.UtilsKt'));
  cases.push(j('`Kt` alone is no facade: null', 'com.acme.Kt'));
  cases.push(j('a name with its only dot first: null', '.Strings'));
  cases.push(j('an iOS source set reads its own actual', 'com.k.Clock', 'kotlin', 'k/src/iosMain/kotlin/Use.kt'));
  cases.push(j('a class of a nested package, its one declaration', 'com.acme.util.Inner', 'kotlin', 'app/Main.kt'));
  const phpData = {
    nodes: [
      node('class:Settle', 'class', 'SettleService', 'App\\Services::SettleService', 'app/S.php', 'php', 1, 5),
      node('method:get', 'method', 'getSettles', 'App\\Services::SettleService::getSettles', 'app/S.php', 'php', 2, 2),
      node('method:mixed', 'method', 'MixedCase', 'App\\Services::SettleService::MixedCase', 'app/S.php', 'php', 3, 3),
      node('class:First', 'class', 'FirstName', 'App\\Fields::FirstName', 'app/F.php', 'php', 1, 3),
      node('method:make', 'method', 'make', 'App\\Fields::FirstName::make', 'app/F.php', 'php', 2, 2),
      node('ns:ctl', 'namespace', 'App\\Http', 'App\\Http', 'app/C.php', 'php', 1, 1),
      node('class:Thing', 'class', 'Thing', 'App\\Http\\Sub::Thing', 'app/T.php', 'php', 1, 1),
    ],
    files: { 'app/C.php': '<?php\nnamespace App\\Http;\nuse App\\Services\\SettleService as Settle;\nuse App\\Fields as Field;\n$Settle->x();\nSettle::getSettles();\n' },
    importMappings: { 'app/C.php': [imp('Settle', 'SettleService', 'App\\Services\\SettleService'), imp('Field', 'Fields', 'App\\Fields')] },
  };
  const ps = (title, name, line = 6, column = 0) => ['resolvePhpImportedStaticCall', title, ref(name, 'app/C.php', 'php', line, column, 'file:app/C.php', 'calls'), phpData];
  cases.push(ps('a static call through a `use` alias', 'Settle.getSettles'));
  cases.push(ps('a method in another case', 'Settle.mixedcase'));
  cases.push(ps('a method the class lacks: null', 'Settle.missing'));
  cases.push(ps('a receiver no `use` binds: undefined', 'Other.getSettles'));
  cases.push(ps('a `$` at the column: a variable, undefined', 'Settle.x', 5, 0));
  cases.push(ps('the alias in another case: undefined (a `use` binds its own spelling)', 'settle.getSettles'));
  cases.push(ps('a namespace alias is no class: null', 'Field.make'));
  cases.push(ps('a name of two dots: undefined', 'Settle.a.b'));
  cases.push(ps('an empty member: undefined', 'Settle.'));
  cases.push(ps('a column past the `$`: the line read there', 'Settle.x', 5, 1));
  cases.push(['resolvePhpImportedStaticCall', 'a reference, not a call: undefined', ref('Settle.getSettles', 'app/C.php', 'php', 6, 0, 'file:app/C.php', 'references'), phpData]);
  cases.push(['resolvePhpImportedStaticCall', 'no text for the file: the line is not read', ref('Settle.getSettles', 'app/C.php', 'php', 6, 0, 'file:app/C.php', 'calls'), { ...phpData, files: {} }]);
  const phpMore = {
    nodes: [
      ...phpData.nodes,
      node('class:Dup:1', 'class', 'Dup', 'App\\Services::Dup', 'app/D1.php', 'php', 1, 3),
      node('method:Dup:1', 'method', 'run', 'App\\Services::Dup::run', 'app/D1.php', 'php', 2, 2),
      node('class:Dup:2', 'class', 'Dup', 'App\\Services::Dup', 'app/D2.php', 'php', 1, 3),
      node('class:Ts', 'class', 'Tsx', 'App\\Services::Tsx', 'app/Tsx.ts', 'typescript', 1, 3),
      node('method:Ts', 'method', 'run', 'App\\Services::Tsx::run', 'app/Tsx.ts', 'typescript', 2, 2),
      node('prop:Settle', 'property', 'count', 'App\\Services::SettleService::count', 'app/S.php', 'php', 4, 4),
    ],
    files: phpData.files,
    importMappings: { 'app/C.php': [imp('Settle', 'SettleService', 'App\\Services\\SettleService'), imp('Settle', 'Fields', 'App\\Fields'), imp('Dup', 'Dup', 'App\\Services\\Dup'), imp('Tsx', 'Tsx', 'App\\Services\\Tsx')] },
  };
  const ps2 = (title, name) => ['resolvePhpImportedStaticCall', title, ref(name, 'app/C.php', 'php', 6, 0, 'file:app/C.php', 'calls'), phpMore];
  cases.push(ps2('an alias written twice: the first `use` binds it', 'Settle.getSettles'));
  cases.push(ps2('a class declared in two files: null', 'Dup.run'));
  cases.push(ps2('a namesake class of another language: null', 'Tsx.run'));
  cases.push(ps2('a property is no method: null', 'Settle.count'));
  const pq = (title, name, kind) => ['resolvePhpQualifiedClassRef', title, ref(name, 'app/C.php', 'php', 6, 0, 'file:app/C.php', kind), phpData];
  cases.push(pq('`new Field\\FirstName()` through a namespace alias', 'Field\\FirstName', 'instantiates'));
  cases.push(pq('the alias in another case', 'FIELD\\FirstName', 'extends'));
  cases.push(pq('a static call on the class', 'Field\\FirstName.make', 'calls'));
  cases.push(pq('an absolute name', '\\App\\Fields\\FirstName', 'references'));
  cases.push(pq('a name relative to the namespace', 'Sub\\Thing', 'instantiates'));
  cases.push(pq('no class of the name, a reference: undefined', 'Field\\Nowhere', 'references'));
  cases.push(pq('no class of the name, an instantiation: null', 'Field\\Nowhere', 'instantiates'));
  cases.push(pq('a method the class inherits: undefined', 'Field\\FirstName.label', 'calls'));
  cases.push(pq('`(new …)` is the object built: undefined', '(new Field\\FirstName())->make', 'calls'));
  cases.push(pq('a static call written with `::`', 'Field\\FirstName::make', 'calls'));
  cases.push(pq('a type position is no class-name kind: undefined', 'Field\\FirstName', 'type_of'));
  cases.push(pq('a `:` inside the class: undefined', 'Field\\First:Name.make', 'calls'));
  cases.push(['resolvePhpQualifiedClassRef', 'TypeScript: undefined', ref('Field\\FirstName', 'app/C.ts', 'typescript', 6, 0, 'file:app/C.ts', 'instantiates'), phpData]);
  const phpGlobal = {
    nodes: [...phpData.nodes, node('iface:Shape', 'interface', 'Shape', 'Geo::Shape', 'app/Shape.php', 'php', 1, 3), node('method:area', 'method', 'area', 'Geo::Shape::area', 'app/Shape.php', 'php', 2, 2)],
    files: { 'app/G.php': '<?php\nclass G implements Geo\\Shape {}\n' },
    importMappings: {},
  };
  const pg = (title, name, kind) => ['resolvePhpQualifiedClassRef', title, ref(name, 'app/G.php', 'php', 2, 0, 'file:app/G.php', kind), phpGlobal];
  cases.push(pg('a file with no namespace: the name as written', 'Geo\\Shape', 'implements'));
  cases.push(pg("an interface's method, called on it", 'Geo\\Shape.area', 'calls'));
  cases.push(pg('no class of that name, in a file with no namespace: null', 'Geo\\Circle', 'extends'));
  const tsq = {
    nodes: [
      fileOf('src/k.ts', 'typescript'),
      node('enum:Kind', 'enum', 'Kind', 'Kind', 'src/k.ts', 'typescript', 1, 3),
      node('member:Kind.Line', 'enum_member', 'Line', 'Kind::Line', 'src/k.ts', 'typescript', 2, 2),
      fileOf('src/d.ts', 'typescript'),
      node('enum:E', 'enum', 'E', 'E', 'src/d.ts', 'typescript', 1, 3, { isExported: true }),
      node('member:E.A', 'enum_member', 'A', 'E::A', 'src/d.ts', 'typescript', 2, 2),
      fileOf('src/u.ts', 'typescript'),
      fileOf('src/n.ts', 'typescript'),
      node('ns:NS', 'namespace', 'NS', 'NS', 'src/n.ts', 'typescript', 1, 5),
      node('enum:NS.K', 'enum', 'K', 'K', 'src/n.ts', 'typescript', 2, 4),
      node('member:K.A', 'enum_member', 'A', 'K::A', 'src/n.ts', 'typescript', 3, 3),
      fileOf('src/w.ts', 'typescript'),
    ],
    files: {
      'src/k.ts': 'enum Kind {\n  Line,\n}\nexport type L = Kind.Line;\nexport type M = Kind.Bar;\n',
      'src/d.ts': 'export enum E {\n  A,\n}\n',
      'src/u.ts': "import { E } from './d';\nimport * as R from 'react';\nexport type X = E.A;\nexport type Y = R.Node;\nexport type Z = E.B;\nimport * as D from './d';\nexport type T = D.E;\nexport type W = E\t.\tA;\nexport type V = D.E.A;\n",
      'src/n.ts': 'namespace NS {\n  export enum K {\n    A,\n  }\n}\nexport type P = NS.K.A;\nexport type Q = NS.K;\n',
      'src/w.ts': 'namespace Geo {\n  export enum K { A }\n}\nimport G2 = Geo;\nexport type R2 = G2.K;\n',
    },
    importMappings: { 'src/u.ts': [imp('E', 'E', './d'), imp('R', '*', 'react', { isNamespace: true }), imp('D', '*', './d', { isNamespace: true })] },
    // The host helper tsGlobalScope (the file's import aliases) for a head the file does not import.
    helpers: { 'tsGlobalScope\u0001"src/k.ts"\u00010': [], 'tsGlobalScope\u0001"src/n.ts"\u00010': [], 'tsGlobalScope\u0001"src/w.ts"\u00010': ['G2'] },
  };
  // `column` null: the column of `name` after the line's last `.` before it (a qualified type as written).
  const qcol = (name, file, line) => {
    const l = tsq.files[file].split('\n')[line - 1];
    let at = -1;
    for (const m of l.matchAll(/\.[ \t]*([A-Za-z_$][\w$]*)/g)) if (m[1] === name) at = m.index + m[0].length - name.length;
    if (at < 0) throw new Error(`${name} after a dot not on ${file}:${line}`);
    return at;
  };
  const tq = (title, name, file, line, column = null) => ['resolveTsQualifiedTypeRef', title, ref(name, file, 'typescript', line, column ?? qcol(name, file, line), `file:${file}`, 'references'), tsq];
  cases.push(tq("an imported enum's member", 'A', 'src/u.ts', 3));
  cases.push(tq("a package's member: undefined", 'Node', 'src/u.ts', 4));
  cases.push(tq("a member the imported enum lacks: null", 'B', 'src/u.ts', 5));
  cases.push(tq("the file's own enum's member", 'Line', 'src/k.ts', 4));
  cases.push(tq("a member its own enum lacks: null", 'Bar', 'src/k.ts', 5));
  cases.push(tq('a name written alone: undefined', 'E', 'src/u.ts', 3, 15));
  cases.push(tq('a column the name is not at: undefined', 'A', 'src/u.ts', 3, 3));
  cases.push(tq("a namespace import's enum", 'E', 'src/u.ts', 7));
  cases.push(tq('blanks and tabs around the dot', 'A', 'src/u.ts', 8));
  cases.push(tq("a member two steps through a namespace import", 'A', 'src/u.ts', 9));
  cases.push(tq("the file's own namespace, two steps", 'A', 'src/n.ts', 6));
  cases.push(tq("the file's own namespace, one step", 'K', 'src/n.ts', 7));
  cases.push(tq('a fractional column: undefined', 'A', 'src/u.ts', 3, qcol('A', 'src/u.ts', 3) + 0.5));
  cases.push(tq('an import alias of a namespace: undefined (the alias names no import to follow)', 'K', 'src/w.ts', 5));
  cases.push(['resolveTsQualifiedTypeRef', 'an `extends` is no type reference here: undefined', ref('A', 'src/u.ts', 'typescript', 3, qcol('A', 'src/u.ts', 3), 'file:src/u.ts', 'extends'), tsq]);
  return cases;
}

/** Small projects shaped like the reference modules' own tests (js-super-calls, cpp-macro-and-constructor-calls, Liquid themes). */
const PROJECTS = {
  'super-ts': {
    'package.json': '{"name":"app"}',
    'src/base.ts': 'export class Base {\n  run() { return 1; }\n  init() {}\n  static make() { return new Base(); }\n  make() { return 2; }\n}\n',
    'src/children.ts': [
      "import { Base } from './base';",
      "export class Decoy { run() { return 'decoy'; } missing() {} }",
      'export class Child extends Base {\n  run() { return super.run(); }\n}',
      'export class Worker extends Base {\n  work() { return super.run(); }\n}',
      'export class Lonely extends Base {\n  go() { return super.missing(); }\n}',
      'export class Mid extends Base {}',
      'export class Leaf extends Mid {\n  run() { return super.run(); }\n}',
      'export class Maker extends Base {',
      '  static make() { return super.make(); }',
      '  make() { return super.make(); }',
      '  constructor() {\n    super();\n    super.init();\n  }',
      '  later = () => super.init();',
      '  each() { return [1].map(() => super.run()); }',
      '  named() {\n    const go = () => super.run();\n    return go();\n  }',
      '  noted() {\n    // runs the parent class\'s run, as webpack writes "class-static-block"\n    const kind = \'class-static-block\';\n    return super.run(kind);\n  }',
      '  split() {\n    return super\n      .run();\n  }',
      '  make2() { return class extends Base { run() { return super.run(); } }; }',
      '}',
      'export class Counter extends Base {\n  run(n) { return n > 0 ? this.run(n - 1) : super.run(); }\n}',
      '',
    ].join('\n'),
    'src/outside.js': 'export class Widget extends HTMLElement {\n  connectedCallback() { super.connectedCallback(); }\n  attach() { return super.connectedCallback(); }\n}\nexport class Panel {\n  connectedCallback() {}\n}\n',
  },
  'constructors-cpp': {
    'case.cpp': [
      'struct Aggregate {', '    int value;', '};', '', 'class WithConstructor {', 'public:', '    WithConstructor();',
      '    explicit WithConstructor(int value);', '};', '', 'WithConstructor::WithConstructor() {}',
      'WithConstructor::WithConstructor(int value) {}', '', 'void aggregate_initialization() {', '    Aggregate item{};', '}', '',
      'void constructor_default() {', '    WithConstructor item;', '}', '', 'void constructor_braced() {', '    WithConstructor item{};',
      '}', '', 'void constructor_value() {', '    WithConstructor item(1);', '}', '',
    ].join('\n'),
    'ns.cpp': [
      'struct Global { Global() {} };', 'union Value { Value() {} int x; };', 'void union_use() { Value v; }',
      'namespace first { struct Widget { Widget() {} }; }', 'namespace second {', '  struct Widget { Widget() {} };',
      '  void local_use() { Widget w; }', '  void global_use() { Global g; }', '}', 'void explicit_use() { first::Widget w; }', '',
    ].join('\n'),
    'overloads.cpp': [
      'struct Wid {', '  Wid() {}', '  Wid(int value) {}', '  Wid(int a, int b = 2) {}', '};', 'struct Ambiguous {', '  Ambiguous(int) {}',
      '  Ambiguous(double) {}', '};', 'void default_use() { Wid w; }', 'void two_use() { Wid w(1, 2); }', 'void one_use() { Wid w(1); }',
      'void amb_use() { Ambiguous a(1); }', '',
    ].join('\n'),
    'widget.hpp': ['namespace app {', 'struct Widget {', '  Widget(int value = 7);', '  Widget(double value);', '};', 'struct Pair { Pair(int first, int second = 2); };', '}', ''].join('\n'),
    'widget.cpp': '#include "widget.hpp"\napp::Widget::Widget(int renamed) {}\napp::Widget::Widget(double renamed) {}\napp::Pair::Pair(int a, int b) {}\n',
    'use.cpp': '#include "widget.hpp"\nint argument(int value) { return value; }\nvoid defaults() { app::Widget item; }\nvoid nested() { app::Pair item(argument(1)); }\nvoid ambiguous() { app::Widget item(1); }\n',
    'skiplist.h': [
      'template <typename Key> class SkipList {', ' public:', '  explicit SkipList(int cmp) {}', '  class Iterator {', '   public:',
      '    explicit Iterator(const SkipList* list) {}', '  };', '};', 'class MemTable {', '  typedef SkipList<const char*> Table;', '  Table table_;',
      '  void Get() { Table::Iterator iter(&table_); }', '  void Make() { Table t(1); }', '};', 'using Alias = MemTable;', 'void alias_use() { Alias a; }', '',
    ].join('\n'),
    'list.cpp': '#include <initializer_list>\nstruct Bag { Bag(std::initializer_list<int> l) {} Bag(int n) {} };\nvoid bag() { Bag b{1}; Bag c(2); }\n',
  },
  'themes-liquid': {
    'layout/theme.liquid': '{% section "header" %}\n{% render "price" %}\n',
    'sections/header.liquid': '{% render "price" %}\n{% render "missing" %}\n',
    'snippets/price.liquid': 'price\n',
    'templates/index.json': '{"sections":{"a":{"type":"header"}},"order":["a"]}',
    'seasonal/winter/config/settings_schema.json': '[]',
    'seasonal/winter/sections/header.liquid': '{% render "price" %}\n{% sections "header-group" %}\n',
    'seasonal/winter/sections/header-group.json': '{"type":"header","sections":{},"order":[]}',
    'seasonal/summer/layout/theme.liquid': '{% section "footer" %}\n{% render "badge" %}\n',
    'seasonal/summer/snippets/badge.liquid': 'b\n',
    'examples/loose.liquid': '{% render "price" %}\n',
  },
};

async function recordedCases(dist, tmp) {
  const req = createRequire(join(dist, 'index.js'));
  const { CodeGraph } = req(join(dist, 'index.js'));
  const { DatabaseConnection } = req(join(dist, 'db/index.js'));
  const { QueryBuilder } = req(join(dist, 'db/queries.js'));
  const { createResolver } = req(join(dist, 'resolution/index.js'));
  const { extractFromSource } = req(join(dist, 'extraction/tree-sitter.js'));
  const { resolveCppAliasedType } = req(join(dist, 'resolution/cpp-type-aliases.js'));
  const { detectLanguage } = req(join(dist, 'extraction/grammars.js'));
  const refs = {
    isJsSuperCallSite: req(join(dist, 'resolution/js-super-calls.js')).isJsSuperCallSiteReference,
    matchJsSuperCall: req(join(dist, 'resolution/js-super-calls.js')).matchJsSuperCallReference,
    isCppConstructorRef: req(join(dist, 'resolution/cpp-constructor.js')).isCppConstructorRefReference,
    matchCppConstructor: req(join(dist, 'resolution/cpp-constructor.js')).matchCppConstructorReference,
    matchShopifyThemeFile: req(join(dist, 'resolution/shopify-themes.js')).matchShopifyThemeFileReference,
  };
  const wants = {
    'super-ts': ['isJsSuperCallSite', 'matchJsSuperCall'],
    'constructors-cpp': ['isCppConstructorRef', 'matchCppConstructor'],
    'themes-liquid': ['matchShopifyThemeFile'],
  };
  const out = [];
  for (const [name, files] of Object.entries(PROJECTS)) {
    const root = mkdtempSync(join(tmp, `kernel-resolve-${name}-`));
    try {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
      const graph = await CodeGraph.init(root, { index: true });
      graph.close();
      const db = DatabaseConnection.open(join(root, '.codegraph', 'codegraph.db'));
      const resolver = createResolver(root, new QueryBuilder(db.getDb()));
      resolver.warmCaches();
      const perFunction = new Map();
      for (const file of Object.keys(files).sort()) {
        const source = readFileSync(join(root, file), 'utf8');
        const result = extractFromSource(file, source);
        const language = detectLanguage(file, source);
        for (const r of result.unresolvedReferences) {
          const one = { fromNodeId: r.fromNodeId, referenceName: r.referenceName, referenceKind: r.referenceKind, line: r.line, column: r.column, filePath: r.filePath ?? file, language: r.language ?? language };
          if (!one.language) continue;
          for (const fn of wants[name]) {
            const answers = {};
            const aliased = {};
            const ctx = recording(resolver.getResolutionContext(), answers);
            const value = refs[fn](one, ctx);
            if (fn === 'matchCppConstructor') {
              const m = one.referenceName.match(/^(.*)::([^:]+)\/(\d+)$/);
              if (m && !m[1].startsWith('::')) {
                const a = resolveCppAliasedType(m[1], one, ctx);
                if (a !== undefined) aliased[m[1]] = a;
              }
            }
            const list = perFunction.get(fn) ?? [];
            list.push([fn, `${name} ${file}:${one.line}:${one.column} ${one.referenceName}`, one, { answers, aliased }, value]);
            perFunction.set(fn, list);
          }
        }
      }
      db.close();
      // At most 30 a function a project, every outcome kept, the rest in file order.
      for (const [fn, list] of perFunction) {
        const kinds = new Map();
        for (const c of list) {
          const k = JSON.stringify(outcomeJson(c[4]).outcome);
          kinds.set(k, (kinds.get(k) ?? 0) + 1);
        }
        const kept = [];
        const seenKind = new Set();
        for (const c of list) {
          const k = JSON.stringify(outcomeJson(c[4]).outcome);
          if (!seenKind.has(k)) {
            seenKind.add(k);
            kept.push(c);
          }
        }
        for (const c of list) if (kept.length < 30 && !kept.includes(c)) kept.push(c);
        out.push(...kept);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return out;
}

// ---- pascal-scope.ts ----

/** Small Pascal projects shaped like the reference's own tests (the `pascal-*` suites). */
const PASCAL_PROJECTS = {
  'pascal-unit': {
    'A.pas': [
      'unit A;', 'interface', 'uses B;', 'type',
      '  TBase = class', '    FOnRun: TNotifyEvent;', '    procedure Run(N: Integer); overload; virtual;', '    procedure Run(A, B: Integer); overload; virtual;',
      '    function Next: TBase;', '  end;',
      '  TKid = class(TBase)', '    procedure Run(N: Integer); override;', '  end;',
      '  TBaseHelper = class helper for TBase', '    procedure Spin(N: Integer = 0);', '  end;',
      'procedure Delete(I: Integer);', 'implementation',
      'procedure TBase.Run(N: Integer);', 'begin', '  FOnRun(Self);', 'end;',
      'procedure TBase.Run(A, B: Integer);', 'begin', '  Run(A);', 'end;',
      'function TBase.Next: TBase;', 'begin', '  Result := Self;', 'end;',
      'procedure TKid.Run(N: Integer);', '  procedure Inner;', '  begin', '    Run(1, 2);', '  end;', 'begin',
      '  inherited;', '  inherited Run(N);', '  inherited Run(1, 2);', '  Inner;', '  Next.Spin(1);', '  Next.Next.Run;', '  Next;', '  if Next <> nil then Inner;',
      '  FOnRun := Inner;', '  Delete(1);', '  SizeOf(N);', '  Length(\'x\');', '  Max(1, 2);', '  Shared;', 'end;',
      'procedure TBaseHelper.Spin(N: Integer);', 'begin', 'end;',
      'procedure Delete(I: Integer);', 'begin', 'end;', 'end.', '',
    ].join('\r\n'),
    'B.pas': ['unit B;', 'interface', 'function Max(A, B: Integer): Integer;', 'procedure Shared;', 'implementation',
      'function Max(A, B: Integer): Integer;', 'begin', '  Result := A;', 'end;', 'procedure Shared;', 'begin', 'end;', 'end.', ''].join('\n'),
  },
};

/** The fields of a node the Pascal functions read (the rest left out of the cases). */
const PASCAL_NODE_FIELDS = ['id', 'kind', 'name', 'qualifiedName', 'filePath', 'language', 'startLine', 'endLine', 'startColumn', 'endColumn', 'signature', 'returnType', 'isStatic'];

/** The routed functions of pascal-scope.ts, by name. */
const PASCAL_FUNCTIONS = ['isPascalParenlessRef', 'matchPascalParenlessRef', 'isPascalSystemCall', 'matchPascalSystemCall', 'isPascalInheritedCall',
  'matchPascalInheritedCall', 'matchPascalNestedCall', 'matchPascalHelperCall'];

/**
 * The Pascal cases: each project extracted with the real extractor, its nodes
 * and texts the case's data (no recorded answer), every reference of its
 * files through each routed function's reference on that data; at most 30 a
 * function a project, every outcome kept.
 */
function pascalCases(dist) {
  const req = createRequire(join(dist, 'index.js'));
  const { extractFromSource } = req(join(dist, 'extraction/tree-sitter.js'));
  const ps = req(join(dist, 'resolution/pascal-scope.js'));
  const out = [];
  for (const [name, files] of Object.entries(PASCAL_PROJECTS)) {
    const nodes = [];
    const refs = [];
    for (const file of Object.keys(files).sort()) {
      const result = extractFromSource(file, files[file]);
      for (const n of result.nodes) nodes.push({ ...Object.fromEntries(PASCAL_NODE_FIELDS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]])), updatedAt: 0 });
      for (const r of result.unresolvedReferences) {
        refs.push({ fromNodeId: r.fromNodeId, referenceName: r.referenceName, referenceKind: r.referenceKind, line: r.line, column: r.column, filePath: r.filePath ?? file, language: r.language ?? 'pascal' });
      }
    }
    const data = { nodes, files };
    for (const fn of PASCAL_FUNCTIONS) {
      const list = [];
      for (const r of refs) list.push([fn, `${name} ${r.filePath}:${r.line}:${r.column} ${r.referenceName}`, r, data, ps[`${fn}Reference`](r, dataContext(data))]);
      const kept = [];
      const seenKind = new Set();
      for (const c of list) {
        const k = JSON.stringify(outcomeJson(c[4]));
        if (!seenKind.has(k)) {
          seenKind.add(k);
          kept.push(c);
        }
      }
      for (const c of list) if (kept.length < 16 && !kept.includes(c)) kept.push(c);
      out.push(...kept.map(([f, t, r, d]) => [f, t, r, d]));
    }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const tmpAt = args.indexOf('--tmp');
  const tmp = tmpAt >= 0 ? args[tmpAt + 1] : tmpdir();
  const dist = join(repo, 'dist');
  const req = createRequire(join(dist, 'index.js'));
  const { resolveCppAliasedType } = req(join(dist, 'resolution/cpp-type-aliases.js'));
  const references = {
    isJsSuperCallSite: req(join(dist, 'resolution/js-super-calls.js')).isJsSuperCallSiteReference,
    matchJsSuperCall: req(join(dist, 'resolution/js-super-calls.js')).matchJsSuperCallReference,
    isCppConstructorRef: req(join(dist, 'resolution/cpp-constructor.js')).isCppConstructorRefReference,
    matchCppConstructor: req(join(dist, 'resolution/cpp-constructor.js')).matchCppConstructorReference,
    matchShopifyThemeFile: req(join(dist, 'resolution/shopify-themes.js')).matchShopifyThemeFileReference,
    resolveSwiftTypePathCall: req(join(dist, 'resolution/swift-type-visibility.js')).resolveSwiftTypePathCallReference,
    resolveViaImport: req(join(dist, 'resolution/import-resolver.js')).resolveViaImportReference,
    resolveJvmImport: req(join(dist, 'resolution/import-resolver.js')).resolveJvmImportReference,
    resolvePhpImportedStaticCall: req(join(dist, 'resolution/import-resolver.js')).resolvePhpImportedStaticCallReference,
    resolvePhpQualifiedClassRef: req(join(dist, 'resolution/import-resolver.js')).resolvePhpQualifiedClassRefReference,
    resolveTsQualifiedTypeRef: req(join(dist, 'resolution/import-resolver.js')).resolveTsQualifiedTypeRefReference,
  };
  for (const fn of PASCAL_FUNCTIONS) references[fn] = req(join(dist, 'resolution/pascal-scope.js'))[`${fn}Reference`];
  const cases = [];
  for (const [fn, title, r, data, recorded] of [...writtenCases(), ...(await recordedCases(dist, tmp)), ...pascalCases(dist)]) {
    // The answers resolveCppAliasedType gives on the case's data, for the port's data context.
    if (fn === 'matchCppConstructor' && !data.answers) {
      const m = r.referenceName.match(/^(.*)::([^:]+)\/(\d+)$/);
      if (m && !m[1].startsWith('::')) {
        const a = resolveCppAliasedType(m[1], r, dataContext(data));
        if (a !== undefined) data.aliased = { [m[1]]: a };
      }
    }
    const value = references[fn](r, dataContext(data));
    // A recorded case replays what the resolver's context answered: the reference must say the same on it.
    if (data.answers && JSON.stringify(outcomeJson(value)) !== JSON.stringify(outcomeJson(recorded))) {
      throw new Error(`${fn} ${title}: the replay answers ${JSON.stringify(outcomeJson(value))}, the index ${JSON.stringify(outcomeJson(recorded))}`);
    }
    cases.push({ fn, title, ref: r, context: data, expected: outcomeJson(value) });
  }
  // Nothing of the machine the cases were recorded on: a recorded answer holding the temporary folder is refused.
  if (JSON.stringify(cases).includes(tmp)) throw new Error('a recorded answer holds the temporary folder; leave that member out of the case');
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ note: 'Generated by scripts/kernel-resolve-cases.mjs: every expectation is the TypeScript reference function\'s answer.', cases }, null, 1) + '\n');
  const by = {};
  for (const c of cases) by[c.fn] = (by[c.fn] ?? 0) + 1;
  console.log(`${cases.length} cases`, by);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
