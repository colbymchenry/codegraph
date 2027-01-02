import { existsSync } from 'fs';
import { join } from 'path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const kernelBuilt = existsSync(
  process.env.CODEGRAPH_KERNEL_PATH ||
    join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const readers = process.env.CODEGRAPH_KERNEL !== '0' && kernelBuilt ? ['native', 'wasm'] : ['wasm'];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

const declarations = `func a() -> Int { 1 }
func b() -> Int { 2 }
func c() -> Int { 3 }
func d() -> Int { 4 }
func one(_ x: Int) -> Int { x }
func pair() -> ((Int) -> Int, () -> Int) { (one, a) }
func keep(_ callback: (Int) -> Int) -> Int { 0 }
struct Box {
    func read() -> Int { 5 }
    func score() -> Int { 6 }
}
struct Factory {
    static func make() -> Factory { factory }
    func score() -> Int { 7 }
    func apply(_ x: Int) -> Int { x }
}
struct Token {}
func + (_ x: Token, _ y: Token) -> () -> Int { a }
func + (_ x: Token, _ y: (Int) -> Int) -> () -> Int { a }
func + (_ x: Int, _ y: Factory) -> Box { box }
func * (_ x: Int, _ y: Factory) -> Box { box }
func * (_ x: Token, _ y: () -> Int) -> (Int) -> Int { one }
prefix func - (_ f: () -> Int) -> (Int) -> Int { one }
prefix func - (_ f: (Int) -> Int) -> () -> Int { a }
prefix func - (_ token: Token) -> Box { box }
let handlers = (one, a)
let lhs = Token(), rhs = Token(), box = Box(), factory = Factory()
`;

// Each caret marks a reference's start, including coincident calls on a chain.
const cases = [
  ['let (p, q) = (^a() + ^b(), ^c() * ^d())', 'main.swift', 'a', 'b', 'c', 'd'],
  ['var (p, q) = ((^a() - ^b()), ^c() / (^a() + ^d()))', 'main.swift', 'a', 'b', 'c', 'a', 'd'],
  ['let (p, q) = (^one(^a() + ^b()), ^c() + 2 * ^one(^d()))', 'main.swift', 'one', 'a', 'b', 'c', 'one', 'd'],
  ['let (p, q) = (^a() + ^box.read(), ^b() * ^(box.read)())', 'main.swift', 'a', 'box.read', 'b', 'box.read'],
  ['let (p, q) = (^a() + ^^Box().read(), ^b() % ^-c())', 'main.swift', 'a', 'Box', 'Box().read', 'b', 'c'],
  ['let (p, q) = (^a() +\n    /* 🎵 ghost() */ ^(b)(), (lhs + rhs)())', 'main.swift', 'a', 'b'],
  ['let (p, q) = (^a() + ^keep(one(_:)), ^b() * ^one(_:)(^c()))', 'main.swift', 'a', 'keep', 'b', 'one', 'c'],
  ['let (p, q) = ((lhs + one(_:))(), 1 + ((lhs + one(_:)))())', 'main.swift'],
  ['let (p, q) = (^(one(_:))(1), 1 + ^one(_:)(1))', 'main.swift', 'one', 'one'],
  [
    'let (p, q) = (^(1 + ^Factory.make()).score(), 1 + ^(2 * ^Factory.make()).score())',
    'main.swift', 'score', 'Factory.make', 'score', 'Factory.make',
  ],
  [
    'let (p, q) = (1 + ^^Factory.make().score(), 1 + ^(^Factory.make()).score())',
    'main.swift', 'Factory.make().score', 'Factory.make', 'Factory.make().score', 'Factory.make',
  ],
  [
    'let (p, q) = (1 + (lhs + ^Factory.make().apply)(), 1 + ^(^Factory.make().apply)(^b()))',
    'main.swift', 'Factory.make', 'Factory.make().apply', 'Factory.make', 'b',
  ],
  ['let (p, q) = (1 + ((-a))(^b()), 2 * (-one(_:))())', 'main.swift', 'b'],
  [
    'let (p, q) = (1 + (^-Factory.make().apply)(), 1 + ^(-lhs).score())',
    'main.swift', 'Factory.make', 'score',
  ],
  ['let (p, q) = (1 + ^-one(_:)(^b()), 1 + ^-box.read())', 'main.swift', 'one', 'b', 'box.read'],
  // A grouped tuple index names no method. Still visit its receiver and arguments.
  ...[
    ['^b() + (^-pair().0)()', 'b', 'pair'],
    ['^b() + (lhs * ^pair().1)(^a())', 'b', 'pair', 'a'],
    ['^b() + (-handlers.0)()', 'b'],
  ].flatMap(([expr, ...names]) => [
    [`struct Client { func run() { _ = (${expr}) } }`, 'run', ...names],
    [`struct Client { func run() { let (_, _) = (${expr}, 0) } }`, 'run', ...names],
  ]),
  ['let single = a() + b()\nfunc local() { let (x, y) = (^c() + ^d(), 1) }', 'local', 'c', 'd'],
];

describe.each(readers)('Swift tuple arithmetic calls (%s)', (reader) => {
  it.each(cases)('%s', (marked, owner, ...names) => {
    const source = declarations + marked.replaceAll('^', '') + '\n';
    const tree = getParser('swift')!.parse(source)!;
    try {
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
    } finally {
      tree.delete();
    }
    const result = reader === 'wasm'
      ? new TreeSitterExtractor('main.swift', source, 'swift').extract()
      : tryKernelExtract('main.swift', source, 'swift');
    expect(result).not.toBeNull();
    expect(result!.errors).toEqual([]);
    const owners = new Map(result!.nodes.map((n) => [n.id, n.name]));
    const calls = result!.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [owners.get(r.fromNodeId), r.referenceName, r.line, r.column]);
    const expected = Array.from(marked.matchAll(/\^/g), (match, i) => {
      const before = (declarations + marked.slice(0, match.index)).replaceAll('^', '').split('\n');
      return [owner, names[i], before.length, before.at(-1)!.length];
    });
    expect(expected).toHaveLength(names.length);
    expect(calls.sort()).toEqual(expected.sort());
  });
});

it('reads a chain once for positions and leaves arithmetic in arguments alone', () => {
  const count = 64;
  const chain = 'box' + '.next()'.repeat(count - 1) + '.read()';
  const source = `let (p, q) = (${chain} + one(2 * b()), 1 + ${chain})\n`;
  const names = ['read', ...Array(count - 2).fill('next'), 'box.next'];
  const expected = [
    ['one', source.indexOf('one')],
    ...names.map((name) => [name, source.indexOf('box')]),
    ['b', source.indexOf('b()')],
    ...names.map((name) => [name, source.lastIndexOf('box')]),
  ];

  // Only one, b and the right-hand box.next need a position walk.
  // Each subsequent method can reuse its receiver's position.
  const original = SyntaxNode.prototype.namedChild;
  let reads = 0;
  const spy = vi.spyOn(SyntaxNode.prototype, 'namedChild').mockImplementation(function (this: SyntaxNode, index) {
    if (index === 0 && this.type === 'call_expression') reads++;
    return original.call(this, index);
  });
  try {
    const result = new TreeSitterExtractor('main.swift', source, 'swift').extract();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.column])).toEqual(expected);
    expect(reads).toBeLessThanOrEqual(3);
  } finally {
    spy.mockRestore();
  }
});
