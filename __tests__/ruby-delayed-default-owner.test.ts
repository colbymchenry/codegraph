import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { decodeExtractBuffers } from '../src/extraction/kernel/decode';
import { getKernel } from '../src/extraction/kernel/loader';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const file = 'delayed_defaults.rb';
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

const cases = [
  {
    name: 'top-level ordinary siblings',
    source: `RED = :red
BLUE = :blue
def earlier(arg = ignored()); earlier_body(); end
def first(arg: <<TAG); end; def second; next_body(BLUE)
#{delayed(RED)}
TAG
afterward(); end
def unrelated; separate(); end
`,
    calls: [
      ['earlier', 'earlier_body', 3, 30],
      ['second', 'next_body', 4, 40],
      ['first', 'delayed', 5, 2],
      ['second', 'afterward', 7, 0],
      ['unrelated', 'separate', 8, 15],
    ],
    reads: ['first → RED', 'second → BLUE'],
  },
  {
    name: 'a later method’s nested singleton',
    source: `RED = :red
BLUE = :blue
def first(arg = <<TAG); end; def second; def self.nested; next_body(BLUE)
#{delayed(RED)}
TAG
afterward(); end; end
`,
    calls: [
      ['second::nested', 'next_body', 3, 58],
      ['first', 'delayed', 4, 2],
      ['second::nested', 'afterward', 6, 0],
    ],
    reads: ['first → RED', 'second → BLUE', 'second::nested → BLUE'],
  },
  {
    name: 'identical markers with nested interpolation and UTF-16 columns in CRLF',
    ending: '\r\n',
    source: `RED = :red
BLUE = :blue
GREEN = :green
class Sample
  def self.first(a = <<TAG, b: <<TAG); end; def self.second; consume(<<TAG)
🌼#{outer(<<INNER)}
#{inside(RED)}
INNER
TAG
é#{delayed(BLUE)}
TAG
#{current(GREEN)}
TAG
afterward(); end
end
`,
    calls: [
      ['Sample::second', 'consume', 5, 61],
      ['Sample::first', 'outer', 6, 4],
      ['Sample::first', 'inside', 7, 2],
      ['Sample::first', 'delayed', 10, 3],
      ['Sample::second', 'current', 12, 2],
      ['Sample::second', 'afterward', 14, 0],
    ],
    reads: ['Sample::first → BLUE', 'Sample::first → RED', 'Sample::second → GREEN'],
  },
  {
    name: 'a nested ordinary sibling after two method scopes close',
    source: `RED = :red
BLUE = :blue
def root; def middle; def first(arg = <<TAG); end; end; def second; next_body(BLUE)
#{delayed(RED)}
TAG
afterward(); end; end
`,
    calls: [
      ['root::second', 'next_body', 3, 68],
      ['root::middle::first', 'delayed', 4, 2],
      ['root::second', 'afterward', 6, 0],
    ],
    reads: [
      'root → BLUE', 'root → RED', 'root::middle → RED', 'root::middle::first → RED', 'root::second → BLUE',
    ],
  },
  {
    name: 'an empty class method with a visible default',
    source: `TWO = 2; THREE = 3; FOUR = 4; FIVE = 5
class Box; def first(a = <<TXT); end; def subsequent; checkb(TWO)
#{def self.kept; checkc(THREE); end; checkd(FOUR)}
TXT
checke(FIVE); end; end
`,
    calls: [
      ['Box::subsequent', 'checkb', 2, 54],
      ['Box::first::kept', 'checkc', 3, 17],
      ['Box::first', 'checkd', 3, 37],
      ['Box::subsequent', 'checke', 5, 0],
    ],
    reads: [
      'Box::first → FOUR', 'Box::first → THREE', 'Box::first::kept → THREE',
      'Box::subsequent → FIVE', 'Box::subsequent → TWO',
    ],
  },
  {
    name: 'a later ordinary header whose calls stay skipped',
    source: `RED = :red
BLUE = :blue
def first(arg = <<TAG); end; def second(
#{delayed(RED)}
TAG
arg: ignored()); next_body(BLUE); end
`,
    calls: [['second', 'next_body', 6, 17]],
    reads: ['first → RED', 'second → BLUE'],
  },
];

