// The cases of the name matcher's shared predicates, second half (scripts/resolve-name-matcher-core-b-lib.mjs): written cases, a seeded
// generator of small projects (files as text, nodes, references, names drawn from the shapes the units read),
// and each unit's own input shape. A case is a plain JSON object, the same on both sides.

export function rng(seed) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (a) => a[Math.floor(next() * a.length)],
    chance: (p) => next() < p,
  };
}

const NAMES = [
  'fake', 'Fake', 'FakeClient', 'mock', 'MockedResponse', 'stub', 'Stub', 'dummy', 'Spy', 'Config', 'instance', 'INSTANCE',
  'Foo', 'bar', 'open', 'Map', 'Owner', 'Helper', '_x', '$y', 'héllo', 'Émile', 'render', 'then', 'map', 'and', 'or', 'shl', 'inv',
  'Int', 'Long', 'Byte', 'String', 'get', 'Result', 'Self', 'self', 'this', 'super', 'cls', 'me', 'MyBase', 'new', 'exists',
  'IHttp', 'TService', 'constructor', '__proto__', 'Exception', 'e1', 'Foo1', 'Vec', 'HashMap', 'Option', 'run', 'load', 'x', 'obj',
  'parent', 'static', 'store', 'put', 'Method', 'method', 'Thing0', 'MEMBER_191', 'sha256Hex', 'Build', 'App', 'Path', 'Id',
];
/** Names and words the units read at their edges: a digit first, a dot, an empty name, one capital, a capital inside a word. */
const ODD_NAMES = ['1a', 'a.b', '', 'x.y', 'A', 'a.this.b.c', 'pkg::Int::and', 'Intx', 'aB', 'AB', 'X.ABc', 'x.aBC', '1', 'b'];
const LANGS = ['typescript', 'tsx', 'javascript', 'jsx', 'dart', 'kotlin', 'vbnet', 'php', 'go', 'rust', 'csharp', 'cpp', 'c',
  'python', 'java', 'scala', 'ruby', 'pascal', 'solidity', 'swift', 'objc', 'vue', 'svelte', 'cfml', 'razor'];
const KINDS = ['function', 'method', 'class', 'struct', 'interface', 'variable', 'constant', 'module', 'import', 'component',
  'namespace', 'enum', 'trait', 'union', 'property', 'field', 'file'];
const REF_KINDS = ['calls', 'calls', 'calls', 'references', 'imports', 'instantiates', 'decorates', 'extends', 'implements'];
const RECEIVERS = ['this', 'self', 'window', 'me', 'MyBase', 'foo', 'foo.bar', 'A.B', 'FOO.BAR_X', 'Foo.INSTANCE', 'a.b.c',
  'Self', 'cls', 'obj.field', 'x', 'globalThis', 'Map', 'Vec', 'std.io', 'store', 'self.services', '$this', 'parent', 'super'];
