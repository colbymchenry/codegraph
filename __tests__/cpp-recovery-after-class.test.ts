import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { scanCppBraceScopes } from '../src/extraction/languages/cpp-brace-scopes';

const FILE = 'recovery.hpp';
// The parser can carry the first member's comparison past its closing braces.
const PREFIX = `namespace fmt {
namespace detail {

template <typename Context> class basic_format_args {
 public:
  FMT_CONSTEXPR auto get(int id) const -> format_arg {
    auto arg = format_arg();
    if (!is_packed()) {
      if (unsigned(id) < unsigned(max_size())) arg = args_[id];
      return arg;
    }
    if (unsigned(id) >= detail::max_packed_args) return arg;
    return arg;
  }

  auto max_size() const -> int { return 0; }
};

class context {
 public:
  void advance_to(int it) { Advance(); }
};

#define STRICT 1
`;
const EARLIER = `namespace control {
template <class T> int compare(T left, T right) {
  if (left < right) return Earlier();
  return 0;
}
// if (unsigned(x) < unsigned(x)) { GhostComment(); }
const char* text = "if (unsigned(x) < unsigned(x)) { GhostString(); }";
struct Guard {
  int guard(int x) { if (x < 0) return GuardCall(); return 0; }
};
}
`;

const ESCAPED_DIRECTIVE = [
  '#define INACTIVE(x) \\',
  '  if (unsigned(x) < unsigned(x)) { Ghost(); }',
  '#define STRICT 1',
].join('\n');

const END = `
}  // namespace detail
}  // namespace fmt
`;

const CASES = [
  {
    name: 'inline static function with a lambda',
    live: 'inline static int actual() { auto thunk = [] { return Work(); }; return thunk(); }',
    nodes: [{ kind: 'function', name: 'actual', parent: FILE, text: 'inline static int actual' }],
    owner: 'fmt::detail::actual',
  },
  {
    name: 'struct with an inline method',
    live: 'struct Actual { int run() { Work(); return 0; } };',
    nodes: [
      { kind: 'struct', name: 'Actual', parent: FILE, text: 'struct Actual' },
      { kind: 'method', name: 'Actual::run', parent: 'fmt::detail::Actual', text: 'int run' },
    ],
    owner: 'fmt::detail::Actual::run',
  },
];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cpp']);
});

afterEach(() => vi.unstubAllEnvs());

function position(source: string, text: string) {
  const lines = source.slice(0, source.indexOf(text)).split('\n');
  return { line: lines.length, column: lines[lines.length - 1]!.length };
}

it.each([
  ['user-defined cast lookalike', 'class Sample { void work() { if (Wrapper(x) < unsigned(y)) {} } };'],
  ['identifier in older C++', 'class Sample { void work() { if (char32_t(x) < unsigned(y)) {} } };'],
  ['function template', 'class Sample { void work() { if (isLess<unsigned>(x, y)) {} } };'],
  ['incomplete cast expression', 'class Sample { void work() { if (unsigned(x) < unsigned(y) {} } };'],
  ['local class body without a namespace-level class', 'void work() { if (unsigned(x) < unsigned(y)) { class Local {}; } }'],
  ['continued directive inside a method',
    'class Sample { void work() {\n' + ESCAPED_DIRECTIVE + '\n} };'],
])('does not select a comparison in %s', (_name, source) => {
  expect(scanCppBraceScopes(source, true)?.castComparisons).toEqual([]);
});

it.each([[2047, 1], [2048, 0]])('bounds the condition closing parenthesis at offset %i', (offset, count) => {
  const condition = ' (unsigned(x) < unsigned(y)'.padEnd(offset, ' ') + ')';
  const source = 'class Sample { void work() { if' + condition + ' {} } };';
  expect(scanCppBraceScopes(source, true)?.castComparisons).toHaveLength(count);
});