describe.each(['wasm', 'kernel'] as const)('Ruby delayed default arguments (%s)', (backend) => {
  it.skipIf(backend === 'kernel' && !kernel).each(cases)('keeps the opener’s owner across $name', ({
    source, ending = '\n', calls, reads,
  }) => {
    const code = source.replace(/\n/g, ending);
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
      .map(({ source: from, target }) => `${names.get(from)} → ${names.get(target)}`).sort()).toEqual(reads);
  });
});

const omittedScopes = [
  {
    name: 'an omitted opener with a simple interpolation',
    methods: 'result = def early(a = <<DOC); end; def late; checkb(KEYB)',
    interpolation: '#{checka(KEYA)}',
    definitions: [['late', 2, 36, 5, 17]],
    parents: [[file, 'late']],
    calls: [['late', 'checkb', 2, 46], ['late', 'checka', 3, 2], ['late', 'checkc', 5, 0]],
    reads: ['late → KEYA', 'late → KEYB', 'late → KEYC'],
  },
  {
    name: 'an omitted opener with a nested singleton in the interpolation',
    methods: 'result = def early(a = <<DOC); end; def late(b = 1); checkb(KEYB)',
    interpolation: '#{def self.gem; checkg(KEYG); end; checka(KEYA)}',
    definitions: [['late', 2, 36, 5, 17], ['late::gem', 3, 2, 3, 33]],
    parents: [[file, 'late'], ['late', 'late::gem']],
    calls: [
      ['late', 'checkb', 2, 53], ['late::gem', 'checkg', 3, 16],
      ['late', 'checka', 3, 35], ['late', 'checkc', 5, 0],
    ],
    reads: ['late → KEYA', 'late → KEYB', 'late → KEYC', 'late → KEYG', 'late::gem → KEYG'],
  },
  {
    name: 'an omitted landing method with a simple interpolation',
    methods: 'def early(a = <<DOC); end; result = def late; checkb(KEYB)',
    interpolation: '#{checka(KEYA)}',
    definitions: [['early', 2, 0, 2, 25]],
    parents: [[file, 'early']],
    calls: [],
    reads: ['result → KEYA', 'result → KEYB', 'result → KEYC'],
  },
  {
    name: 'an omitted landing method with a nested singleton in the interpolation',
    methods: 'def early(a = <<DOC); end; result = def late(b = 1); checkb(KEYB)',
    interpolation: '#{def self.gem; checkg(KEYG); end; checka(KEYA)}',
    definitions: [['early', 2, 0, 2, 25]],
    parents: [[file, 'early']],
    calls: [],
    reads: ['result → KEYA', 'result → KEYB', 'result → KEYC', 'result → KEYG'],
  },
  {
    name: 'an omitted opener in the default of an indexed declaration',
    methods: 'def early(k: def self.inner(p: <<DOC); end); end; def late; checkb(KEYB)',
    interpolation: '#{checka(KEYA)}',
    definitions: [['early', 2, 0, 2, 48], ['late', 2, 50, 5, 17]],
    parents: [[file, 'early'], [file, 'late']],
    calls: [['late', 'checkb', 2, 60], ['late', 'checka', 3, 2], ['late', 'checkc', 5, 0]],
    reads: ['late → KEYA', 'late → KEYB', 'late → KEYC'],
  },
  {
    name: 'an omitted opener in a top-level singleton receiver',
    methods: 'def (begin; def early(a = <<DOC); end; self; end).wrapper; end; def late(b = 1); checkb(KEYB)',
    interpolation: '#{def self.gem; checkg(KEYG); end; checka(KEYA)}',
    definitions: [['wrapper', 2, 0, 2, 62], ['late', 2, 64, 5, 17], ['late::gem', 3, 2, 3, 33]],
    parents: [[file, 'late'], [file, 'wrapper'], ['late', 'late::gem']],
    calls: [
      ['late', 'checkb', 2, 81], ['late::gem', 'checkg', 3, 16],
      ['late', 'checka', 3, 35], ['late', 'checkc', 5, 0],
    ],
    reads: ['late → KEYA', 'late → KEYB', 'late → KEYC', 'late → KEYG', 'late::gem → KEYG'],
  },
];