const LINES = [
  'const x = foo.bar(1)', 'this.open()', 'window.then(map)', 'self.render(a)', 'import os, \\', 'import sys', 'from a import b',
  '  return a.and(b)', 'x.and(0xff)', 'Dim a As New Point(4, 285)', 'me.Show()', '  .then(x)', '@dataclass', 'extension on Map<K, V> {',
  'extension Foo on Bar {', 'extension type Id(int x) {', '/* c */ fake()', 'x = { load() {}, get: () => 1 }', 'function f(a){ mock(a) }',
  'template <typename T> void f()', 'template <class T> T Foo<T>::bar() {', '$this->open();', 'parent::__construct();', 'self::run();',
  'Foo<int>::bar()', 'Map<String, Int>::get(x)', 'using Alias = Some.Name;', 'namespace a { }', 'import (', 'package main',
  '//go:build linux && !cgo', '// +build darwin,amd64', 'func f()  { x.Method() }', 'let v = a.b.c()', 'self.services.store.put(x)',
  'ref this int x, y', 'public static void Run(this Foo f) {', 'val x = a.and(b) shr 3', 'x.first.map(a => a.get())',
  'class A { extends B }', 'fun Modes.hidden() = 1', 'data class A(val x: Int) : Listener by impl', 'function fake() { return 1 }',
  'def run(self): pass', 'x = foo(1) if a else bar()', 'ok = (a == b)', '  }', '{', '}', '', '  ', '\t', '"quoted (x)"',
  "'a' + b", '@"verbatim"', '[Attr(1)] public int M()', 'int a = b >> c; c < d', 'obj?.method()', 'Foo.Bar.baz(x)', 'héllo.ok(1)',
];
/** Lines of real shapes per language: the calls, receivers and declarations each unit reads. */
const LANG_LINES = {
  dart: ['var v = Provider.autoDispose.family(x)', 'events.map(mapper).transform(y)', 'x.area', 'Config.instance.load()', 'extension on Map<K, V> {', 'extension Foo on Bar {', 'extension type Id(int x) {', '@override', 'x = a\n  .withEmail(e)', 'y = ...withEmail(e);', 'class A { void f() { g(); } }', '  }', 'final z = w.area();',
    '//', '@a(b)extension on M {', '@ extension on M {', '  extension on M {', 'extension<T>on Map<K, V> {', 'extension<> on M {', 'extensionx', 'extension typex', 'extension onx {', 'extension<<<>>> on M {', '@a()', '@a(x) extension on M {', 'extension\n\n\n\n\n\non M {', 'void m() {}', 'x.a.b()', 'x.1a()'],
  kotlin: ['val x = a.and(b)', 'val y = h shr 8', 'x.first.map(a => a.get())', 'fun Modes.hidden() = 1', 'data class A(val x: Int) : Listener by impl', 'class A : B() {', 'val q = Byte(1).and(3)', '  }', 'val r = pkg::Int::and(1)', 'val s = Intx.and(2)'],
  vbnet: ['Dim x = New Point(4, 285)', 'Me.Show()', 'MyBase.Run()', 'Run()', 'x.Point(1)', 'Dim a As New Point(4, 285)', 'Dim x = 1', 'xMe.Show()', 'MeX.Run()'],
  php: ['$this->open($x);', 'self::open();', 'parent::open();', 'other->open();', 'static::run();', '$this ?-> open ( 1 );', 'function f() { $this->open(); }', '$this->a.b(1);', '$this->(1);'],
  python: ['import os, sys', 'from a import b', 'import os, \\', '  sys', 'x = foo(1) if a else bar()', 'def run(self): pass', 'import os',
    'import , sys', 'import sys', 'importos, sys', 'import os,sys', 'import os as , sys', 'import osas x, sys', 'import os asx, sys', 'import os,', 'a\\ ; import os, \\', 'a\\ ; import os, ', '\\', 'sys'],
  solidity: ['_msgSender();', 'token._msgSender();', '  token', '    ._msgSender();', 'function f() { _msgSender(); }', 'a.b(1);', '1a(1);', 'foo(1);', 'x'],
  go: ['func f() { x.Method() }', 'sep()', 'package main', '//go:build linux && !cgo', '// +build darwin,amd64', 'h()', 'x := a.B()'],
  rust: ['self.services.store.put(x)', 'self.store().put(x)', 'vis.map.get(k)', 'self.0.len()', 'let v = a.b.c()', 'fn run(&self) { self.x.len() }'],
  ruby: ['def run; end', 'self.class.run', 'x.empty?', 'class A', 'module M; end', 'a.b.c'],
  javascript: ['this.open()', 'window.then(map)', 'x = { load() {}, get: () => 1 }', 'obj?.method()', 'const a = { go() { return 1; } };', 'api.groupReports.getAll()', 'function load() { load(); }', 'const Obj = {', '  f() {}', '};', 'x.a.b.c'],
  typescript: ['this.open()', 'window.then(map)', 'obj?.method()', 'api.groupReports.getAll()', 'class C { run() { super.run(); } }', 'let v = f(g(x))'],
  csharp: ['public static int Len(this string s) {', 'return s.Select(e => e.Len());', 'ref this int x, y', '[Attr(1)] public int M()', 'var x = a.Foo();', 'Run(this);'],
  cpp: ['auto r = Read<decltype(p->get())>(x);', 'call<T->u>(v);', 'template <typename T> void f()', 'template <class T> T Foo<T>::bar() {', 'Foo<int>::bar()', 'Map<String, Int>::get(x)', 'using Alias = Some.Name;', 'int x = formatter<int>::format(v);', 'Read<int32_t>(3);'],
};

const WORDS = ['a', 'b', 'x', '(', ')', '.', '::', ',', '<', '>', '=', '{', '}', '[', ']', '!', '&&', '||', '"', "'", '\\', ' ', '  ', '#', '/', '*', '\t'];

/** A text of a few lines, LF or CRLF, drawn from the snippets and words. */
function textOf(r, forced = null) {
  const n = r.int(9);
  const crlf = r.chance(0.2);
  const lines = [];
  for (let i = 0; i < n; i++) {
    const shapes = forced && LANG_LINES[forced] && r.chance(0.8) ? LANG_LINES[forced] : LINES;
    let line = r.chance(0.8) ? r.pick(shapes) : '';
    if (r.chance(0.3)) line += r.pick(WORDS) + r.pick(NAMES);
    if (r.chance(0.2)) line = r.pick(WORDS) + line;
    lines.push(line);
  }
  return lines.join(crlf ? '\r\n' : '\n');
}

/** A seeded small project: files, nodes (ids n0..), and the lines their nodes span. */
export function projectOf(r, { files = 2, nodes = 6, lang = null } = {}) {
  const fileMap = {};
  const fileLangs = {};
  const paths = [];
  for (let i = 0; i < files; i++) {
    const p = r.pick(['src/a.ts', 'src/b.ts', 'lib/x/c.dart', 'pkg/m.go', 'app/d.rb', 'Foo.cs', 'a/b.cpp', 'x/y/z.kt', 'q/r.py', 'lib/e.php', 'web/f.vue', 'util/g.cfc', 'x.vb', 'deep/a/b/c/h.java', 'w/i.rs', 'c/d.sol']) + (i > 0 ? `${i}` : '');
    if (paths.includes(p)) continue;
    paths.push(p);
    fileMap[p] = textOf(r, lang);
    fileLangs[p] = lang ?? r.pick(LANGS);
  }
  if (!paths.length) {
    paths.push('src/a.ts');
    fileMap['src/a.ts'] = textOf(r, lang);
    fileLangs['src/a.ts'] = lang ?? 'typescript';
  }
  const list = [];
  const qualifiedPool = [];
  for (let i = 0; i < nodes; i++) {
    const filePath = r.pick(paths);
    const lineCount = fileMap[filePath].split(/\r?\n/).length;
    // A node that starts on line 0 (a line the file does not have) happens too.
    const startLine = r.chance(0.05) ? 0 : 1 + r.int(lineCount);
    const endLine = startLine + r.int(4);
    const language = lang ?? fileLangs[filePath];
    const name = r.pick(NAMES);
    const parent = qualifiedPool.length && r.chance(0.6) ? r.pick(qualifiedPool) : null;
    const sep = r.chance(0.2) ? '.' : '::';
    const qualifiedName = parent ? `${parent}${sep}${name}` : name;
    qualifiedPool.push(qualifiedName);
    const kind = r.chance(0.5) ? r.pick(['method', 'function', 'class', 'variable', 'constant']) : r.pick(KINDS);
    const node = {
      id: `n${i}`, kind, name, qualifiedName, filePath, language, startLine, endLine,
      startColumn: r.int(6), endColumn: r.int(12),
    };
    if (r.chance(0.3)) node.signature = r.pick(['= {', '=  {', '(a, b)', 'x', '', '= 1', '(', 'template <int N>', '(int x)']);
    if (r.chance(0.25)) node.isStatic = r.chance(0.5);
    list.push(node);
  }
  return { files: fileMap, nodes: list, lang };
}

