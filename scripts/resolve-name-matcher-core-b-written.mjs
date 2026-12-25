// The written cases of the name matcher's shared predicates, second half: each unit's own shapes, by hand, the branches
// it has (CRLF texts, non-ASCII names, a file that lacks a line, a receiver on the line above, a node that
// starts a line, a Go file with a build constraint, a Rust chain, a Dart extension). Each case is a JSON
// object (scripts/resolve-name-matcher-core-b-lib.mjs: answerCase).

const node = (id, kind, name, qualifiedName, filePath, language, startLine, endLine, extra = {}) => ({
  id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn: 0, endColumn: 0, ...extra,
});
const ref = (referenceName, referenceKind, filePath, line, column, language, fromNodeId = '') => ({
  fromNodeId, referenceName, referenceKind, line, column, filePath, language,
});

const DART = 'lib/a.dart';
const data = (files, nodes = []) => ({ files, nodes });

export const WRITTEN = {
  isDartChainLink: [
    { data: data({ [DART]: 'var v = Provider.autoDispose.family(x)\nevents.map(mapper).transform(y)\n' }), ref: ref('family', 'calls', DART, 1, 24, 'dart') },
    { data: data({ [DART]: 'var v = Provider.autoDispose.family(x)\n' }), ref: ref('family', 'calls', DART, 1, 6, 'dart') },
    { data: data({ [DART]: 'x = a\r\n  .withEmail(e)\r\n' }), ref: ref('withEmail', 'calls', DART, 2, 3, 'dart') },
    { data: data({ [DART]: 'y = ...withEmail(e);\n' }), ref: ref('withEmail', 'calls', DART, 1, 7, 'dart') },
    { data: data({ [DART]: 'é = ñ.ok()\n' }), ref: ref('ok', 'calls', DART, 1, 6, 'dart') },
    { data: data({}), ref: ref('gone', 'calls', 'missing.dart', 3, 0, 'dart') },
    { data: data({ [DART]: 'a.b(c)\n' }), ref: ref('a.b', 'calls', DART, 1, 0, 'dart') },
  ],
  isDartMemberRead: [
    { ref: ref('area', 'references', DART, 1, 0, 'dart') },
    { ref: ref('x.area', 'references', DART, 1, 0, 'dart') },
    { ref: ref('Config.instance', 'references', DART, 1, 0, 'dart') },
    { ref: ref('x.area', 'calls', DART, 1, 0, 'dart') },
    { ref: ref('x.area', 'references', 'a.ts', 1, 0, 'typescript') },
    { ref: ref('$x._y', 'references', DART, 1, 0, 'dart') },
  ],
  isDartAnnotation: [
    { ref: ref('override', 'decorates', DART, 1, 0, 'dart') },
    { ref: ref('override', 'calls', DART, 1, 0, 'dart') },
    { ref: ref('x', 'decorates', 'a.ts', 1, 0, 'typescript') },
  ],
  isUnnamedTestDouble: [
    { data: data({ 'x.dart': 'void f() { g(); }\n' }, [node('m', 'method', 'open', 'FakeClient::open', 'x.dart', 'dart', 1, 1)]),
      node: node('m', 'method', 'open', 'FakeClient::open', 'x.dart', 'dart', 1, 1), text: 'client', ref: ref('open', 'calls', 'x.dart', 1, 0, 'dart') },
    { data: data({ 'x.dart': 'FakeClient c;\n' }, [node('m', 'method', 'open', 'FakeClient::open', 'x.dart', 'dart', 1, 1)]),
      node: node('m', 'method', 'open', 'FakeClient::open', 'x.dart', 'dart', 1, 1), text: 'client', ref: ref('open', 'calls', 'x.dart', 1, 0, 'dart') },
    { data: data({ 'x.dart': 'MockedResponse r;\n' }, [node('m', 'method', 'send', 'MockedResponse::send', 'x.dart', 'dart', 1, 1)]),
      node: node('m', 'method', 'send', 'MockedResponse::send', 'x.dart', 'dart', 1, 1), text: 'FakeHttp.Thing', ref: ref('send', 'calls', 'x.dart', 1, 0, 'dart') },
    { data: data({ 'x.dart': 'ok\n' }, [node('m', 'method', 'run', 'Real::run', 'x.dart', 'dart', 1, 1)]),
      node: node('m', 'method', 'run', 'Real::run', 'x.dart', 'dart', 1, 1), text: 'MOCK_CONST', ref: ref('run', 'calls', 'x.dart', 1, 0, 'dart') },
    { data: data({ 'x.dart': 'fé\n' }, [node('m', 'method', 'é', 'DummyÉ::é', 'x.dart', 'dart', 1, 1)]),
      node: node('m', 'method', 'é', 'DummyÉ::é', 'x.dart', 'dart', 1, 1), text: 'x', ref: ref('é', 'calls', 'x.dart', 1, 0, 'dart') },
  ],
  receiverLink: [{ text: 'a.b.C' }, { text: 'Foo.INSTANCE' }, { text: 'InitializationPhase.CONTROLLERS' }, { text: 'Foo.A_1' }, { text: 'x' }, { text: 'a.B' }],
  stdMethodNames: [{ text: 'go' }, { text: 'vbnet' }, { text: 'ruby' }, { text: 'typescript' }, { text: '' }],
  isStdMethodName: [
    { text: 'vbnet', text2: 'TOSTRING' }, { text: 'go', text2: 'String' }, { text: 'ruby', text2: 'empty?' },
    { text: 'python', text2: 'nope' }, { text: 'other', text2: 'String' }, { text: 'rust', text2: 'Self' },
  ],
  dartExtensionDecl: [
    { data: data({ [DART]: 'extension on Map<K, V> {\n  void f() {}\n}\n' }, [node('c', 'class', 'Map', 'Map', DART, 'dart', 1, 3)]), node: node('c', 'class', 'Map', 'Map', DART, 'dart', 1, 3) },
    { data: data({ [DART]: 'extension Foo on Bar {\n}\n' }, [node('c', 'class', 'Foo', 'Foo', DART, 'dart', 1, 2)]), node: node('c', 'class', 'Foo', 'Foo', DART, 'dart', 1, 2) },
    { data: data({ [DART]: 'extension type Id(int x) {\n}\n' }, [node('c', 'class', 'Id', 'Id', DART, 'dart', 1, 2)]), node: node('c', 'class', 'Id', 'Id', DART, 'dart', 1, 2) },
    { data: data({ [DART]: '@meta\r\n// c\r\nextension<T> on List<T> {\r\n}\r\n' }, [node('c', 'class', 'x', 'x', DART, 'dart', 3, 4)]), node: node('c', 'class', 'x', 'x', DART, 'dart', 3, 4) },
    { data: data({ [DART]: 'class A {}\n' }, [node('c', 'class', 'A', 'A', DART, 'dart', 1, 1)]), node: node('c', 'class', 'A', 'A', DART, 'dart', 1, 1) },
  ],
  isDartUnnamedExtensionMember: [
    { data: data({ [DART]: 'extension on Map<K, V> {\n  void f() {}\n}\n' }, [node('c', 'class', 'Map', 'Map', DART, 'dart', 1, 3), node('m', 'method', 'f', 'Map::f', DART, 'dart', 2, 2)]),
      node: node('m', 'method', 'f', 'Map::f', DART, 'dart', 2, 2) },
    { data: data({ [DART]: 'extension Foo on Bar {\n  void f() {}\n}\n' }, [node('c', 'class', 'Foo', 'Foo', DART, 'dart', 1, 3), node('m', 'method', 'f', 'Foo::f', DART, 'dart', 2, 2)]),
      node: node('m', 'method', 'f', 'Foo::f', DART, 'dart', 2, 2) },
    { data: data({ [DART]: 'class A {\n  void f() {}\n}\n' }, [node('c', 'class', 'A', 'A', DART, 'dart', 1, 3), node('m', 'method', 'f', 'A::f', DART, 'dart', 2, 2)]),
      node: node('m', 'method', 'f', 'A::f', DART, 'dart', 2, 2) },
    { data: data({ [DART]: 'void f() {}\n' }, [node('m', 'function', 'f', 'f', DART, 'dart', 1, 1)]), node: node('m', 'function', 'f', 'f', DART, 'dart', 1, 1) },
  ],
  isKotlinNumberBitwise: [
    { node: node('f', 'method', 'and', 'Byte::and', 'k.kt', 'kotlin', 1, 1), ref: ref('and', 'calls', 'k.kt', 1, 0, 'kotlin') },
    { node: node('f', 'method', 'and', 'Foo::and', 'k.kt', 'kotlin', 1, 1), ref: ref('and', 'calls', 'k.kt', 1, 0, 'kotlin') },
    { node: node('f', 'method', 'shr', 'pkg.Long.shr', 'k.kt', 'kotlin', 1, 1), ref: ref('shr', 'calls', 'k.kt', 1, 0, 'kotlin') },
    { node: node('f', 'method', 'inv', 'Int::inv', 'k.java', 'java', 1, 1), ref: ref('inv', 'calls', 'k.kt', 1, 0, 'java') },
    { node: node('f', 'method', 'xor', 'Char::xor', 'k.kt', 'kotlin', 1, 1), ref: ref('xor', 'calls', 'k.kt', 1, 0, 'kotlin') },
  ],
  isVbScopedCall: [
    { data: data({ 'a.vb': 'Dim x = Foo(4)\r\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 8, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'x.Foo(4)\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 2, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'x.Foo(4)\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 2, 'vbnet'), text: 'ME' },
    { data: data({ 'a.vb': 'Me.Foo(4)\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 3, 'vbnet'), text: 'me' },
    { data: data({ 'a.vb': 'MyBase.Foo(4)\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 7, 'vbnet'), text: 'MyBase' },
    { data: data({ 'a.vb': '  .Foo(4)\n' }), ref: ref('Foo', 'calls', 'a.vb', 1, 3, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'Foo(4)\n' }), ref: ref('Foo', 'references', 'a.vb', 1, 0, 'vbnet'), text: null },
  ],
  isVbUnqualifiedName: [
    { data: data({ 'a.vb': 'x = New Point(4, 285)\r\n' }), ref: ref('Point', 'instantiates', 'a.vb', 1, 8, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'x.Point(1)\n' }), ref: ref('Point', 'instantiates', 'a.vb', 1, 2, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'Me.Run()\n' }), ref: ref('Run', 'calls', 'a.vb', 1, 3, 'vbnet'), text: null },
    { data: data({ 'a.vb': 'Run()\n' }), ref: ref('Run', 'calls', 'a.vb', 1, 0, 'vbnet'), text: 'Me' },
    { data: data({ 'a.vb': 'Run()\n' }), ref: ref('Run', 'references', 'a.vb', 1, 0, 'vbnet'), text: null },
  ],
  phpSelfReceiver: [
    { data: data({ 'a.php': '$this->open($x);\n' }), ref: ref('open', 'calls', 'a.php', 1, 8, 'php') },
    { data: data({ 'a.php': 'self::open();\n' }), ref: ref('open', 'calls', 'a.php', 1, 6, 'php') },
    { data: data({ 'a.php': 'parent::open();\n' }), ref: ref('open', 'calls', 'a.php', 1, 8, 'php') },
    { data: data({ 'a.php': 'other->open();\n' }), ref: ref('open', 'calls', 'a.php', 1, 8, 'php') },
    { data: data({ 'a.php': '' }), ref: ref('open', 'calls', 'a.php', 1, 0, 'php') },
    { data: data({ 'a.php': '$this ?-> open ( 1 );\r\n' }), ref: ref('open', 'calls', 'a.php', 1, 0, 'php') },
  ],
  rustNameSets: [
    { list: [['Vec', 'a b c'], ['Option', 'a  b']] },
    { list: [['12', 'x'], ['Box', 'y'], ['0', 'z z']] },
    { list: [['', '']] },
    { list: [['Rc', 'é ñ']] },
  ],
  withoutImportNodes: [
    { nodes: [node('a', 'function', 'a', 'a', 'x.ts', 'typescript', 1, 1), node('b', 'import', 'b', 'b', 'x.ts', 'typescript', 2, 2)] },
    { nodes: [node('a', 'function', 'a', 'a', 'x.ts', 'typescript', 1, 1)] },
    { nodes: [] },
  ],
  callableNodes: [
    { nodes: [node('a', 'function', 'a', 'a', 'x.ts', 'typescript', 1, 1), node('v', 'variable', 'v', 'v', 'x.ts', 'typescript', 2, 2)] },
    { nodes: [node('a', 'function', 'a', 'a', 'x.ts', 'typescript', 1, 1), node('c', 'class', 'C', 'C', 'x.ts', 'typescript', 2, 2)] },
    { nodes: [] },
  ],
  endsAtScopeBoundary: [
    { text: 'a::b', text2: 'b' }, { text: 'a.b', text2: 'b' }, { text: 'ab', text2: 'b' }, { text: 'b', text2: 'b' }, { text: 'a::b', text2: 'a::b' }, { text: 'ab::c', text2: 'c' },
  ],
  isMethodOwnerKind: [
    { node: node('n', 'class', 'A', 'A', 'x', 'typescript', 1, 1) }, { node: node('n', 'module', 'A', 'A', 'x', 'scala', 1, 1) },
    { node: node('n', 'module', 'A', 'A', 'x', 'typescript', 1, 1) }, { node: node('n', 'union', 'A', 'A', 'x', 'cpp', 1, 1) },
  ],
  lastQualifiedSegment: [{ text: 'a::b::c' }, { text: 'x' }, { text: 'a::' }, { text: '::x' }, { text: 'é::ñ' }],
  isPathHolder: [
    { node: node('v', 'variable', 'x', 'App.utils', 'x.js', 'javascript', 1, 1) }, { node: node('v', 'variable', 'x', 'x', 'x.js', 'javascript', 1, 1) },
  ],
  literalPlaceOf: [
    { data: data({ 'x.js': 'export const api = {\n  call() {\n    helper();\n  },\n  get: () => 1,\n}\n' }, [
      node('h', 'constant', 'api', 'api', 'x.js', 'javascript', 1, 6, { signature: '= {' }),
      node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 4),
    ]), node: node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 4) },
    { data: data({ 'x.js': 'const api = {\n  load() {\n    const a = { go() { return 1; } };\n    return a;\n  }\n};\n' }, [
      node('h', 'constant', 'api', 'api', 'x.js', 'javascript', 1, 6, { signature: '= {' }),
      node('g', 'function', 'go', 'api::go', 'x.js', 'javascript', 3, 3),
    ]), node: node('g', 'function', 'go', 'api::go', 'x.js', 'javascript', 3, 3) },
    { data: data({ 'x.js': 'function run() {\n  return 1;\n}\n' }, [node('f', 'function', 'run', 'run', 'x.js', 'javascript', 1, 3)]),
      node: node('f', 'function', 'run', 'run', 'x.js', 'javascript', 1, 3) },
    { data: data({ 'x.ts': 'const api = {\r\n  call() {\r\n  },\r\n};\r\n' }, [
      node('h', 'constant', 'api', 'api', 'x.ts', 'typescript', 1, 4, { signature: '= {' }),
      node('f', 'function', 'call', 'api::call', 'x.ts', 'typescript', 2, 3),
    ]), node: node('f', 'function', 'call', 'api::call', 'x.ts', 'typescript', 2, 3) },
  ],
  objectLiteralOwnerOf: [
    { data: data({ 'x.js': 'const api = {\n  call() {}\n};\n' }, [
      node('h', 'constant', 'api', 'api', 'x.js', 'javascript', 1, 3, { signature: '= {' }),
      node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 2),
    ]), node: node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 2) },
    { data: data({ 'x.js': 'function f() {}\n' }, [node('f', 'function', 'f', 'f', 'x.js', 'javascript', 1, 1)]), node: node('f', 'function', 'f', 'f', 'x.js', 'javascript', 1, 1) },
  ],
  cppSpecializationPool: [
    { data: data({ 'r.h': 'template <>\ninline bool Read<int32_t, TYPE_INT32>(int x) {}\n' }, [
      node('s', 'function', 'Read', 'Read', 'r.h', 'cpp', 2, 2, { signature: '(int x)' }),
      node('g', 'function', 'Read', 'Read', 'r.h', 'cpp', 2, 2),
    ]), ref: ref('Read', 'calls', 'r.h', 1, 0, 'cpp'), nodes: [node('s', 'function', 'Read', 'Read', 'r.h', 'cpp', 2, 2, { signature: '(int x)' }), node('g', 'function', 'Read', 'Read', 'r.h', 'cpp', 2, 2)] },
    { data: data({ 'r.cc': 'void f() { Read<int>(3); }\n' }), ref: ref('Read<int>', 'calls', 'r.cc', 1, 11, 'cpp'), nodes: [] },
    { data: data({ 'r.cc': 'void f() { num<unsigned short>(); }\n' }), ref: ref('num', 'calls', 'r.cc', 1, 11, 'cpp'), nodes: [node('n1', 'function', 'num', 'num', 'r.cc', 'cpp', 1, 1)] },
  ],
  cppQualifierSpecializationPool: [
    { data: data({ 'f.cc': 'int x = formatter<int>::format(v);\n' }), ref: ref('formatter::format', 'calls', 'f.cc', 1, 8, 'cpp'),
      nodes: [node('a', 'method', 'format', 'formatter::format', 'f.cc', 'cpp', 1, 1, { signature: '(T v)' })] },
    { data: data({ 'f.cc': 'int x = formatter::format(v);\n' }), ref: ref('formatter::format', 'calls', 'f.cc', 1, 8, 'cpp'), nodes: [] },
  ],
  isUndeclaredTypeName: [
    { data: data({}), ref: ref('Foo', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'Foo' },
    { data: data({}, [node('c', 'class', 'Foo', 'Foo', 'b.ts', 'typescript', 1, 1)]), ref: ref('Foo', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'Foo' },
    { data: data({}, [node('c', 'class', 'Foo', 'Foo', 'b.cs', 'csharp', 1, 1)]), ref: ref('Foo', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'Foo' },
    { data: data({}, [node('c', 'function', 'foo', 'foo', 'b.ts', 'typescript', 1, 1)]), ref: ref('foo', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'foo' },
    { data: data({}, [node('c', 'class', 'Émile', 'Émile', 'b.ts', 'javascript', 1, 1)]), ref: ref('x', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'Émile' },
  ],
  getInferScanStates: [{ data: data({}) }, { data: data({ 'a.ts': 'x' }) }],
  memoPatterns: [
    { text: 'memo-written-1', list: [['a+', ''], ['b', 'i']] },
    { text: 'memo-written-2', list: [['(?<=x)y', '']] },
    { text: 'memo-written-3', list: [] },
  ],
  anyReceiverPatterns: [
    { text: 'any-written-1', list: [['(?:^|\\s)foo', ''], ['bar', 'i']] },
    { text: 'any-written-2', list: [['x(?:^|y)', '']] },
  ],
  enclosingScopeStartLine: [
    { data: data({ 'a.ts': 'function a() {\n  b();\n}\n' }, [node('f', 'function', 'a', 'a', 'a.ts', 'typescript', 1, 3)]), ref: ref('b', 'calls', 'a.ts', 2, 2, 'typescript') },
    { data: data({ 'a.ts': 'x\n' }), ref: ref('b', 'calls', 'a.ts', 1, 0, 'typescript') },
    { data: data({ 'a.ts': 'x\n' }), ref: ref('b', 'calls', 'a.ts', 9, 0, 'typescript') },
  ],
  latestAround: [
    { nodes: [node('a', 'function', 'a', 'a', 'x', 'typescript', 1, 5), node('b', 'method', 'b', 'b', 'x', 'typescript', 3, 4), node('c', 'method', 'c', 'c', 'x', 'typescript', 3, 4)] },
    { nodes: [] },
    { nodes: [node('a', 'function', 'a', 'a', 'x', 'typescript', 4, 2)] },
  ],
  isForeignReceiverSelfLoop: [
    { data: data({ 'a.ts': 'function run() {\n  other.run();\n}\n' }, [node('r', 'function', 'run', 'run', 'a.ts', 'typescript', 1, 3)]), node: node('r', 'function', 'run', 'run', 'a.ts', 'typescript', 1, 3),
      text: 'other', ref: ref('run', 'calls', 'a.ts', 2, 8, 'typescript', 'r') },
    { data: data({ 'a.ts': 'function run() {\n  this.run();\n}\n' }, [node('r', 'function', 'run', 'run', 'a.ts', 'typescript', 1, 3)]), node: node('r', 'function', 'run', 'run', 'a.ts', 'typescript', 1, 3),
      text: 'this', ref: ref('run', 'calls', 'a.ts', 2, 8, 'typescript', 'r') },
    { data: data({ 'a.go': 'func run() {\n  x.run()\n}\n' }, [node('r', 'function', 'run', 'run', 'a.go', 'go', 1, 3)]), node: node('r', 'function', 'run', 'run', 'a.go', 'go', 1, 3),
      text: 'x', ref: ref('run', 'calls', 'a.go', 2, 2, 'go', 'r') },
    { data: data({ 'a.cs': 'public static int Len(this string s) {\n  return s.Select(e => e.Len());\n}\n' }, [node('r', 'method', 'Len', 'Len', 'a.cs', 'csharp', 1, 3, { signature: '(this string s)' })]),
      node: node('r', 'method', 'Len', 'Len', 'a.cs', 'csharp', 1, 3), text: 'e', ref: ref('Len', 'calls', 'a.cs', 2, 30, 'csharp', 'r') },
  ],
  isPythonImportStatementModule: [
    { data: data({ 'a.py': 'import os, sys\n' }), ref: ref('sys', 'imports', 'a.py', 1, 11, 'python') },
    { data: data({ 'a.py': 'import os, \\\n  sys\n' }), ref: ref('sys', 'imports', 'a.py', 2, 2, 'python') },
    { data: data({ 'a.py': 'from a import b\n' }), ref: ref('b', 'imports', 'a.py', 1, 13, 'python') },
    { data: data({ 'a.py': 'x = 1; import os\r\n' }), ref: ref('os', 'imports', 'a.py', 1, 16, 'python') },
    { data: data({ 'a.ts': 'import os\n' }), ref: ref('os', 'imports', 'a.ts', 1, 7, 'typescript') },
  ],
  preferGoBuildTwin: [
    { data: data({ 'sep_unix.go': 'package p\n\n//go:build unix\n\nfunc sep() {}\n', 'sep_other.go': 'package p\n\n//go:build !unix\n\nfunc sep() {}\n', 'use.go': 'package p\nfunc f() { sep() }\n' },
      [node('u', 'function', 'sep', 'sep', 'sep_unix.go', 'go', 5, 5), node('o', 'function', 'sep', 'sep', 'sep_other.go', 'go', 5, 5)]),
      ref: ref('sep', 'calls', 'use.go', 2, 12, 'go'), text: 'o' },
    { data: data({ 'a_linux.go': 'package p\nfunc g() {}\n', 'a_windows.go': 'package p\nfunc g() {}\n', 'use.go': 'package p\n' },
      [node('l', 'function', 'g', 'g', 'a_linux.go', 'go', 2, 2), node('w', 'function', 'g', 'g', 'a_windows.go', 'go', 2, 2)]),
      ref: ref('g', 'calls', 'use.go', 2, 0, 'go'), text: 'w' },
    { data: data({ 'x.go': 'package p\nfunc h() {}\n' }, [node('h', 'function', 'h', 'h', 'x.go', 'go', 2, 2)]), ref: ref('h', 'calls', 'x.go', 2, 0, 'go'), text: 'h' },
    { data: data({ 'b.go': 'package p\nfunc h() {}\n' }, [node('h', 'function', 'h', 'h', 'b.go', 'go', 2, 2)]), ref: ref('h', 'calls', 'b.go', 2, 0, 'go'), text: null },
  ],
  rustChainedCallByName: [
    { ref: ref('self.services.store.put', 'calls', 'a.rs', 1, 0, 'rust') },
    { ref: ref('self.store().put', 'calls', 'a.rs', 1, 0, 'rust') },
    { ref: ref('self.x', 'calls', 'a.rs', 1, 0, 'rust') },
    { ref: ref('vis.map.get', 'calls', 'a.rs', 1, 0, 'rust') },
    { ref: ref('vis.map.get', 'references', 'a.rs', 1, 0, 'rust') },
    { ref: ref('self.0.len', 'calls', 'a.rs', 1, 0, 'rust') },
  ],
  rubyMethodsOfKindFirst: [
    { nodes: [node('a', 'method', 'a', 'A::a', 'x.rb', 'ruby', 1, 1, { isStatic: false }), node('b', 'method', 'b', 'A::b', 'x.rb', 'ruby', 2, 2, { isStatic: true })], text: 'class' },
    { nodes: [node('a', 'method', 'a', 'A::a', 'x.rb', 'ruby', 1, 1, { isStatic: false }), node('b', 'method', 'b', 'A::b', 'x.rb', 'ruby', 2, 2, { isStatic: true })], text: 'instance' },
    { nodes: [node('a', 'method', 'a', 'A::a', 'x.rb', 'ruby', 1, 1, { isStatic: true }), node('b', 'method', 'b', 'A::b', 'x.rb', 'ruby', 2, 2, { isStatic: true })], text: 'class' },
    { nodes: [node('a', 'method', 'a', 'A::a', 'x.rb', 'ruby', 1, 1, { isStatic: false })], text: 'class' },
    { nodes: [node('a', 'method', 'a', 'A::a', 'x.ts', 'typescript', 1, 1, { isStatic: true }), node('b', 'method', 'b', 'A::b', 'x.rb', 'ruby', 2, 2, { isStatic: true })], text: null },
  ],
  isUnresolvedJsMemberCall: [
    { ref: ref('api.groupReports.getAll', 'calls', 'a.ts', 1, 0, 'typescript') },
    { ref: ref('this.a.b', 'calls', 'a.ts', 1, 0, 'typescript') },
    { ref: ref('window.a.b', 'calls', 'a.ts', 1, 0, 'javascript') },
    { ref: ref('a.b', 'calls', 'a.ts', 1, 0, 'typescript') },
    { ref: ref('a.b.c', 'references', 'a.ts', 1, 0, 'typescript') },
    { ref: ref('a.b.c', 'calls', 'a.py', 1, 0, 'python') },
  ],
  namesExternalType: [
    { text: 'TFoo', text2: 'pascal' }, { text: 'Foo', text2: 'pascal' }, { text: 'Vec', text2: 'rust' }, { text: 'Self', text2: 'rust' },
    { text: 'REQ_ID', text2: 'rust' }, { text: 'Map', text2: 'go' }, { text: 'Map', text2: 'typescript' }, { text: 'iFoo', text2: 'java' },
  ],
  flatWord: [{ text: 'executor1' }, { text: 'CBSecurity' }, { text: 'Ünï2' }, { text: '' }, { text: 'a1b22' }],
  splitCamelCase: [{ text: 'getHTTPResponse' }, { text: 'parseXML_doc' }, { text: 'a.b_c:d/e\\f' }, { text: 'héllo WORLD' }, { text: 'x' }, { text: 'ABc' }],
  pathProximityFromDirs: [
    { list: ['src', 'lib'], text: 'src/lib/a.ts' }, { list: ['src'], text: 'src/a.ts' }, { list: [], text: 'a.ts' }, { list: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], text: 'a/b/c/d/e/f/g/h.ts' },
  ],
  computePathProximity: [
    { text: 'src/lib/a.ts', text2: 'src/lib/b.ts' }, { text: 'a.ts', text2: 'b.ts' }, { text: 'x/y/z/a.ts', text2: 'x/q/z.ts' },
  ],
  isDecisiveSameFileMatch: [
    { data: data({ 'a.ts': 'class C {\n  run() {}\n  go() { run(); }\n}\n' }, [node('c', 'class', 'C', 'C', 'a.ts', 'typescript', 1, 4), node('r', 'method', 'run', 'C::run', 'a.ts', 'typescript', 2, 2)]),
      node: node('r', 'method', 'run', 'C::run', 'a.ts', 'typescript', 2, 2), ref: ref('run', 'calls', 'a.ts', 3, 12, 'typescript', 'g'), nodes: [node('r', 'method', 'run', 'C::run', 'a.ts', 'typescript', 2, 2)] },
    { data: data({ 'a.ts': 'function f() {}\nfunction g() { f(); }\n' }, [node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1)]),
      node: node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1), ref: ref('f', 'calls', 'a.ts', 2, 14, 'typescript', 'g'), nodes: [node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1)] },
    { data: data({ 'a.ts': 'x\n' }, [node('f', 'function', 'f', 'f', 'b.ts', 'typescript', 1, 1)]),
      node: node('f', 'function', 'f', 'f', 'b.ts', 'typescript', 1, 1), ref: ref('f', 'calls', 'a.ts', 2, 14, 'typescript', 'g'), nodes: [] },
  ],
  sharedDirDepth: [
    { text: 'a/b/c.ts', text2: 'a/b/d.ts' }, { text: 'a/c.ts', text2: 'b/c.ts' }, { text: 'c.ts', text2: 'd.ts' }, { text: '', text2: '' },
  ],
  closestCopy: [
    { ref: ref('f', 'calls', 'rc2/flymod/src/a.ts', 1, 0, 'typescript'), nodes: [node('a', 'function', 'f', 'Mod::f', 'rc2/flymod/src/f.ts', 'typescript', 1, 1), node('b', 'function', 'f', 'Mod::f', 'rcpro2/flymod/src/f.ts', 'typescript', 1, 1)] },
    { ref: ref('f', 'calls', 'x/y/a.ts', 1, 0, 'typescript'), nodes: [node('a', 'function', 'f', 'Mod::f', 'x/y/f.ts', 'typescript', 1, 1), node('b', 'function', 'f', 'Mod::f', 'x/z/f.ts', 'typescript', 1, 1)] },
    { ref: ref('f', 'calls', 'x/y/a.ts', 1, 0, 'typescript'), nodes: [node('a', 'function', 'f', 'Mod::f', 'x/y/f.ts', 'typescript', 1, 1), node('b', 'class', 'f', 'Mod::f', 'x/y/f.ts', 'typescript', 1, 1)] },
    { ref: ref('f', 'calls', 'x/y/a.ts', 1, 0, 'typescript'), nodes: [node('a', 'function', 'f', 'Mod::f', 'x/y/f.ts', 'typescript', 1, 1)] },
  ],
  isReceiverLessSolidityCall: [
    { data: data({ 'a.sol': '  _msgSender();\n' }), ref: ref('_msgSender', 'calls', 'a.sol', 1, 2, 'solidity') },
    { data: data({ 'a.sol': '  token._msgSender();\n' }), ref: ref('_msgSender', 'calls', 'a.sol', 1, 8, 'solidity') },
    { data: data({ 'a.sol': '  token\n    ._msgSender();\n' }), ref: ref('_msgSender', 'calls', 'a.sol', 2, 5, 'solidity') },
    { data: data({ 'a.sol': '' }), ref: ref('f', 'calls', 'a.sol', 1, 0, 'solidity') },
  ],
};

// More rows, so that every ported unit has at least four written cases. The expected answer of each row is the
// reference's own, computed when the test runs (scripts/resolve-name-matcher-core-b-lib.mjs: answerCase).
WRITTEN.isDartAnnotation.push(
  { ref: ref('@meta', 'decorates', DART, 2, 0, 'dart') },
  { ref: ref('x', 'decorates', DART, 1, 0, 'javascript') },
);
WRITTEN.withoutImportNodes.push(
  { nodes: [node('i', 'import', 'i', 'i', 'x.ts', 'typescript', 1, 1), node('j', 'import', 'j', 'j', 'x.ts', 'typescript', 1, 1)] },
  { nodes: [node('c', 'class', 'C', 'C', 'x.ts', 'typescript', 1, 2), node('i', 'import', 'i', 'i', 'x.ts', 'typescript', 3, 3)] },
);
WRITTEN.callableNodes.push(
  { nodes: [node('m', 'method', 'm', 'A::m', 'x.ts', 'typescript', 1, 1), node('c', 'class', 'A', 'A', 'x.ts', 'typescript', 1, 3)] },
  { nodes: [node('k', 'constant', 'K', 'K', 'x.ts', 'typescript', 1, 1), node('f', 'function', 'f', 'f', 'x.ts', 'typescript', 2, 2)] },
);
WRITTEN.isPathHolder.push(
  { node: node('v', 'variable', 'x', 'a.b.c', 'x.js', 'javascript', 1, 1) },
  { node: node('k', 'constant', 'K', 'K.L', 'x.js', 'javascript', 1, 1) },
);
WRITTEN.objectLiteralOwnerOf.push(
  { data: data({ 'x.js': 'const api = {\n  call() {}\n};\n' }, [node('h', 'constant', 'api', 'api', 'x.js', 'javascript', 1, 3, { signature: '= {' }), node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 2)]),
    node: node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 2, 2) },
  { data: data({ 'x.js': 'const api = 1;\n' }, [node('h', 'constant', 'api', 'api', 'x.js', 'javascript', 1, 1, { signature: '= 1' }), node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 1, 1)]),
    node: node('f', 'function', 'call', 'api::call', 'x.js', 'javascript', 1, 1) },
);
WRITTEN.cppSpecializationPool.push(
  { data: data({ 'r/h.h': 'template <>\nvoid Read<A->b>(int x) {}\nRead<A->c>(3);\n' }), ref: ref('Read', 'calls', 'r/h.h', 3, 0, 'cpp'), nodes: [node('s', 'function', 'Read', 'Read', 'r/h.h', 'cpp', 2, 2)] },
  { data: data({ 'r/h.h': 'template <>\nvoid Read<T->u>(int x) {}\nRead<T->u>(3);\n' }), ref: ref('Read', 'calls', 'r/h.h', 3, 0, 'cpp'), nodes: [node('s', 'function', 'Read', 'Read', 'r/h.h', 'cpp', 2, 2)] },
);
WRITTEN.cppQualifierSpecializationPool.push(
  { data: data({ 'f.cc': 'int x = fmt<A->b>::get(v);\n' }), ref: ref('fmt::get', 'calls', 'f.cc', 1, 8, 'cpp'),
    nodes: [node('a', 'method', 'get', 'fmt::get', 'f.cc', 'cpp', 1, 1, { signature: '(T v)' })] },
  { data: data({ 'f.cc': 'int x = fmt<A->c>::get(v);\n' }), ref: ref('fmt::get', 'calls', 'f.cc', 1, 8, 'cpp'),
    nodes: [node('a', 'method', 'get', 'fmt::get', 'f.cc', 'cpp', 1, 1, { signature: '(T v)' })] },
);
WRITTEN.getInferScanStates.push(
  { data: data({}, [node('n', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1)]) },
  { data: data({ 'b.ts': 'y\n' }) },
);
WRITTEN.memoPatterns.push(
  { text: 'memo-written-4', list: [['\\d+', 'g']] },
  { text: 'memo-written-5', list: [['[a-z]', '']] },
);
WRITTEN.anyReceiverPatterns.push(
  { text: 'any-written-3', list: [['foo$', 'i']] },
  { text: 'any-written-4', list: [['(?:^|x)y', '']] },
);
WRITTEN.enclosingScopeStartLine.push(
  { data: data({ 'a.ts': 'class C {\n  m() {\n    b();\n  }\n}\n' }, [node('m', 'method', 'm', 'C::m', 'a.ts', 'typescript', 2, 4)]), ref: ref('b', 'calls', 'a.ts', 3, 4, 'typescript') },
  { data: data({ 'a.ts': 'function a() {\n  b();\n}\n' }, [node('f', 'function', 'a', 'a', 'a.ts', 'typescript', 1, 3)]), ref: ref('b', 'calls', 'a.ts', 2, 2, 'typescript') },
);
WRITTEN.latestAround.push(
  { nodes: [node('a', 'function', 'a', 'a', 'x', 'typescript', 2, 3), node('b', 'method', 'b', 'b', 'x', 'typescript', 1, 1)] },
);
WRITTEN.computePathProximity.push(
  { text: 'src/x.ts', text2: 'lib/x.ts' },
);
WRITTEN.isDecisiveSameFileMatch.push(
  { data: data({ 'a.ts': 'function f() {}\n' }, [node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1)]), node: node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1),
    ref: ref('f', 'calls', 'a.ts', 1, 0, 'typescript', 'f'), nodes: [node('f', 'function', 'f', 'f', 'a.ts', 'typescript', 1, 1)] },
);