function expectRubyGraph(
  backend: 'kernel' | 'wasm', code: string,
  definitions: (string | number)[][], parents: string[][], calls: (string | number)[][], reads: string[],
) {
  const result = backend === 'kernel'
    ? decodeExtractBuffers(kernel!.extractFile(file, code, 'ruby'), file, 'ruby')
    : new TreeSitterExtractor(file, code, 'ruby').extract();
  const names = new Map(result.nodes.map(({ id, qualifiedName }) => [id, qualifiedName]));
  const methodsFound = result.nodes.filter(({ kind }) => kind === 'function' || kind === 'method');
  const methodIds = new Set(methodsFound.map(({ id }) => id));
  expect(result.errors).toEqual([]);
  expect.soft(methodsFound.map(({ qualifiedName, startLine, startColumn, endLine, endColumn }) =>
    [qualifiedName, startLine, startColumn, endLine, endColumn])).toEqual(definitions);
  expect.soft(result.edges.filter(({ kind, target }) => kind === 'contains' && methodIds.has(target))
    .map(({ source, target }) => [names.get(source), names.get(target)]).sort()).toEqual(parents.sort());
  expect.soft(result.unresolvedReferences
    .filter(({ referenceKind }) => referenceKind === 'calls')
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(({ fromNodeId, referenceName, line, column }) => [names.get(fromNodeId), referenceName, line, column]))
    .toEqual(calls);
  expect(result.edges.filter(({ metadata }) => metadata?.valueRef === true)
    .map(({ source: from, target }) => `${names.get(from)} → ${names.get(target)}`).sort()).toEqual(reads);
}

describe.each(['wasm', 'kernel'] as const)('Ruby delayed defaults in omitted scopes (%s)', (backend) => {
  describe.each([false, true])('with an unrelated parameterized method = %s', (primed) => {
    it.skipIf(backend === 'kernel' && !kernel).each(omittedScopes)('preserves $name', ({
      methods, interpolation, definitions, parents, calls, reads,
    }) => {
      const code = `KEYA = :A; KEYB = :B; KEYC = :C; KEYG = :G
${primed ? 'def unrelated(arg = 1); end\n' : ''}${methods}
${interpolation}
DOC
checkc(KEYC); end
`;
      const shift = primed ? 1 : 0;
      const expectedDefinitions = definitions.map(([name, startLine, startColumn, endLine, endColumn]) =>
        [name, Number(startLine) + shift, startColumn, Number(endLine) + shift, endColumn]);
      const expectedParents = [...parents];
      if (primed) {
        expectedDefinitions.unshift(['unrelated', 2, 0, 2, 27]);
        expectedParents.push([file, 'unrelated']);
      }

      expectRubyGraph(backend, code, expectedDefinitions, expectedParents,
        calls.map(([owner, name, line, column]) => [owner, name, Number(line) + shift, column]), reads);
    });
  });

  describe.each([
    { prefix: '', definitions: [], parents: [] },
    { prefix: 'class Box; def unused(x); end; end',
      definitions: [['Box::unused', 2, 11, 2, 29]], parents: [['Box', 'Box::unused']] },
    { prefix: 'module Box; def self.unused(x = 0); end; end',
      definitions: [['Box::unused', 2, 12, 2, 39]], parents: [['Box', 'Box::unused']] },
    { prefix: 'class Box; def unused(x); nil; end; end', walked: true,
      definitions: [['Box::unused', 2, 11, 2, 34]], parents: [['Box', 'Box::unused']] },
    { prefix: 'def unused(x); end', walked: true,
      definitions: [['unused', 2, 0, 2, 18]], parents: [[file, 'unused']] },
  ])('after "$prefix"', ({ prefix, definitions, parents, walked }) => {
    it.skipIf(backend === 'kernel' && !kernel).each([
      ['def hidden; checka(<<TXT); end', 40, 56],
      ['def self.hidden; checka(<<TXT); end', 45, 61],
      ['def hidden; def self.nest(a = <<TXT); end; end', 56, 72],
    ])('preserves call ownership when an assignment hides %s', (opener, start, call) => {
      const code = `ONE = 1; TWO = 2; THREE = 3; FOUR = 4; FIVE = 5
${prefix}
state = ${opener}; def subsequent; checkb(TWO)
#{def self.kept; checkc(THREE); end; checkd(FOUR)}
TXT
checke(FIVE); end
`;
      if (walked) {
        // When the earlier declaration already triggered the heredoc walk,
        // the later method must not acquire calls from the hidden method.
        expectRubyGraph(backend, code,
          [...definitions, ['subsequent', 3, start, 6, 17]],
          [...parents, [file, 'subsequent']],
          [['subsequent', 'checkb', 3, call], ['subsequent', 'checke', 6, 0]],
          ['state → FOUR', 'state → THREE', 'subsequent → FIVE', 'subsequent → TWO']);
        return;
      }
      // The assignment reads the initializer, but only the landing method
      // visits the interpolation for calls and nested declarations.
      expectRubyGraph(backend, code,
        [...definitions, ['subsequent', 3, start, 6, 17], ['subsequent::kept', 4, 2, 4, 35]],
        [...parents, [file, 'subsequent'], ['subsequent', 'subsequent::kept']],
        [
          ['subsequent', 'checkb', 3, call], ['subsequent::kept', 'checkc', 4, 17],
          ['subsequent', 'checkd', 4, 37], ['subsequent', 'checke', 6, 0],
        ],
        ['state → FOUR', 'state → THREE', 'subsequent → FIVE', 'subsequent → TWO', 'subsequent::kept → THREE']);
    });
  });
});