/** A reference into a project: most often the call written on a line of the project's own text. */
export function refOf(r, project, { lang = null, names = null } = {}) {
  const file = r.pick(Object.keys(project.files));
  const lines = project.files[file].split(/\r?\n/);
  const line = 1 + r.int(lines.length + 1);
  const text = lines[line - 1] ?? '';
  const calls = [...text.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)];
  let name;
  let column;
  if (calls.length && r.chance(0.8)) {
    const m = r.pick(calls);
    name = m[1];
    column = m.index + (r.chance(0.8) ? 0 : r.int(3));
  } else {
    name = names ? r.pick(names) : r.chance(0.08) ? r.pick(ODD_NAMES) : r.chance(0.5) && project.nodes.length ? r.pick(project.nodes).name : r.pick(NAMES);
    column = r.int(40);
  }
  const ref = {
    fromNodeId: project.nodes.length && r.chance(0.5) ? r.pick(project.nodes).id : '',
    referenceName: name,
    referenceKind: r.pick(REF_KINDS),
    line,
    column,
    filePath: file,
    language: lang ?? project.lang ?? r.pick(LANGS),
  };
  if (r.chance(0.15)) ref.referenceName = `${r.pick(RECEIVERS)}.${name}`;
  if (r.chance(0.1)) ref.referenceName = `${r.pick(RECEIVERS)}::${name}`;
  if (r.chance(0.05)) ref.referenceName = `${name}::${r.pick(NAMES)}::${r.pick(NAMES)}`;
  if (r.chance(0.5)) ref.referenceKind = 'calls';
  return ref;
}

function dataOf(project) {
  return { nodes: project.nodes, files: project.files };
}

/** The generated cases of one unit: `count` of them, from `seed`. */
export function generatedCases(unit, seed, count) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) out.push(caseFor(unit, r, i));
  return out;
}

const STD = { go: 1, rust: 1, kotlin: 1, csharp: 1, vbnet: 1, dart: 1, python: 1, scala: 1, java: 1, ruby: 1 };

/** The language each unit reads (its gates), so its cases are written in that language most of the time. */
const FORCED = {
  isDartChainLink: 'dart', isDartMemberRead: 'dart', isDartAnnotation: 'dart', dartExtensionDecl: 'dart', isDartUnnamedExtensionMember: 'dart',
  isUnnamedTestDouble: 'dart', isKotlinNumberBitwise: 'kotlin', isVbScopedCall: 'vbnet', isVbUnqualifiedName: 'vbnet', hasNoReceiverOnLine: 'vbnet',
  phpSelfReceiver: 'php', isPythonImportStatementModule: 'python', isReceiverLessSolidityCall: 'solidity', isUnresolvedJsMemberCall: 'javascript',
  isForeignReceiverSelfLoop: 'csharp', preferGoBuildTwin: 'go', rubyMethodsOfKindFirst: 'ruby', cppSpecializationPool: 'cpp',
  cppQualifierSpecializationPool: 'cpp', literalPlaceOf: 'javascript', objectLiteralOwnerOf: 'javascript', enclosingScopeStartLine: 'typescript',
  isDecisiveSameFileMatch: 'typescript', closestCopy: 'typescript',
};

/** The file's text of a project's own shape, and a node of a Dart class, method or variable, for the Dart member unit. */
function dartMemberCase(r) {
  const file = 'a.dart';
  const owners = ['Foo', 'A', 'Ex', 'Bar', '', 'Foo::Bar', 'Ext'];
  const text = Array.from({ length: 4 }, () => r.pick(['extension on M {', 'extension<T>on M {', 'extension type X {', 'class Foo {', 'void m() {}', '  void m() {}', '}', '', 'extension on Foo {', 'extension on A {'])).join('\n');
  const nodes = [];
  for (let k = 0; k < 1 + r.int(3); k++) {
    const qn = r.pick(owners);
    const start = 1 + r.int(4);
    nodes.push({ id: `o${k}`, kind: r.chance(0.8) ? 'class' : r.pick(['variable', 'function']), name: qn.split('::').pop(), qualifiedName: qn, filePath: file,
      language: r.chance(0.9) ? 'dart' : 'typescript', startLine: start, endLine: start + r.int(3), startColumn: 0, endColumn: 0 });
  }
  const mqn = r.pick(['Foo::m', 'A::m', 'Ex', 'm', '::m', 'Bar::m', 'Foo::Bar::m', 'Foo.m', 'Ext', 'Foo::m', 'Ex::m', 'Ext.x']);
  const mline = 1 + r.int(4);
  const method = { id: 'mm', kind: r.chance(0.85) ? 'method' : 'function', name: mqn.split('::').pop(), qualifiedName: mqn, filePath: file,
    language: r.chance(0.9) ? 'dart' : 'typescript', startLine: mline, endLine: mline + r.int(2), startColumn: 0, endColumn: 0 };
  return { data: { files: { [file]: text }, nodes: [...nodes, method] }, node: method };
}