describe.each(['default', 'Wasm'])('C++ recovery after a class (%s)', (mode) => {
  function extract(source: string, file = FILE) {
    vi.stubEnv('CODEGRAPH_KERNEL', mode === 'Wasm' ? '0' : process.env.CODEGRAPH_KERNEL);
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
    return extractFromSource(file, source, 'cpp');
  }

  it('keeps the previously extracted class and method when no declaration was lost', () => {
    const source = PREFIX.replace('#define STRICT 1\n', '') + END;
    const result = extract(source);
    expect(result.nodes.filter((node) => node.kind !== 'file').map((node) => node.qualifiedName))
      .toEqual(['fmt::detail::context', 'fmt::detail::context::advance_to']);
  });

  it('preserves earlier templates and comparisons in a header with an escaped directive', () => {
    const source = EARLIER + PREFIX.replace('#define STRICT 1', ESCAPED_DIRECTIVE) + CASES[1]!.live + END;
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [name, owner] of [
      ['Earlier', 'control::compare'],
      ['GuardCall', 'control::Guard::guard'],
      ['Advance', 'fmt::detail::context::advance_to'],
      ['Work', 'fmt::detail::Actual::run'],
    ]) {
      const calls = result.unresolvedReferences.filter((ref) => ref.referenceName === name);
      expect.soft(calls.map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), name).toEqual([{ kind: 'calls', owner, ...position(source, name + '(') }]);
    }
    expect(result.unresolvedReferences.some(({ referenceName }) => referenceName.startsWith('Ghost'))).toBe(false);
  });

  it.each([
    { label: 'nested namespaces with a macro', prefix: PREFIX, end: END, scope: 'fmt::detail::', specifier: 'constexpr ' },
    { label: 'nested namespaces without the constexpr macro', prefix: PREFIX.replace('FMT_CONSTEXPR ', ''), end: END,
      scope: 'fmt::detail::', specifier: '' },
    { label: 'file scope', prefix: PREFIX.slice(PREFIX.indexOf('template')), end: '', scope: '', specifier: 'static ' },
  ])('preserves the initialized variable and recovers the following function in $label', ({ prefix, end, scope, specifier }) => {
    const source = prefix.replace('class context', specifier + 'int code = 123;\nclass context') +
      'inline int live() { int local = 7; return Work(code); }\n' + end;
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    const parents = new Map(result.edges
      .filter((edge) => edge.kind === 'contains')
      .map((edge) => [edge.target, names.get(edge.source)]));
    for (const [name, kind, text, parent] of [
      ['code', 'variable', 'code =', FILE],
      ['context::advance_to', 'method', 'void advance_to', scope + 'context'],
      ['live', 'function', 'inline int live', FILE],
    ]) {
      const qualifiedName = scope + name;
      expect.soft(result.nodes.filter((node) => node.qualifiedName === qualifiedName).map((node) => ({
        kind: node.kind, parent: parents.get(node.id), line: node.startLine, column: node.startColumn,
      })), qualifiedName).toEqual([{ kind, parent, ...position(source, text) }]);
    }
    const nameStart = position(source, 'code =');
    const variable = result.nodes.find((node) => node.qualifiedName === scope + 'code');
    expect.soft(variable && { line: variable.endLine, column: variable.endColumn })
      .toEqual({ line: nameStart.line, column: nameStart.column + 'code'.length });
    expect.soft(result.edges.filter((edge) => edge.kind === 'contains' && edge.target === variable?.id)
      .map((edge) => names.get(edge.source))).toEqual([FILE]);
    for (const [name, owner] of [['Advance', 'context::advance_to'], ['Work', 'live']]) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === name).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), name).toEqual([{ kind: 'calls', owner: scope + owner, ...position(source, name + '(') }]);
    }
    expect(result.nodes.some((node) => node.name === 'local')).toBe(false);
  });

  it.each([
    ['typedef int R;\nR saved = 19;', ['saved'], false],
    ['typedef int R; R saved = Seed();', ['saved'], false],
    ['int saved = 1, kept;', ['saved', 'kept'], false],
    ['struct T { int x; } saved = {3};', ['saved'], true],
    ['int saved = 5, kept = 3;', ['saved'], false],
    ['int saved = 5, kept __attribute__((used));', ['saved', 'kept'], false],
    ['API int saved = 1;', ['saved'], false, '#define API inline\n'],
    ['int saved = decltype(1){3};', ['saved'], false],
    ['int saved = VALUE int {3};', ['saved'], false, '#define VALUE\n'],
    ['int saved MARK = 3;', ['saved'], false, '#define MARK [[maybe_unused]]\n'],
    ['namespace child { int saved = 1; }', [], false],
  ] as const)('preserves previously extracted symbols from %s', (declaration, variables, hasStruct, prologue = '') => {
    const live = 'inline int live() { return Work(); }';
    const source = prologue + PREFIX.replace('class context', declaration + '\nclass context') + live + END;
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    const expected = [
      ...variables.map((name) => ({ kind: 'variable', name, text: name, length: name.length, parent: FILE })),
      ...(hasStruct
        ? [{ kind: 'struct', name: 'T', text: 'struct T', length: 'struct T { int x; }'.length, parent: FILE }]
        : []),
      { kind: 'class', name: 'context', text: 'class context', length: undefined, parent: FILE },
      { kind: 'method', name: 'context::advance_to', text: 'void advance_to',
        length: 'void advance_to(int it) { Advance(); }'.length, parent: 'fmt::detail::context' },
      { kind: 'function', name: 'live', text: live, length: live.length, parent: FILE },
    ];
    for (const { kind, name, text, length, parent } of expected) {
      const qualifiedName = 'fmt::detail::' + name;
      const { line, column } = position(source, text);
      const found = result.nodes.filter((node) => node.qualifiedName === qualifiedName);
      expect.soft(found.map((node) => ({
        kind: node.kind, line: node.startLine, column: node.startColumn,
        parents: result.edges.filter((edge) => edge.kind === 'contains' && edge.target === node.id)
          .map((edge) => names.get(edge.source)),
        ...(length === undefined ? {} : { endLine: node.endLine, endColumn: node.endColumn }),
      })), qualifiedName).toEqual([{
        kind, line, column, parents: [parent],
        ...(length === undefined ? {} : { endLine: line, endColumn: column + length }),
      }]);
    }
    expect.soft(result.nodes.filter((node) => node.kind === 'variable').map((node) => node.name).sort())
      .toEqual([...variables].sort());
    for (const [name, owner] of [['Advance', 'context::advance_to'], ['Work', 'live']]) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === name).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), name).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, name + '(') }]);
    }
  });

  it.each([
    ['int tracked __asm__("alias") = Initial();', ['Initial']],
    ['int tracked __asm__("alias") {Initial()};', ['Initial']],
    ['int tracked asm("alias") = Initial(Extra());', ['Initial', 'Extra']],
    ['int tracked __attribute__((used)) = (Initial());', ['Initial']],
    ['int tracked __attribute__((unused)) = (int)Seed();', ['Seed']],
    ['int tracked __attribute__((unused)) = (ctx.Seed());', ['ctx.Seed']],
    ['int tracked __attribute__((unused)) = (*Factory())(Beta());', ['(*Factory())', 'Factory', 'Beta']],
    ['typedef struct Foo { int val; } Saved[Fetch()];', ['Fetch']],
    ['typedef struct Foo { int val; } Saved[Fetch()], Other[Use()];', ['Fetch', 'Use']],
    ['namespace { typedef struct Foo { int val; } (*Saved)(decltype(Fetch())); }', ['Fetch']],
    ['typedef union Foo { int val; } Saved[Fetch()];', ['Fetch']],
    ['namespace { typedef struct { int val; } Saved[Fetch()]; }', ['Fetch']],
  ] as const)('retains file-level calls from %s', (declaration, calls) => {
    const source = PREFIX.replace('class context', declaration + '\nclass context') +
      'inline long probe(int size) { int shadow = 99; return Dispatch(size + shadow); }\n' + END;
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const name of calls) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === name).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), name).toEqual([{ kind: 'calls', owner: FILE, ...position(source, name + '(') }]);
    }
  });

  function afterClass(declaration: string, prologue = '') {
    return prologue + PREFIX.replace('class context', declaration + '\nclass context') +
      'inline long probe(int y) { int shadow = 17; return Dispatch(y + shadow); }\n}\n}\n';
  }

  it.each([
    // The conversion has a damaged function field. Preserve the walker's existing name.
    ['typedef struct Rec { int z; } Tray[obj.operator int()];', 'calls', 'obj.int', 'obj.operator int('],
    ['typedef struct Rec { int z; } Tray[obj.operator+(1)];', 'calls', 'obj.operator+', 'obj.operator+('],
    ['namespace { int seq = object->operator[](2); }', 'calls', 'object.operator[]', 'object->operator[]('],
    ['typedef struct Rec { int z; } Tray[Lookup(MACRO 1)];', 'calls', 'Lookup', 'Lookup(', '#define MACRO\n'],
    ['namespace { auto seq = new Pool(); }', 'instantiates', 'Pool', 'new Pool('],
  ] as const)('retains the file-level reference in %s', (declaration, kind, name, text, prologue = '') => {
    const source = afterClass(declaration, prologue);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === name).map((ref) => ({
      kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
    }))).toEqual([{ kind, owner: FILE, ...position(source, text) }]);
  });

  it.each([
    {
      source: afterClass('namespace { typedef struct Saved { int method() { return Hit(); } } Item; }'),
      name: 'Hit', method: 'Item::method',
    },
    {
      source: afterClass('template<class T> struct Holder { int work(); }; ' +
        'template<class T> int Holder<T>::work(){return Fire();}').replace('FMT_CONSTEXPR ', ''),
      name: 'Fire', method: 'Holder::work',
    },
  ])('recovers $method when the damaged tree invents a call', ({ source, name, method }) => {
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [callee, owner] of [[name, method], ['Dispatch', 'probe']] as const) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  it.each([
    'namespace { using Saved = int; }',
    'int track asm("track") = (Seed)(1);',
    'int val __asm__("label") = []() noexcept {return Begin();}();',
  ])('recovers the following function after misreading a call in %s', (declaration) => {
    const source = afterClass(declaration);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [callee, owner] of [['Advance', 'context::advance_to'], ['Dispatch', 'probe']]) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  it.each(['[]{return Begin();}()', 'Holder{Begin()}.field'])(
    'preserves the original direct identifier before a macro and %s',
    (initializer) => {
      const source = afterClass('int val API = ' + initializer + ';', '#define API __attribute__((used))\n');
      const result = extract(source);
      const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      const { line, column } = position(source, 'val API');
      expect(result.nodes.filter((node) => node.qualifiedName === 'fmt::detail::val').map((node) => ({
        kind: node.kind, start: [node.startLine, node.startColumn], end: [node.endLine, node.endColumn],
        parents: result.edges.filter((edge) => edge.kind === 'contains' && edge.target === node.id)
          .map((edge) => names.get(edge.source)),
      }))).toEqual([{ kind: 'variable', start: [line, column], end: [line, column + 3], parents: [FILE] }]);
    }
  );

  it.each([
    ['namespace { enum class Saved { value = Init() }; }', 'Init'],
    ['namespace { struct Saved { Saved(): value(Seed()) {} int value; }; }', 'Seed'],
    ['namespace { struct More { virtual int action(int z = Seed()) = 0; }; }', 'Seed'],
    ['namespace { struct More { More(int z = Seed()); }; }', 'Seed'],
  ])('retains the exposed call when the walker would skip its expression in %s', (declaration, name) => {
    const source = afterClass(declaration);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [callee, owner] of [[name, FILE], ['Advance', 'fmt::detail::context::advance_to']] as const) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner, ...position(source, callee + '(') }]);
    }
  });

  it.each([
    'virtual int action(int z = Seed()) = 0;',
    'More(int z = Seed());',
  ])('keeps the default argument call after a directive in %s', (member) => {
    const source = PREFIX + `struct More { ${member} };\n` +
      'inline int probe(int y) { int shadow = 17; return Dispatch(y + shadow); }\n' + END;
    const result = extract(source);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Seed').map((ref) => ({
      kind: ref.referenceKind, line: ref.line, column: ref.column,
    }))).toEqual([{ kind: 'calls', ...position(source, 'Seed(') }]);
  });

  it('recovers later declarations when the walker visits a field initializer', () => {
    const source = afterClass('namespace {\nstruct More { int z = Seed(); int run() { return Check(z); } };\n}');
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [callee, owner] of [['Seed', 'More'], ['Check', 'More::run'], ['Dispatch', 'probe']] as const) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  function typedefAfterDirective(kind: string, declarator: string, body = 'int call() { return Loaded(); }') {
    return PREFIX.replace('FMT_CONSTEXPR ', '') +
      `typedef ${kind} Info { ${body} } ${declarator};\n` +
      'inline long compute(int y) { int shadow = 17; return Deliver(y + shadow); }\n}\n}\n';
  }

  it.each([
    ['struct', 'Check'],
    ['union', 'Check'],
    ['class', 'Check'],
    ['struct', 'IsSet'],
  ])('keeps the %s method when a damaged typedef looks like a declaration of %s', (kind, bound) => {
    const source = typedefAfterDirective(kind, `Array __attribute__((unused)) [${bound}() ? 2 : 3]`);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    const { line } = position(source, 'typedef');
    expect.soft(result.nodes.filter((node) => node.startLine === line).map((node) => ({
      kind: node.kind, name: node.qualifiedName, column: node.startColumn,
      parents: result.edges.filter((edge) => edge.kind === 'contains' && edge.target === node.id)
        .map((edge) => names.get(edge.source)),
    }))).toEqual([
      { kind, name: 'fmt::detail::Info', column: position(source, kind + ' Info').column, parents: [FILE] },
      { kind: 'method', name: 'fmt::detail::Info::call', column: position(source, 'int call').column,
        parents: ['fmt::detail::Info'] },
    ]);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Loaded').map((ref) => ({
      kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
    }))).toEqual([{ kind: 'calls', owner: 'fmt::detail::Info::call', ...position(source, 'Loaded(') }]);
  });

  it.each([
    ['struct', 'Array', 'Array'],
    ['struct', 'Array [[maybe_unused]] [Check() ? 2 : 3]', 'Array [[maybe_unused]] [Check() ? 2 : 3]'],
    ['class', 'Array [[maybe_unused]] [Check() ? 2 : 3]', 'Array [[maybe_unused]] [Check() ? 2 : 3]'],
    ['struct', 'Array [Check() ? 2 : 3] __attribute__((unused))', 'Array [Check() ? 2 : 3]'],
    // Both parses report an error after the same declarator.
    ['struct', 'Array __attribute__((unused)) [SIZE]', 'Array'],
  ])('recovers the following function while preserving the typedef %s with %s', (kind, declarator, alias) => {
    const source = typedefAfterDirective(kind, declarator);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    // A class keeps its own name and gets a separate alias node.
    if (kind === 'class') {
      expect(result.nodes.filter((node) => node.kind === 'type_alias').map((node) => node.qualifiedName))
        .toEqual(['fmt::detail::' + alias]);
    }
    const method = (kind === 'class' ? 'Info' : alias) + '::call';
    for (const [callee, owner] of [['Loaded', method], ['Deliver', 'compute']]) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  it.each([
    ['enum', 'Array __attribute__((unused)) [Check() ? 2 : 3]', 'Info'],
    ['enum class', 'Array __attribute__((unused)) [Check() ? 2 : 3]', 'Info'],
    ['enum', 'Array', 'Array'],
    ['enum class', 'Array __attribute__((unused)) [SIZE]', 'Array'],
  ])('keeps the %s members under the correct owner for %s', (kind, declarator, owner) => {
    const source = typedefAfterDirective(kind, declarator, 'A, B');
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    const { line } = position(source, 'typedef');
    const qualified = 'fmt::detail::' + owner;
    expect(result.nodes.filter((node) => node.startLine === line).map((node) => ({
      kind: node.kind, name: node.qualifiedName,
      parents: result.edges.filter((edge) => edge.kind === 'contains' && edge.target === node.id)
        .map((edge) => names.get(edge.source)),
    }))).toEqual([
      { kind: 'enum', name: qualified, parents: [FILE] },
      { kind: 'enum_member', name: qualified + '::A', parents: [qualified] },
      { kind: 'enum_member', name: qualified + '::B', parents: [qualified] },
    ]);
    if (owner === 'Array') {
      expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Deliver').map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      }))).toEqual([{ kind: 'calls', owner: 'fmt::detail::compute', ...position(source, 'Deliver(') }]);
    }
  });

  it('visits the body of a recovered aggregate typedef', () => {
    const source = afterClass('typedef struct Foo { int val = Fetch(); } Saved;');
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    for (const [callee, owner] of [['Fetch', 'Saved'], ['Dispatch', 'probe']] as const) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  it('recovers later declarations when both trees already skip a constructor initializer', () => {
    const source = afterClass('struct Widget { Widget(): val(Begin()) {} int val; };');
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Dispatch').map((ref) => ({
      kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
    }))).toEqual([{ kind: 'calls', owner: 'fmt::detail::probe', ...position(source, 'Dispatch(') }]);
  });

  it.each([
    'int track __attribute__((used)) = [](int x){return x;}(Seed());',
    'int val __attribute__((used)) = fn([] { return Begin(); });',
  ])('does not turn a lambda initializer into a function in %s', (declaration) => {
    const source = afterClass(declaration);
    const result = extract(source);
    const { line } = position(source, declaration);
    expect.soft(result.nodes.filter((node) => (node.kind === 'function' || node.kind === 'method') &&
      node.startLine === line)).toEqual([]);
    // A failed parse may miss the next class entirely. When present its call
    // must still belong to the actual method, never the preceding initializer.
    for (const ref of result.unresolvedReferences.filter((ref) => ref.referenceName === 'Advance')) {
      const owner = result.nodes.find((node) => node.id === ref.fromNodeId);
      expect(owner?.qualifiedName).toMatch(/::context::advance_to$/);
      expect(owner?.kind).toBe('method');
    }
  });

  it.each(['struct', 'class', 'union'])('does not turn a macro-prefixed nested %s into a method', (kind) => {
    const member = `API ${kind} Child { int val = Begin(); int run(){return Done();} };`;
    const source = '#define API\n' + PREFIX.replace('basic_format_args', 'Widget')
      .replace('  auto max_size()', '  ' + member + '\n  auto max_size()') +
      'inline long probe(int y) { int shadow = 17; return Dispatch(y + shadow); }\n}\n}\n';
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect(result.nodes.filter((node) => node.name === kind)).toEqual([]);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Begin').map((ref) => ({
      kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
    }))).toEqual([{ kind: 'calls', owner: FILE, ...position(source, 'Begin(') }]);
  });

  describe.each(['recovery.cpp', FILE])('namespace declarations in %s', (file) => {
    const body = '{ int n = Grab(); int run(){return Run();} };';

    it.each(['before', 'after'])('does not invent a function for an annotated struct %s the directive', (where) => {
      const declaration = 'API struct [[nodiscard]] Unit final ' + body;
      const source = where === 'before' ? afterClass(declaration, '#define API\n') :
        afterClass('', '#define API\n').replace('inline long probe', declaration + '\ninline long probe');
      const result = extract(source, file);
      const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      expect.soft([...names.values()].filter((name) => /::final(::|$)/.test(name))).toEqual([]);
      for (const ref of result.unresolvedReferences.filter((ref) => ['Grab', 'Run'].includes(ref.referenceName))) {
        expect.soft(names.get(ref.fromNodeId)).not.toMatch(/::final(::|$)/);
      }
      if (where === 'before') {
        expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Advance')
          .map((ref) => names.get(ref.fromNodeId))).toEqual(['fmt::detail::context::advance_to']);
      }
    });

    it.each([
      ['int final() { return Run(); }', 'function', 'final'],
      ['struct Unit final ' + body, 'method', 'Unit::run'],
    ])('recovers %s with the following function', (declaration, kind, name) => {
      const source = afterClass(declaration);
      const result = extract(source, file);
      const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      expect(result.nodes.filter((node) => node.qualifiedName === 'fmt::detail::' + name)
        .map((node) => node.kind)).toEqual([kind]);
      const calls = [['Run', name], ['Advance', 'context::advance_to'], ['Dispatch', 'probe']];
      if (kind === 'method') calls.push(['Grab', 'Unit']);
      for (const [callee, owner] of calls) {
        expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
          kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
        })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
      }
    });
  });

  function storeWithMember(member: string) {
    return '#define API\n#define FINAL final\n' + PREFIX.replace('basic_format_args', 'Store')
      .replace('  auto max_size()', '  ' + member + '\n  auto max_size()') +
      'inline long probe(int y) { int shadow = 17; return Dispatch(y + shadow); }\n' + END;
  }

  it.each(['API struct Child final', 'API class Child FINAL'])('does not invent a method for %s', (head) => {
    const source = storeWithMember(head + ' { int n = Begin(); int run(){return Pop();} };');
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect.soft(result.nodes.map((node) => node.qualifiedName)
      .filter((name) => /::Store::(final|FINAL)(::|$)/.test(name))).toEqual([]);
    for (const [callee, owner] of [['Begin', FILE], ['Advance', 'fmt::detail::context::advance_to']]) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner, ...position(source, callee + '(') }]);
    }
  });

  it.each([
    ['struct API Child final { int n = Begin(); int run(){return Pop();} };', 'Store::Child::run'],
    ['int final() { return Pop(); }', 'Store::final'],
  ])('recovers %s and the following function with their own calls', (member, method) => {
    const source = storeWithMember(member);
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect(result.nodes.filter((node) => node.qualifiedName === 'fmt::detail::' + method)
      .map((node) => node.kind)).toEqual(['method']);
    const calls = [['Pop', method], ['Advance', 'context::advance_to'], ['Dispatch', 'probe']];
    if (member.includes('Begin')) calls.push(['Begin', 'Store::Child']);
    for (const [callee, owner] of calls) {
      expect.soft(result.unresolvedReferences.filter((ref) => ref.referenceName === callee).map((ref) => ({
        kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
      })), callee).toEqual([{ kind: 'calls', owner: 'fmt::detail::' + owner, ...position(source, callee + '(') }]);
    }
  });

  it('still recovers the following function when the original declaration already hides its call', () => {
    const source = PREFIX.replace('class context', 'int tracked = Initial();\nclass context') +
      'inline long probe(int size) { int shadow = 99; return Dispatch(size + shadow); }\n' + END;
    const result = extract(source);
    const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
    expect(result.unresolvedReferences.filter((ref) => ref.referenceName === 'Dispatch').map((ref) => ({
      kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
    }))).toEqual([{ kind: 'calls', owner: 'fmt::detail::probe', ...position(source, 'Dispatch(') }]);
  });

  it('does not emit variables from concepts, aliases, or function bodies during recovery', () => {
    const source = PREFIX + 'template <class T> concept Valid = true;\n' +
      'using Alias = int;\ninline int live() { int local = 1; return Work(local); }' + END;
    const result = extract(source);
    expect(result.nodes.filter((node) => node.kind === 'variable')).toEqual([]);
    expect(result.nodes.some((node) => node.kind === 'function' && node.qualifiedName === 'fmt::detail::live')).toBe(true);
  });

  it('treats a clean initialized declaration like a standalone declaration', () => {
    const declaration = 'constexpr int code = 123;';
    const source = PREFIX.replace('FMT_CONSTEXPR ', '').replaceAll('unsigned(', 'static_cast<unsigned>(')
      .replace('#define STRICT 1\n', '')
      .replace('class context', declaration + '\nclass context') + CASES[0]!.live + END;
    const standalone = 'namespace fmt {\nnamespace detail {\n' + declaration + END;
    const result = extract(source);
    function variableShape(input: string, extraction: ReturnType<typeof extract>) {
      const { line } = position(input, declaration);
      const names = new Map(extraction.nodes.map((node) => [node.id, node.qualifiedName]));
      return extraction.nodes.filter((node) => node.name === 'code').map((node) => ({
        kind: node.kind,
        qualifiedName: node.qualifiedName,
        start: [node.startLine - line, node.startColumn],
        end: [node.endLine - line, node.endColumn],
        parents: extraction.edges.filter((edge) => edge.kind === 'contains' && edge.target === node.id)
          .map((edge) => names.get(edge.source)),
      }));
    }
    const variables = variableShape(source, result);
    expect(variables).toEqual(variableShape(standalone, extract(standalone)));
    expect(variables.length).toBeLessThanOrEqual(1);
    expect(result.nodes.some((node) => node.qualifiedName === 'fmt::detail::actual')).toBe(true);
  });

  describe.each([
    {
      label: 'valid control',
      prefix: PREFIX.replace('FMT_CONSTEXPR ', '').replaceAll('unsigned(', 'static_cast<unsigned>('),
    },
    { label: 'malformed parse', prefix: PREFIX },
    {
      label: 'malformed comparison without spaces',
      prefix: PREFIX.replace('if (unsigned(id) < unsigned(max_size()))', 'if(unsigned(id)<unsigned(max_size()))'),
    },
  ])('$label', ({ prefix }) => {
    it.each(CASES)('keeps $name with its own calls', ({ live, nodes, owner }) => {
      const source = prefix + live + END;
      const result = extract(source);
      const names = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      const parents = new Map(result.edges
        .filter((edge) => edge.kind === 'contains')
        .map((edge) => [edge.target, names.get(edge.source)]));
      const expectedNodes = [
        { kind: 'method', name: 'context::advance_to', parent: 'fmt::detail::context', text: 'void advance_to' },
        ...nodes,
      ];
      for (const { kind, name, parent, text } of expectedNodes) {
        const qualifiedName = 'fmt::detail::' + name;
        const { line, column } = position(source, text);
        const found = result.nodes.filter((node) => node.qualifiedName === qualifiedName);
        expect.soft(found.map((node) => ({
          kind: node.kind, parent: parents.get(node.id), line: node.startLine, column: node.startColumn,
        })), qualifiedName).toEqual([{ kind, parent, line, column }]);
      }
      for (const [name, expectedOwner] of [['Advance', 'fmt::detail::context::advance_to'], ['Work', owner]]) {
        const { line, column } = position(source, name + '(');
        const calls = result.unresolvedReferences.filter((ref) => ref.referenceName === name);
        expect.soft(calls.map((ref) => ({
          kind: ref.referenceKind, owner: names.get(ref.fromNodeId), line: ref.line, column: ref.column,
        })), name).toEqual([{ kind: 'calls', owner: expectedOwner, line, column }]);
      }
    });
  });
});
