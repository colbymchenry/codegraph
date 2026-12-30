import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import type { ExtractionResult } from '../src/types';

const FILE = 'lib/block_parameter.rb';
const kernelBuilt = existsSync(process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
));

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

const cases = [
  {
    name: 'an inline block after a left shift',
    lines: [
      'def entry(box)',
      '  box << 1',
      '  tap do |deliver|; deliver; end',
      'end',
    ],
    calls: [
      ['entry', 3, 2, 'tap'],
    ],
  },
  {
    name: 'destructured and named block parameter forms',
    lines: [
      'def entry',
      '  tap do |(first, second), optional = fallback(), *remaining, key:, **labels, &callback|',
      '    first',
      '    second',
      '    optional',
      '    remaining',
      '    key',
      '    labels',
      '    callback',
      '    fallback',
      '  end',
      '  tap { |value| if ready?(); value; else; dispatch; end }',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 2, 38, 'fallback'],
      ['entry', 10, 4, 'fallback'],
      ['entry', 12, 2, 'tap'],
      ['entry', 12, 19, 'ready?'],
      ['entry', 12, 42, 'dispatch'],
    ],
  },
  ...[
    { kind: 'positional', parameters: 'ping, item = ' },
    { kind: 'keyword', parameters: 'ping:, item: ' },
  ].map(({ kind, parameters }) => ({
    name: `earlier ${kind} parameters in block defaults`,
    lines: [
      'def entry',
      `  tap do |${parameters}(if ready?()`,
      '    ping',
      '  else',
      '    fallback',
      '  end)|',
      '    ping',
      '    item',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 2, 14 + parameters.length, 'ready?'],
      ['entry', 5, 4, 'fallback'],
      ['entry', 10, 2, 'ping'],
    ],
  })),
  {
    name: 'destructured and earlier optional parameters in later defaults',
    lines: [
      'def entry',
      '  tap do |(ping, (token, *rest)), item = (begin',
      '    ping',
      '    token',
      '    rest',
      '    fallback',
      '  end), value = (begin',
      '    item',
      '    dispatch',
      '  end)|',
      '    value',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 6, 4, 'fallback'],
      ['entry', 9, 4, 'dispatch'],
      ['entry', 13, 2, 'ping'],
    ],
  },
  {
    name: 'a call before the later parameter of the same name is bound',
    lines: [
      'def entry',
      '  tap do |item = (begin',
      '    ping',
      '  end), ping = 7|',
      '    ping',
      '    item',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 3, 4, 'ping'],
      ['entry', 8, 2, 'ping'],
    ],
  },
  {
    name: 'enclosing block parameters captured in a nested block default',
    lines: [
      'def entry',
      '  tap do |ping|',
      '    tap do |item = (begin',
      '      ping',
      '      fallback',
      '    end)|',
      '      ping',
      '      item',
      '    end',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 3, 4, 'tap'],
      ['entry', 5, 6, 'fallback'],
      ['entry', 12, 2, 'ping'],
    ],
  },
  ...['if true', 'begin'].map((expression) => ({
    name: `calls in a nested singleton method default using ${expression}`,
    lines: [
      'def entry',
      '  tap do |ping|',
      `    def self.run(item = (${expression}`,
      '      ping',
      '    end))',
      '      ping',
      '    end',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry::run', 4, 6, 'ping'],
      ['entry::run', 6, 6, 'ping'],
      ['entry', 10, 2, 'ping'],
    ],
  })),
  {
    name: 'calls in a nested endless singleton method body',
    lines: [
      'def entry',
      '  tap do |ping|',
      '    def self.run = (if true',
      '      ping',
      '    else',
      '      fallback',
      '    end)',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry::run', 4, 6, 'ping'],
      ['entry::run', 6, 6, 'fallback'],
      ['entry', 10, 2, 'ping'],
    ],
  },
  ...[
    { kind: 'singleton method', receiver: 'def (if true', ending: 'end).run' },
    { kind: 'singleton class', receiver: 'class << (if true', ending: 'end)' },
  ].map(({ kind, receiver, ending }) => ({
    name: `enclosing block bindings in a ${kind} receiver`,
    lines: [
      'def entry',
      '  tap do |ping|',
      `    ${receiver}`,
      '      ping',
      '    else',
      '      fallback',
      `    ${ending}`,
      '      ping',
      '    end',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 6, 6, 'fallback'],
      [kind === 'singleton method' ? 'entry::run' : 'entry', 8, 6, 'ping'],
      ['entry', 12, 2, 'ping'],
    ],
  })),
  {
    name: 'a heredoc passed as an argument before its call binds a block parameter',
    lines: [
      'def entry',
      '  tap(<<~DOC) do |ping|',
      '#{begin',
      '    ping',
      '    fallback',
      '  end}',
      '  DOC',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 4, 4, 'ping'],
      ['entry', 5, 4, 'fallback'],
      ['entry', 10, 2, 'ping'],
    ],
  },
  {
    name: 'heredocs before and after a parameter binding on the same line',
    lines: [
      'def entry',
      '  tap do |item = <<~DOC, ping = 1, last = <<~DOC|',
      '#{begin',
      '    ping',
      '    first_fallback',
      '  end}',
      '  DOC',
      '#{begin',
      '    ping',
      '    second_fallback',
      '  end}',
      '  DOC',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 4, 4, 'ping'],
      ['entry', 5, 4, 'first_fallback'],
      ['entry', 10, 4, 'second_fallback'],
      ['entry', 15, 2, 'ping'],
    ],
  },
  {
    name: 'a nested heredoc before a pending sibling of the outer heredoc',
    lines: [
      'def entry',
      '  tap do |ping, item = <<~OUTER, last = <<~SIBLING|',
      '#{begin',
      '  tap { |nested| doc = <<~INNER }',
      '#{begin',
      '    ping',
      '    nested',
      '    inner_call',
      '  end}',
      'INNER',
      '  nested',
      '  outer_call',
      'end}',
      'OUTER',
      '#{begin',
      '  ping',
      '  nested',
      '  sibling_call',
      'end}',
      'SIBLING',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 4, 2, 'tap'],
      ['entry', 8, 4, 'inner_call'],
      ['entry', 11, 2, 'nested'],
      ['entry', 12, 2, 'outer_call'],
      ['entry', 17, 2, 'nested'],
      ['entry', 18, 2, 'sibling_call'],
      ['entry', 23, 2, 'ping'],
    ],
  },
  {
    name: 'a heredoc opened inside a block that closes before the interpolation',
    lines: [
      'def entry',
      '  tap { |ping| item = <<~DOC }',
      '#{begin',
      '    ping',
      '    fallback',
      '  end}',
      '  DOC',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 5, 4, 'fallback'],
      ['entry', 8, 2, 'ping'],
    ],
  },
  {
    name: 'a heredoc in a singleton method default inside a parameterized block',
    lines: [
      'def entry',
      '  tap do |ping|',
      '    def self.run(item = <<~DOC)',
      '#{begin',
      '      ping',
      '      fallback',
      '    end}',
      '    DOC',
      '      ping',
      '    end',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry::run', 5, 6, 'ping'],
      ['entry::run', 6, 6, 'fallback'],
      ['entry::run', 9, 6, 'ping'],
      ['entry', 13, 2, 'ping'],
    ],
  },
  {
    name: 'block bindings in paired singleton receiver and default heredocs',
    lines: [
      'def entry',
      '  tap do |ping|',
      '    def (target(<<~RECEIVER)).run(item = <<~DEFAULT)',
      '#{begin',
      '      ping',
      '      receiver_call',
      '    end}',
      '    RECEIVER',
      '#{begin',
      '      ping',
      '      default_call',
      '    end}',
      '    DEFAULT',
      '      ping',
      '    end',
      '    ping',
      '    ping()',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      ['entry', 3, 9, 'target'],
      ['entry', 6, 6, 'receiver_call'],
      ['entry::run', 10, 6, 'ping'],
      ['entry::run', 11, 6, 'default_call'],
      ['entry::run', 14, 6, 'ping'],
      ['entry', 17, 4, 'ping'],
      ['entry', 19, 2, 'ping'],
    ],
  },
  ...[
    { kind: 'singleton_method', header: 'def self.run' },
    { kind: 'singleton_class', header: 'class << self' },
  ].map(({ kind, header }) => ({
    name: `many leading comments in a ${kind}`,
    lines: [
      'def entry',
      '  tap do |ping|',
      `    ${header}`,
      ...Array<string>(64).fill('      # leading comment'),
      '      ping',
      '    end',
      '    ping',
      '  end',
      '  ping',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'tap'],
      [kind === 'singleton_method' ? 'entry::run' : 'entry', 68, 6, 'ping'],
      ['entry', 72, 2, 'ping'],
    ],
    bodyOwner: kind,
  })),
  {
    name: 'nested scopes, shadowing, conditionals and real calls',
    lines: [
      'def entry(obj)',
      '  deliver',
      '  tap do |deliver, payload|',
      '    if ready?()',
      '      deliver',
      '    else',
      '      payload',
      '    end',
      '    tap do |deliver, extra|',
      '      deliver',
      '      payload',
      '      extra',
      '      dispatch',
      '    end',
      '    deliver',
      '    extra',
      '    deliver()',
      '    obj.deliver',
      '    tap { |prepare| prepare }',
      '    tap { ordinary }',
      '    def nested',
      '      deliver',
      '    end',
      '    deliver',
      '  end',
      '  deliver',
      'end',
      'def sibling',
      '  payload',
      'end',
    ],
    calls: [
      ['entry', 2, 2, 'deliver'],
      ['entry', 3, 2, 'tap'],
      ['entry', 4, 7, 'ready?'],
      ['entry', 9, 4, 'tap'],
      ['entry', 13, 6, 'dispatch'],
      ['entry', 16, 4, 'extra'],
      ['entry', 17, 4, 'deliver'],
      ['entry', 18, 4, 'obj.deliver'],
      ['entry', 19, 4, 'tap'],
      ['entry', 20, 4, 'tap'],
      ['entry::nested', 22, 6, 'deliver'],
      ['entry', 26, 2, 'deliver'],
      ['sibling', 29, 2, 'payload'],
    ],
  },
];