describe.each(['wasm', 'kernel'] as const)('Ruby delayed default isolation (%s)', (backend) => {
  describe.each([true, false])('with the class first = %s', (classFirst) => {
    it.skipIf(backend === 'kernel' && !kernel).each([
      {
        name: 'a literal default',
        source: `class B; def elm(a=<<'D'); end; def pine; cold(ORE)
just text
D
end; end`,
        elmEnd: 30, pineStart: 32, pineEnd: 3,
        calls: [['B::pine', 'cold', 0, 42]],
        reads: ['B::pine → ORE'],
      },
      {
        name: 'an interpolated default',
        source: `class B; def elm(a=<<D); end; def pine; cold(ORE)
#{rare(INK)}
D
end; end`,
        elmEnd: 28, pineStart: 30, pineEnd: 3,
        calls: [['B::pine', 'cold', 0, 40], ['B::elm', 'rare', 1, 2]],
        reads: ['B::elm → INK', 'B::pine → ORE'],
      },
      {
        name: 'a default landing in a skipped header',
        source: `class B; def elm(a=<<D); end; def pine(
#{rare(INK)}
D
b); end; end`,
        elmEnd: 28, pineStart: 30, pineEnd: 7,
        calls: [],
        reads: ['B::elm → INK'],
      },
    ])('preserves unrelated assignment facts alongside $name', ({
      source, elmEnd, pineStart, pineEnd, calls, reads,
    }) => {
      const assignment = `memo = def hush; store(<<Z); end; def oak; trunk(ICE)
#{def self.twig; sing(FIR); end; bird(SKY)}
Z
leaves(ASH); end`;
      const code = `ORE = 1; ICE = 2; SKY = 3; FIR = 4; ASH = 5; INK = 6
${classFirst ? source : assignment}
${classFirst ? assignment : source}
`;
      const classLine = classFirst ? 2 : 6;
      const oakLine = classFirst ? 6 : 2;
      const classDefs = [
        ['B::elm', classLine, 9, classLine, elmEnd],
        ['B::pine', classLine, pineStart, classLine + 3, pineEnd],
      ];
      const classCalls = calls.map(([owner, name, offset, column]) =>
        [owner, name, classLine + Number(offset), column]);
      // The assignment hides hush. Its interpolation is visited for calls
      // and declarations at oak, while memo reads the initializer's values.
      const oakDefs = [
        ['oak', oakLine, 34, oakLine + 3, 16],
        ['oak::twig', oakLine + 1, 2, oakLine + 1, 31],
      ];
      const oakCalls = [
        ['oak', 'trunk', oakLine, 43], ['oak::twig', 'sing', oakLine + 1, 17],
        ['oak', 'bird', oakLine + 1, 33], ['oak', 'leaves', oakLine + 3, 0],
      ];
      expectRubyGraph(backend, code,
        classFirst ? [...classDefs, ...oakDefs] : [...oakDefs, ...classDefs],
        [['B', 'B::elm'], ['B', 'B::pine'], [file, 'oak'], ['oak', 'oak::twig']],
        classFirst ? [...classCalls, ...oakCalls] : [...oakCalls, ...classCalls],
        [...reads, 'memo → FIR', 'memo → SKY', 'oak → ASH', 'oak → ICE', 'oak::twig → FIR']);
    });
  });
});

