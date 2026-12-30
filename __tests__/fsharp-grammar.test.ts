/**
 * The vendored F# grammar reads valid F# without an error.
 *
 * `fixtures/fsharp-grammar/cases.txt` holds one fragment per construct the
 * patch in `docs/grammars/` fixes, each under a `====name` line. A fragment
 * that reads with an `ERROR` or a missing node loses the declarations around
 * it, so the grammar is held to none in any of them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

const cases: Array<[string, string]> = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'fsharp-grammar', 'cases.txt'), 'utf8')
  .split(/\r?\n/)
  .reduce<Array<[string, string]>>((all, line) => {
    if (line.startsWith('====')) all.push([line.slice(4), '']);
    else if (all.length > 0) all[all.length - 1]![1] += `${line}\n`;
    return all;
  }, []);

function parse(source: string): SyntaxNode {
  const tree = getParser('fsharp')!.parse(source);
  if (!tree) throw new Error('the F# grammar gave no tree');
  return tree.rootNode;
}

/** The types of `node` and of what it holds, outermost first, down its first named children. */
function spine(node: SyntaxNode | null, depth: number): string[] {
  return node && depth > 0 ? [node.type, ...spine(node.namedChild(0), depth - 1)] : [];
}

/** The first node of type `type` under `node`, in source order. */
function first(node: SyntaxNode, type: string): SyntaxNode | null {
  return node.descendantsOfType(type)[0] ?? null;
}

