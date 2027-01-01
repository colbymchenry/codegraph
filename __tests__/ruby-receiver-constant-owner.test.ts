import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { decodeExtractBuffers } from '../src/extraction/kernel/decode';
import { getKernel } from '../src/extraction/kernel/loader';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const file = 'receiver.rb';
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

// An ordinary method reads its whole declaration, including nested methods.
// Only scopes enclosing the receiver's opener inherit its interpolated value.
const cases = [
  {
    name: 'a method nested under two singleton definitions',
    lines: [
      'def root; def (enter(<<A)).mid; def self.job; def branch; paint(GOLD)',
      '🐥#{ping(RED)}', 'A', 'tailx(BLUE); end; end; end; end',
    ],
    calls: [
      ['root', 'enter', 2, 15], ['root::mid::job::branch', 'paint', 2, 58],
      ['root', 'ping', 3, 4], ['root::mid::job::branch', 'tailx', 5, 0],
    ],
    reads: [
      'root → BLUE', 'root → GOLD', 'root → RED',
      'root::mid::job → BLUE', 'root::mid::job → GOLD',
      'root::mid::job::branch → BLUE', 'root::mid::job::branch → GOLD',
    ],
  },
  {
    name: 'a continued parameter list',
    ending: '\r\n',
    lines: [
      'def root; def (enter(<<A)).mid; def branch(',
      '🐥#{ping(RED)}', 'A', 'k: nil); tailx(BLUE); end; end; end',
    ],
    calls: [['root', 'enter', 2, 15], ['root', 'ping', 3, 4], ['root::mid::branch', 'tailx', 5, 9]],
    reads: ['root → BLUE', 'root → RED', 'root::mid → BLUE', 'root::mid::branch → BLUE'],
  },
  {
    name: 'another heredoc with the same marker in the nested body',
    lines: [
      'def root; def (enter(<<A)).mid; def branch; paint(<<A)',
      '#{ping(RED)}', 'A', '#{live(BLUE)}', 'A', 'tailx(GOLD); end; end; end',
    ],
    calls: [
      ['root', 'enter', 2, 15], ['root::mid::branch', 'paint', 2, 44], ['root', 'ping', 3, 2],
      ['root::mid::branch', 'live', 5, 2], ['root::mid::branch', 'tailx', 7, 0],
    ],
    reads: [
      'root → BLUE', 'root → GOLD', 'root → RED', 'root::mid → BLUE', 'root::mid → GOLD',
      'root::mid::branch → BLUE', 'root::mid::branch → GOLD',
    ],
  },
  {
    name: 'a separate read of the same constant in the nested body',
    lines: [
      'def root; def (enter(<<A)).mid; def branch; paint(RED)',
      '#{ping(RED)}', 'A', 'tailx(GOLD); end; end; end',
    ],
    calls: [
      ['root', 'enter', 2, 15], ['root::mid::branch', 'paint', 2, 44],
      ['root', 'ping', 3, 2], ['root::mid::branch', 'tailx', 5, 0],
    ],
    reads: [
      'root → GOLD', 'root → RED', 'root::mid → GOLD', 'root::mid → RED',
      'root::mid::branch → GOLD', 'root::mid::branch → RED',
    ],
  },
  {
    name: 'a sibling after the receiver definition closes',
    lines: [
      'def root; def (enter(<<A)).mid; end; def branch; paint(BLUE)',
      '#{ping(RED)}', 'A', 'tailx(GOLD); end; end',
    ],
    calls: [
      ['root', 'enter', 2, 15], ['root::branch', 'paint', 2, 49],
      ['root', 'ping', 3, 2], ['root::branch', 'tailx', 5, 0],
    ],
    reads: ['root → BLUE', 'root → GOLD', 'root → RED', 'root::branch → BLUE', 'root::branch → GOLD'],
  },
];

describe.each(['wasm', 'kernel'] as const)('Ruby receiver heredocs (%s)', (backend) => {
  it.skipIf(backend === 'kernel' && !kernel).each(cases)('preserves constant owners with $name', ({
    lines, ending = '\n', calls, reads,
  }) => {
    const code = ['RED = 1; BLUE = 2; GOLD = 3', ...lines, ''].join(ending);
    const result = backend === 'kernel'
      ? decodeExtractBuffers(kernel!.extractFile(file, code, 'ruby'), file, 'ruby')
      : new TreeSitterExtractor(file, code, 'ruby').extract();
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));

    expect(result.errors).toEqual([]);
    expect.soft(result.unresolvedReferences
      .filter(({ referenceKind }) => referenceKind === 'calls')
      .sort((a, b) => a.line - b.line || a.column - b.column)
      .map(({ fromNodeId, referenceName, line, column }) => [names.get(fromNodeId), referenceName, line, column]))
      .toEqual(calls);
    expect(result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort()).toEqual(reads);
  });
});
