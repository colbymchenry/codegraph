import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { tryKernelExtract } from '../src/extraction/kernel';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

const crate = `func hidden() -> Int { 1 }
struct Crate {
    static func make() -> Crate { Crate() }
    static var vend: (() -> Crate)? { make }
    static func forge() -> (() -> Crate)? { make }
    func mass() -> Int { 1 }
}
`;

const declarations = crate + `func seed() -> Int { 2 }
func café() -> Int { 3 }
func throwing() throws -> Int { 4 }
func supplier() -> () -> Int { seed }
func apply(_ body: () -> Int) -> Int { body() }
struct Box {
    static func make() -> Box { Box() }
    func next() -> Box { self }
    func read() -> Int { 1 }
    enum Inner {
        static func read() -> Int { 2 }
    }
}
func probe(_ box: Box, _ flag: Bool, _ fn: (() -> Int)?, _ opt: Box?) throws {
`;

// Each caret marks the start of one call reference, including distinct calls
// at the same position in a chain. A prefix stays part of the call's span.
const cases = [
  ['^hidden() + ^seed()', 'hidden', 'seed'],
  ['^hidden() + 2 * ^seed() - ^café() / ^seed() % ^hidden()', 'hidden', 'seed', 'café', 'seed', 'hidden'],
  ['^seed() +\n        /* 🎵 ghost() */ ^café()', 'seed', 'café'],
  ['try 1 + ^throwing()', 'throwing'],
  ['^hidden() + (^opt?.read() ?? 0)', 'hidden', 'opt.read'],
  ['^hidden() + ^box.read()', 'hidden', 'box.read'],
  ['^hidden() + ^Box.Inner.read()', 'hidden', 'Box.Inner.read'],
  ['^hidden() + ^^Box.make().read()', 'hidden', 'Box.make', 'Box.make().read'],
  ['^hidden() + ^Box /* outer */ . /*inner*/ Inner /* edge */ . /*method*/ read()', 'hidden', 'Box.Inner.read'],
  ['^hidden() + 2 * ^^-Box /* type */ . /* factory */ make() // ghost()\n    . /*next*/ read()',
    'hidden', 'Box.make', 'Box.make().read'],
  ['^hidden() + ^^^Box /* type */ .make /* call */ ().next().read()',
    'hidden', 'Box.make', 'Box.make().next', 'Box.make().next().read'],
  ['^hidden() + ^^^^Box /* type */ .make /* call */ ().next(). /* hop */ next().read()',
    'hidden', 'Box.make', 'Box.make().next', 'Box.make().next().next', 'Box.make().next().next().read'],
  ['^hidden() + ^^^Box /* type */ .make(/* arg */ ^seed()).next().read()',
    'hidden', 'Box.make', 'Box.make().next', 'Box.make(/*arg*/seed()).next().read', 'seed'],
  ['^hidden() + ^(flag ? seed /* keep */ : café)()', 'hidden', '(flag ? seed /* keep */ : café)'],
  ['^hidden() + ^. /* name */ make()', 'hidden', '.make'],
  ['^hidden() + ^^^-Crate /* keep */ .forge()!().mass()',
    'hidden', 'Crate.forge', '-Crate /* keep */ .forge()!', 'mass'],
  ['^hidden() + ^^^^-Box.make().next().next().read()', 'hidden', 'Box.make',
    'Box.make().next', 'Box.make().next().next', 'Box.make().next().next().read'],
  ['^hidden() - ^^Box().read()', 'hidden', 'Box', 'Box().read'],
  ['^hidden() + ^-seed() + ^-box.read()', 'hidden', 'seed', 'box.read'],
  ['^hidden() + -(^seed() + ^café())', 'hidden', 'seed', 'café'],
  ['(^hidden() + ^seed()) * (^café())', 'hidden', 'seed', 'café'],
  ['^hidden() + ^(seed)()', 'hidden', 'seed'],
  ['^hidden() + ^apply { ^seed() + ^café() }', 'hidden', 'apply', 'seed', 'café'],
  ['^hidden() + ^^supplier()()', 'hidden', 'supplier', 'supplier()'],
  ['^hidden() + ^(flag ? seed : café)()', 'hidden', '(flag ? seed : café)'],
  ['^(fn ?? seed)()', '(fn ?? seed)'],
  ['^hidden() + ^fn!()', 'hidden', 'fn!'],
  ['^^-Crate.vend!().mass()', '-Crate.vend!', 'mass'],
  ['^^^-Crate.forge()!().mass()', 'Crate.forge', '-Crate.forge()!', 'mass'],
  ['^hidden() + ^^-Crate.vend!().mass()', 'hidden', '-Crate.vend!', 'mass'],
  ['^hidden() + ^^^-Crate.forge()!().mass()', 'hidden', 'Crate.forge', '-Crate.forge()!', 'mass'],
  ['^hidden() == ^seed() && ^café() > 0', 'hidden', 'seed', 'café'],
  ['^hidden() + ^(fn ?? seed)()', 'hidden', '(fn ?? seed)'],
  ['^hidden() + ^{ ^seed() }()', 'hidden', '{ seed() }', 'seed'],
  ['^hidden() + 1 * 2', 'hidden'],
];

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift calls in binary expressions (%s)', (_, eol) => {
  it.each(cases)('%s', (marked, ...names) => {
    const expression = marked.replaceAll('^', '');
    const source = (declarations + '    _ = ' + expression + '\n}\n').replaceAll('\n', eol);
    const tree = getParser('swift')!.parse(source)!;
    try {
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
    } finally {
      tree.delete();
    }

    const expected = Array.from(marked.matchAll(/\^/g), (match, i) => {
      const before = (declarations + '    _ = ' + marked.slice(0, match.index)).replaceAll('^', '').split('\n');
      return [names[i], before.length, before.at(-1)!.length];
    });
    expect(expected).toHaveLength(names.length);
    const result = process.env.CODEGRAPH_KERNEL_EXPECT === '1' && process.env.CODEGRAPH_KERNEL !== '0'
      ? tryKernelExtract('Demo.swift', source, 'swift')
      : extractFromSource('Demo.swift', source, 'swift');
    expect(result).not.toBeNull();
    const caller = result!.nodes.find((n) => n.name === 'probe')!;
    const calls = result!.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' && r.fromNodeId === caller.id)
      .map((r) => [r.referenceName, r.line, r.column]);
    expect(calls.sort()).toEqual(expected.sort());
  });
});