describe('the F# grammar', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['fsharp']);
  });

  it('has its cases', () => {
    expect(cases.length).toBeGreaterThan(300);
  });

  it.each(cases)('reads %s', (_, source) => {
    const root = parse(source);
    const broken = root.descendantsOfType('ERROR').map((n) => `${n.startPosition.row + 1}:${n.startPosition.column + 1}`);
    expect(broken).toEqual([]);
    expect(root.hasError).toBe(false);
  });

  it('reads `xs[0].Name` as a member of the item, and `f [ 1 ]` as an application', () => {
    const member = first(parse('let a (xs: string[]) = xs[0].Length\n'), 'dot_expression');
    expect(spine(member, 2)).toEqual(['dot_expression', 'index_expression']);
    const applied = first(parse('let b () = List.sum [ 1; 2 ]\n'), 'application_expression');
    expect(applied?.namedChildren.map((c) => c.type)).toEqual(['long_identifier_or_op', 'list_expression']);
    expect(first(parse('let c (xs: int[]) = xs[0] + xs.[1]\n'), 'application_expression')).toBeNull();
  });

  it('keeps the members written after `struct … end`', () => {
    const root = parse('type P =\n    struct\n        val X: int\n    end\n    member p.Twice = p.X * 2\n');
    expect(root.descendantsOfType('method_or_prop_defn')).toHaveLength(1);
  });

  it('reads `doc?title` as a member read by name, and a lone `?` before a name as an optional argument', () => {
    const dynamic = first(parse('let a (doc: Doc) = doc?title.AsText()\n'), 'dynamic_expression');
    expect(dynamic?.childForFieldName('target')?.text).toBe('doc');
    expect(dynamic?.childForFieldName('member')?.text).toBe('title');
    const optional = parse('let i = M(?size = given)\n');
    expect(optional.descendantsOfType('dynamic_expression')).toHaveLength(0);
    expect(first(optional, 'prefix_op')?.text).toBe('?');
    expect(first(parse('let h (x: Nullable<int>) = x ?>= 1\n'), 'infix_op')?.text).toBe('?>=');
  });

  it('reads an active pattern and an abstract operator written with spaces inside the parentheses', () => {
    const spaced = parse('let ( |Positive|_| ) n = if n > 0 then Some n else None\n');
    expect(first(spaced, 'active_pattern')?.descendantsOfType('active_pattern_op_name').map((n) => n.text)).toEqual(['Positive']);
    const root = parse('type IJoin =\n    abstract ( ++ ): string -> string\nlet after = 1\n');
    expect(root.descendantsOfType('member_signature')).toHaveLength(1);
    expect(root.descendantsOfType('function_or_value_defn')).toHaveLength(1);
  });

  it('closes the blocks before a line that starts with `@`', () => {
    const root = parse('let f x =\n    let ys =\n        match x with\n        | 1 -> [ 1 ]\n        | _ -> []\n        @ [ 2 ]\n    ys\n');
    const [outer] = root.descendantsOfType('function_or_value_defn');
    expect(outer?.childForFieldName('body')?.type).toBe('declaration_expression');
    expect(first(root, 'infix_expression')?.namedChildren.map((c) => c.type)).toEqual(['match_expression', 'infix_op', 'list_expression']);
  });

  it('reads a block comment that holds a string with a comment end in it as one comment', () => {
    const root = parse('module M\n(* "*)" *)\nlet a = 1\n');
    expect(root.descendantsOfType('block_comment')).toHaveLength(1);
    expect(root.descendantsOfType('function_or_value_defn')).toHaveLength(1);
  });

  it('groups `::` in a pattern to the right, and tighter than a comma', () => {
    const chained = first(parse('let f v = match v with | a :: b :: rest -> a | _ -> v\n'), 'cons_pattern');
    expect(chained?.namedChildren.map((c) => c.type)).toEqual(['identifier_pattern', 'cons_pattern']);
    const listed = first(parse('let g v = match v with | a, b :: c -> a | _ -> v\n'), 'rule')?.namedChild(0);
    expect(listed?.namedChildren.map((c) => c.type)).toEqual(['identifier_pattern', 'cons_pattern']);
    const applied = first(parse('let h v = match v with | Some a :: rest -> a | _ -> v\n'), 'cons_pattern');
    expect(applied?.namedChild(0)?.text).toBe('Some a');
  });

  it('reads a name with a parameter and a result type as a function, not as a case applied in a pattern', () => {
    const left = first(parse('let f (x: float[,]) : float[,,,] =\n    x\n'), 'function_declaration_left');
    expect(left?.namedChildren.map((c) => c.type)).toEqual(['identifier', 'argument_patterns']);
  });

  it('reads `~~~x` as one prefix operator on `x`', () => {
    const root = parse('let a x y = x &&& ~~~y\n');
    expect(root.descendantsOfType('prefix_op').map((op) => op.text)).toEqual(['~~~']);
    expect(first(root, 'prefixed_expression')?.text).toBe('~~~y');
  });

  it('reads an operator with a blank before it and none after as a prefix on the argument it touches', () => {
    const touching = first(parse('let a f x y = f -x y\n'), 'application_expression');
    expect(spine(touching, 2)).toEqual(['application_expression', 'application_expression']);
    expect(first(touching!, 'prefixed_expression')?.text).toBe('-x');
    expect(first(parse('let b f x z = f -x.Length z\n'), 'prefixed_expression')?.text).toBe('-x.Length');
    for (const between of ['let c x y = x - y\n', 'let d x y = x-y\n']) {
      const root = parse(between);
      expect(root.descendantsOfType('prefixed_expression')).toHaveLength(0);
      expect(root.descendantsOfType('infix_expression')).toHaveLength(1);
    }
  });

  it('reads such an operator at the start of a line as an argument where the line is deeper, and as the next item where it is not', () => {
    const deeper = parse('let a f x y =\n    f x\n      -y\n');
    expect(spine(first(deeper, 'application_expression'), 2)).toEqual(['application_expression', 'application_expression']);
    expect(first(deeper, 'prefixed_expression')?.text).toBe('-y');
    expect(deeper.descendantsOfType('sequential_expression')).toHaveLength(0);

    const level = parse('let b f x y =\n    f x\n    -y\n');
    expect(first(level, 'sequential_expression')?.namedChildren.map((c) => c.type)).toEqual(['application_expression', 'prefixed_expression']);

    const between = parse('let c x y =\n    x\n    - y\n');
    expect(between.descendantsOfType('infix_expression')).toHaveLength(1);
    expect(between.descendantsOfType('sequential_expression')).toHaveLength(0);
  });

  it('reads a unit after a blank as one more argument, and one written tight as applied to', () => {
    const more = first(parse('let a f x = f x ()\n'), 'application_expression');
    expect(more?.namedChildren.map((c) => c.text)).toEqual(['f x', '()']);
    const tight = first(parse('let b f x = f x()\n'), 'application_expression');
    expect(tight?.namedChildren.map((c) => c.text)).toEqual(['f', 'x()']);
  });

  it('gives a member called through a constraint all that is written after the member', () => {
    const call = first(parse('let inline join (x: ^a) (y: ^b) = ((^a or ^b): (static member Join: _ * _ -> _) x, y)\n'), 'srtp_call_expression');
    expect(call?.namedChildren.map((c) => c.type)).toEqual(['type_argument', 'trait_member_constraint', 'tuple_expression']);
    expect(call?.namedChild(2)?.text).toBe('x, y');
  });

  it('reads what stands before a range between the brackets as an item of its own', () => {
    const ranges = first(parse('let a (m: int[,]) = m.[0, *]\n'), 'slice_ranges');
    expect(ranges?.namedChildren.map((c) => c.type)).toEqual(['const', 'slice_range']);
    const plain = first(parse('let b (m: int[,]) = m.[0, 1]\n'), 'index_expression');
    expect(plain?.childForFieldName('index')?.type).toBe('tuple_expression');
    const cut = first(parse('let c (xs: int[]) = xs.[1..2]\n'), 'index_expression');
    expect(cut?.namedChildren.map((c) => c.type)).toEqual(['long_identifier_or_op', 'slice_ranges']);
  });

  it('reads an index counted from the end, alone and as a bound of a range', () => {
    const alone = first(parse('let a (xs: int[]) = xs.[^1]\n'), 'slice_range');
    expect(alone?.namedChildren.map((c) => c.type)).toEqual(['from_end']);
    const bound = first(parse('let b (xs: int[]) = xs.[1..^2]\n'), 'slice_range');
    expect(bound?.childForFieldName('from')?.type).toBe('const');
    expect(bound?.childForFieldName('to')?.type).toBe('from_end');
    expect(first(bound!, 'from_end')?.namedChild(0)?.text).toBe('2');
  });

  it('reads a unit of measure that only divides', () => {
    for (const written of ['let a = 2.0</sec>\n', 'let b (x: float</sec>) = x\n']) {
      const quotient = first(parse(written), 'measure_quotient');
      expect(quotient?.namedChildren.map((c) => c.text)).toEqual(['sec']);
      expect(quotient?.children[0]?.type).toBe('/');
    }
  });

  it('reads a number with an exponent as one number, whatever follows the digits', () => {
    for (const [written, type] of [['1e3', 'float'], ['2.5E10', 'float'], ['1e-3', 'float'], ['1e3f', 'ieee32'], ['1.0e3M', 'decimal']] as const) {
      const root = parse(`let a = ${written}\n`);
      expect(root.descendantsOfType('application_expression')).toHaveLength(0);
      expect(first(root, 'const')?.namedChild(0)?.type).toBe(type);
      expect(first(root, 'const')?.text).toBe(written);
    }
  });

  it('reads a number and a name after a blank as two arguments, whatever letter the name is', () => {
    for (const name of ['l', 'f', 'm', 'n', 's', 'y', 'u', 'L', 'e3']) {
      const applied = first(parse(`let a g ${name} = g 1 ${name}\n`), 'application_expression');
      expect(spine(applied, 2)).toEqual(['application_expression', 'application_expression']);
      expect(applied?.namedChild(1)?.text).toBe(name);
    }
  });
});
