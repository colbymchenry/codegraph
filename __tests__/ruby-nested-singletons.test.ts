import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { decodeExtractBuffers } from '../src/extraction/kernel/decode';
import { getKernel } from '../src/extraction/kernel/loader';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import type { ExtractionResult } from '../src/types';

const file = 'nested.rb';
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

function definitions(result: ExtractionResult) {
  return result.nodes
    .filter(({ kind }) => kind === 'function' || kind === 'method')
    .map(({ qualifiedName, kind, isStatic, startLine }) =>
      [qualifiedName, kind, isStatic === true, startLine]);
}

function calls(result: ExtractionResult) {
  const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
  return result.unresolvedReferences
    .filter(({ referenceKind }) => referenceKind === 'calls')
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(({ fromNodeId, referenceName, line }) => [names.get(fromNodeId), referenceName, line]);
}

function positionedCalls(result: ExtractionResult) {
  const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
  return result.unresolvedReferences
    .filter(({ referenceKind }) => referenceKind === 'calls')
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(({ fromNodeId, referenceName, line, column }) => [
      names.get(fromNodeId), referenceName, line, column,
    ]);
}

function valueReads(result: ExtractionResult) {
  const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
  return result.edges.filter(({ metadata }) => metadata?.valueRef === true)
    .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();
}