/** A small Dart or JavaScript object literal and a function that may sit in it, for the literal-place units. */
function literalCase(r) {
  const holderQn = r.pick(['Obj', 'x', 'ab', '', 'Obj::Inner']);
  const holder = { id: 'h', kind: r.chance(0.8) ? 'variable' : 'constant', name: holderQn.split('::').pop(), qualifiedName: holderQn,
    filePath: r.chance(0.2) ? 'b.js' : 'a.js', language: r.chance(0.9) ? 'javascript' : 'typescript', startLine: 1, endLine: 2 + r.int(4),
    startColumn: 0, endColumn: 0, signature: r.pick(['= {', '=  {', '= 1']) };
  const fnQn = r.pick([`${holderQn}::f`, `${holderQn}.f`, `${holderQn}c`, '::f', 'f', `${holderQn}::g::f`]);
  const fn = { id: 'n', kind: r.chance(0.85) ? 'function' : 'method', name: fnQn.split(/::|\./).pop(), qualifiedName: fnQn, filePath: 'a.js',
    language: r.chance(0.9) ? 'javascript' : r.pick(['python', 'typescript']), startLine: 1 + r.int(4), endLine: 2 + r.int(3), startColumn: 0, endColumn: 0 };
  const files = { 'a.js': textOf(r, 'javascript'), 'b.js': textOf(r, 'javascript') };
  if (r.chance(0.25)) {
    // A method inside a nested object of the literal: the place has a block below the literal.
    const outer = { ...holder, name: 'Obj', qualifiedName: 'Obj', filePath: 'a.js', language: 'javascript', startLine: 1, endLine: 6, signature: '= {' };
    const inner = { ...fn, name: 'f', qualifiedName: 'Obj::f', filePath: 'a.js', language: 'javascript', kind: 'function', startLine: 3, endLine: 5 };
    files['a.js'] = 'const Obj = {\n  x: {\n    f() {\n    },\n  },\n};\n';
    return { data: { files, nodes: r.chance(0.5) ? [outer, inner] : [inner, outer] }, node: inner };
  }
  return { data: { files, nodes: r.chance(0.5) ? [holder, fn] : [fn, holder] }, node: fn };
}