// Inputs on which a changed copy of the reference answers differently from the reference, or never ends (each
// shape is one input; the kernel and the reference must agree on it).

// namesExternalType: a one-letter receiver, a receiver with a metal or cuda language, Pascal's two-letter and
// Exception-prefixed names, a receiver ending in a dot.
WRITTEN.namesExternalType.push(
  { text: 'A', text2: 'typescript' },
  { text: 'Vec', text2: 'metal' },
  { text: 'Vec', text2: 'cuda' },
  { text: 'TF', text2: 'pascal' },
  { text: 'Exceptionx', text2: 'pascal' },
  { text: 'A.', text2: 'typescript' },
);

// isUnresolvedJsMemberCall: a dotted name with a non-leading `this`, and a chain that starts with a digit.
WRITTEN.isUnresolvedJsMemberCall.push(
  { ref: ref('a.this.b.c', 'calls', 'a.js', 1, 0, 'javascript') },
  { ref: ref('1a.b.c', 'calls', 'a.js', 1, 0, 'javascript') },
);

// receiverLink: a single all-capitals segment, and a last segment that is only partly capitals.
WRITTEN.receiverLink.push(
  { text: 'AB' },
  { text: 'X.ABc' },
  { text: 'x.aBC' },
);

// dartExtensionDecl: the leading comment, annotation and whitespace forms, a generic with no space before `on`,
// empty generics, a head split over several lines, and a name that continues the keyword.
const dartExt = (text, start, end, extra = {}) => ({ data: data({ 'a.dart': text }), node: node('d', 'class', 'Ext', 'Ext', 'a.dart', 'dart', start, end, extra) });
WRITTEN.dartExtensionDecl.push(
  dartExt('//\nextension on A {\n}\n', 1, 3),
  dartExt('extension<T>on M {\n}\n', 1, 2),
  { data: { files: { 'a.dart': 'x\nextension on M {\n}\n' }, nodes: [], answers: { 'getFileLines\u0001a.dart': null } }, node: node('d', 'class', 'M', 'M', 'a.dart', 'dart', 2, 3) },
  dartExt('@a(b)extension on M {\n}\n', 1, 2),
  dartExt('@ extension on M {\n}\n', 1, 2),
  dartExt('  extension on M {\n}\n', 1, 2),
  dartExt('@a()\nextension on M {\n}\n', 1, 3),
  dartExt('extension<A<>> on M {\n}\n', 1, 2),
  dartExt('@a(())\nextension on M {\n}\n', 1, 3),
  dartExt('extension\n\n\n\n\n\non M {\n}\n', 1, 7),
  dartExt('extensionx\n', 1, 1),
  dartExt('@a(x)\nextension on M {\n}\n', 1, 3),
  dartExt('extension<<<>>> on M {\n}\n', 1, 2),
  dartExt('extension typex\n', 1, 1),
  dartExt('extension<> on M {\n}\n', 1, 2),
  dartExt('extension onx {\n}\n', 1, 2),
);