describe.each(['wasm', 'kernel'] as const)('Ruby nested consumers of a delayed default (%s)', (backend) => {
  describe.each([
    {
      name: 'a singleton',
      body: '#{def self.twig; sing(FIR); end; rare(INK)}',
      nested: { name: 'B::elm::twig', end: 31, sing: 17 }, rare: 33,
    },
    {
      name: 'a parameterized method',
      body: '#{def helper(y=5); sing(FIR); end; rare(INK)}',
      nested: { name: 'B::elm::helper', end: 33, sing: 19 }, rare: 35,
    },
    {
      name: 'a nested heredoc',
      body: '#{rare(<<X)}\n#{water(INK)}\nX',
      rare: 2,
    },
  ])('when the default contains $name', ({ body, nested, rare }) => {
    const hidden = 'memo = def hush; store(<<Z); end';
    const elm = 'class B; def elm(a=<<D); end';
    it.skipIf(backend === 'kernel' && !kernel).each([
      { name: 'an earlier interpolation', header: `${hidden}; ${elm}` },
      { name: 'an earlier nested declaration', header: `${hidden}; ${elm}`, gem: true },
      {
        name: 'a class constant initializer', constant: true,
        header: 'class B; MEMO = def hush; store(<<Z); end; def elm(a=<<D); end',
      },
      { name: 'the opposite order', header: `${elm}; end; ${hidden}`, reverse: true },
      { name: 'a previously activated walk', header: `${hidden}; ${elm}`, primed: true },
    ])('preserves the original activation order for $name', ({ header, gem, constant, reverse, primed }) => {
      const z = gem ? '#{def self.gem; take(); end; bird(SKY)}\nZ' : '#{bird(SKY)}\nZ';
      const d = `${body}\nD`;
      const code = `ORE = 1; SKY = 2; FIR = 3; ASH = 4; INK = 5
${primed ? 'def warm(x); end\n' : ''}${header}; def pine; cold(ORE)
${reverse ? d : z}
${reverse ? z : d}
leaves(ASH); end${reverse ? '' : '; end'}
`;
      const line = primed ? 3 : 2;
      const delayed = line + (reverse ? 1 : 3);
      const last = line + (nested ? 5 : 7);
      const pine = reverse ? 'pine' : 'B::pine';
      const definitions = [['B::elm', line, reverse ? 9 : 43, line, reverse ? 28 : 62]];
      const parents = [['B', 'B::elm'], [reverse ? file : 'B', pine]];
      const calls = [[pine, 'cold', line, reverse ? 79 : 74]];
      const reads = ['B::elm → INK', `${pine} → ASH`, `${pine} → ORE`, `${constant ? 'B::MEMO' : 'memo'} → SKY`];
      if (primed) {
        definitions.unshift(['warm', 2, 0, 2, 16]);
        parents.push([file, 'warm']);
      }
      if (nested) {
        definitions.push([nested.name, delayed, 2, delayed, nested.end]);
        parents.push(['B::elm', nested.name]);
        reads.push('B::elm → FIR', `${nested.name} → FIR`);
      }
      definitions.push([pine, line, reverse ? 69 : 64, last, 16]);
      // The assignment hides hush. Only a visit to Z before the first
      // heredoc consumer can emit its calls and declarations under pine.
      if (gem) {
        definitions.push(['B::pine::gem', line + 1, 2, line + 1, 27]);
        parents.push([pine, 'B::pine::gem']);
        calls.push(['B::pine::gem', 'take', line + 1, 16]);
      }
      if (!reverse && !primed) calls.push([pine, 'bird', line + 1, gem ? 29 : 2]);
      if (nested) calls.push([nested.name, 'sing', delayed, nested.sing]);
      calls.push(['B::elm', 'rare', delayed, rare]);
      if (!nested) calls.push(['B::elm', 'water', delayed + 1, 2]);
      calls.push([pine, 'leaves', last, 0]);
      expectRubyGraph(backend, code, definitions, parents, calls, reads.sort());
    });
  });
});