/** A declaration and a method or a copy of a name in one file, for the same-file match unit. */
function decisiveCase(r) {
  const file = 'a.ts';
  const bestQn = r.pick(['abc', '::m', 'a::m', '::X::m', 'A::B::m', 'm', 'Foo::m']);
  const best = { id: 'b', kind: r.chance(0.7) ? 'function' : 'method', name: bestQn.split('::').pop(), qualifiedName: bestQn, filePath: file,
    language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 };
  const decls = [];
  for (let k = 0; k < 1 + r.int(2); k++) {
    const qn = r.pick(['ab', '', 'a', 'X', '::X', 'B', 'A::B', 'Foo', 'abc']);
    decls.push({ id: `d${k}`, kind: r.pick(['class', 'function', 'method', 'variable']), name: qn.split('::').pop(), qualifiedName: qn, filePath: file,
      language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
  }
  const other = { id: 'o', kind: 'function', name: 'z', qualifiedName: 'z', filePath: 'z.ts', language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 };
  const ref = { fromNodeId: r.chance(0.2) ? 'b' : '', referenceName: best.name, referenceKind: 'calls', line: 1, column: 0, filePath: file, language: 'typescript' };
  return { data: { files: { [file]: 'abc()\n' }, nodes: [best, ...decls, other] }, node: best, ref, nodes: r.chance(0.8) ? [best] : [best, other] };
}

/** A Python statement, with its continuation lines, and a reference to a name written in it (at the name, or a little off). */
const PY_IMPORT_LINES = ['import os,', 'import sys', 'import , sys', 'importos, sys', 'import os,sys', 'import os as , sys', 'import osas x, sys', 'import os asx, sys',
  'import os, sys', 'import os, \\', '\\', '\\ ', 'a\\ ; import os, \\', 'a\\ ; import os, ', 'import sys as s, \\', 'import os, \\ ', 'x = 1 \\', 'sys', 'x = foo(1)', 'import ', 'x;', 'import os, '];
function pythonImportCase(r) {
  let ls = [];
  if (r.chance(0.35)) {
    // A statement continued over several lines by a backslash, then the name on the last line.
    ls.push(r.pick(['import os, \\', 'a\\ ; import os, \\', 'import os,\\', 'import sys as s, \\']));
    for (let k = 1 + r.int(4); k > 0; k--) ls.push(r.pick(['\\', '\\ ', '\\']));
    ls.push('sys');
  } else {
    const n = 2 + r.int(4);
    for (let i = 0; i < n; i++) ls.push(r.pick(PY_IMPORT_LINES));
  }
  const n = ls.length;
  const text = ls.join(r.chance(0.2) ? '\r\n' : '\n');
  const line = r.chance(0.5) ? n : 1 + r.int(n);
  const name = r.pick(['sys', 'sys', 'os', 'b', 'as', 'x']);
  const at = (ls[line - 1] ?? '').lastIndexOf(name);
  const column = at >= 0 && r.chance(0.7) ? at : r.int(16);
  const data = r.chance(0.1) ? { files: { 'a.py': text }, nodes: [], answers: { 'getFileLines\u0001a.py': null } } : { files: { 'a.py': text }, nodes: [] };
  const ref = { fromNodeId: '', referenceName: name, referenceKind: r.chance(0.6) ? 'imports' : 'calls', line, column, filePath: 'a.py', language: r.chance(0.9) ? 'python' : 'typescript' };
  return { data, ref };
}

/** A PHP file of a few lines, a `$this->` call of a name on one of them, read from the file or its answers. */
function phpCase(r) {
  const pool = ['$this->open($x);', '$this->a.b(1);', '$this->(1);', 'x', '', 'self::open();', '$this->open();', 'function f() { $this->open(); }', '$this ?-> open ( 1 );', '$this->'];
  const n = 1 + r.int(3);
  const ls = [];
  for (let i = 0; i < n; i++) ls.push(r.pick(pool));
  const text = ls.join('\n') + (r.chance(0.5) ? '\n' : '');
  const data = r.chance(0.12) ? { files: { 'a.php': text }, nodes: [], answers: { 'getFileLines\u0001a.php': null } } : { files: { 'a.php': text }, nodes: [] };
  const ref = { fromNodeId: '', referenceName: r.pick(['open', 'a.b', '', 'x.y', 'run']), referenceKind: r.chance(0.85) ? 'calls' : 'references',
    line: r.chance(0.5) ? n : 1 + r.int(n), column: 0, filePath: 'a.php', language: r.chance(0.9) ? 'php' : 'typescript' };
  return { data, ref };
}

/** A Dart class header with its leading comments and annotations, and the `extension` header in its several shapes. */
const DART_DECORATIONS = ['//', '// c', '@a(b)', '@a()', '@a(())', '@a(x)', '@ ', '@', '@a', '@a.b', '  ', '/* x */', ''];
const DART_HEADERS = ['extension on M {', 'extension<T>on M {', 'extension<A<>> on M {', 'extension<<<>>> on M {', 'extension<> on M {',
  'extension typex', 'extensionx', 'extension onx {', '  extension on M {', 'extension', 'on M {', 'extension type T {', 'extension Foo on Bar {', 'class C {', 'extension<T> on M {'];
function dartHeadCase(r) {
  const file = 'a.dart';
  const lines = [];
  for (let k = r.int(3); k > 0; k--) lines.push(r.pick(DART_DECORATIONS));
  const head = r.pick(DART_HEADERS);
  lines.push(head);
  if (head === 'extension') {
    for (let k = r.int(7); k > 0; k--) lines.push('');
    lines.push(r.pick(['on M {', 'on Foo {', '<T>on M {']));
  }
  for (let k = r.int(3); k > 0; k--) lines.push(r.pick(['}', '  void m() {}', '']));
  const text = lines.join(r.chance(0.15) ? '\r\n' : '\n');
  const nd = { id: 'd', kind: r.chance(0.85) ? 'class' : 'variable', name: 'M', qualifiedName: 'M', filePath: file, language: 'dart',
    startLine: 1, endLine: 1 + r.int(lines.length + 2), startColumn: 0, endColumn: 0 };
  const data = r.chance(0.08) ? { files: { [file]: text }, nodes: [nd], answers: { [`getFileLines\u0001${file}`]: null } } : { files: { [file]: text }, nodes: [nd] };
  return { data, node: nd };
}

/** Copies of a C++ qualifier: an out-of-line member for a full specialization, and a call through the qualifier. */
function cppQualifierCase(r) {
  const owner = r.pick(['Holder', 'Box', 'X']);
  const fname = r.pick(['f', 'g']);
  const file = 'h/x.cpp';
  const specArg = r.pick(['int', 'char', 'T']);
  const callArg = r.chance(0.7) ? r.pick(['int', 'char', 'T']) : null;
  const ownerLine = r.chance(0.8) ? `void ${owner}<${specArg}>::${fname}() {}` : `void ${owner}::${fname}() {}`;
  const callText = callArg === null ? `${owner}::${fname}(1);` : `${owner}<${callArg}>::${fname}(1);`;
  const text = ['template <>', ownerLine, callText, ''].join('\n');
  const nodes = [{ id: 'o', kind: 'function', name: fname, qualifiedName: `${owner}::${fname}`, filePath: file, language: 'cpp', startLine: 2, endLine: 2, startColumn: 0, endColumn: 0 }];
  if (r.chance(0.3)) nodes.push({ id: 'p', kind: 'function', name: fname, qualifiedName: fname, filePath: file, language: 'cpp', startLine: 2, endLine: 2, startColumn: 0, endColumn: 0 });
  const lang = r.chance(0.8) ? 'cpp' : 'typescript';
  const ref = { fromNodeId: '', referenceName: `${owner}::${fname}`, referenceKind: 'calls', line: 3, column: 0, filePath: file, language: lang };
  return { data: { files: { [file]: text }, nodes }, ref, nodes };
}

/** Twins of a Go symbol: folders, package clauses, names, kinds, languages and build constraints, and a reference. */
function goTwinsCase(r) {
  const exprs = ['linux', '!linux', 'unix', '!unix', 'ios', 'android', 'linux && amd64', 'darwin || windows', '!cgo', 'go1.21', 'linux && !cgo', 'gc', 'js', 'wasip1 || plan9'];
  const names = ['p/sep_ios.go', 'p/sep_linux.go', 'p/sep_windows_arm64.go', 'p/sep_darwin_amd64.go', 'p/sep.go', 'p/sep_linux_test.go', 'q/sep.go', 'p/sep.ts', 'p/t_linux.ts'];
  const clauses = ['p', 'p', 'p', 'q', 'main'];
  const files = {};
  const nodes = [];
  const count = 1 + r.int(4);
  const used = new Set();
  for (let k = 0; k < count; k++) {
    const f = r.pick(names);
    if (used.has(f)) continue;
    used.add(f);
    const head = r.chance(0.7) ? [`//go:build ${r.pick(exprs)}`, ''] : r.chance(0.5) ? [`// +build ${r.pick(['linux,amd64 darwin', '!plan9', 'ios', 'windows,!386'])}`, ''] : [];
    files[f] = [...head, `package ${r.pick(clauses)}`, 'func sep() {}'].join(r.chance(0.2) ? '\r\n' : '\n');
    nodes.push({
      id: `t${k}`, kind: r.chance(0.85) ? 'function' : 'variable', name: 'sep', qualifiedName: r.chance(0.85) ? 'sep' : 'Other::sep',
      filePath: f, language: f.endsWith('.ts') ? 'typescript' : 'go', startLine: head.length + 2, endLine: head.length + 2, startColumn: 0, endColumn: 0,
    });
  }
  const refFile = r.pick(['p/use.go', 'p/use.go', 'p/use.go', 'p/use_ios.go', 'p/use_linux.go']);
  files[refFile] = 'package p\nfunc f() { sep() }\n';
  const target = nodes.length && r.chance(0.95) ? r.pick(nodes).id : 'nx';
  const refLang = r.chance(0.85) ? 'go' : r.pick(LANGS);
  return { data: { files, nodes }, ref: { fromNodeId: '', referenceName: 'sep', referenceKind: 'calls', line: 2, column: 12, filePath: refFile, language: refLang }, text: r.chance(0.08) ? null : target };
}

function caseFor(unit, r, i) {
  const forced = FORCED[unit] && r.chance(0.9) ? (unit === 'enclosingScopeStartLine' && r.chance(0.5) ? 'pascal' : FORCED[unit]) : null;
  const project = projectOf(r, { files: 1 + r.int(3), nodes: 1 + r.int(8), lang: forced ?? (r.chance(0.5) ? r.pick(LANGS) : null) });
  const data = dataOf(project);
  const lang = project.lang;
  const ref = () => refOf(r, project, { lang: r.chance(0.7) ? lang : null });
  const node = () => (project.nodes.length && r.chance(0.8) ? r.pick(project.nodes) : { ...project.nodes[0] ?? {}, id: 'nx', kind: 'function', name: r.pick(NAMES), qualifiedName: r.pick(NAMES), filePath: Object.keys(project.files)[0], language: lang ?? 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 0 });
  const someNodes = () => project.nodes.filter(() => r.chance(0.7));
  switch (unit) {
    case 'isKotlinNumberBitwise': {
      const name = r.pick(['and', 'or', 'xor', 'shl', 'shr', 'ushr', 'inv', 'plus']);
      const owner = r.pick(['Byte', 'Short', 'Int', 'Long', 'UByte', 'Char', 'Foo', 'pkg.Int', 'pkg::Int']);
      // A qualifier with `::` (the last segment is the owner), or a name that is a type's name with a letter after it.
      const qn = r.chance(0.6) ? `${owner}::${name}` : `${owner}${r.pick(['x', '1', '.', ''])}`;
      const n = { id: 'kb', kind: 'method', name, qualifiedName: qn, filePath: Object.keys(project.files)[0], language: 'kotlin', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 };
      return { data, ref: { ...ref(), language: 'kotlin', referenceName: name }, node: n, text: null };
    }
    case 'isUnresolvedJsMemberCall': {
      const names = ['a.this.b.c', '1a.b.c', 'x.this.y.z', 'this.a.b', 'window.a.b', 'a.b', 'a.b.c', 'a1.b2.c3', '_x.$y.z', 'x.1a.b.c'];
      const rf = ref();
      return { data, ref: { ...rf, referenceName: r.chance(0.6) ? r.pick(names) : rf.referenceName, referenceKind: r.chance(0.8) ? 'calls' : rf.referenceKind,
        language: r.chance(0.8) ? 'javascript' : rf.language }, node: node(), text: null };
    }
    case 'isDartChainLink': {
      const rf = ref();
      if (r.chance(0.3)) Object.assign(rf, { referenceName: r.pick(['1a', 'a.b', 'x.1a', 'a.b.c']), referenceKind: 'calls', language: 'dart' });
      return { data, ref: rf, node: node(), text: null };
    }
    case 'isPythonImportStatementModule':
      return pythonImportCase(r);
    case 'phpSelfReceiver':
      return phpCase(r);
    case 'isReceiverLessSolidityCall': {
      const rf = ref();
      if (r.chance(0.3)) rf.referenceName = r.pick(ODD_NAMES);
      // The line is read through the context's answers too, when they hold a null line list (the fallback path).
      return { data: r.chance(0.1) ? { ...data, answers: { [`getFileLines\u0001${rf.filePath}`]: null } } : data, ref: rf, node: node(), text: null };
    }
    case 'isDartMemberRead': case 'isDartAnnotation': case 'hasNoReceiverOnLine': case 'isKotlinNumberBitwise': {
      const rf = ref();
      return { data, ref: rf, node: node(), text: null };
    }
    case 'enclosingScopeStartLine': {
      const rf = ref();
      if (r.chance(0.08)) rf.line = 0;
      return { data, ref: rf, node: node(), text: null };
    }
    case 'isUnnamedTestDouble':
      return { data, ref: ref(), node: node(), text: r.pick(RECEIVERS.concat(['MockedFoo.bar', 'Fake.Thing', 'FOO.BAR_X', 'fakeClient'])) };
    case 'receiverLink':
      return { text: r.pick(RECEIVERS.concat(['A.B.C', 'x.INSTANCE', 'Foo.BAR_BAZ', 'a.B', 'AB', 'X.ABc', 'x.aBC', 'A', 'Ab.CD'])) };
    case 'stdMethodNames': {
      const langs = Object.keys(STD).concat(['other', 'typescript']);
      return { text: r.pick(langs) };
    }
    case 'isStdMethodName': {
      const langs = Object.keys(STD).concat(['other']);
      const language = r.pick(langs);
      return { text: language, text2: r.chance(0.6) ? r.pick(['get', 'String', 'len', 'Len', 'NEW', 'Add', 'toString', 'empty?', 'nil?', 'to_s', 'println', 'x']) : r.pick(NAMES) };
    }
    case 'dartExtensionDecl': {
      if (r.chance(0.6)) return dartHeadCase(r);
      const nd = node();
      // A file read through the context's own answers (a null line list, the text read as one piece) happens too.
      return { data: r.chance(0.08) ? { ...data, answers: { [`getFileLines\u0001${nd.filePath}`]: null } } : data, node: nd };
    }
    case 'isDartUnnamedExtensionMember':
      return dartMemberCase(r);
    case 'isVbScopedCall': case 'isVbUnqualifiedName': {
      const rf = ref();
      if (r.chance(0.15)) rf.referenceName = r.pick(['', 'a.b', 'x']);
      return { data, ref: rf, text: r.chance(0.5) ? null : r.pick(['Me', 'MyBase', 'myclass', 'foo', 'x.y', 'MYBASE', 'xMe', 'MeX', 'mebar']) };
    }
    case 'rustNameSets': {
      const keys = ['Vec', 'Option', '0', '12', '012', 'Box', 'u8', 'str', ''];
      const list = [];
      for (const k of keys.filter(() => r.chance(0.5))) {
        const names = [];
        const n = r.int(5);
        for (let j = 0; j < n; j++) names.push(r.pick(NAMES.concat(['', 'Rc'])));
        list.push([k, names.join(r.chance(0.2) ? '  ' : ' ')]);
      }
      return { list };
    }
    case 'withoutImportNodes': case 'callableNodes': case 'latestAround':
      return { nodes: project.nodes.map((n) => ({ ...n, kind: r.chance(0.3) ? 'import' : n.kind })) };
    case 'endsAtScopeBoundary': {
      const a = r.pick(NAMES);
      const b = r.pick(NAMES);
      return { text: `${r.pick(['', 'a::', 'a.', 'x::y.', 'A::', '.', '::'])}${a}${r.chance(0.5) ? `::${b}` : ''}`, text2: r.chance(0.5) ? a : b };
    }
    case 'isMethodOwnerKind': case 'isPathHolder': case 'isObjectLiteralOwner':
      return { node: node() };
    case 'lastQualifiedSegment':
      return { text: r.pick(['a::b::c', 'x', 'A::', '::x', 'a.b::c.d', 'Foo::bar']) };
    case 'literalPlaceOf': case 'objectLiteralOwnerOf':
      return literalCase(r);
    case 'isUndeclaredTypeName':
      return { data, ref: ref(), text: r.pick(['Foo', 'bar', 'Vec', 'Map', 'x', 'Config', 'Owner', 'Émile', 'Self', 'aB', 'xY', 'aBc']) };
    case 'getInferScanStates':
      return { data };
    case 'memoPatterns': {
      const list = [];
      for (let j = 0; j < 1 + r.int(3); j++) list.push([r.pick(['a+', '(?<=x)y', '^\\d+$', '[A-Z]\\w*', 'z']), r.pick(['', 'i'])]);
      return { text: `k${i}-${r.int(1e9)}`, list };
    }
    case 'anyReceiverPatterns': {
      const list = [];
      for (let j = 0; j < 1 + r.int(3); j++) list.push([r.pick(['(?:^|\\s)foo', 'bar(?:^|x)', 'Z+']), r.pick(['', 'i'])]);
      return { text: `any${i}-${r.int(1e9)}`, list };
    }
    case 'isForeignReceiverSelfLoop':
      return { data, node: node(), text: r.pick(['this', 'self', 'other', 'obj', 'x', 'Self', 'items', '(a)']), ref: ref() };
    case 'cppSpecializationPool': {
      // An explicit specialization written as `Name<ARG>` in a header (or a plain definition), and a call that writes
      // the same arguments, or none, from a C++ or another file, beside a plain candidate.
      const pool = ['int', 'T->u', 'T->v', 'A->b', 'A->c', 'decltype(p->get())', 'Foo<int>', 'a->b<c>', 'unsigned short', 'T', 'x>y', 'float'];
      const arg = r.pick(pool);
      const callArg = r.chance(0.5) ? arg : r.pick(pool);
      const name = r.pick(['Read', 'num', 'call', 'get']);
      const file = 'r/h.h';
      const plain = r.chance(0.35);
      const specLine = plain ? `void ${name}(int x) {}` : `void ${name}<${arg}>(int x) {}`;
      const callLine = r.chance(0.3) ? `${name}(3);` : `${name}<${callArg}>(3);`;
      const text = ['template <>', specLine, callLine, ''].join('\n');
      const nodes = [];
      for (let k = 0; k < 1 + r.int(3); k++) nodes.push({ id: `s${k}`, kind: 'function', name, qualifiedName: name, filePath: file, language: 'cpp', startLine: 2, endLine: 2, startColumn: 0, endColumn: 0 });
      if (r.chance(0.5)) nodes.push({ id: 'pl', kind: 'function', name, qualifiedName: name, filePath: 'r/p.h', language: 'cpp', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
      const files = { [file]: text, 'r/p.h': `void ${name}(int x) {}\n` };
      const useFile = r.chance(0.8) ? file : 'r/use.ts';
      files[useFile] = callLine + '\n';
      const ref = { fromNodeId: '', referenceName: r.chance(0.7) ? name : `ns::${name}`, referenceKind: 'calls', line: 3, column: r.chance(0.8) ? 0 : r.int(4), filePath: useFile,
        language: r.chance(0.85) ? 'cpp' : 'typescript' };
      if (useFile !== file) ref.line = 1;
      return { data: { files, nodes }, ref, nodes };
    }
    case 'cppQualifierSpecializationPool':
      return cppQualifierCase(r);
    case 'preferGoBuildTwin':
      return goTwinsCase(r);
    case 'closestCopy': {
      // Copies of one symbol in folders at chosen depths: ties and a unique nearest copy both happen, and so do copies
      // whose qualified names differ.
      const dirs = ['a', 'a/b', 'a/c', 'x/y/z', 'a/b/c', 'q'];
      const qn = r.pick(['Mod::f', 'f', 'Mod::Sub::f']);
      const nodes = [];
      for (let k = 0; k < 2 + r.int(3); k++) {
        const base = r.chance(0.85) ? 'f.ts' : 'g.ts';
        const qk = r.chance(0.25) ? r.pick(['Mod::f', 'f', 'Mod::Sub::f']) : qn;
        nodes.push({ id: `c${k}`, kind: r.chance(0.9) ? 'function' : 'method', name: 'f', qualifiedName: qk, filePath: `${r.pick(dirs)}/${base}`, language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
      }
      const ref = { fromNodeId: '', referenceName: 'f', referenceKind: 'calls', line: 1, column: 0, filePath: `${r.pick(dirs)}/caller.ts`, language: 'typescript' };
      return { ref, nodes };
    }
    case 'rustChainedCallByName':
      return { ref: { ...ref(), language: r.chance(0.75) ? 'rust' : r.pick(LANGS), referenceKind: 'calls', referenceName: r.pick(['self.services.store.put', 'self.store().put', 'vis.map.get', 'self.0.len', 'a.b()', 'self.f.g', 'x.y.z', 'self.x', 'self.a.b.c.d', 'x.a.b']) } };
    case 'rubyMethodsOfKindFirst':
      return { nodes: project.nodes.map((n) => ({ ...n, language: r.chance(0.7) ? 'ruby' : n.language })), text: r.pick([null, 'class', 'instance']) };
    case 'namesExternalType':
      return { text: r.pick(['Vec', 'TFoo', 'EBar', 'Exception', 'Self', 'REQ_ID', 'Abc', 'AWebRequest', 'x', 'Map1', 'A', 'Ab', 'TF', 'Exceptionx', 'A.', 'A-b']), text2: r.pick(LANGS.concat(['pascal', 'rust', 'go', 'metal', 'cuda', 'csharp'])) };
    case 'flatWord':
      return { text: r.pick(['executor1', 'CBSecurity', 'web_push_request', 'SD', 'Ünïcode2', 'a1b22', '', 'Émile']) };
    case 'splitCamelCase':
      return { text: r.pick(['getHTTPResponse', 'parseXML_doc', 'a.b_c:d/e\\f', 'XMLHttpRequest', 'x', 'ABc', 'aBC', 'héllo WORLD', 'fooBar2Baz']) };
    case 'pathProximityFromDirs':
      return { list: ['src', 'lib', 'x'].filter(() => r.chance(0.6)), text: r.pick(['src/lib/a.ts', 'src/a.ts', 'lib/x/y/z.ts', 'a.ts', 'src/lib/x/y.ts']) };
    case 'computePathProximity': {
      const parts = ['src', 'lib', 'x', 'y'];
      const f = (k) => parts.filter(() => r.chance(0.6)).slice(0, k).concat(['f.ts']).join('/');
      return { text: f(3), text2: f(3) };
    }
    case 'isDecisiveSameFileMatch':
      return decisiveCase(r);
    case 'sharedDirDepth': {
      const parts = ['a', 'b', 'c'];
      const f = () => parts.filter(() => r.chance(0.6)).concat(['f.ts']).join('/');
      // Two equal paths happen: a copy of the loop that drops its length tests never ends on them.
      if (r.chance(0.08)) {
        const t = f();
        return { text: t, text2: t };
      }
      return { text: f(), text2: f() };
    }
    default:
      throw new Error(`no generator for ${unit}`);
  }
}