// isDartUnnamedExtensionMember: the owner's name cut from a qualified name with no or a short qualifier, the owner
// that is not the method's own class, a class that starts or ends beside the method, a non-Dart method.
const dartMember = (text, nodes, method) => ({ data: data({ 'a.dart': text }, nodes), node: method });
const dartClass = (qn, start, end) => node('c', 'class', qn.split('::').pop(), qn, 'a.dart', 'dart', start, end);
const dartMethod = (qn, line, language = 'dart') => node('m', 'method', qn.split('::').pop(), qn, 'a.dart', language, line, line);
WRITTEN.isDartUnnamedExtensionMember.push(
  dartMember('extension on M {\n  void m() {}\n}\n', [dartClass('Ex', 1, 3), dartMethod('Ext', 2)], dartMethod('Ext', 2)),
  dartMember('extension on A {\n  void m() {}\n}\n', [dartClass('A', 1, 3), dartMethod('A::m', 2)], dartMethod('A::m', 2)),
  dartMember('extension on A {\n  void m() {}\n}\n', [dartClass('', 1, 3), dartMethod('::m', 2)], dartMethod('::m', 2)),
  dartMember('extension on Bar {\n  void m() {}\n}\n', [dartClass('Bar', 1, 3), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
  dartMember('x\nvoid m() {}\nextension on M {\n}\n}\n', [dartClass('Foo', 3, 5), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
  dartMember('extension on M {\nvoid m() {}\n', [dartClass('Foo', 1, 1), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
  dartMember('extension on M {\n  void m() {}\n}\n', [node('v', 'variable', 'Foo', 'Foo', 'a.dart', 'dart', 1, 3), dartClass('Foo', 1, 3), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
  dartMember('extension on M {\n  void m() {}\n}\n', [dartClass('Foo', 1, 2), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
  dartMember('extension on M {\n  void m() {}\n}\n', [dartClass('Foo', 1, 3), dartMethod('Foo::m', 2, 'typescript')], dartMethod('Foo::m', 2, 'typescript')),
  dartMember('x\nextension on M {\n}\n', [dartClass('Foo', 2, 3), dartMethod('Foo::m', 2)], dartMethod('Foo::m', 2)),
);

// isDartChainLink: a dotted name, and a name that starts with a digit, on a chained line.
WRITTEN.isDartChainLink.push(
  { data: data({ [DART]: 'x.a.b()\n' }), ref: ref('a.b', 'calls', DART, 1, 2, 'dart') },
  { data: data({ [DART]: 'x.1a()\n' }), ref: ref('1a', 'calls', DART, 1, 2, 'dart') },
);

// isKotlinNumberBitwise: a qualifier with `::` in it, and a name that is a number type plus a letter.
WRITTEN.isKotlinNumberBitwise.push(
  { data: data({ 'a.kt': 'x\n' }), node: node('k', 'method', 'and', 'pkg::Int::and', 'a.kt', 'kotlin', 1, 1), ref: ref('and', 'calls', 'a.kt', 1, 0, 'kotlin') },
  { data: data({ 'a.kt': 'x\n' }), node: node('k', 'method', 'and', 'Intx', 'a.kt', 'kotlin', 1, 1), ref: ref('and', 'calls', 'a.kt', 1, 0, 'kotlin') },
);

// isVbScopedCall and isVbUnqualifiedName: a receiver with the word at its end or start, a name that is empty.
WRITTEN.isVbScopedCall.push(
  { data: data({ 'a.vb': 'x\n' }), ref: ref('x', 'calls', 'a.vb', 1, 0, 'vbnet'), text: 'xMe' },
  { data: data({ 'a.vb': 'x\n' }), ref: ref('x', 'calls', 'a.vb', 1, 0, 'vbnet'), text: 'MeX' },
  { data: data({ 'a.vb': 'x\n' }), ref: ref('', 'calls', 'a.vb', 1, 0, 'vbnet'), text: 'Me' },
);
WRITTEN.isVbUnqualifiedName.push(
  { data: data({ 'a.vb': 'Dim x = 1\n' }), ref: ref('', 'calls', 'a.vb', 1, 0, 'vbnet'), text: null },
);

// phpSelfReceiver: a dotted name, a name that is empty, and a call written on the next line.
WRITTEN.phpSelfReceiver.push(
  { data: data({ 'a.php': '$this->a.b(1);\n' }), ref: ref('a.b', 'calls', 'a.php', 1, 0, 'php') },
  { data: data({ 'a.php': 'x\n$this->open();\n' }), ref: ref('open', 'calls', 'a.php', 1, 0, 'php') },
  { data: data({ 'a.php': '$this->(1);\n' }), ref: ref('', 'calls', 'a.php', 1, 0, 'php') },
);

// isPythonImportStatementModule: the `as` names, a comma with no space after it, an import with no items, a
// continued statement several lines up, and a backslash that is not at the end of a line.
const py = (text, line, column) => ({ data: data({ 'a.py': text }), ref: ref('sys', 'imports', 'a.py', line, column, 'python') });
WRITTEN.isPythonImportStatementModule.push(
  py('importos, sys\n', 1, 10),
  py('import , sys\n', 1, 9),
  py('import sys\n', 1, 7),
  py('import os,\nsys\n', 2, 0),
  py('a\\ ; import os, \nsys\n', 2, 0),
  py('a\\ ; import os, \\\nsys\n', 2, 0),
  { data: { files: { 'a.py': 'x;\nimport os, ' }, nodes: [], answers: { 'getFileLines\u0001a.py': null } }, ref: ref('os', 'imports', 'a.py', 1, 14, 'python') },
  py('import os as , sys\n', 1, 15),
  py('import os, \\\n\\\n\\\n\\\nsys\n', 5, 0),
  py('import os, \\\n\\\n\\\nsys\n', 4, 0),
  py('import osas x, sys\n', 1, 15),
  py('import os asx, sys\n', 1, 15),
  py('import os,sys\n', 1, 10),
);

// rustChainedCallByName: a chain written in another language.
WRITTEN.rustChainedCallByName.push(
  { ref: ref('x.a.b', 'calls', 'a.ts', 1, 0, 'typescript') },
);

// isReceiverLessSolidityCall: a dotted name, a name that starts with a digit, and a call on the line after the reference.
WRITTEN.isReceiverLessSolidityCall.push(
  { data: data({ 'a.sol': 'a.b(1);\n' }), ref: ref('a.b', 'calls', 'a.sol', 1, 0, 'solidity') },
  { data: data({ 'a.sol': '1a(1);\n' }), ref: ref('1a', 'calls', 'a.sol', 1, 0, 'solidity') },
  { data: data({ 'a.sol': 'foo(1);\nx\n' }), ref: ref('foo', 'calls', 'a.sol', 1, 0, 'solidity') },
);

// isUndeclaredTypeName: a name whose capital is not at its start.
WRITTEN.isUndeclaredTypeName.push(
  { data: data({ 'a.ts': 'x\n' }), ref: ref('aB', 'calls', 'a.ts', 1, 0, 'typescript'), text: 'aB' },
);

// literalPlaceOf: an object literal in another file, a non-JavaScript function, a qualifier of one or no characters.
const lit = (fnQn, fnLang, holderQn, holderFile = 'a.js', holderLang = 'javascript', hStart = 1, hEnd = 4) => {
  const fn = node('n', 'function', fnQn.split('::').pop(), fnQn, 'a.js', fnLang, 2, 2);
  const holder = node('h', 'variable', holderQn.split('::').pop(), holderQn, holderFile, holderLang, hStart, hEnd, { signature: '= {' });
  return { fn, holder };
};
{
  const a = lit('Obj::f', 'python', 'Obj', 'a.vue', 'javascript');
  WRITTEN.literalPlaceOf.push({ data: { files: { 'a.vue': 'const Obj = {\n  f() {}\n  g: 1\n};\n' }, nodes: [a.holder, { ...a.fn, filePath: 'a.vue' }] }, node: { ...a.fn, filePath: 'a.vue' } });
  const b = lit('x::f', 'javascript', 'x');
  WRITTEN.literalPlaceOf.push({ data: { files: { 'a.js': 'const x = {\n  f() {}\n  g: 1\n};\n' }, nodes: [b.holder, b.fn] }, node: b.fn });
  const c = lit('::f', 'javascript', '');
  WRITTEN.literalPlaceOf.push({ data: { files: { 'a.js': 'const x = {\n  f() {}\n  g: 1\n};\n' }, nodes: [c.holder, c.fn] }, node: c.fn });
  const d = lit('abc', 'javascript', 'ab');
  WRITTEN.literalPlaceOf.push({ data: { files: { 'a.js': 'const x = {\n  f() {}\n  g: 1\n};\n' }, nodes: [d.holder, d.fn] }, node: d.fn });
  const e = lit('Obj::f', 'javascript', 'Obj', 'b.js', 'javascript');
  WRITTEN.literalPlaceOf.push({ data: { files: { 'a.js': 'x\n  f() {}\n', 'b.js': 'const Obj = {\n  f() {}\n  g: 1\n};\n' }, nodes: [e.holder, e.fn] }, node: e.fn });
}

// enclosingScopeStartLine: a Pascal routine with and without `::`, a Pascal method, and a routine that starts on line 0.
const pas = (qn, kind) => node('f', kind, qn.split('::').pop(), qn, 'u.pas', 'pascal', 2, 4);
WRITTEN.enclosingScopeStartLine.push(
  { data: data({ 'u.pas': '\n\n\n\n' }, [pas('Foo', 'function')]), ref: ref('x', 'calls', 'u.pas', 3, 0, 'pascal') },
  { data: data({ 'u.pas': '\n\n\n\n' }, [pas('Foo::bar', 'function')]), ref: ref('x', 'calls', 'u.pas', 3, 0, 'pascal') },
  { data: data({ 'u.pas': '\n\n\n\n' }, [pas('Foo::bar', 'method')]), ref: ref('x', 'calls', 'u.pas', 3, 0, 'pascal') },
  { data: data({ 'a.ts': 'x\n' }, [node('z', 'function', 'f', 'f', 'a.ts', 'typescript', 0, 0)]), ref: ref('x', 'calls', 'a.ts', 0, 0, 'typescript') },
);

// latestAround and endsAtScopeBoundary: a node that starts on line 0; a qualifier of one separator.
WRITTEN.latestAround.push(
  { nodes: [node('a', 'function', 'a', 'a', 'x', 'typescript', 0, 0)] },
);
WRITTEN.endsAtScopeBoundary.push(
  { text: '.b', text2: 'b' },
);

// sharedDirDepth: two paths with no directories. The broken copy that drops a length test loops on them.
WRITTEN.sharedDirDepth.push(
  { text: 'x', text2: 'y' },
);

// closestCopy: two copies with the same name in folders of the same base name but different qualified names.
WRITTEN.closestCopy.push(
  { ref: ref('f', 'calls', 'a/caller.ts', 1, 0, 'typescript'), nodes: [node('c0', 'function', 'f', 'f', 'a/f.ts', 'typescript', 1, 1), node('c1', 'function', 'f', 'Mod::f', 'b/f.ts', 'typescript', 1, 1)] },
);

// cppSpecializationPool: a call written in a non-C++ file; a call with no arguments and a plain candidate; a call
// whose arguments match no specialization while a plain candidate is there.
const cppSpec = node('s', 'function', 'Read', 'Read', 'r/h.h', 'cpp', 2, 2);
const cppPlain = node('p', 'function', 'Read', 'Read', 'r/p.h', 'cpp', 1, 1);
const cppFiles = { 'r/h.h': 'template <>\nvoid Read<int>(int x) {}\n', 'r/p.h': 'void Read(int x) {}\n' };
WRITTEN.cppSpecializationPool.push(
  { data: { files: { ...cppFiles, 'r/use.ts': 'Read<int>(3);\n' }, nodes: [cppSpec, cppPlain] }, ref: ref('Read', 'calls', 'r/use.ts', 1, 0, 'typescript'), nodes: [cppSpec, cppPlain] },
  { data: { files: { ...cppFiles, 'r/use.cpp': 'Read(3);\n' }, nodes: [cppPlain, cppSpec] }, ref: ref('Read', 'calls', 'r/use.cpp', 1, 0, 'cpp'), nodes: [cppPlain, cppSpec] },
  { data: { files: { ...cppFiles, 'r/use.cpp': 'Read<float>(3);\n' }, nodes: [cppPlain, cppSpec] }, ref: ref('Read', 'calls', 'r/use.cpp', 1, 0, 'cpp'), nodes: [cppPlain, cppSpec] },
);

// cppQualifierSpecializationPool: a call through a qualifier written with other arguments than the candidate's
// (from a C++ and from a non-C++ file), a call with no arguments, and a plain candidate under arguments.
const holderFiles = { 'h/x.cpp': 'template <>\nvoid Holder<int>::f() {}\n' };
const holderOut = node('o', 'function', 'f', 'Holder::f', 'h/x.cpp', 'cpp', 2, 2);
WRITTEN.cppQualifierSpecializationPool.push(
  { data: { files: { ...holderFiles, 'h/use.cpp': 'Holder<char>::f(1);\n' }, nodes: [holderOut] }, ref: ref('Holder::f', 'calls', 'h/use.cpp', 1, 0, 'cpp'), nodes: [holderOut] },
  { data: { files: { ...holderFiles, 'h/use.ts': 'Holder<char>::f(1);\n' }, nodes: [holderOut] }, ref: ref('Holder::f', 'calls', 'h/use.ts', 1, 0, 'typescript'), nodes: [holderOut] },
  { data: { files: { ...holderFiles, 'h/use.cpp': 'Holder::f(3);\n' }, nodes: [holderOut] }, ref: ref('Holder::f', 'calls', 'h/use.cpp', 1, 0, 'cpp'), nodes: [holderOut] },
  { data: { files: { 'h/use.cpp': 'Holder<char>::f(1);\n', 'h/x.cpp': 'void f() {}\n' }, nodes: [node('pl', 'function', 'f', 'f', 'h/x.cpp', 'cpp', 1, 1)] }, ref: ref('Holder::f', 'calls', 'h/use.cpp', 1, 0, 'cpp'), nodes: [node('pl', 'function', 'f', 'f', 'h/x.cpp', 'cpp', 1, 1)] },
);

// memoPatterns: the pattern list is still there after another key is read (a memo that holds one key forgets it).
// (The unit's answer reads an intervening key; see answerCase.)

// isDecisiveSameFileMatch: a best node whose owner is named by a class of the file: an empty qualifier, a one-letter
// owner, a qualifier with two segments, and a single segment with no `::` where the declared class is not a function.
const dsf = (best, others, ref_) => ({ data: data({ 'a.ts': 'x()\n' }, [best, ...others]), node: best, ref: ref_, nodes: [best] });
WRITTEN.isDecisiveSameFileMatch.push(
  dsf(node('b', 'function', 'abc', 'abc', 'a.ts', 'typescript', 1, 1), [node('n', 'class', 'ab', 'ab', 'a.ts', 'typescript', 1, 1)], ref('abc', 'calls', 'a.ts', 1, 0, 'typescript')),
  dsf(node('b', 'function', 'm', '::m', 'a.ts', 'typescript', 1, 1), [node('n', 'class', '', '', 'a.ts', 'typescript', 1, 1)], ref('m', 'calls', 'a.ts', 1, 0, 'typescript')),
  dsf(node('b', 'function', 'm', 'a::m', 'a.ts', 'typescript', 1, 1), [node('n', 'class', 'a', 'a', 'a.ts', 'typescript', 1, 1)], ref('m', 'calls', 'a.ts', 1, 0, 'typescript')),
  dsf(node('b', 'function', 'm', '::X::m', 'a.ts', 'typescript', 1, 1), [node('n', 'class', 'X', '::X', 'a.ts', 'typescript', 1, 1)], ref('m', 'calls', 'a.ts', 1, 0, 'typescript')),
  dsf(node('b', 'function', 'm', 'A::B::m', 'a.ts', 'typescript', 1, 1), [node('n', 'class', 'B', 'A::B', 'a.ts', 'typescript', 1, 1)], ref('m', 'calls', 'a.ts', 1, 0, 'typescript')),
);

// preferGoBuildTwin: a target in a file with a build constraint and its twins, in one folder or another, with another
// package clause, another name, another kind or another language; a TypeScript target; no target; a reference in a
// file with a constraint. The unit's answer is the target's id.
const goT = node('t0', 'function', 'sep', 'sep', 'p/sep_ios.go', 'go', 3, 3);
const goFiles = { 'p/sep_ios.go': '//go:build ios\n\npackage p\nfunc sep() {}\n', 'p/use.go': 'package p\nfunc f() { sep() }\n' };
const goRef = ref('sep', 'calls', 'p/use.go', 2, 12, 'go');
const twinFile = (file, text, nodeOf) => ({ data: { files: { ...goFiles, [file]: text }, nodes: [goT, nodeOf(file)] }, ref: goRef, text: 't0' });
WRITTEN.preferGoBuildTwin.push(
  // another package clause in the folder
  twinFile('p/sep.go', 'package q\nfunc sep() {}\n', () => node('x0', 'function', 'sep', 'sep', 'p/sep.go', 'go', 2, 2)),
  // the same name and kind in the folder, another qualified name
  twinFile('p/sep.go', 'package p\nfunc sep() {}\n', () => node('x1', 'function', 'sep', 'Other::sep', 'p/sep.go', 'go', 2, 2)),
  // the same name and qualified name, another kind
  twinFile('p/sep.go', 'package p\nvar sep = 1\n', () => node('x2', 'variable', 'sep', 'sep', 'p/sep.go', 'go', 2, 2)),
  // the same twin in another folder with the same package clause
  { data: { files: { ...goFiles, 'q/sep.go': 'package p\nfunc sep() {}\n' }, nodes: [goT, node('x3', 'function', 'sep', 'sep', 'q/sep.go', 'go', 2, 2)] }, ref: goRef, text: 't0' },
  // a TypeScript node in the folder with the same kind and qualified name
  { data: { files: { ...goFiles, 'p/sep.ts': 'package p\nfunc sep() {}\n' }, nodes: [goT, node('x5', 'function', 'sep', 'sep', 'p/sep.ts', 'typescript', 2, 2)] }, ref: goRef, text: 't0' },
  // no target in the index
  { data: { files: { 'p/use.go': 'package p\nfunc f() { sep() }\n' }, nodes: [] }, ref: goRef, text: 'nowhere' },
  // a TypeScript target in a file named for linux, with two Go twins in the folder
  { data: { files: { 'p/t_linux.ts': 'package p\nfunc sep() {}\n', 'p/sep_ios.go': '//go:build ios\n\npackage p\nfunc sep() {}\n', 'p/sep_linux.go': '//go:build linux\n\npackage p\nfunc sep() {}\n', 'p/use.go': 'package p\nfunc f() { sep() }\n' },
    nodes: [node('t5', 'function', 'sep', 'sep', 'p/t_linux.ts', 'typescript', 2, 2), node('g1', 'function', 'sep', 'sep', 'p/sep_ios.go', 'go', 3, 3), node('g2', 'function', 'sep', 'sep', 'p/sep_linux.go', 'go', 3, 3)] },
    ref: goRef, text: 't5' },
  // a reference in a file with a constraint: the target's twin is picked on its own build
  { data: { files: { 'p/sep_linux.go': '//go:build linux\n\npackage p\nfunc sep() {}\n', 'p/sep_ios.go': '//go:build ios\n\npackage p\nfunc sep() {}\n', 'p/use_ios.go': 'package p\nfunc f() { sep() }\n' },
    nodes: [node('t0', 'function', 'sep', 'sep', 'p/sep_linux.go', 'go', 3, 3), node('x0', 'function', 'sep', 'sep', 'p/sep_ios.go', 'go', 3, 3)] },
    ref: ref('sep', 'calls', 'p/use_ios.go', 2, 12, 'go'), text: 't0' },
  // a reference in TypeScript, with a folder twin that builds everywhere
  { data: { files: { 'p/sep_ios.go': goFiles['p/sep_ios.go'], 'p/sep.go': 'package p\nfunc sep() {}\n', 'p/use.go': goFiles['p/use.go'] },
    nodes: [goT, node('x0', 'function', 'sep', 'sep', 'p/sep.go', 'go', 2, 2)] },
    ref: ref('sep', 'calls', 'p/use.go', 2, 12, 'typescript'), text: 't0' },
);
WRITTEN.memoPatterns.push(
  { text: 'k-witness-between', list: [['a+', '']] },
);
// The same units read a file's lines through the context's own answers when its line list is null: the text is split
// only on the fallback path, so these inputs record a null line list and give the file's text.
WRITTEN.phpSelfReceiver.push(
  { data: { files: { 'a.php': 'x\n$this->open();\n' }, nodes: [], answers: { 'getFileLines\u0001a.php': null } }, ref: ref('open', 'calls', 'a.php', 1, 0, 'php') },
);
WRITTEN.isReceiverLessSolidityCall.push(
  { data: { files: { 'a.sol': 'foo(1);\nx\n' }, nodes: [], answers: { 'getFileLines\u0001a.sol': null } }, ref: ref('foo', 'calls', 'a.sol', 1, 0, 'solidity') },
);
// objectLiteralOwnerOf: a method inside a nested object of the literal has a block below the literal, so it has no owner.
WRITTEN.objectLiteralOwnerOf.push(
  { data: { files: { 'a.js': 'const Obj = {\n  x: {\n    f() {\n    },\n  },\n};\n' }, nodes: [
    node('h', 'variable', 'Obj', 'Obj', 'a.js', 'javascript', 1, 6, { signature: '= {' }),
    node('n', 'function', 'f', 'Obj::f', 'a.js', 'javascript', 3, 5),
  ] }, node: node('n', 'function', 'f', 'Obj::f', 'a.js', 'javascript', 3, 5) },
);