describe.each(['wasm', 'kernel'] as const)('nested Ruby singleton definitions (%s)', (backend) => {
  function extract(source: string): ExtractionResult {
    return backend === 'kernel'
      ? decodeExtractBuffers(kernel!.extractFile(file, source, 'ruby'), file, 'ruby')
      : new TreeSitterExtractor(file, source, 'ruby').extract();
  }

  it.skipIf(backend === 'kernel' && !kernel).each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('keeps the definition and its call together with %s endings', (_label, ending) => {
    const result = extract([
      'def entry(box)',
      '',
      'box << 1',
      'def self.nested; deliver(); end',
      'K',
      'end',
      '',
    ].join(ending));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['entry', 'function', false, 1],
      ['entry::nested', 'function', true, 4],
    ]);
    const entry = result.nodes.find(({ qualifiedName }) => qualifiedName === 'entry');
    const nested = result.nodes.find(({ qualifiedName }) => qualifiedName === 'entry::nested');
    expect.soft(result.edges).toContainEqual(expect.objectContaining({
      source: entry?.id,
      target: nested?.id,
      kind: 'contains',
    }));
    expect(calls(result)).toEqual([['entry::nested', 'deliver', 4]]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps receiver evaluation and adjacent calls in the enclosing scope', () => {
    const result = extract(`class Widget
  def run
    before()
    def ordinary; load(); end
    def (choose_receiver()).callback; invoke(); end
    after()
  end
  def self.build; construct(); end
end
module Tools
  def self.make; prepare(); end
end
def self.outside; finish(); end
`);

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['Widget::run', 'method', false, 2],
      ['Widget::run::ordinary', 'function', false, 4],
      ['Widget::run::callback', 'function', true, 5],
      ['Widget::build', 'method', true, 8],
      ['Tools::make', 'method', true, 11],
      ['outside', 'function', true, 13],
    ]);
    expect(calls(result)).toEqual([
      ['Widget::run', 'before', 3],
      ['Widget::run::ordinary', 'load', 4],
      ['Widget::run', 'choose_receiver', 5],
      ['Widget::run::callback', 'invoke', 5],
      ['Widget::run', 'after', 6],
      ['Widget::build', 'construct', 8],
      ['Tools::make', 'prepare', 11],
      ['outside', 'finish', 13],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    ['positional', 'def self.nested(value = <<TEXT)', 'entry::nested', true],
    ['bodyless', 'def self.nested(value = <<TEXT)', 'entry::nested', false],
    ['keyword', 'def self.nested(value: <<TEXT)', 'entry::nested', true],
    ['receiver', 'def (target(<<TEXT)).nested', 'entry', true],
    ['unparenthesized', 'def self.nested value = <<TEXT', 'entry::nested', true],
  ])('keeps a detached %s heredoc with its opener', (shape, header, owner, hasBody) => {
    const source = [
      'def entry', 'before()', header + ' # header',
      '#{first()} then #{second()}', 'TEXT', ...(hasBody ? ['payload()'] : []),
      'end', 'after()', 'end', '',
    ].join('\n');
    const result = extract(source);

    expect(result.errors).toEqual([]);
    expect(positionedCalls(result)).toEqual([
      ['entry', 'before', 2, 0],
      ...(shape === 'receiver' ? [['entry', 'target', 3, 5]] : []),
      [owner, 'first', 4, 2],
      [owner, 'second', 4, 18],
      ...(hasBody ? [['entry::nested', 'payload', 6, 0]] : []),
      ['entry', 'after', hasBody ? 8 : 7, 0],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('pairs adjacent receiver and default heredocs by opener order', () => {
    const result = extract(`def entry
before()
def (target(<<TAG)).nested(value = <<TAG)
#{first()}
TAG
#{second()}
TAG
payload()
end
after()
end
`);

    expect(result.errors).toEqual([]);
    expect(positionedCalls(result)).toEqual([
      ['entry', 'before', 2, 0],
      ['entry', 'target', 3, 5],
      ['entry', 'first', 4, 2],
      ['entry::nested', 'second', 6, 2],
      ['entry::nested', 'payload', 8, 0],
      ['entry', 'after', 10, 0],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('pairs interpolation heredocs inside the active body', () => {
    const result = extract(`def entry
def (target(<<TAG)).nested(value = <<TAG)
#{first(<<INNER)}
#{inner()}
INNER
TAG
#{second()}
TAG
payload()
end
after()
end
`);

    expect(result.errors).toEqual([]);
    expect(positionedCalls(result)).toEqual([
      ['entry', 'target', 2, 5],
      ['entry', 'first', 3, 2],
      ['entry', 'inner', 4, 2],
      ['entry::nested', 'second', 7, 2],
      ['entry::nested', 'payload', 9, 0],
      ['entry', 'after', 11, 0],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      location: 'the program root',
      header: 'emit(<<A); end',
      openingCall: ['entry', 'emit', 3, 0],
      nextBody: [],
      nextDefinitions: [],
      nextCalls: [],
    },
    {
      location: 'the following method',
      header: 'emit(<<A); end; def other',
      openingCall: ['entry', 'emit', 3, 0],
      nextBody: ['work(); end'],
      nextDefinitions: [['other', 'function', false, 3]],
      nextCalls: [['other', 'work', 8, 0]],
    },
    {
      location: 'the program root after a receiver opener',
      header: 'def (target(<<A)).early; end; end',
      openingCall: ['entry', 'target', 3, 5],
      nextBody: [],
      nextDefinitions: [['entry::early', 'function', true, 3]],
      nextCalls: [],
    },
  ])('keeps an interpolation’s nested default in scope when its outer heredoc lands at $location', ({
    header, openingCall, nextBody, nextDefinitions, nextCalls,
  }) => {
    const result = extract([
      'VAL = 1', 'def entry', header,
      '#{def self.mid(x = <<Z); end}', '#{markZ(VAL)}', 'Z', 'A', ...nextBody, '',
    ].join('\n'));
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const ownerEdges = result.edges
      .filter(({ kind, target }) => kind === 'contains' && names.get(target) === 'entry::mid')
      .map(({ source, target }) => [names.get(source), names.get(target)]);
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['entry', 'function', false, 2], ['entry::mid', 'function', true, 4], ...nextDefinitions,
    ]);
    expect.soft(ownerEdges).toEqual([['entry', 'entry::mid']]);
    expect.soft(positionedCalls(result)).toEqual([
      openingCall, ['entry::mid', 'markZ', 5, 2], ...nextCalls,
    ]);
    expect(valueRefs).toEqual(['entry → VAL', 'entry::mid → VAL']);
  });

  it.skipIf(backend === 'kernel' && !kernel)('visits heredocs already inside a field or the enclosing body once', () => {
    const result = extract(`def entry
def self.continued(value = <<TEXT,
#{inside()}
TEXT
keyword: finish())
payload()
end
def self.inline_bodyless(value = <<TEXT); end
#{outside()}
TEXT
after()
end
`);

    expect(result.errors).toEqual([]);
    expect(definitions(result).map(([name]) => name)).toEqual([
      'entry', 'entry::continued', 'entry::inline_bodyless',
    ]);
    expect(positionedCalls(result)).toEqual([
      ['entry::continued', 'inside', 3, 2],
      ['entry::continued', 'finish', 5, 9],
      ['entry::continued', 'payload', 6, 0],
      // Ruby evaluates the default only when inline_bodyless is called.
      ['entry::inline_bodyless', 'outside', 9, 2],
      ['entry', 'after', 11, 0],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      field: 'continued parameters',
      header: 'def (target(<<A)).draw(',
      rest: ['  k: initial())', 'payload()'],
      calls: [['entry::draw', 'initial', 6, 5], ['entry::draw', 'payload', 7, 0]],
      after: 9,
    },
    {
      field: 'continued parameters with a default heredoc',
      header: 'def (target(<<A)).draw(x = <<B,',
      rest: ['#{inner()}', 'B', '  k: initial())', 'payload()'],
      calls: [
        ['entry::draw', 'inner', 6, 2], ['entry::draw', 'initial', 8, 5],
        ['entry::draw', 'payload', 9, 0],
      ],
      after: 11,
    },
    {
      field: 'inline body',
      header: 'def (target(<<A)).draw; payload()',
      rest: ['second()'],
      calls: [['entry::draw', 'payload', 3, 24], ['entry::draw', 'second', 6, 0]],
      after: 8,
    },
    {
      field: 'inline body with a default heredoc',
      header: 'def (target(<<A)).draw(x = <<B); payload()',
      rest: ['#{inner()}', 'B', 'second()'],
      calls: [
        ['entry::draw', 'payload', 3, 33], ['entry::draw', 'inner', 6, 2],
        ['entry::draw', 'second', 8, 0],
      ],
      after: 10,
    },
    {
      field: 'an inline call argument',
      header: 'def (target(<<A)).draw; payload(',
      rest: ['  seed())'],
      calls: [['entry::draw', 'payload', 3, 24], ['entry::draw', 'seed', 6, 2]],
      after: 8,
    },
  ])('visits a receiver heredoc inside $field in the enclosing scope', ({ header, rest, calls, after }) => {
    const result = extract([
      'def entry', 'before()', header, '#{outer()}', 'A', ...rest, 'end', 'after()', 'end', '',
    ].join('\n'));
    const expected = [
      ['entry', 'before', 2, 0], ['entry', 'target', 3, 5], ['entry', 'outer', 4, 2],
      ...calls, ['entry', 'after', after, 0],
    ].sort((a, b) => Number(a[2]) - Number(b[2]) || Number(a[3]) - Number(b[3]));

    expect(result.errors).toEqual([]);
    expect(positionedCalls(result)).toEqual(expected);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      location: 'an inline body in a begin expression',
      receiverCalls: [['entry', 'console', 6, 12]],
      header: 'def (begin; console(<<A); def self.n; action(ACTUAL_VALUE)',
      nestedHeaderCalls: [['entry::n', 'action', 6, 38]],
      nestedLines: ['continue()'],
      nestedCalls: [['entry::n', 'continue', 9, 0]],
      receiverEnd: 'end; choose(); end).m',
    },
    {
      location: 'an inline body in a block',
      receiverCalls: [['entry', 'pick', 6, 5], ['entry', 'console', 6, 12]],
      header: 'def (pick { console(<<A); def self.n; action(ACTUAL_VALUE)',
      nestedHeaderCalls: [['entry::n', 'action', 6, 38]],
      nestedLines: ['continue()'],
      nestedCalls: [['entry::n', 'continue', 9, 0]],
      receiverEnd: 'end; choose() }).m',
    },
    {
      location: 'continued parameters in a block',
      receiverCalls: [['entry', 'pick', 6, 5], ['entry', 'console', 6, 12]],
      header: 'def (pick { console(<<A); def self.n(',
      nestedHeaderCalls: [],
      nestedLines: ['k: seed(ACTUAL_VALUE))', 'run()'],
      nestedCalls: [['entry::n', 'seed', 9, 3], ['entry::n', 'run', 10, 0]],
      receiverEnd: 'end; choose() }).m',
    },
    {
      location: 'a direct child of the inner definition',
      receiverCalls: [['entry', 'pick', 6, 5], ['entry', 'console', 6, 12]],
      header: 'def (pick { console(<<A); def self.n',
      nestedHeaderCalls: [],
      nestedLines: ['run(ACTUAL_VALUE)'],
      nestedCalls: [['entry::n', 'run', 9, 0]],
      receiverEnd: 'end; choose() }).m',
    },
  ])('keeps a receiver heredoc in its opener’s scope when its body lands in $location', ({
    receiverCalls, header, nestedHeaderCalls, nestedLines, nestedCalls, receiverEnd,
  }) => {
    const result = extract([
      'INPUT_VALUE = 1', 'ACTUAL_VALUE = 2', 'OUTPUT_VALUE = 3', 'def entry', 'pre()',
      header, '#{probe(INPUT_VALUE)}', 'A', ...nestedLines, receiverEnd,
      'work(OUTPUT_VALUE)', 'end', 'post()', 'end', '',
    ].join('\n'));
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['entry', 'function', false, 4],
      ['entry::n', 'function', true, 6],
      ['entry::m', 'function', true, 6],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ['entry', 'pre', 5, 0],
      ...receiverCalls,
      ...nestedHeaderCalls,
      ['entry', 'probe', 7, 2],
      ...nestedCalls,
      ['entry', 'choose', 9 + nestedLines.length, 5],
      ['entry::m', 'work', 10 + nestedLines.length, 0],
      ['entry', 'post', 12 + nestedLines.length, 0],
    ]);
    expect(valueRefs).toEqual([
      'entry → ACTUAL_VALUE', 'entry → INPUT_VALUE', 'entry → OUTPUT_VALUE',
      'entry::m → OUTPUT_VALUE', 'entry::n → ACTUAL_VALUE',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      location: 'the following singleton body',
      lines: [
        'def (choose(<<A)).early; end; def self.later; work(BODY_VALUE)',
        '#{probe(RECEIVER_VALUE)}', 'A', 'advance()', 'end',
      ],
      expectedCalls: [
        ['home', 'choose', 4], ['home::later', 'work', 4],
        ['home', 'probe', 5], ['home::later', 'advance', 7],
      ],
      nestedReaders: ['home::later → BODY_VALUE'],
    },
    {
      location: 'the following singleton parameters',
      lines: [
        'def (choose(<<A)).early; end; def self.later(',
        '#{probe(RECEIVER_VALUE)}', 'A', 'k: prepare(BODY_VALUE))', 'advance()', 'end',
      ],
      expectedCalls: [
        ['home', 'choose', 4], ['home', 'probe', 5],
        ['home::later', 'prepare', 7], ['home::later', 'advance', 8],
      ],
      nestedReaders: ['home::later → BODY_VALUE'],
    },
    {
      location: 'the following ordinary method body',
      lines: [
        'def (choose(<<A)).early; end; def later; work(BODY_VALUE)',
        '#{probe(RECEIVER_VALUE)}', 'A', 'advance()', 'end',
      ],
      expectedCalls: [
        ['home', 'choose', 4], ['home::later', 'work', 4],
        ['home', 'probe', 5], ['home::later', 'advance', 7],
      ],
      nestedReaders: ['home::later → BODY_VALUE'],
    },
    {
      location: 'the body of a definition with a nested receiver block',
      lines: [
        'def (pick { def (choose(<<A)).early; end; self }).later; work(BODY_VALUE)',
        '#{probe(RECEIVER_VALUE)}', 'A', 'advance()', 'end',
      ],
      expectedCalls: [
        ['home', 'pick', 4], ['home', 'choose', 4], ['home::later', 'work', 4],
        ['home', 'probe', 5], ['home::later', 'advance', 7],
      ],
      nestedReaders: ['home::later → BODY_VALUE'],
    },
    {
      location: 'a following singleton in an enclosing singleton body',
      lines: [
        'def self.outer; def (choose(<<A)).early; end; def self.later; work(BODY_VALUE)',
        '#{probe(RECEIVER_VALUE)}', 'A', 'advance()', 'end', 'end',
      ],
      expectedCalls: [
        ['home::outer', 'choose', 4], ['home::outer::later', 'work', 4],
        ['home::outer', 'probe', 5], ['home::outer::later', 'advance', 7],
      ],
      nestedReaders: ['home::outer → RECEIVER_VALUE', 'home::outer::later → BODY_VALUE'],
    },
    {
      location: 'the enclosing body after a completed definition',
      lines: [
        'def (choose(<<A)).early; end', '#{probe(RECEIVER_VALUE)}', 'A',
        'def self.later; work(BODY_VALUE)', 'advance()', 'end',
      ],
      expectedCalls: [
        ['home', 'choose', 4], ['home', 'probe', 5],
        ['home::later', 'work', 7], ['home::later', 'advance', 8],
      ],
      nestedReaders: ['home::later → BODY_VALUE'],
    },
  ])('keeps a receiver heredoc with its opener when its body lands in $location', ({
    lines, expectedCalls, nestedReaders,
  }) => {
    const result = extract([
      'RECEIVER_VALUE = 1', 'BODY_VALUE = 2', 'def home', ...lines, 'end', '',
    ].join('\n'));
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();

    expect(result.errors).toEqual([]);
    expect.soft(calls(result)).toEqual(expectedCalls);
    expect(valueRefs).toEqual(['home → BODY_VALUE', 'home → RECEIVER_VALUE', ...nestedReaders]);
  });

  describe.each([
    ['ordinary method', 'def home', 'home', false],
    ['top-level singleton', 'def self.home', 'home', true],
    ['nested ordinary method', 'def home; def ordinary', 'home::ordinary', false],
    ['nested singleton', 'def home; def self.outer', 'home::outer', true],
  ])('a delayed default heredoc in a %s', (_label, header, owner, isStatic) => {
    it.skipIf(backend === 'kernel' && !kernel).each([
      { landing: 'the child body', opening: '; run(RUNVAL)', trailing: 'finish(); end' },
      { landing: 'the child parameters', opening: '(', trailing: 'k: seed()); finish(); end' },
      { landing: 'a direct child of the definition', opening: '', trailing: 'finish(); end' },
    ])('keeps the interpolation with its opener when it lands in $landing', ({ opening, trailing }) => {
      const nested = owner !== 'home';
      const child = owner + '::last';
      const declaration = header + '(k: <<A); def self.last' + opening;
      const result = extract([
        'PARAMVAL = 13', 'RUNVAL = 14', declaration, '#{prepare(PARAMVAL)}', 'A',
        trailing + '; end' + (nested ? '; end' : ''), '',
      ].join('\n'));
      const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
      const valueReaders = result.edges
        .filter(({ metadata, target }) => metadata?.valueRef === true && names.get(target) === 'PARAMVAL')
        .map(({ source }) => names.get(source)).sort();

      expect(result.errors).toEqual([]);
      expect.soft(definitions(result)).toEqual([
        ['home', 'function', !nested && isStatic, 3],
        ...(nested ? [[owner, 'function', isStatic, 3]] : []),
        [child, 'function', true, 3],
      ]);
      expect.soft(positionedCalls(result)).toEqual([
        ...(opening.startsWith(';') ? [[child, 'run', 3, declaration.indexOf('run(')]] : []),
        [owner, 'prepare', 4, 2],
        ...(opening === '(' ? [[child, 'seed', 6, 3]] : []),
        [child, 'finish', 6, trailing.indexOf('finish(')],
      ]);
      expect(valueReaders).toEqual(nested ? ['home', owner] : [owner]);
    });
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    '#{prepare(PVAL)}',
    '#{def self.inner; inside(PVAL); end}',
  ])('leaves %s inside an entirely skipped default', (interpolation) => {
    const result = extract([
      'PVAL = 1', 'SVAL = 2', 'XVAL = 3',
      'def base(k: begin; emit(<<A); def self.leaf; runx(XVAL)',
      interpolation, 'A', 'finish(); end; ready(); end); outside(SVAL); end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([['base', 'function', false, 4]]);
    expect.soft(positionedCalls(result)).toEqual([['base', 'outside', 7, 30]]);
    // Ordinary scopes still scan their whole declaration for constant reads.
    expect(valueReads(result)).toEqual(['base → PVAL', 'base → SVAL', 'base → XVAL']);
  });

  describe.each([
    { header: 'def base', owner: 'base' },
    { header: 'def self.base', owner: 'base' },
    { header: 'def base; def middle', owner: 'base::middle' },
    { header: 'def base; def self.outer; def middle', owner: 'base::outer::middle' },
  ])('a default on $header landing inside an ordinary method under a singleton', ({ header, owner }) => {
    const leaf = owner + '::leaf';
    const branch = leaf + '::branch';
    const apex = owner + '::apex';
    it.skipIf(backend === 'kernel' && !kernel).each([
      {
        opening: '(k: <<A)',
        lines: ['#{prepare(PVAL)}', 'A'],
        calls: [[owner, 'prepare', 7, 2]],
        values: ['PVAL'],
      },
      {
        opening: '(a = <<A, k: <<~B); emit(<<-C)',
        lines: ['xx😊#{first(PVAL)}', 'A', '  #{second(YVAL)}', '  B', '   #{third(ZVAL)}', '  C'],
        calls: [
          [owner, 'emit', 6, header.length + 20], [owner, 'first', 7, 6],
          [owner, 'second', 9, 4], [owner, 'third', 11, 5],
        ],
        values: ['PVAL', 'YVAL', 'ZVAL'],
      },
      {
        opening: '(a = <<A)',
        lines: [
          '#{def (ry(<<B)).apex(m: <<C); runy(YVAL); end}',
          '  #{inside(BVAL)}', 'B', '  #{again(DVAL)}', 'C', 'A',
        ],
        calls: [[owner, 'ry', 7, 7], [apex, 'runy', 7, 30], [owner, 'inside', 8, 4], [apex, 'again', 10, 4]],
        values: ['BVAL', 'DVAL', 'YVAL'],
        nested: true,
      },
    ])('keeps calls and reads with the openers in $opening', ({ opening, lines, calls, values, nested }) => {
      const declaration = header + opening + '; def self.leaf; def branch; runx(XVAL)';
      const result = extract([
        'PVAL = 1', 'XVAL = 2', 'YVAL = 3', 'ZVAL = 4', 'BVAL = 5; DVAL = 6',
        declaration, ...lines, 'finish()' + '; end'.repeat(owner.split('::').length + 2), '',
      ].join('\r\n'));
      const expectedCalls = [...calls, [branch, 'runx', 6, declaration.indexOf('runx(')]]
        .sort((a, b) => Number(a[2]) - Number(b[2]) || Number(a[3]) - Number(b[3]));
      const readers = owner === 'base' ? [owner] : ['base', owner];
      const expectedReads = readers.flatMap(name => [...values, 'XVAL'].map(value => name + ' → ' + value));
      expectedReads.push(leaf + ' → XVAL', branch + ' → XVAL');
      if (owner.includes('::outer::')) {
        // The outer singleton sees apex's receiver, but skips its defaults and body.
        const visible = nested ? ['BVAL'] : values;
        expectedReads.push(...visible.map(value => 'base::outer → ' + value));
      }
      if (nested) expectedReads.push(apex + ' → DVAL', apex + ' → YVAL');

      expect(result.errors).toEqual([]);
      expect.soft(definitions(result)).toEqual([
        ['base', 'function', header === 'def self.base', 6],
        ...(owner.includes('::outer::') ? [['base::outer', 'function', true, 6]] : []),
        ...(owner === 'base' ? [] : [[owner, 'function', false, 6]]),
        ...(nested ? [[apex, 'function', true, 7]] : []),
        [leaf, 'function', true, 6], [branch, 'function', false, 6],
      ]);
      expect.soft(positionedCalls(result)).toEqual([...expectedCalls, [branch, 'finish', 7 + lines.length, 0]]);
      expect(valueReads(result)).toEqual(expectedReads.sort());
    });
  });

  it.skipIf(backend === 'kernel' && !kernel)('does not give an ended method’s default to a sibling singleton', () => {
    const result = extract([
      'PVAL = 1', 'XVAL = 2', 'def base; def middle(k: <<A); end; def self.leaf; runx(XVAL)',
      '#{prepare(PVAL)}', 'A', 'finish(); end; end', '',
    ].join('\n'));
    expect(result.errors).toEqual([]);
    expect.soft(positionedCalls(result)).toEqual([
      ['base::leaf', 'runx', 3, 50], ['base::middle', 'prepare', 4, 2], ['base::leaf', 'finish', 6, 0],
    ]);
    expect(valueReads(result)).toEqual([
      'base → PVAL', 'base → XVAL', 'base::leaf → XVAL', 'base::middle → PVAL',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    { landing: 'a direct child', head: '', tail: 'shine(BLUE)', visible: false },
    { landing: 'continued parameters', head: '(', tail: 'k: 1); shine(BLUE)', visible: false },
    { landing: 'the body', head: '; paint(BLUE)', tail: 'shine(BLUE)', visible: true },
    {
      landing: 'a singleton in a skipped default',
      head: '(opt = begin; def self.deep; paint(BLUE)',
      tail: 'finish(); end; ready(); end); shine(BLUE)',
      visible: false,
    },
    {
      landing: 'a second singleton in a skipped default',
      head: '(opt = begin; def self.deep; def self.tip; paint(BLUE)',
      tail: 'finish(); end; end; ready(); end); shine(BLUE)',
      visible: false,
    },
  ])('keeps the default read on root when its heredoc lands in $landing of an ordinary method', ({
    head, tail, visible,
  }) => {
    const declaration = 'def root(k: <<A); def self.sink; def branch' + head;
    const result = extract([
      'RED = 1', 'BLUE = 2', declaration, '#{one(RED)}', 'A', tail + '; end; end; end', '',
    ].join('\n'));
    const branch = 'root::sink::branch';
    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::sink', 'function', true, 3], [branch, 'function', false, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ...(visible ? [[branch, 'paint', 3, declaration.indexOf('paint(')], ['root', 'one', 4, 2]] : []),
      [branch, 'shine', 6, tail.indexOf('shine(')],
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', 'root → RED', 'root::sink → BLUE', branch + ' → BLUE',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    { landing: 'a direct child', head: '', tail: 'shine(BLUE); ', visible: false },
    { landing: 'continued parameters', head: '(', tail: 'k: 1); shine(BLUE); ', visible: false },
    { landing: 'a bodyless method', head: '', tail: '', visible: false },
    {
      landing: 'a skipped default', head: '(k: begin; def self.deep; paint()',
      tail: 'finish(); end; ready(); end); shine(BLUE); ', visible: false,
    },
    { landing: 'the visited body', head: '; paint()', tail: 'shine(BLUE); ', visible: true },
  ])('limits mid to the receiver read when the interpolation lands in $landing', ({ head, tail, visible }) => {
    const side = 'root::mid::side';
    const jewel = side + '::jewel';
    const sink = side + '::sink';
    const bridge = sink + '::bridge';
    const declaration = 'def root; def self.mid; def side(j = <<~A); def self.sink; def bridge' + head;
    const result = extract([
      'RED = 1', 'BLUE = 2', 'YELLOW = 3', 'VIOLET = 4', declaration,
      '  #{def (grabber(<<B)).jewel(x: <<C); callz(YELLOW); end}',
      '🌼#{two(VIOLET)}', 'B', '#{one(RED)}', 'C', ' A', tail + 'end; end; end; end; end', '',
    ].join('\r\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 5], ['root::mid', 'function', true, 5], [side, 'function', false, 5],
      ...(visible ? [[jewel, 'function', true, 6]] : []),
      [sink, 'function', true, 5], [bridge, 'function', false, 5],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ...(visible ? [
        [bridge, 'paint', 5, declaration.indexOf('paint(')], [side, 'grabber', 6, 9],
        [jewel, 'callz', 6, 38], [side, 'two', 7, 4], [jewel, 'one', 9, 2],
      ] : []),
      ...(tail ? [[bridge, 'shine', 12, tail.indexOf('shine(')]] : []),
    ]);
    // Both ordinary readers retain the full declaration, even when jewel is hidden.
    const values = ['RED', 'VIOLET', 'YELLOW', ...(tail ? ['BLUE'] : [])];
    expect(valueReads(result)).toEqual([
      ...['root', side].flatMap(reader => values.map(value => reader + ' → ' + value)),
      'root::mid → VIOLET',
      ...(visible ? [jewel + ' → RED', jewel + ' → YELLOW'] : []),
      ...(tail ? [sink + ' → BLUE', bridge + ' → BLUE'] : []),
    ].sort());
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps an unvisited interpolation’s definition and calls hidden', () => {
    const result = extract([
      'RED = 1', 'BLUE = 2', 'def root(k: <<A); def self.sink; def branch',
      '#{def (grab(<<B)).jewel(x: <<C); paint(RED); end}', '#{one(BLUE)}', 'B', '#{two(RED)}', 'C', 'A',
      'end; end; end', '',
    ].join('\n'));
    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::sink', 'function', true, 3],
      ['root::sink::branch', 'function', false, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([]);
    expect(valueReads(result)).toEqual(['root → BLUE', 'root → RED']);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    { middle: 'def self.mid', side: 'def side', closed: true },
    { middle: 'def mid', side: 'def side', closed: true },
    { middle: 'def self.mid', side: 'def side', closed: false },
    { middle: 'def self.mid', side: 'def self.side', closed: true },
  ])('keeps $side’s default in $middle when the middle scope has closed = $closed', ({
    middle, side, closed,
  }) => {
    const declaration = 'def root; ' + middle + '; ' + side + '(k: <<A); end; '
      + (closed ? 'end; ' : '') + 'def self.sink; paint(BLUE)';
    const result = extract([
      'RED = 1', 'BLUE = 2', declaration, '#{one(RED)}', 'A', 'shine(); end; end' + (closed ? '' : '; end'), '',
    ].join('\n'));
    const sink = closed ? 'root::sink' : 'root::mid::sink';
    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::mid', 'function', middle === 'def self.mid', 3],
      ['root::mid::side', 'function', side === 'def self.side', 3], [sink, 'function', true, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      [sink, 'paint', 3, declaration.indexOf('paint(')], ['root::mid::side', 'one', 4, 2],
      [sink, 'shine', 6, 0],
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', 'root → RED', ...(side === 'def side' ? ['root::mid → RED'] : []),
      'root::mid::side → RED', sink + ' → BLUE',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      landing: 'the receiver', head: 'def (grab(', tail: 'BLUE)).sink; finish(); end',
      before: [['root', 'grab']], after: [['root::sink', 'finish']], readers: [],
    },
    {
      landing: 'a singleton in the receiver', head: 'def (begin; def self.sip; paint(BLUE)',
      tail: 'shine(); end; grab(); end).sink; finish(); end',
      before: [['root::sip', 'paint']], after: [['root::sip', 'shine'], ['root', 'grab'], ['root::sink', 'finish']],
      readers: ['root::sip → BLUE'],
    },
    {
      landing: 'the parameters', head: 'def self.sink(', tail: 'k: paint(BLUE)); finish(); end',
      before: [], after: [['root::sink', 'paint'], ['root::sink', 'finish']], readers: ['root::sink → BLUE'],
    },
    {
      landing: 'an ordinary method in the body', head: 'def self.sink; def branch; paint(BLUE)',
      tail: 'finish(); end; end',
      before: [['root::sink::branch', 'paint']], after: [['root::sink::branch', 'finish']],
      readers: ['root::sink → BLUE', 'root::sink::branch → BLUE'],
    },
  ])('keeps the ended default out of $landing after multiple scopes close', ({
    head, tail, before, after, readers,
  }) => {
    const declaration = 'def root; def self.mid; def layer; def side(k: <<A); end; end; end; ' + head;
    const result = extract([
      'RED = 1', 'BLUE = 2', declaration, '🌼#{one(RED)}', 'A', tail + '; end', '',
    ].join('\r\n'));
    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::mid', 'function', true, 3],
      ['root::mid::layer', 'function', false, 3], ['root::mid::layer::side', 'function', false, 3],
      ...(head.includes('self.sip') ? [['root::sip', 'function', true, 3]] : []),
      ['root::sink', 'function', true, 3],
      ...(head.includes('def branch') ? [['root::sink::branch', 'function', false, 3]] : []),
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ...before.map(([name, call]) => [name, call, 3, declaration.indexOf(call + '(')]),
      ['root::mid::layer::side', 'one', 4, 4],
      ...after.map(([name, call]) => [name, call, 6, tail.indexOf(call + '(')]),
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', 'root → RED', 'root::mid → RED', 'root::mid::layer → RED',
      'root::mid::layer::side → RED', ...readers,
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    ['def (choose(<<A)).hidden; end', 'build', 'runx'],
    ['(def (choose(<<A)).hidden; end)', 'build', 'runx'],
    ['begin; def (choose(<<A)).hidden; end; self; end', 'build', 'runx'],
    ['begin; def (choose(<<A)).hidden; end; self; end', 'runx', 'closex'],
    ['def (choose(<<A)).hidden; end', '', 'runx'],
    ['choose(<<A)', 'build', 'runx'],
  ])('keeps the delayed default in root for %s before %s and %s', (expression, first, last) => {
    const header = 'def root(k: ' + expression + '); def self.paint';
    const declaration = header + (first ? '; ' + first + (first === 'runx' ? '(BLUE)' : '(GREEN)') : '');
    const result = extract([
      'RED = 1', 'GREEN = 2', 'BLUE = 3', declaration, '#{observe(RED)}', 'A',
      last + (last === 'closex' ? '(GREEN)' : '(BLUE)') + '; end; end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 4], ['root::paint', 'function', true, 4],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ...(first ? [['root::paint', first, 4, header.length + 2]] : []),
      ['root', 'observe', 5, 2], ['root::paint', last, 7, 0],
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', ...(first ? ['root → GREEN'] : []), 'root → RED',
      'root::paint → BLUE', ...(first ? ['root::paint → GREEN'] : []),
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      placement: 'a hidden default into the body', expression: 'def self.secret(a = <<~A); end',
      head: '; payloadx(ONY)', tail: 'tailx(IVO)', cases: [['onex', 'AMB', 'A']],
      payloadLine: 6,
    },
    {
      placement: 'a hidden body into the body', expression: 'def self.secret; hiddenx(<<~A); end',
      head: '; payloadx(ONY)', tail: 'tailx(IVO)', cases: [['onex', 'AMB', 'A']],
      payloadLine: 6,
    },
    {
      placement: 'a hidden default into a continued header', expression: 'def self.secret(a = <<~A); end',
      head: '(', tail: 'p: payloadx(ONY)); tailx(IVO)', cases: [['onex', 'AMB', 'A']],
      payloadLine: 9,
    },
    {
      placement: 'a hidden body into a skipped header', expression: 'def self.secret; hiddenx(<<~A); end',
      head: '; def branch(', tail: 'p: nil); tailx(IVO); end', cases: [['onex', 'AMB', 'A']],
      payloadLine: undefined,
    },
    {
      placement: 'a hidden receiver into the body', expression: 'def (pickx(<<~A)).secret; end',
      head: '; payloadx(ONY)', tail: 'tailx(IVO)', cases: [['onex', 'AMB', 'A']],
      payloadLine: 6,
    },
    {
      placement: 'a hidden receiver, default and body into the body',
      expression: 'def (pickx(<<~A)).secret(a = <<~B); hiddenx(<<~C); end',
      head: '; payloadx(ONY)', tail: 'tailx(IVO)',
      cases: [['onex', 'AMB', 'A'], ['twox', 'AZU', 'B'], ['threex', 'RUS', 'C']],
      payloadLine: 6,
    },
  ])('keeps reads with their openers when Ruby delays $placement', ({
    expression, head, tail, cases, payloadLine,
  }) => {
    const declaration = 'def root(k: ' + expression + '); def self.task' + head;
    const ending = 7 + 2 * cases.length;
    const result = extract([
      'AMB = 1', 'AZU = 2', 'ONY = 3', 'RUS = 4', 'IVO = 5', declaration,
      ...cases.flatMap(([name, value, tag]) => ['   🌻#{' + name + '(' + value + ')}', ' ' + tag]),
      tail + '; end; end', '',
    ].join('\r\n'));
    const branch = payloadLine === undefined;
    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 6], ['root::task', 'function', true, 6],
      ...(branch ? [['root::task::branch', 'function', false, 6]] : []),
    ]);
    const payload = ['root::task', 'payloadx', payloadLine,
      (payloadLine === 6 ? declaration : tail).indexOf('payloadx(')];
    expect.soft(positionedCalls(result)).toEqual([
      ...(payloadLine === 6 ? [payload] : []),
      ...(branch ? [] : cases.map(([name], i) => ['root', name, 7 + 2 * i, 7])),
      ...(payloadLine === ending ? [payload] : []),
      [branch ? 'root::task::branch' : 'root::task', 'tailx', ending, tail.indexOf('tailx(')],
    ]);
    expect(valueReads(result)).toEqual([
      ...cases.map(([, value]) => 'root → ' + value),
      'root → IVO', 'root::task → IVO',
      ...(branch ? ['root::task::branch → IVO'] : ['root → ONY', 'root::task → ONY']),
    ].sort());
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      opening: 'def hidden(k: <<A); end', landing: 'body', ending: '\n', prefix: '',
    },
    {
      opening: 'def hidden(k: <<A); end', landing: 'ordinary header', ending: '\n', prefix: '',
    },
    {
      opening: 'def hidden; enter(<<A); end', landing: 'body', ending: '\r\n', prefix: '🌼',
    },
    {
      opening: 'def hidden; enter(<<A); end', landing: 'ordinary header', ending: '\r\n', prefix: '🌼',
    },
    {
      opening: 'def self.hidden(k: <<A); end', landing: 'body', ending: '\n', prefix: '',
    },
  ])('keeps $opening with its opener when the heredoc lands in the $landing', ({
    opening, landing, ending, prefix,
  }) => {
    const inBody = landing === 'body';
    const declaration = 'def root(k: ' + opening + '); def self.job'
      + (inBody ? '; action(BLUE)' : '; def branch(');
    const tail = inBody ? 'afterz(); end; end' : 'k: nil); afterz(); end; end; end';
    const result = extract([
      'RED = :RED', 'BLUE = :BLUE', 'LIME = :LIME', declaration,
      prefix + '#{ping(RED)}', 'A', tail, '',
    ].join(ending));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 4], ['root::job', 'function', true, 4],
      ...(inBody ? [] : [['root::job::branch', 'function', false, 4]]),
    ]);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    expect.soft(result.edges.filter(({ kind, source }) => kind === 'contains' && names.get(source)?.startsWith('root'))
      .map(({ source, target }) => [names.get(source), names.get(target)])).toEqual([
      ['root', 'root::job'], ...(inBody ? [] : [['root::job', 'root::job::branch']]),
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ...(inBody ? [
        ['root::job', 'action', 4, declaration.indexOf('action(')], ['root', 'ping', 5, prefix.length + 2],
      ] : []),
      [inBody ? 'root::job' : 'root::job::branch', 'afterz', 7, tail.indexOf('afterz(')],
    ]);
    expect(valueReads(result)).toEqual(inBody
      ? ['root → BLUE', 'root → RED', 'root::job → BLUE']
      : ['root → RED']);
  });

  it.skipIf(backend === 'kernel' && !kernel)('reads only the receiver of an unindexed singleton from an enclosing singleton', () => {
    const declaration = 'def root; def self.mid; def side(k: def (enter(LIME)).hidden; action(RED); end);'
      + ' end; end; def self.job; afterz(BLUE)';
    const result = extract([
      'RED = :RED', 'BLUE = :BLUE', 'LIME = :LIME', declaration, 'end; end', '',
    ].join('\r\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 4], ['root::mid', 'function', true, 4],
      ['root::mid::side', 'function', false, 4], ['root::job', 'function', true, 4],
    ]);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    expect.soft(result.edges.filter(({ kind, source }) => kind === 'contains' && names.get(source)?.startsWith('root'))
      .map(({ source, target }) => [names.get(source), names.get(target)])).toEqual([
      ['root', 'root::mid'], ['root::mid', 'root::mid::side'], ['root', 'root::job'],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ['root::job', 'afterz', 4, declaration.indexOf('afterz(')],
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', 'root → LIME', 'root → RED', 'root::job → BLUE',
      'root::mid → LIME', 'root::mid::side → LIME', 'root::mid::side → RED',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps a hidden singleton’s delayed read out of an enclosing singleton', () => {
    const declaration = 'def root; def self.mid; def side(k: def self.hidden(k: <<A); end); afterz()';
    const result = extract([
      'RED = :RED', declaration, '#{ping(RED)}', 'A', 'end; end; end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 2], ['root::mid', 'function', true, 2],
      ['root::mid::side', 'function', false, 2],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ['root::mid::side', 'afterz', 2, declaration.indexOf('afterz(')], ['root::mid::side', 'ping', 3, 2],
    ]);
    expect(valueReads(result)).toEqual(['root → RED', 'root::mid::side → RED']);
  });

  it.skipIf(backend === 'kernel' && !kernel)('follows a hidden singleton’s receiver heredoc from its opener', () => {
    const result = extract([
      'RED = :RED', 'LIME = :LIME',
      'def root; def self.mid; def side(k: def (enter(<<A)).hidden; action(RED)',
      '#{ping(LIME)}', 'A', 'end); end; end; end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::mid', 'function', true, 3],
      ['root::mid::side', 'function', false, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([]);
    expect(valueReads(result)).toEqual([
      'root → LIME', 'root → RED', 'root::mid → LIME',
      'root::mid::side → LIME', 'root::mid::side → RED',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps a hidden singleton’s own read out of both sibling singletons', () => {
    const declaration = 'def root; def self.mid; def side(k: def self.secret(a = <<~A); end); end; end; ' +
      'def self.task; payloadx(ONY)';
    const result = extract([
      'AMB = 1', 'ONY = 2', declaration, '🌻#{onex(AMB)}', ' A', 'tailx(ONY); end; end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::mid', 'function', true, 3],
      ['root::mid::side', 'function', false, 3], ['root::task', 'function', true, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ['root::task', 'payloadx', 3, declaration.indexOf('payloadx(')],
      ['root::mid::side', 'onex', 4, 4], ['root::task', 'tailx', 6, 0],
    ]);
    expect(valueReads(result)).toEqual([
      'root → AMB', 'root → ONY', 'root::mid::side → AMB', 'root::task → ONY',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps a skipped receiver read out of a later ordinary header', () => {
    const result = extract([
      'RED = 1', 'GREEN = 2',
      'def root(k: begin; def (choose(<<A)).hidden; end; self; end); def self.paint; def side(',
      '#{observe(RED)}', 'A', 'k: 0); closex(GREEN); end; end; end', '',
    ].join('\r\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::paint', 'function', true, 3],
      ['root::paint::side', 'function', false, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([['root::paint::side', 'closex', 6, 7]]);
    expect(valueReads(result)).toEqual([
      'root → GREEN', 'root → RED', 'root::paint → GREEN', 'root::paint::side → GREEN',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps a default opened in a receiver out of the same singleton’s body', () => {
    const result = extract([
      'RED = 1', 'BLUE = 2',
      'def root; def (begin; def side(k: <<A); end; self; end).sink; paint(BLUE)',
      '#{one(RED)}', 'A', 'shine(); end; end', '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual([
      ['root', 'function', false, 3], ['root::side', 'function', false, 3], ['root::sink', 'function', true, 3],
    ]);
    expect.soft(positionedCalls(result)).toEqual([
      ['root::sink', 'paint', 3, 62], ['root::side', 'one', 4, 2], ['root::sink', 'shine', 6, 0],
    ]);
    expect(valueReads(result)).toEqual([
      'root → BLUE', 'root → RED', 'root::side → RED', 'root::sink → BLUE',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps default argument calls in the nested scope', () => {
    const result = extract(`def entry
  def (lookup()).nested(item = positional(), option: keyword())
    perform()
  end
  def self.empty(item = bodyless()); end
end
`);

    expect(result.errors).toEqual([]);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    expect(result.unresolvedReferences
      .filter(({ referenceKind }) => referenceKind === 'calls')
      .sort((a, b) => a.line - b.line || a.column - b.column)
      .map(({ fromNodeId, referenceName, line, column }) => [
        names.get(fromNodeId), referenceName, line, column,
      ])).toEqual([
      ['entry', 'lookup', 2, 7],
      ['entry::nested', 'positional', 2, 31],
      ['entry::nested', 'keyword', 2, 53],
      ['entry::nested', 'perform', 3, 4],
      ['entry::empty', 'bodyless', 5, 24],
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('tracks value reads in receivers, defaults and bodies', () => {
    const result = extract(`RECEIVER_VALUE = true
DEFAULT_VALUE = true
BODY_VALUE = true
def entry
  def self.setup
    def (pick(<<TAG)).draw(x = prepare(DEFAULT_VALUE)); work(BODY_VALUE)
#{read(RECEIVER_VALUE)}
TAG
      finish()
    end
  end
end
`);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();

    expect(result.errors).toEqual([]);
    expect(valueRefs).toEqual([
      'entry → BODY_VALUE',
      'entry → DEFAULT_VALUE',
      'entry → RECEIVER_VALUE',
      'entry::setup → RECEIVER_VALUE',
      'entry::setup::draw → BODY_VALUE',
      'entry::setup::draw → DEFAULT_VALUE',
    ]);
  });

  it.skipIf(backend === 'kernel' && !kernel)('keeps a receiver heredoc out of a second nested definition', () => {
    const result = extract(`SETTING = true
def entry
  def (target(<<TAG)).draw; def self.prepare
#{consume(SETTING)}
TAG
    advance()
  end
    work()
  end
end
`);
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)]);

    expect(result.errors).toEqual([]);
    expect(calls(result)).toEqual([
      ['entry', 'target', 3], ['entry', 'consume', 4],
      ['entry::draw::prepare', 'advance', 6], ['entry::draw', 'work', 8],
    ]);
    expect(valueRefs).toEqual([['entry', 'SETTING']]);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      location: 'a following singleton’s parameters',
      lines: [
        'consume(<<A); def self.draw(', '#{outer(OUTER_SETTING)}', 'A',
        '  k: inner(INNER_SETTING))', 'load()', 'end',
      ],
      expectedCalls: [
        ['entry', 'consume', 6, 0], ['entry', 'outer', 7, 2],
        ['entry::draw', 'inner', 9, 5], ['entry::draw', 'load', 10, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry → OUTER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a following singleton’s body',
      lines: [
        'consume(<<A); def self.draw; load()', '#{outer(OUTER_SETTING)}', 'A',
        '  inner(INNER_SETTING)', 'end',
      ],
      expectedCalls: [
        ['entry', 'consume', 6, 0], ['entry::draw', 'load', 6, 29],
        ['entry', 'outer', 7, 2], ['entry::draw', 'inner', 9, 2],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry → OUTER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a following singleton with a receiver and default heredoc',
      lines: [
        'consume(<<A); def (target(<<B)).draw(x= <<C,', '#{outer(OUTER_SETTING)}', 'A',
        '#{outer(OTHER_SETTING)}', 'B', '#{inner(INNER_SETTING)}', 'C',
        '  k: initial())', 'load()', 'end',
      ],
      expectedCalls: [
        ['entry', 'consume', 6, 0], ['entry', 'target', 6, 19],
        ['entry', 'outer', 7, 2], ['entry', 'outer', 9, 2],
        ['entry::draw', 'inner', 11, 2], ['entry::draw', 'initial', 13, 5], ['entry::draw', 'load', 14, 0],
      ],
      expectedValueRefs: [
        'entry → INNER_SETTING', 'entry → OTHER_SETTING', 'entry → OUTER_SETTING', 'entry::draw → INNER_SETTING',
      ],
    },
    {
      location: 'a singleton nested in a default expression',
      lines: [
        'def self.draw(x = begin; consume(<<A); def self.more; load()',
        '#{inner(INNER_SETTING)}', 'A', 'more()', 'end; initial(); end)', 'work()', 'end',
      ],
      expectedCalls: [
        ['entry::draw', 'consume', 6, 25], ['entry::draw::more', 'load', 6, 54],
        ['entry::draw', 'inner', 7, 2], ['entry::draw::more', 'more', 9, 0],
        ['entry::draw', 'initial', 10, 5], ['entry::draw', 'work', 11, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a singleton nested after a default heredoc',
      lines: [
        'def self.draw(k: <<A); def self.more; load()', '#{inner(INNER_SETTING)}', 'A',
        'more()', 'end', 'work()', 'end',
      ],
      expectedCalls: [
        ['entry::draw::more', 'load', 6, 38], ['entry::draw', 'inner', 7, 2],
        ['entry::draw::more', 'more', 9, 0], ['entry::draw', 'work', 11, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a singleton nested after an inline body heredoc',
      lines: [
        'def self.draw; consume(<<A); def self.more; load()', '#{inner(INNER_SETTING)}', 'A',
        'more()', 'end', 'work()', 'end',
      ],
      expectedCalls: [
        ['entry::draw', 'consume', 6, 15], ['entry::draw::more', 'load', 6, 44],
        ['entry::draw', 'inner', 7, 2], ['entry::draw::more', 'more', 9, 0], ['entry::draw', 'work', 11, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a later sibling after the opening method body has ended',
      lines: [
        'def self.draw; emit(<<A); end; def self.more; load()', '#{inner(INNER_SETTING)}', 'A',
        'work()', 'end',
      ],
      expectedCalls: [
        ['entry::draw', 'emit', 6, 15], ['entry::more', 'load', 6, 46],
        ['entry::draw', 'inner', 7, 2], ['entry::more', 'work', 9, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry::draw → INNER_SETTING'],
    },
    {
      location: 'a later sibling after a bodyless method with a default',
      lines: [
        'def self.draw(k: <<A); end; def self.more; load()', '#{inner(INNER_SETTING)}', 'A',
        'work()', 'end',
      ],
      expectedCalls: [
        ['entry::more', 'load', 6, 43], ['entry::draw', 'inner', 7, 2], ['entry::more', 'work', 9, 0],
      ],
      expectedValueRefs: ['entry → INNER_SETTING', 'entry::draw → INNER_SETTING'],
    },
  ])('keeps a heredoc opener’s scope when its body lands in $location', ({ lines, expectedCalls, expectedValueRefs }) => {
    const result = extract([
      'OUTER_SETTING = 1', 'INNER_SETTING = 2', 'OTHER_SETTING = 3', 'def entry', 'before()',
      ...lines, 'after()', 'end', '',
    ].join('\n'));
    const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
    const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
      .map(({ source, target }) => [names.get(source), names.get(target)].join(' → ')).sort();

    expect(result.errors).toEqual([]);
    expect.soft(positionedCalls(result)).toEqual([
      ['entry', 'before', 5, 0], ...expectedCalls, ['entry', 'after', 6 + lines.length, 0],
    ]);
    expect(valueRefs).toEqual(expectedValueRefs);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      location: 'a singleton body from a file statement',
      lines: [
        'passx(<<A); def root; def self.leaf; beforex(BLUE)',
        '#{signalx(RED)}', 'A', 'finishx(GREEN); end; end',
      ],
      ending: '\n',
      expectedDefinitions: [
        ['root', 'function', false, 4],
        ['root::leaf', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf', 'beforex', 4, 37],
        ['root::leaf', 'signalx', 5, 2],
        ['root::leaf', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED',
        'root::leaf → BLUE', 'root::leaf → GREEN',
      ],
    },
    {
      location: 'singleton parameters from a file statement',
      lines: [
        'passx(<<A); def root; def self.leaf(',
        '#{signalx(RED)}', 'A', 'k: seedx(GREEN)); finishx(); end; end',
      ],
      ending: '\n',
      expectedDefinitions: [
        ['root', 'function', false, 4],
        ['root::leaf', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf', 'signalx', 5, 2],
        ['root::leaf', 'seedx', 7, 3],
        ['root::leaf', 'finishx', 7, 18],
      ],
      expectedReads: [
        'root → GREEN',
        'root → RED',
        'root::leaf → GREEN',
      ],
    },
    {
      location: 'a deeper singleton body from a file statement',
      lines: [
        'passx(<<A); def root; def self.leaf; def self.zip; beforex(BLUE)',
        '#{signalx(RED)}', 'A', 'finishx(GREEN); end; end; end',
      ],
      ending: '\r\n',
      expectedDefinitions: [
        ['root', 'function', false, 4],
        ['root::leaf', 'function', true, 4],
        ['root::leaf::zip', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf::zip', 'beforex', 4, 51],
        ['root::leaf::zip', 'signalx', 5, 2],
        ['root::leaf::zip', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED',
        'root::leaf::zip → BLUE', 'root::leaf::zip → GREEN',
      ],
    },
    {
      location: 'a singleton body from the outermost receiver',
      lines: [
        'def (pickx(<<A)).root; def self.leaf; beforex(BLUE)',
        '#{signalx(RED)}', 'A', 'finishx(GREEN); end; end',
      ],
      ending: '\n',
      expectedDefinitions: [
        ['root', 'function', true, 4],
        ['root::leaf', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf', 'beforex', 4, 38],
        ['root::leaf', 'signalx', 5, 2],
        ['root::leaf', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED',
        'root::leaf → BLUE', 'root::leaf → GREEN',
      ],
    },
    {
      location: 'singleton parameters from the outermost receiver',
      lines: [
        'def (pickx(<<A)).root; def self.leaf(',
        '#{signalx(RED)}', 'A', 'k: seedx(GREEN)); finishx(); end; end',
      ],
      ending: '\n',
      expectedDefinitions: [
        ['root', 'function', true, 4],
        ['root::leaf', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf', 'signalx', 5, 2],
        ['root::leaf', 'seedx', 7, 3],
        ['root::leaf', 'finishx', 7, 18],
      ],
      expectedReads: [
        'root → GREEN',
        'root → RED',
        'root::leaf → GREEN',
      ],
    },
    {
      location: 'a deeper singleton body from the outermost receiver',
      lines: [
        'def (pickx(<<A)).root; def self.leaf; def self.zip; beforex(BLUE)',
        '#{signalx(RED)}', 'A', 'finishx(GREEN); end; end; end',
      ],
      ending: '\r\n',
      expectedDefinitions: [
        ['root', 'function', true, 4],
        ['root::leaf', 'function', true, 4],
        ['root::leaf::zip', 'function', true, 4],
      ],
      expectedCalls: [
        ['root::leaf::zip', 'beforex', 4, 52],
        ['root::leaf::zip', 'signalx', 5, 2],
        ['root::leaf::zip', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED',
        'root::leaf::zip → BLUE', 'root::leaf::zip → GREEN',
      ],
    },
  ])('excludes a heredoc from nested reads when it lands in $location', ({
    lines, ending, expectedDefinitions, expectedCalls, expectedReads,
  }) => {
    const result = extract(['RED = :red', 'BLUE = :blue', 'GREEN = :green', ...lines, ''].join(ending));

    expect(result.errors).toEqual([]);
    expect.soft(definitions(result)).toEqual(expectedDefinitions);
    // Top-level interpolation keeps its existing call attribution.
    expect.soft(positionedCalls(result)).toEqual(expectedCalls);
    expect(valueReads(result)).toEqual(expectedReads);
  });

  it.skipIf(backend === 'kernel' && !kernel).each([
    {
      opening: 'an ordinary method default',
      header: 'def root(t: <<A); def self.leaf; beforex(BLUE)',
      tail: 'finishx(GREEN); end; end',
      expectedCalls: [
        ['root::leaf', 'beforex', 4, 33], ['root', 'signalx', 5, 2],
        ['root::leaf', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED', 'root::leaf → BLUE', 'root::leaf → GREEN',
      ],
    },
    {
      opening: 'a visited receiver',
      header: 'def root; def self.leaf; def (pickx(<<A)).zip; beforex(BLUE)',
      tail: 'finishx(GREEN); end; end; end',
      expectedCalls: [
        ['root::leaf', 'pickx', 4, 30], ['root::leaf::zip', 'beforex', 4, 47],
        ['root::leaf', 'signalx', 5, 2], ['root::leaf::zip', 'finishx', 7, 0],
      ],
      expectedReads: [
        'root → BLUE', 'root → GREEN', 'root → RED', 'root::leaf → RED',
        'root::leaf::zip → BLUE', 'root::leaf::zip → GREEN',
      ],
    },
    {
      opening: 'a file statement beside a live nested read of RED',
      header: 'passx(<<A); def root; def self.leaf; beforex(BLUE)',
      tail: 'finishx(RED); end; end',
      expectedCalls: [
        ['root::leaf', 'beforex', 4, 37], ['root::leaf', 'signalx', 5, 2],
        ['root::leaf', 'finishx', 7, 0],
      ],
      expectedReads: ['root → BLUE', 'root → RED', 'root::leaf → BLUE', 'root::leaf → RED'],
    },
  ])('preserves the expected reads with a heredoc opened in $opening', ({
    header, tail, expectedCalls, expectedReads,
  }) => {
    const result = extract([
      'RED = :red', 'BLUE = :blue', 'GREEN = :green', header, '#{signalx(RED)}', 'A', tail, '',
    ].join('\n'));

    expect(result.errors).toEqual([]);
    expect.soft(positionedCalls(result)).toEqual(expectedCalls);
    expect(valueReads(result)).toEqual(expectedReads);
  });
});

it('keeps deeply nested Ruby singleton bodies in the WASM walk', () => {
  const depth = 1500;
  const declarations = Array.from({ length: depth }, (_, index) => `def self.m${index}`);
  const source = ['def entry', ...declarations, 'deliver()', ...Array(depth + 1).fill('end'), ''].join('\n');
  const result = new TreeSitterExtractor(file, source, 'ruby').extract();

  expect(result.errors).toEqual([]);
  const functions = result.nodes.filter(({ kind }) => kind === 'function');
  expect(functions).toHaveLength(depth + 1);
  expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
    fromNodeId: functions[depth]?.id,
    referenceKind: 'calls',
    referenceName: 'deliver',
    line: depth + 2,
  }));
});

it('keeps deeply nested Ruby singleton receivers in the WASM walk', () => {
  const depth = 2600;
  const declarations = Array.from({ length: depth }, (_, index) => `self }).m${index}; step(); end\n`);
  const source = 'def entry\nbefore()\n' + 'def (choose {\n'.repeat(depth)
    + 'def self.seed; pin(); end\n' + declarations.join('') + 'after()\nend\n';
  const result = new TreeSitterExtractor(file, source, 'ruby').extract();

  expect(result.errors).toEqual([]);
  expect(result.unresolvedReferences.filter(({ referenceKind }) => referenceKind === 'calls'))
    .toHaveLength(2 * depth + 3);
  expect(calls(result).at(-1)).toEqual(['entry', 'after', 2 * depth + 4]);
}, 15_000);

it('walks nested singleton receivers once per enclosing value scope', () => {
  const reads = vi.spyOn(SyntaxNode.prototype, 'namedChildren', 'get');
  try {
    function extractAtDepth(depth: number) {
      reads.mockClear();
      const source = 'SETTING = true\ndef entry\n' + 'def (choose {\n'.repeat(depth)
        + 'read(SETTING)\n'
        + Array.from({ length: depth }, (_, i) => `self }).m${i}; run(); end\n`).join('')
        + 'end\n';
      const result = new TreeSitterExtractor(file, source, 'ruby').extract();
      const visits = reads.mock.calls.length;
      const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
      const valueRefs = result.edges.filter(({ metadata }) => metadata?.valueRef === true)
        .map(({ source, target }) => [names.get(source), names.get(target)]);

      expect(result.errors).toEqual([]);
      expect(calls(result)).toHaveLength(2 * depth + 1);
      expect.soft(valueRefs).toEqual([['entry', 'SETTING']]);
      return visits;
    }

    const small = extractAtDepth(24);
    const large = extractAtDepth(96);
    expect(large).toBeLessThanOrEqual(5 * small);
  } finally {
    reads.mockRestore();
  }
});
