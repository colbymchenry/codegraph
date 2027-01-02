import { beforeAll, describe, expect, it } from 'vitest';
import { cppExtractor } from '../src/extraction/languages/c-cpp';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cpp']);
});

describe('C++ declarations in a linkage specification', () => {
  // Without braces the grammar can read the keyword as a type and either
  // the underlying type or the alias as a variable declarator.
  it.each([
    'extern "C++" typedef int T;',
    'extern "C++" typedef unsigned long Size;',
    'extern "C++" using Alias = int;',
    'extern "C" typedef int T;',
    'extern "C" using Alias = int;',
  ])('does not invent a variable for %s', (declaration) => {
    const source = [
      'namespace detail {',
      'extern "C" int before;',
      declaration,
      'int after;',
      'int work();',
      'extern "C++" int live() { return work(); }',
      '}',
    ].join('\n');
    const result = extractFromSource('linkage.hpp', source, 'cpp');
    const variables = result.nodes.filter((n) => n.kind === 'variable');
    expect(variables.map((n) => [n.qualifiedName, n.startLine, n.startColumn, n.endColumn])).toEqual([
      ['detail::before', 2, 15, 21],
      ['detail::after', 4, 4, 9],
    ]);
    const live = result.nodes.find((n) => n.kind === 'function' && n.qualifiedName === 'detail::live');
    expect(live).toBeDefined();
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')).toMatchObject([
      { fromNodeId: live!.id, referenceName: 'work', line: 6 },
    ]);
  });

  it('keeps braced aliases, prototypes and variables with similar type names distinct', () => {
    const source = [
      'extern "C++" {',
      '  typedef int typedef_value;',
      '  using using_value = int;',
      '  int declared(int);',
      '  int count;',
      '}',
      'extern "C++" typedef_value first;',
      'extern "C" using_value second;',
    ].join('\n');
    const result = extractFromSource('linkage.hpp', source, 'cpp');
    expect(result.nodes.filter((n) => n.kind !== 'file').map((n) => [n.kind, n.name])).toEqual([
      ['type_alias', 'typedef_value'],
      ['type_alias', 'using_value'],
      ['variable', 'count'],
      ['variable', 'first'],
      ['variable', 'second'],
    ]);
  });

  it.each([
    ['extern "C" ', 'typedef int T;', 'T'],
    ['extern "C++" ', 'using Alias = int;', 'Alias'],
    ['extern "C++" ', 'typedef unsigned long Size;', 'Size'],
    ['extern /*Å😀*/ "C" /*api*/ ', 'using Handle = Thing;', 'Handle'],
  ])('indexes %s%s like its braced form at its original columns', (prefix, declaration, name) => {
    for (const [open, close] of [['{ ', ' }'], ['', '']] as const) {
      const line = prefix + open + declaration + close;
      const startColumn = line.indexOf(declaration);
      for (const scoped of [false, true]) {
        const source = scoped ? `namespace detail {\n${line}\n}` : line;
        const result = extractFromSource('linkage.hpp', source, 'cpp');
        expect(result.errors).toEqual([]);
        expect(result.nodes.filter((n) => n.kind !== 'file')).toMatchObject([{
          kind: 'type_alias',
          name,
          qualifiedName: scoped ? `detail::${name}` : name,
          startLine: scoped ? 2 : 1,
          endLine: scoped ? 2 : 1,
          startColumn,
          endColumn: startColumn + declaration.length,
        }]);
      }
    }
  });

  it.each(['using namespace outer;', 'using outer::item;'])('keeps %s free of variables and warnings', (line) => {
    for (const body of [`{ ${line} }`, line]) {
      const result = extractFromSource('linkage.hpp', `extern "C++" ${body}`, 'cpp');
      expect(result.errors).toEqual([]);
      expect(result.nodes.filter((n) => n.kind !== 'file')).toEqual([]);
    }
  });

  describe.each(['C', 'C++'])('extern "%s"', (language) => {
    const prefix = `extern "${language}" `;

    it.each(['foo::A', 'foo::A, foo::B', 'foo::A,foo::B', 'foo::A, /* note */ foo::B', 'foo::A,\nfoo::B'])(
      'leaves the qualified using declaration %s intact',
      (names) => {
        const line = prefix + `using ${names};`;
        const source = `namespace foo { void A(); void B(); }\n${line}`;
        const standalone = extractFromSource('linkage.hpp', source, 'cpp');
        expect(standalone.errors).toEqual([]);
        expect(standalone.nodes.filter((n) => n.kind !== 'file')).toEqual([]);
        const siblings = `int before;\n${source}\nint after;`;
        const result = extractFromSource('linkage.hpp', siblings, 'cpp');
        expect(result.errors).toEqual([]);
        expect(result.nodes.filter((n) => n.kind !== 'file').map((n) => [n.kind, n.name])).toEqual([
          ['variable', 'before'],
          ['variable', 'after'],
        ]);
        expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(source);
      },
    );

    it.each(['api::Entry', 'unsigned long', 'void (*)()', 'long ( /* callback */ * )(int, unsigned char)'])(
      'keeps the plain alias for %s',
      (type) => {
        const decl = `using Alias = ${type};`;
        const source = `namespace api { struct Entry {}; }\n${prefix}${decl}`;
        const result = extractFromSource('linkage.hpp', source, 'cpp');
        expect(result.errors).toEqual([]);
        expect(result.nodes.filter((n) => n.kind === 'type_alias')).toMatchObject([
          { name: 'Alias', startLine: 2, startColumn: prefix.length, endColumn: prefix.length + decl.length },
        ]);
        expect(result.unresolvedReferences.map((r) => [r.referenceKind, r.referenceName])).toEqual(
          type === 'api::Entry' ? [['references', 'api::Entry']] : [],
        );
      },
    );

    it.each([
      'Box<int(2)>',
      'Box<1 + 1>',
      'Entry ATTR(Unused)',
      'Entry ATTR(Unused) *',
      'int (CALLBACK *)(int)',
      'int CALLBACK',
      'Entry ATTR(Unused) (*)(int)',
      'void (*)(Entry ATTR(Unused))',
    ])('leaves %s alone without adding calls or annotation references', (type) => {
      const source = [
        '#define ATTR(x)',
        '#define CALLBACK',
        'template<int> struct Box {};',
        'struct Entry {}; struct Unused {};',
        `${prefix}using Alias = ${type};`,
        `${prefix}using Handle = Entry;`,
        `${prefix}using Callback = void (*)(int, int);`,
        'int work();',
        'int live() { return work(); }',
      ].join('\n');
      const result = extractFromSource('linkage.hpp', source, 'cpp');
      expect(result.errors).toEqual([]);
      const handle = result.nodes.find((n) => n.kind === 'type_alias' && n.name === 'Handle');
      const live = result.nodes.find((n) => n.kind === 'function' && n.name === 'live');
      expect(handle).toBeDefined();
      expect(live).toBeDefined();
      expect(result.unresolvedReferences).toMatchObject([
        { fromNodeId: handle!.id, referenceKind: 'references', referenceName: 'Entry', line: 6 },
        { fromNodeId: live!.id, referenceKind: 'calls', referenceName: 'work', line: 9 },
      ]);
      expect(result.nodes.filter((n) => n.kind === 'type_alias').map((n) => n.name)).toEqual(['Handle', 'Callback']);
      expect(cppExtractor.preParse!(source, 'linkage.hpp')).toContain(`${prefix}using Alias = ${type};`);
    });

    it('keeps every name and contains edge in a typedef list', () => {
      const source = prefix + 'typedef int Token, Other;\nint after;';
      const result = extractFromSource('linkage.hpp', source, 'cpp');
      expect(result.errors).toEqual([]);
      const members = result.nodes.filter((n) => n.kind !== 'file');
      expect(members.map((n) => n.name)).toEqual(['Token', 'Other', 'after']);
      expect(result.edges.filter((e) => e.kind === 'contains').map((e) => e.target)).toEqual(members.map((n) => n.id));
      expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(source);
    });

    it.each([
      'typedef void CALLBACK Token(int);',
      'typedef __attribute__((unused)) int Token;',
      'typedef int Token [[deprecated]];',
      'typedef int (*Token)(char);',
      'typedef int Token[2];',
      'using Token = int __attribute__((vector_size(16)));',
      'using Token = decltype(make());',
    ])('does not turn decorations into names or unevaluated expressions into calls in %s', (decl) => {
      const source = `#define CALLBACK\nint make();\n${prefix}${decl}\nint after;`;
      const result = extractFromSource('linkage.hpp', source, 'cpp');
      expect(result.errors).toEqual([]);
      expect(result.nodes.some((n) => n.name === 'after')).toBe(true);
      expect(result.nodes.filter((n) => n.kind === 'type_alias' && n.name !== 'Token')).toEqual([]);
      expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')).toEqual([]);
      expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(source);
    });

    it.each(['/\\\n* ) */', '/\\\n/ )\n', '\n#if 0\n)\n#endif\n'])(
      'ignores a closing parenthesis hidden inside a discarded argument by %j',
      (hidden) => {
        const source = `#define DROP(...)\nDROP( ${hidden} ; ${prefix}using Ignored = int; )\nint after;`;
        const result = extractFromSource('linkage.hpp', source, 'cpp');
        expect(result.errors).toEqual([]);
        expect(result.nodes.some((n) => n.name === 'Ignored')).toBe(false);
        expect(cppExtractor.preParse!(source, 'linkage.hpp')).toContain(prefix + 'using Ignored = int;');
      },
    );

    it('does not index an alias discarded by a macro', () => {
      const source = `#define DROP(...)\nDROP(int v; ${prefix}using Alias = int;)`;
      const result = extractFromSource('linkage.hpp', source, 'cpp');
      expect(result.errors).toEqual([]);
      expect(result.nodes.filter((n) => n.kind !== 'file')).toMatchObject([{ kind: 'constant', name: 'DROP' }]);
    });

    it('resumes alias recovery after nested and stringified arguments', () => {
      const args = [
        '#define PRINT(x) #x',
        `const char *str = PRINT(; ${prefix}using Alias = int;);`,
        `const char *nested = PRINT((() /* ) */ { ${prefix}typedef int T; }));`,
      ].join('\n');
      const alias = 'using /* ( */ Callback /* { */ = void(*)(int, int);';
      const source = `${args}\n${prefix}${alias}`;
      expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(`${args}\n${' '.repeat(prefix.length)}${alias}`);
    });

    it('does not expose a lambda local as a file variable', () => {
      const source = prefix + 'using Alias = decltype([] { int x; return x; });';
      const result = extractFromSource('linkage.hpp', source, 'cpp');
      expect(result.errors).toEqual([]);
      expect(result.nodes.some((n) => n.name === 'x')).toBe(false);
      expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(source);
    });
  });

  it('leaves lookalikes in comments, literals, macros and other declarations intact', () => {
    const source = [
      '// extern "C" typedef int T;',
      '/* extern "C++" using A = int; */',
      'auto text = R"cpp(extern "C" typedef int T;)cpp";',
      'auto plain = "extern \\"C\\" typedef int T;";',
      '#define DECL \\',
      '  extern "C" typedef int T;',
      'WRAP(extern "C" using A = int;);',
      'extern "C++" { using Alias = int; }',
      'extern "C" using_value value;',
      'extern "C" typedefÑ value;',
      'extern "other" typedef int T;',
      'extern "C"',
      '#line 42',
      'typedef int T;',
    ].join('\n');
    expect(cppExtractor.preParse!(source, 'linkage.hpp')).toBe(source);
  });
});