describe.each([
  { engine: 'WASM', extract: (source: string) => new TreeSitterExtractor(FILE, source, 'ruby').extract() },
  {
    engine: 'native',
    skip: !kernelBuilt,
    extract: (source: string) => {
      vi.stubEnv('CODEGRAPH_KERNEL', undefined);
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
      resetKernelForTests();
      const result = tryKernelExtract(FILE, source, 'ruby');
      if (!result) throw new Error('Native Ruby extraction did not produce a result');
      return result;
    },
  },
])('Ruby block parameters ($engine)', ({ engine, skip, extract }) => {
  describe.each([
    { ending: 'LF', eol: '\n' },
    { ending: 'CRLF', eol: '\r\n' },
  ])('$ending', ({ eol }) => {
    it.skipIf(skip).each(cases)('$name', (test) => {
      const { lines, calls } = test;
      const ownerKind = 'bodyOwner' in test ? test.bodyOwner : undefined;
      const childForFieldName = SyntaxNode.prototype.childForFieldName;
      let bodyLookups = 0;
      const spy = ownerKind && engine === 'WASM'
        ? vi.spyOn(SyntaxNode.prototype, 'childForFieldName').mockImplementation(function (this: SyntaxNode, field) {
          if (field === 'body' && this.type === ownerKind) bodyLookups++;
          return childForFieldName.call(this, field);
        })
        : undefined;
      let result: ExtractionResult;
      try {
        result = extract([...lines, ''].join(eol));
      } finally {
        spy?.mockRestore();
      }
      const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      expect(result.errors).toEqual([]);
      expect(result.unresolvedReferences
        .filter((ref) => ref.referenceKind === 'calls')
        .map((ref) => [owners.get(ref.fromNodeId), ref.line, ref.column, ref.referenceName]))
        .toEqual(calls);
      if (spy) expect(bodyLookups).toBeLessThanOrEqual(1);
    });
  });
});
