import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { splitObjcpp } from '../src/extraction/languages/objcpp';
import { kernelReadsDocument, tryKernelExtract } from '../src/extraction/kernel';

const POLY = `struct Poly { virtual void print(); };
Poly& PolyRef();
Poly *PolyPtr();
Poly&& PolyMove();
void first() { PolyRef().print(); }
void second() { PolyPtr()->print(); PolyMove().print(); }
`;

const SIMPLE = `struct Data;
Data& /* shared */ shared(); Data &&next();
void count() { shared(); next(); }
`;

const EXPRESSIONS = `struct Flag;
Flag &flag();
Flag *initial = &flag();
int mask();
int bits = 1 & mask();
bool enabled = bits && mask();
int test(int n) { return n & mask(); }
bool both(int n) { return n && mask(); }
`;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['objc', 'cpp']);
});

const readers = kernelReadsDocument('objcpp') || process.env.CODEGRAPH_KERNEL_EXPECT === '1' ? ['kernel', 'wasm'] : ['wasm'];

describe.each(readers)('reference-returning prototypes in Objective-C++ (%s)', (reader) => {
  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'all');
    if (reader === 'wasm') vi.stubEnv('CODEGRAPH_KERNEL', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function extract(file: string, source: string) {
    const mm = file.endsWith('.mm');
    const result = reader === 'wasm'
      ? extractFromSource(file, source)
      : tryKernelExtract(file, source, mm ? 'objc' : 'cpp', mm ? 'objcpp' : undefined);
    expect(result).not.toBeNull();
    return result!;
  }

  function calls(file: string, source: string) {
    const result = extract(file, source);
    const owners = new Map(result.nodes.map((n) => [n.id, n.kind === 'file' ? 'file' : n.qualifiedName]));
    return result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [owners.get(r.fromNodeId), r.referenceName, r.line, r.column]);
  }

  it('keeps the real calls through references and pointers with their respective callers', () => {
    // The Objective-C reader records a bare method name, the C++ one includes its receiver.
    const expected = [
      ['first', 'print', 5, 15],
      ['first', 'PolyRef', 5, 15],
      ['second', 'print', 6, 16],
      ['second', 'PolyPtr', 6, 16],
      ['second', 'print', 6, 36],
      ['second', 'PolyMove', 6, 36],
    ];
    expect(calls('poly.cpp', POLY).map(([owner, name, line, col]) =>
      [owner, String(name).replace(/^\w+\(\)\./, ''), line, col])).toEqual(expected);
    expect(calls('poly.mm', POLY)).toEqual(expected);
  });

  it('recognizes prototypes even without a C++ keyword', () => {
    const expected = [['count', 'shared', 3, 15], ['count', 'next', 3, 25]];
    expect(calls('count.cpp', SIMPLE)).toEqual(expected);
    expect(calls('count.mm', SIMPLE)).toEqual(expected);
  });

  it.each([
    ['3 & bits()', 'make()'],
    ['true && bits()', 'make()'],
    ['3 & bits()', 'value(1)'],
    ['true && bits()', 'value(1)'],
    ['3 & bits()', '(*fn)()'],
    ['true && bits()', '(*fn)()'],
  ])('keeps the call inside T<%s> %s', (expression, declarator) => {
    const declaration = `T<${expression}> ${declarator};`;
    const source = `template<int> struct T { T(int); };
constexpr int bits() { return 2; }
${declaration}`;
    const refs = calls('template.mm', source);
    expect(refs).toContainEqual(['file', 'bits', 3, declaration.indexOf('bits')]);
    expect(refs.map(([, name]) => name)).not.toContain('T');
    expect(refs.map(([, name]) => name)).not.toContain('T (*fn)');
    expect(splitObjcpp(declaration)).toBeNull();
  });

  it.each([
    'int &foo();',
    'int &fetch(int, double);',
    'int &&next(int) /* comment */ noexcept;',
    'int &get() noexcept(true) // comment\n;',
    'Pair<Slot<1 << 2>, long> &pick(int, int);',
    'Pair<int, Slot<1 < 2>> &&next();',
  ])('reads a standalone reference prototype without a call or warning: %s', (source) => {
    const result = extract('valid.mm', source);
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')).toEqual([]);
    expect(splitObjcpp(source)?.items.map((item) => item.referencePrototype)).toEqual([true]);
  });

  it.each(['void incomplete(', 'int bar();\nint bad(;'])('keeps the parse warning for %s after a prototype', (source) => {
    const control = extract('broken.mm', source);
    expect(control.errors).toMatchObject([{ severity: 'warning', code: 'parse_error' }]);
    expect(extract('broken.mm', `int &foo();\n${source}`).errors).toEqual(control.errors);
  });

  it('keeps the parse warning for an invalid reference prototype', () => {
    expect(extract('broken.mm', 'int &foo(*);').errors).toMatchObject([{ severity: 'warning', code: 'parse_error' }]);
  });

  it.each([
    ['int &fetch(); ', ''],
    ['', '// &'],
    ['', 'int &fetch();'],
    ['', 'int mask(int x) { return x & 3; }'],
  ])('keeps an unrelated default argument call around %s and %s', (member, tail) => {
    const body = `struct A { ${member}private: int m(int x = bits()){return x;} };`;
    const source = `int bits();\n${body}\n${tail}`;
    const refs = calls('default.mm', source);
    expect(refs).toContainEqual(['A', 'bits', 2, body.indexOf('bits')]);
    if (tail === 'int &fetch();') {
      expect(refs.map(([, name]) => name)).not.toContain('fetch');
      expect(splitObjcpp(source)?.cpp.trim()).toBe(tail);
    } else {
      expect(splitObjcpp(source)).toBeNull();
    }
  });

  it('keeps the real call in a namespace initializer alongside its reference prototype', () => {
    const source = 'namespace C { int &read(); int *addr = &read(); }';
    // The Objective-C fallback may mistake the namespace for a function. Require a
    // known owner and the initializer's location without prescribing that mistake.
    expect(calls('namespace.mm', source)).toEqual([[expect.any(String), 'read', 1, 40]]);
  });

  it.each(['before', 'after'])('keeps a namespace intact with a reference prototype %s it', (order) => {
    const prototype = 'int &stem();';
    const around = (body: string) => order === 'before' ? prototype + '\n' + body : body + '\n' + prototype;
    const line = order === 'before' ? 2 : 1;
    const body = 'int seed(); namespace N { int x = seed(); }';
    const init = body.lastIndexOf('seed');
    expect(calls('init.mm', body)).toEqual([[expect.any(String), 'seed', 1, init]]);
    expect(calls('init.mm', around(body))).toEqual([[expect.any(String), 'seed', line, init]]);
  });

  describe.each([
    ['typedef int &Fn();', 'type_alias', 'Fn'],
    ['extern int another, &fetch();', 'variable', 'another'],
  ])('with %s', (declaration, kind, symbol) => {
    describe.each(['before', 'after'])('%s a namespace', (order) => {
      it.each([
        ['int make(); namespace Outer {int value = make();}', 'make', 1, 41],
        ['int make(); namespace Outer { namespace Inner { int value = make(); } }', 'make', 1, 60],
        ['@interface Key\n+(int)value;\n@end\nnamespace Outer {int x = [Key value];}', 'Key.value', 4, 25],
      ] as const)('keeps the initializer in %s', (body, name, line, column) => {
        const source = order === 'before' ? declaration + '\n' + body : body + '\n' + declaration;
        const result = extract('declaration.mm', source);
        const callLine = order === 'before' ? line + 1 : line;
        expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')).toMatchObject([
          { referenceName: name, line: callLine, column },
        ]);
        if (name === 'Key.value') {
          expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
            referenceKind: 'references', referenceName: 'Key', line: callLine, column: column + 1,
          }));
        }
        expect(result.nodes).toContainEqual(expect.objectContaining({ kind, name: symbol }));
      });
    });
  });

  // Slot comes from a header. A local template definition would introduce an unrelated C++ symbol.
  describe.each([
    'extern Slot<1 << 2> spare, &readout();',
    'extern Slot<1 < 2> spare, &&readout();',
  ])('before %s', (declaration) => {
    it('keeps a named namespace initializer call', () => {
      const body = 'int seed(); namespace Outer { int x = seed(); }';
      expect(calls('slot.mm', body + '\n' + declaration)).toEqual([[expect.any(String), 'seed', 1, 38]]);
      expect(splitObjcpp(declaration)).toBeNull();
    });

    it('keeps the class, receiver reference and message send in a namespace initializer', () => {
      const body = '@interface Api\n+(int)answer;\n@end\nnamespace Outer {int x = [Api answer];}';
      const result = extract('slot.mm', body + '\n' + declaration);
      expect(result.nodes).toContainEqual(expect.objectContaining({ kind: 'class', name: 'Api' }));
      expect(result.unresolvedReferences).toEqual(expect.arrayContaining([
        expect.objectContaining({ referenceKind: 'references', referenceName: 'Api', line: 4, column: 26 }),
        expect.objectContaining({ referenceKind: 'calls', referenceName: 'Api.answer', line: 4, column: 25 }),
      ]));
    });
  });

  it.each(['before', 'after'])('keeps a namespace default argument warning-free with a prototype %s it', (order) => {
    const body = 'int seed(); namespace V {int work(int n = seed());}';
    const source = order === 'before' ? 'int &stem();\n' + body : body + '\nint &stem();';
    expect(extract('valid.mm', body).errors).toEqual([]);
    expect(extract('valid.mm', source).errors).toEqual([]);
  });

  it('keeps an unrelated caller and its call alongside a forward declaration', () => {
    const body = 'class Before; int seed(); int use() { return seed(); }';
    const expected = [['use', 'seed', 1, body.lastIndexOf('seed')]];
    expect(calls('forward.mm', body)).toEqual(expected);
    expect(calls('forward.mm', body + '\nint &stem();')).toEqual(expected);
  });

  it('keeps calls on the right of bitwise and logical operators', () => {
    const expected = [
      ['test', 'mask', 7, 29],
      ['both', 'mask', 8, 31],
    ];
    expect(calls('expr.cpp', EXPRESSIONS)).toEqual(expected);
    expect(calls('expr.mm', EXPRESSIONS)).toEqual(expected);
  });
});

it('leaves address-taking and bitwise and logical initializers with the Objective-C grammar', () => {
  expect(splitObjcpp(EXPRESSIONS)?.cpp.trim()).toBe('Flag &flag();');
});

it('distinguishes function aliases from reference prototypes while preserving C++ markers', () => {
  const source = `int /* alias */ typedef &&Fn();
typedef N::T &Qualified();
using Other = int &();
int &read();`;
  const parts = splitObjcpp(source)!;
  expect(parts.items.map((item) => [source.slice(item.start, item.end).trim(), item.referencePrototype])).toEqual([
    ['typedef N::T &Qualified();', false],
    ['using Other = int &();', false],
    ['int &read();', true],
  ]);
});

it('excludes declarator lists from the prototype exception while preserving C++ markers', () => {
  const source = `extern int first, &fetch();
extern int &read(), last;
extern Pair<int, long> value, &get();
extern N::T other, &&next(int, int);
Pair<int, long> &pick(int, int);`;
  const parts = splitObjcpp(source)!;
  expect(parts.items.map((item) => [source.slice(item.start, item.end).trim(), item.referencePrototype])).toEqual([
    ['extern N::T other, &&next(int, int);', false],
    ['Pair<int, long> &pick(int, int);', true],
  ]);
});
