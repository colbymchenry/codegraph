/**
 * What `*` can stand before in C# (docs/grammars/tree-sitter-csharp.md).
 *
 * tree-sitter-c-sharp 0.23.5 took only an lvalue after `*`, where C# takes any
 * unary expression: `*(p + 1)`, `*(int*)p`, `*p++ = x` and `*F(p) = x` did not
 * parse, and in a large class the error took the class and its members with it.
 * An access after the operand was read as made on the dereference: `*a.F(p)` as
 * `(*a).F(p)`. An assignment to what a call returns by reference did not parse
 * either: `Unsafe.Add(ref x, i) = v`.
 *
 * Each text is read by the wasm parser and, where a kernel binary is staged, by
 * the native one too: both have to give the same result.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH =
  process.env.CODEGRAPH_KERNEL_PATH ||
  path.join(
    __dirname,
    '..',
    'codegraph-kernel',
    'prebuilds',
    `${process.platform}-${process.arch}`,
    'codegraph-kernel.node'
  );
const kernelBuilt = fs.existsSync(KERNEL_PATH);

/** `statement` in a method that has a member before it, one after it and a nested type after that. */
const inClass = (statement: string): string => `namespace Text
{
    public unsafe class Buffer
    {
        public void Before() { }
        public void Run(char* p, char* q, int i) { ${statement} }
        public void After() { }
        private class Block { public void Read() { } }
    }
}
`;

function parse(source: string): SyntaxNode {
  const tree = getParser('csharp')!.parse(source);
  return tree!.rootNode;
}

/** The first expression of `statement`, as its node types and the text of its leaves. */
function shape(expression: string): string {
  const body = parse(inClass(`x = ${expression};`)).descendantsOfType('assignment_expression')[0]!;
  const show = (node: SyntaxNode): string =>
    node.namedChildCount === 0 ? node.text : `${node.type}(${node.namedChildren.map((c) => show(c!)).join(' ')})`;
  return show(body.childForFieldName('right')!);
}

const members = (result: ExtractionResult): string[] =>
  result.nodes.filter((n) => n.kind === 'class' || n.kind === 'method').map((n) => n.qualifiedName);

const calls = (result: ExtractionResult): string[] =>
  result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/** The reference's result, checked against the kernel's in full objects and in order. */
function extract(source: string): ExtractionResult {
  process.env.CODEGRAPH_KERNEL = '0';
  const reference = extractFromSource('src/Buffer.cs', source, 'csharp');
  delete process.env.CODEGRAPH_KERNEL;
  if (kernelBuilt) {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    const native = tryKernelExtract('src/Buffer.cs', source, 'csharp');
    const plain = (r: ExtractionResult) => ({
      nodes: r.nodes.map(({ updatedAt: _u, ...n }) => n),
      edges: r.edges,
      references: r.unresolvedReferences,
      errors: r.errors,
    });
    expect(native, 'the kernel reads the file').not.toBeNull();
    expect(plain(native!)).toEqual(plain(reference));
  }
  return reference;
}

describe('C# pointer dereferences', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['csharp']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  it.each([
    '*(p + 1) = q[0];',
    '*(p++) = *(q++);',
    '*p++ = *q++;',
    '*++p = *--q;',
    '*(int*)p = 1;',
    '*(int*)p++ = 1;',
    '*(void**)p = null;',
    '*(Text.Point*)p = default;',
    '*(int*)&i = 1;',
    '**(int**)p = 1;',
    '*checked(p + i) = q[0];',
    '*Next(p) = q[0];',
    '*this.Next(p) = q[0];',
    'Unsafe.Add(ref x, i) = q[0];',
    'this.At(i) += Next(q);',
    'At(i) = unchecked((char)i);',
    'if (*((int*)p) != *((int*)q)) return;',
    'if (*(p + i) == *(q + i) && i * (i + 1) > 1) return;',
    'for (; *p != 0; ++p) *q++ = *p;',
    'Write(*p++, *(p + 1), (int)*(p + 2), -*(p + 3));',
    'var s = $"{*(p + 1)}";',
  ])('%s parses, and the class keeps its members', (statement) => {
    const source = inClass(statement);
    expect(parse(source).hasError).toBe(false);
    expect(members(extract(source))).toEqual([
      'Text::Buffer',
      'Text::Buffer::Before',
      'Text::Buffer::Run',
      'Text::Buffer::After',
      'Text::Buffer::Block',
      'Text::Buffer::Block::Read',
    ]);
  });

  it('a member access, a call, an index and a step after the operand belong to the operand', () => {
    const dereferenced = (operand: string): string => `prefix_unary_expression(${operand})`;
    expect(shape('*a.b')).toBe(dereferenced('member_access_expression(a b)'));
    expect(shape('*a->b')).toBe(dereferenced('member_access_expression(a b)'));
    expect(shape('*F(p)')).toBe(dereferenced('invocation_expression(F argument_list(argument(p)))'));
    expect(shape('*a[1]')).toBe(
      dereferenced('element_access_expression(a bracketed_argument_list(argument(1)))')
    );
    expect(shape('*p++')).toBe(dereferenced('postfix_unary_expression(p)'));
    expect(shape('(*a).b')).toBe('member_access_expression(parenthesized_expression(prefix_unary_expression(a)) b)');
  });

  it('a call under a dereference is a call of the method written', () => {
    const result = extract(inClass('x = *reader.Take(p); y = *Next(p); *this.Peek(q) = Last(q);'));
    expect(calls(result)).toEqual(['reader.Take', 'Next', 'this.Peek', 'Last']);
  });

  it('an assignment to a call is a call, not a declaration', () => {
    const source = inClass('cells.At(i) = Next(q); Unsafe.Add(ref x, i) = v; var (a, b) = Pair();');
    expect(parse(source).descendantsOfType('local_declaration_statement').map((d) => d!.text)).toEqual([
      'var (a, b) = Pair();',
    ]);
    expect(calls(extract(source))).toEqual(['cells.At', 'Next', 'Unsafe.Add', 'Pair']);
  });

  it('`*` after a name in parentheses multiplies', () => {
    expect(shape('(a) * b')).toBe('binary_expression(parenthesized_expression(a) b)');
    expect(shape('(a) * b++')).toBe('binary_expression(parenthesized_expression(a) postfix_unary_expression(b))');
    expect(shape('(a) * (b + 1)')).toBe(
      'binary_expression(parenthesized_expression(a) parenthesized_expression(binary_expression(b 1)))'
    );
    expect(shape('(a) * (int)b')).toBe('binary_expression(parenthesized_expression(a) cast_expression(int b))');
    expect(shape('a * (b)')).toBe('binary_expression(a parenthesized_expression(b))');
  });

  it('`*` after a predefined type in parentheses dereferences what is cast', () => {
    expect(shape('(int)*p')).toBe('cast_expression(int prefix_unary_expression(p))');
    expect(shape('(int)*(p + 1)')).toBe(
      'cast_expression(int prefix_unary_expression(parenthesized_expression(binary_expression(p 1))))'
    );
  });

  it('a declaration of a pointer stays a declaration', () => {
    const body = parse(inClass('Point* a = b; Point * c;'));
    expect(body.hasError).toBe(false);
    expect(body.descendantsOfType('local_declaration_statement').map((d) => d!.text)).toEqual([
      'Point* a = b;',
      'Point * c;',
    ]);
  });
});