it.each([
  ['', '.next()!'],
  ['2 + -', '.next()!'],
  ['2 + -', '.next()'],
  ['2 + -', ' /* link */ . /* member */ next /* call */ ()'],
])('bounds receiver walks after "%s" through "%s"', (prefix, link) => {
  const count = 64;
  const head = 'func volts(_ x: Source) -> Int { ';
  const source = head + prefix + 'x' + link.repeat(count - 1) + '.amps() }';
  const column = head.length + (prefix ? '2 + '.length : 0);
  const expected = ['x.next', ...Array(count - 2).fill('next'), 'amps']
    .map((name) => [name, 1, column]).sort();

  // Every reference starts at the same operand. Walking back from each call
  // independently would read the first call's callee once for every link.
  const original = SyntaxNode.prototype.namedChild;
  let reads = 0;
  const spy = vi.spyOn(SyntaxNode.prototype, 'namedChild').mockImplementation(function (this: SyntaxNode, index) {
    if (index === 0 && this.type === 'call_expression') reads++;
    return original.call(this, index);
  });
  const lookup = SyntaxNode.prototype.childForFieldName;
  let suffixes = 0;
  const fields = vi.spyOn(SyntaxNode.prototype, 'childForFieldName').mockImplementation(function (this: SyntaxNode, field) {
    if (field === 'suffix' && this.type === 'navigation_expression') suffixes++;
    return lookup.call(this, field);
  });
  const calls = (result: ReturnType<typeof extractFromSource>) => result.unresolvedReferences
    .filter((r) => r.referenceKind === 'calls')
    .map((r) => [r.referenceName, r.line, r.column]).sort();
  try {
    const result = new TreeSitterExtractor('Demo.swift', source, 'swift').extract();
    expect(result.errors).toEqual([]);
    expect(calls(result)).toEqual(expected);
    expect(reads).toBeGreaterThan(0);
    if (link.endsWith('!')) {
      expect(reads).toBeLessThanOrEqual(4 * count);
    } else {
      // A plain chain also reads the inner callee to spell its receiver.
      expect(reads).toBeLessThanOrEqual(5 * count);
    }
    // Each navigation supplies the member itself and can contribute comments
    // to the callee and its enclosing chain. Never scan all prior links again.
    expect(suffixes).toBeGreaterThan(0);
    expect(suffixes).toBeLessThanOrEqual(3 * count);
  } finally {
    fields.mockRestore();
    spy.mockRestore();
  }
  if (process.env.CODEGRAPH_KERNEL_EXPECT === '1' && process.env.CODEGRAPH_KERNEL !== '0') {
    const result = tryKernelExtract('Demo.swift', source, 'swift');
    expect(result).not.toBeNull();
    expect(calls(result!)).toEqual(expected);
  }
});

it('resolves mass after a negated call through a force-unwrapped closure', async () => {
  const source = crate + `func vendOnly() -> Int { -Crate.vend!().mass() }
func forgeOnly() -> Int { -Crate.forge()!().mass() }
func addVend() -> Int { hidden() + -Crate.vend!().mass() }
func addForge() -> Int { hidden() + -Crate.forge()!().mass() }
`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-swift-operand-'));
  try {
    fs.writeFileSync(path.join(root, 'Demo.swift'), source);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const reached = (name: string) => {
        const caller = cg.getNodesByName(name).find((n) => n.kind === 'function')!;
        return cg.getOutgoingEdgesFrom([caller.id], ['calls'])
          .map((e) => cg.getNode(e.target)!.qualifiedName)
          .sort();
      };
      expect.soft(reached('vendOnly')).toEqual(['Crate::mass']);
      expect.soft(reached('forgeOnly')).toEqual(['Crate::forge', 'Crate::mass']);
      expect.soft(reached('addVend')).toEqual(['Crate::mass', 'hidden']);
      expect.soft(reached('addForge')).toEqual(['Crate::forge', 'Crate::mass', 'hidden']);
    } finally {
      cg.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
