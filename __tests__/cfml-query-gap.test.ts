import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { maskCfmlQueryCommentHashes } from '../src/extraction/cfml-interpolation';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction/tree-sitter';

const filePath = 'Query.cfc';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml']);
});

const gaps = [
  ['block comment', ` /* #gapGhost()# queryExecute( '" ) é😀 */ `],
  ['line comment', ` // #gapGhost()# queryExecute( '" ) é😀\r\n    `],
  ['mixed comments', ` /**/ // #gapGhost()# queryExecute(\r\n    /* '" ) é😀 */ `],
  ['no-break space', '\u00a0'],
  ['em space', '\u2003'],
  ['zero-width space', '\u200b'],
  ['word joiner', '\u2060'],
  ['vertical tab', '\v'],
  ['form feed', '\f'],
];

function component(statement: string) {
  return [
    'component {',
    '  function run() {',
    '    beforeIt();',
    `    ${statement}`,
    '    afterIt();',
    '  }',
    '  function later() { queryExecute("select #lastIt()#"); trailingIt(); }',
    '}',
  ].join('\r\n');
}

function ordered<T extends { line: number; column: number }>(calls: T[]) {
  return calls.sort((left, right) => left.line - right.line || left.column - right.column);
}

function expectCleanScript(source: string) {
  const parser = getParser('cfscript')!;
  const tree = parser.parse(source)!;
  try {
    expect.soft(tree.rootNode.hasError).toBe(false);
  } finally {
    tree.delete();
  }
}

function expected(source: string, names: readonly (string | readonly [string, string])[]) {
  return ordered(['beforeIt', ...names, 'afterIt', 'lastIt', 'trailingIt'].map(call => {
    const [name, token] = typeof call === 'string' ? [call, `${call}(`] : call;
    const offset = source.indexOf(token);
    expect(offset, name).toBeGreaterThanOrEqual(0);
    const lines = source.slice(0, offset).split('\n');
    const method = name === 'lastIt' || name === 'trailingIt' ? 'later' : 'run';
    return { name, line: lines.length, column: lines[lines.length - 1].length, owner: `Query::${method}` };
  }));
}

const nativeAvailable = process.env.CODEGRAPH_KERNEL !== '0' &&
  (!!getKernel() || process.env.CODEGRAPH_KERNEL_EXPECT === '1');

describe.each(['fallback', 'default native'] as const)('CFML queryExecute callee trivia (%s)', route => {
  const native = route === 'default native';
  const check = it.skipIf(native && !nativeAvailable);

  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_KERNEL', native ? undefined : '0');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  function read(source: string) {
    // A null result here would fall back under extractFromSource. Require
    // the default route to read the fixture through the native document entry.
    const result = native
      ? tryKernelExtract(filePath, source, 'cfml', 'cfml')
      : extractFromSource(filePath, source, 'cfml');
    expect(result).not.toBeNull();
    if (!result) throw new Error('CFML native document extraction deferred');
    const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
    return {
      owners: [...owners.values()],
      errors: result.errors,
      references: ordered(result.unresolvedReferences.map(({ referenceName, referenceKind, line, column, fromNodeId }) => ({
        name: referenceName, kind: referenceKind, line, column, owner: owners.get(fromNodeId),
      }))),
    };
  }

  function references(source: string) {
    const result = read(source);
    expect(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::later']);
    expect(result.errors).toEqual([]);
    return result.references;
  }

  function onlyCalls(refs: ReturnType<typeof references>) {
    return refs.filter(ref => ref.kind === 'calls').map(({ kind: _kind, ...call }) => call);
  }

  function calls(source: string) {
    return onlyCalls(references(source));
  }

  check.each(gaps)('keeps SQL interpolation across %s before the opening parenthesis', (_label, gap) => {
    const query = (trivia: string) => component(
      `shell(QuErYeXeCuTe${trivia}("select é😀 sqlOnly(), ##escaped()##, #piece(/* # operandGhost() */ datum())#, #finish()#", [bindIt()]));`,
    );
    const source = query(gap);
    const control = query(gap.replace(/[^\r\n]/g, ' '));
    const want = expected(source, ['shell', 'piece', 'datum', 'finish', 'bindIt']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });

  check.each(["'SELECT #oops()'", "'#oops()'"])(
    'keeps sibling queries and methods after an unclosed hash in %s', damagedSql => {
      const good = 'queryExecute(/**/"#value(/*#*/leaf())#");';
      const source = component(`${good} queryExecute// \r\n\u2060(${damagedSql});`);
      const masked = source.replace('/*#*/', '/* */');
      const want = expected(source, ['value', 'leaf', 'oops']);
      expect(calls(masked)).toEqual(want);
      expect(calls(source)).toEqual(want);
      expect(maskCfmlQueryCommentHashes(source)).toBe(masked);
    },
  );

  check('keeps the earlier comment mask and parse error when the call is also unclosed', () => {
    const source = component('queryExecute(/**/"#value(/*#*/leaf())#"); queryExecute// \r\n\u2060(\'SELECT #oops(\');');
    const masked = source.replace('/*#*/', '/* */');
    const result = read(source);
    expect(result.owners).toEqual([filePath]);
    expect(result.errors.map(error => error.code)).toEqual(['parse_error']);
    expect(onlyCalls(result.references)).toEqual([
      { name: 'beforeIt', line: 3, column: 4, owner: filePath },
      { name: 'value', line: 4, column: 23, owner: filePath },
      { name: 'leaf', line: 4, column: 34, owner: filePath },
      { name: 'lastIt', line: 8, column: 43, owner: filePath },
    ]);
    expect(result).toEqual(read(masked));
    expect(maskCfmlQueryCommentHashes(source)).toBe(masked);
  });

  check('masks both sibling queries when the callee trivia precedes valid SQL', () => {
    const source = component([
      'queryExecute(/**/"#value(/*#*/leaf())#");',
      'queryExecute// \r\n\u2060("select #second(/*#*/inner())#");',
    ].join(' '));
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replaceAll('/*#*/', '/* */'));
    expect(calls(source)).toEqual(expected(source, ['value', 'leaf', 'second', 'inner']));
  });

  check('retains a dynamic query call and leaves query text inside an ordinary string alone', () => {
    const source = component([
      'queryExecute /* query hint */ (makeSql(), [bindIt()]);',
      `    note('queryExecute /* fake hint */ ("select ##escaped()##, #inText()#")');`,
    ].join('\r\n'));
    expect(calls(source)).toEqual(expected(source, [['queryExecute', 'queryExecute /* query hint */'], 'makeSql', 'bindIt', 'note', 'inText']));
  });

  check('keeps ordinary calls to member methods and longer names', () => {
    const source = component([
      'db. /* member selector */ queryExecute /* query hint */ ("value #memberValue()#");',
      '    queryExecuteExtra /* query hint */ ("value #extraValue()#");',
    ].join('\r\n'));
    expect(calls(source)).toEqual(expected(source, [
      ['db.queryExecute', 'db.'], 'memberValue', ['queryExecuteExtra', 'queryExecuteExtra'], 'extraValue',
    ]));
  });

  check.each([
    {
      label: 'a concatenated first argument',
      statement: `queryExecute/**/("#a('#b("some text")#')#" & tail());`,
      names: [['queryExecute', 'queryExecute/**/'], 'a', 'b', 'tail'],
    },
    {
      label: 'a static call',
      statement: `Service::queryExecute\u200b("#a('#b("a #live()# b")#')#");`,
      names: [['Service.queryExecute', 'Service::'], 'a', 'b', 'live'],
    },
    {
      label: 'a constructor',
      statement: `new /* constructor */ queryExecute/**/("#a('#b("##")#')#");`,
      names: [['queryExecute', 'new /* constructor */'], 'a', 'b'],
      instantiates: true,
    },
  ] as const)('preserves ordinary string interpolation in $label', ({ statement, names, ...options }) => {
    const ordinary = component(statement);
    expectCleanScript(ordinary);
    expectCleanScript(maskCfmlQueryCommentHashes(ordinary));

    const sql = 'queryExecute/**/("select sqlOnly(), ##escaped()##, #sqlValue(/* # */ leaf())#");';
    const source = component(`${statement} ${sql}`);
    const want = expected(source, [...names, 'sqlValue', 'leaf']).map(ref => ({
      ...ref,
      kind: 'instantiates' in options && ref.name === 'queryExecute' ? 'instantiates' : 'calls',
    }));
    expect(references(source)).toEqual(want);
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('/* # */', '/*   */'));
  });

  check.each([
    { label: 'bindings and options', prefix: '', suffix: ', [charge()], { timeout: timeIt() });', names: ['charge', 'timeIt'] },
    { label: 'a wrapping call', prefix: 'wrapIt(', suffix: '));', names: ['wrapIt'] },
    { label: 'trivia before the call closes', prefix: '', suffix: '\u2060/* hint */)/* tail */;', names: [] },
    { label: 'an implicit statement ending', prefix: '', suffix: ')\r\n    ', names: [] },
  ])('keeps a valid sibling after a damaged query with $label', ({ prefix, suffix, names }) => {
    const valid = 'queryExecute("##fake()##, #f(/* # */ g())#");';
    const source = component(`${prefix}queryExecute/**/("#oops(/* # */"${suffix} ${valid}`);
    expectCleanScript(source);
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    // Recovery can parse the sibling as an ordinary call with the same live references.
    expect([
      expected(source, [...names, 'f', 'g']),
      expected(source, [...names, ['queryExecute', valid], 'f', 'g']),
    ]).toContainEqual(calls(source));
  });

  check.each([
    {
      damaged: '#oops(/* # */ )',
      repaired: '#oops(/* # */ )#',
      repairedCalls: ['oops'],
      siblingCallee: 'queryExecute',
    },
    {
      damaged: '#oops(/* # */ operandIt()) + ',
      repaired: '#oops(/* # */ operandIt()) + valueIt()#',
      repairedCalls: ['oops', 'operandIt', 'valueIt'],
      siblingCallee: 'queryExecute',
    },
    {
      damaged: '#oops(/* # */ )',
      repaired: '#oops(/* # */ )#',
      repairedCalls: ['oops'],
      siblingCallee: 'noteIt',
    },
  ])('keeps bindings and sibling references in $siblingCallee when $damaged is missing its closing hash', ({
    damaged, repaired, repairedCalls, siblingCallee,
  }) => {
    const sibling = `${siblingCallee}("SELECT ##fake()##, #f(/* # */ g())#", [boundIt()]);`;
    const query = (sql: string) => component(
      `queryExecute("#headIt('#insideIt(/* # */ innerLeafIt())#')#"); queryExecute/**/("${sql}", [charge()]); ${sibling}`,
    );
    const siblingCalls = siblingCallee === 'queryExecute' ? ['f', 'g', 'boundIt'] : ['noteIt', 'f', 'g', 'boundIt'];
    const liveCalls = ['headIt', 'insideIt', 'innerLeafIt', 'charge', ...siblingCalls];
    const control = query(repaired);
    expect(references(control)).toEqual(expected(control, [
      ...liveCalls.slice(0, 3), ...repairedCalls, ...liveCalls.slice(3),
    ]).map(ref => ({ ...ref, kind: 'calls' })));

    const source = query(damaged);
    expectCleanScript(source);
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    const want = expected(source, liveCalls).map(ref => ({ ...ref, kind: 'calls' }));
    const withSiblingCallee = expected(source, [...liveCalls, ['queryExecute', sibling]])
      .map(ref => ({ ...ref, kind: 'calls' }));
    expect(siblingCallee === 'queryExecute' ? [want, withSiblingCallee] : [want]).toContainEqual(references(source));
  });

  check.each([
    { label: 'an assignment', prefix: 'var rows = ', names: [] },
    { label: 'an intervening call', prefix: 'midIt(); ', names: ['midIt'] },
    { label: 'both', prefix: 'midIt(); local.rows = ', names: ['midIt'] },
  ])('keeps a sibling query after $label and an unclosed hash', ({ prefix, names }) => {
    const sibling = 'queryExecute("SELECT ##fake()##, #f(/* # */ g())#", [bindIt()]);';
    const source = component(`queryExecute/**/("#a(/* # */ )", [billIt()]); ${prefix}${sibling} keep();`);
    expectCleanScript(source);
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    const live = ['billIt', ...names, 'f', 'g', 'bindIt', 'keep'];
    expect([
      expected(source, live),
      expected(source, [...live, ['queryExecute', sibling]]),
    ]).toContainEqual(calls(source));
  });

  check('keeps recovered calls when the following loop header is incomplete', () => {
    const source =
      'component { function run(){ queryExecute/**/("#a(/* # */ )", [billIt()]); ' +
      'for(r in queryExecute("SELECT ##fake()##, #f(/* # */ g())#", [bindIt()]) ' +
      'pushIt(); keep(); } function other(){ more(); } }';
    const result = read(source);
    expect(result.references.map(ref => ref.name)).not.toContain('fake');
    for (const name of ['billIt', 'f', 'g']) {
      expect(result.references).toContainEqual(expect.objectContaining({
        name, kind: 'calls', line: 1, column: source.indexOf(name + '('),
      }));
    }
    expect(result.errors.map(error => error.code)).toContain('parse_error');
  });

  check.each([
    { sibling: 'queryExecute', method: 'work' },
    { sibling: 'notice', method: 'work' },
    { sibling: 'queryExecute', method: 'run' },
  ])('keeps $sibling in $method after an embedded quote and a missing hash', ({ sibling, method }) => {
    const source =
      'component { function run(){ start("🦉"); queryExecute/**/("#oops(/* # */ x() & "str")", [cost()]); ' +
      (method === 'work' ? '} function work(){ ' : '') +
      `${sibling}("SELECT ##ghost()##, #fmt(/* # */ id())#", [bind()]); endIt(); } function tail(){ last(); } }`;
    const result = read(source);
    const at = (name: string, owner: string, token = `${name}(`) => ({
      name, kind: 'calls', line: 1, column: source.indexOf(token), owner: `Query::${owner}`,
    });
    expect.soft(result.owners).toEqual([
      filePath, `${filePath}::Query`, 'Query::run', ...(method === 'work' ? ['Query::work'] : []), 'Query::tail',
    ]);
    expect.soft(result.errors).toEqual([]);
    expect(result.references).toEqual([
      at('start', 'run'), at('queryExecute', 'run', 'queryExecute/**/'),
      at('oops', 'run'), at('x', 'run'), at('cost', 'run'),
      at(sibling, method), at('fmt', method), at('id', method), at('bind', method), at('endIt', method),
      at('last', 'tail'),
    ]);
  });

  check.each(['#', ''])('preserves the conditional query after a concatenated argument with closing hash "%s"', hash => {
    const source =
      `component { function run(){ start("🦉"); queryExecute/**/("#oops(/* # */ x() & "str")${hash}" & extra(), [cost()]); ` +
      'if (ready()) { queryExecute("SELECT ##ghost()##, #fmt(/* # */ id())#", [bind()]); } ' +
      'endIt(); } function tail(){ last(); } }';
    const result = read(source);
    const at = (name: string, token = `${name}(`) => ({
      name, kind: 'calls', line: 1, column: source.indexOf(token), owner: name === 'last' ? 'Query::tail' : 'Query::run',
    });
    expect.soft(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::tail']);
    expect.soft(result.errors).toEqual([]);
    expect(result.references).toEqual([
      at('start'), at('queryExecute', 'queryExecute/**/'), at('oops'), at('x'), at('extra'), at('cost'), at('ready'),
      ...(hash ? [] : [at('queryExecute')]), at('fmt'), at('id'), at('bind'), at('endIt'), at('last'),
    ]);
  });

  check('keeps a concatenated query and a literal SQL sibling with callee comments in both methods', () => {
    const lines = [
      'component {',
      ' function main(){ openIt("🕰"); queryExecute // go',
      ' ("#badIt(/* # */ indexIt())#" & appendIt(), [debitIt()]); inspectIt(); } function other(){ ' +
        'queryExecute/**/("select #scrubIt(/* # */ unitIt())#, ##decoyIt()##", [payIt()]); confirmIt(); } ' +
        'function carry(){ finishIt(); closeIt(); }',
      ' function tail(){ exitIt(); }',
      '}',
    ];
    const source = lines.join('\r\n');
    expectCleanScript(source);
    const at = (line: number, method: string, ...names: string[]) => names.map(name => ({
      name, kind: 'calls', line, column: lines[line - 1]!.indexOf(name), owner: `Query::${method}`,
    }));
    const want = {
      owners: [filePath, `${filePath}::Query`, 'Query::main', 'Query::other', 'Query::carry', 'Query::tail'],
      errors: [],
      references: [
        ...at(2, 'main', 'openIt', 'queryExecute'),
        ...at(3, 'main', 'badIt', 'indexIt', 'appendIt', 'debitIt', 'inspectIt'),
        ...at(3, 'other', 'scrubIt', 'unitIt', 'payIt', 'confirmIt'),
        ...at(3, 'carry', 'finishIt', 'closeIt'),
        ...at(4, 'tail', 'exitIt'),
      ],
    };
    expect(read(source.replace('// go', '     '))).toEqual(want);
    expect(read(source)).toEqual(want);
  });

  check.each([
    {
      damaged: 'a(/* # */ b()) + ", [bill()); ',
      sibling: 'select ##fake()##, #c(/* # */ d())#", [endIt()]);',
      live: ['c', 'd', 'endIt'],
    },
    {
      damaged: 'damaged(/* # */ x()) + ", [bill())) ; keepIt(); ',
      sibling: 'select ##decoy()##, #convert(/* # */ taxIt())#", [writeIt()]); nextIt();',
      live: ['convert', 'taxIt', 'writeIt', 'nextIt'],
    },
  ])('keeps live calls in the next query after an unfinished expression and broken binding in $damaged', ({
    damaged, sibling, live,
  }) => {
    const line = ` function main(){ openIt("🕰"); queryExecute/**/("#${damaged}queryExecute("${sibling} closeIt(); }`;
    const source = ['component {', line, ' function tail(){ exitIt(); }', '}'].join('\r\n');
    const result = read(source);
    expect(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::main', 'Query::tail']);
    expect(result.errors).toEqual([]);
    const names = ['openIt', ...live, 'closeIt', 'exitIt'];
    expect(onlyCalls(result.references).filter(call => names.includes(call.name))).toEqual([
      ...names.slice(0, -1).map(name => ({
        name, line: 2, column: line.indexOf(name + '('), owner: 'Query::main',
      })),
      { name: 'exitIt', line: 3, column: 18, owner: 'Query::tail' },
    ]);
  });

  check.each([' & appendIt()', ' & appendIt() & cleanIt()'])(
    'does not attribute the next method to an unfinished interpolation followed by %s', tail => {
      const sourceFor = (ending: string) => [
        'component {',
        ' function preview(){ initIt("🌅"); queryExecute // go',
        ` ("#badIt(/* # */ indexIt())${ending}"${tail}, [debitIt()]); inspectIt(); } function other(){ ` +
          'queryExecute("select #scrubIt(/* # */ unitIt())#, ##decoyIt()##", [payIt()]); confirmIt(); }',
        ' function carry(){ finishIt(); }',
        '}',
      ].join('\r\n');
      const other = ['scrubIt', 'unitIt', 'payIt', 'confirmIt'];
      const control = sourceFor('#');
      const valid = read(control);
      expect(valid.owners).toEqual([filePath, `${filePath}::Query`, 'Query::preview', 'Query::other', 'Query::carry']);
      expect(valid.errors).toEqual([]);
      expect(onlyCalls(valid.references).filter(call => call.owner === 'Query::other')).toEqual(other.map(name => ({
        name, line: 3, column: control.split('\n')[2]!.indexOf(name + '('), owner: 'Query::other',
      })));

      // Recovery may lose other(), but its calls must never move to preview().
      const damaged = onlyCalls(read(sourceFor(' + ')).references);
      expect(damaged.filter(call => other.includes(call.name) && call.owner !== 'Query::other')).toEqual([]);
    },
  );

  check.each([
    { callee: 'queryExecute', method: 'receipt', tail: ' & extraIt()' },
    { callee: 'queryExecute', method: 'search', tail: ' & extraIt()' },
    { callee: 'reportIt', method: 'receipt', tail: ' & extraIt() & moreIt()' },
  ])('keeps the live interpolation in $callee in $method after an unfinished argument', ({ callee, method, tail }) => {
    const sibling = `${callee}("SELECT ##bogusIt()##, #mapIt(/* # */ lookupIt())#", [postIt()]);`;
    const source = [
      'component {',
      '  function search(){ leadIt("🔎"); queryExecute /* open 💡 */ ("#calcIt(/* # */ "' +
        `${tail}, [takeIt()]); checkIt(); ${method === 'search' ? sibling + ' ' : ''}passIt(); }`,
      `  function receipt(){ ${method === 'receipt' ? sibling : ''} sealIt(); }`,
      '  function notify(){ sendIt(); }',
      '}',
    ].join('\r\n');
    const recovered = onlyCalls(read(source).references);
    const line = method === 'receipt' ? 3 : 2;
    const live = ['mapIt', 'lookupIt'];
    // Recovery can lose the method and leave these calls at file scope.
    expect.soft(recovered.filter(call => live.includes(call.name)).map(({ owner: _owner, ...call }) => call))
      .toEqual(live.map(name => ({ name, line, column: source.split('\n')[line - 1]!.indexOf(name + '(') })));
    expect.soft(recovered.map(call => call.name)).not.toContain('bogusIt');
    if (method === 'receipt') {
      const receipt = [...live, 'postIt', 'sealIt'];
      expect(recovered.filter(call => receipt.includes(call.name) && call.owner === 'Query::search')).toEqual([]);
    }
  });

  check.each([
    'mixIt()) + " & extraIt(), [bindIt()]);',
    'mixIt()) + ", [bindIt());',
    'mixIt()) + ", {k:bindIt());',
    '"abc") + ", [bindIt()]);',
    '"abc") + " & extraIt(), [bindIt()]);',
    '"abc") + ", [bindIt());',
    '"abc") + ", [bindIt()]));',
    '"abc") + ", {k:bindIt()});',
    '"abc") + ", {k:bindIt());',
  ])('retains ordinary string recovery in the next method after a dangling plus in %s', ending => {
    const fetch = ' function fetch(){ markIt("🙂"); queryExecute /* 🐙 #pretendIt()# */ ("#fmtIt(/* # */ ' +
      ending + ' moreIt(); }';
    const bill = (statement: string) => ` function bill(){ costIt(); ${statement} doneIt(); }`;
    const recover = (line: string) => {
      const source = ['component {', fetch, line, ' function last(){ tailIt(); }', '}'].join('\r\n');
      const result = read(source);
      expect(result.errors).toEqual([]);
      const calls = onlyCalls(result.references);
      expect(calls).toContainEqual({ name: 'fmtIt', owner: 'Query::fetch', line: 2, column: fetch.indexOf('fmtIt(') });
      expect(calls).toContainEqual(expect.objectContaining({ name: 'tailIt', line: 4, column: 18 }));
      return calls;
    };

    // The parser can lose bill(). Its trailing call must not move to fetch().
    const nested = bill('logIt("#recordIt(/* # */ linkIt("ok #liveIt()#"))#");');
    expect.soft(recover(nested).filter(call => call.name === 'doneIt' && call.owner === 'Query::fetch')).toEqual([]);

    // Existing recovery may lose the owner, but must retain both live calls.
    const escaped = bill('assertIt("##ghost()## #sumIt(/* # */ priceIt())#", [payIt()]);');
    const live = ['sumIt', 'priceIt'];
    expect(recover(escaped).filter(call => live.includes(call.name)).map(({ owner: _owner, ...call }) => call))
      .toEqual(live.map(name => ({ name, line: 3, column: escaped.indexOf(name + '(') })));
  });

  check('keeps a balanced quoted interpolation when only the binding is damaged', () => {
    const source = component('queryExecute/**/("#fmtIt(/* # */ valueIt() & "abc")#", [bindIt());');
    expect(calls(source)).toEqual(expected(source, ['fmtIt', 'valueIt', 'bindIt']));
  });

  check('allows a balanced quoted argument beginning with a concatenation operator', () => {
    const source = component('queryExecute/**/("#calcIt(/* # */ " & extraIt()", argIt())#", [takeIt()]);');
    expect(calls(source)).toEqual(expected(source, ['calcIt', 'argIt', 'takeIt']));
  });

  check('keeps the following method and its calls after an unclosed hash', () => {
    const sibling = 'queryExecute("SELECT ##fake()##, #f(/* # */ g())#", [bindIt()]);';
    const source = component(
      `queryExecute/**/("#a(/* # */ )", [billIt()]); keep(); } function work() { ${sibling}`,
    ).replace('beforeIt()', 'beforeIt("🦉")');
    expectCleanScript(source);
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    const result = read(source);
    expect.soft(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::work', 'Query::later']);
    expect.soft(result.errors).toEqual([]);
    const live = ['billIt', 'keep', 'f', 'g', 'bindIt'];
    const workCalls = new Set(['queryExecute', 'f', 'g', 'bindIt', 'afterIt']);
    const withWorkOwner = (refs: ReturnType<typeof expected>) => refs.map(ref => ({
      ...ref, owner: workCalls.has(ref.name) ? 'Query::work' : ref.owner,
    }));
    expect([
      withWorkOwner(expected(source, live)),
      withWorkOwner(expected(source, [...live, ['queryExecute', sibling]])),
    ]).toContainEqual(onlyCalls(result.references));
  });

  check.each([
    {
      label: 'result property access followed by a sibling method',
      suffix: '.recordCount',
      sibling: 'queryExecute("#f(/* # */ g())#");',
      siblingCalls: ['f', 'g', 'nextIt'],
      recoveryCall: true,
    },
    {
      label: 'nested same-delimiter quotes in an ordinary call',
      suffix: '',
      sibling: 'noteIt("#f(/* # */ g("text #h(/* # */ i())#"))#");',
      siblingCalls: ['noteIt', 'f', 'g', 'h', 'i', 'nextIt'],
      recoveryCall: false,
    },
  ])('keeps $label after an unclosed query hash', ({ suffix, sibling, siblingCalls, recoveryCall }) => {
    const sourceFor = (ending: string) =>
      `component { function run(){ queryExecute/**/("#a(/* # */ )${ending}", [bill()])${suffix}; keep(); } ` +
      `function work(){ ${sibling} nextIt(); } }`;
    for (const ending of ['#', '']) {
      const source = sourceFor(ending);
      const result = read(source);
      const callsAt = (names: string[], method: string) => names.map(name => ({
        name, kind: 'calls', line: 1, column: source.indexOf(`${name}(`), owner: `Query::${method}`,
      }));
      expect.soft(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::work']);
      expect.soft(result.errors).toEqual([]);
      expect.soft(result.references).toEqual([
        ...callsAt(ending ? ['a', 'bill', 'keep'] : ['bill', 'keep'], 'run'),
        ...callsAt(!ending && recoveryCall ? ['queryExecute', ...siblingCalls] : siblingCalls, 'work'),
      ]);
    }
  });

  check.each([
    { label: 'a concatenated string', tail: ' & "x", [bill()])', dynamic: true },
    { label: 'an incomplete binding array', tail: ', [bill())', dynamic: false },
  ])('keeps the binding and sibling method after an unclosed hash with $label', ({ tail, dynamic }) => {
    for (const hash of ['#', '']) {
      const source =
        `component { function run(){ queryExecute/**/("#a(/* # */ )${hash}"${tail}; keep(); } ` +
        'function work(){ queryExecute("##fake()##, #f(/* # */ g())#"); nextIt(); } }';
      const result = read(source);
      const at = (name: string, method: string, token = `${name}(`) => ({
        name, kind: 'calls', line: 1, column: source.indexOf(token), owner: `Query::${method}`,
      });
      const run = [
        ...(hash && dynamic ? [at('queryExecute', 'run', 'queryExecute/**/')] : []),
        ...(hash ? [at('a', 'run')] : []),
        at('bill', 'run'),
        at('keep', 'run'),
      ];
      const work = [
        ...(!hash ? [at('queryExecute', 'work')] : []),
        at('f', 'work'),
        at('g', 'work'),
        at('nextIt', 'work'),
      ];
      expect.soft(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::work']);
      expect.soft(result.errors).toEqual([]);
      expect.soft(result.references).toEqual([...run, ...work]);
    }
  });

  check.each([
    { label: 'an extra close', prefix: '', suffix: ' )' },
    { label: 'an extra close in each call', prefix: '', suffix: ' )', extra: ')' },
    { label: 'an extra close then an unclosed outer call', prefix: 'outerIt(', suffix: '', extra: ')' },
    { label: 'a loop with an unclosed condition', prefix: 'for (r in ', suffix: '' },
  ])('retains calls in a recovered query token after a broken binding and $label', ({ prefix, suffix, extra = '' }) => {
    const line = ' function make(){ startIt("🦉"); queryExecute/**/("#calcIt(/* # */ )", [billIt())' + extra + '; ' +
      prefix + 'queryExecute("SELECT ##fakeIt()##, #formatIt(/* # */ leafIt())#", [closeIt()])' +
      suffix + '; nextIt(); }';
    const source = ['component {', line, ' function save(){ finishIt(); }', '}'].join('\r\n');
    const result = read(source);
    // The parser can recover both SQL tokens even when it cannot recover their enclosing methods.
    expect(onlyCalls(result.references)).toEqual(['startIt', 'billIt', 'formatIt', 'leafIt'].map(name => ({
      name, line: 2, column: line.indexOf(name + '('), owner: filePath,
    })));
    expect(result.errors.map(error => error.code)).toEqual(['parse_error']);
  });

  check('preserves independent query repairs around a disputed boundary', () => {
    const source = [
      'component {',
      '  function run(){ markIt("🦉"); queryExecute/**/("select #headValue(/* # */ headLeaf())#"); ' +
        'queryExecute/**/("#a(/* # */ )", [bill()])[key()].recordCount; keep(); }',
      '  function work(){ noteIt("#f(/* # */ g("text #h(/* # */ i())#"))#"); nextIt(); }',
      `  function later(){ queryExecute/**/("#fmt('text #tailValue()#')#"); afterIt(); }`,
      '}',
    ].join('\r\n');
    const result = read(source);
    expect(result.owners).toEqual([filePath, `${filePath}::Query`, 'Query::run', 'Query::work', 'Query::later']);
    expect(result.errors).toEqual([]);
    const methods = [
      ['run', ['markIt', 'headValue', 'headLeaf', 'bill', 'key', 'keep']],
      ['work', ['noteIt', 'f', 'g', 'h', 'i', 'nextIt']],
      ['later', ['fmt', 'tailValue', 'afterIt']],
    ] as const;
    expect(result.references).toEqual(methods.flatMap(([method, names], row) => names.map(name => ({
      name, kind: 'calls', line: row + 2, column: source.split('\r\n')[row + 1]!.indexOf(`${name}(`), owner: `Query::${method}`,
    }))));
  });

  check.each([
    { damaged: '#dropIt(/* # */', repaired: '#dropIt(/* # */ operandIt())#', calls: ['dropIt', 'operandIt'] },
    { damaged: '#dropIt( /* # */ trailIt()', repaired: '#dropIt( /* # */ trailIt())#', calls: ['dropIt', 'trailIt'] },
    { damaged: '#dropIt(#foo(1)#, /* # */', repaired: '#dropIt(#foo(1)#, /* # */ operandIt())#', calls: ['dropIt', 'foo', 'operandIt'] },
  ])('keeps bindings when $damaged can reach a hash in the next query', ({ damaged, repaired, calls: live }) => {
    const sourceFor = (sql: string, siblingPrefix: string, gap = ` /* 🙂 ' #helloIt()# */ `) => component(
      `queryExecute("#headIt('#insideIt(/* # */ leftIt())#')#"); queryExecute${gap}("${sql}", [dueIt()]); ` +
      `queryExecute("${siblingPrefix} ##decoyIt()##, #truthIt(/* # */childIt())#", [boundIt()]);`,
    ).replace('beforeIt()', 'beforeIt("🦉")');
    const leading = ['headIt', 'insideIt', 'leftIt'];
    const control = sourceFor(repaired, 'SELECT');
    const controlCalls = expected(control, [...leading, ...live, 'dueIt', 'truthIt', 'childIt', 'boundIt']);
    expect(calls(sourceFor(repaired, 'SELECT', ' '.repeat(` /* 🙂 ' #helloIt()# */ `.length)))).toEqual(controlCalls);
    expect(calls(control)).toEqual(controlCalls);

    const source = sourceFor(damaged, '/* # */)');
    expectCleanScript(source);
    expect(references(source)).toEqual(expected(source, [...leading, 'dueIt', 'decoyIt', 'boundIt'])
      .map(ref => ({ ...ref, kind: 'calls' })));
  });

  check.each([
    { expression: 'g("arg")', prefix: 'var rows = ', names: [] },
    { expression: 'g("a" & h("b"))', prefix: 'midIt(); ', names: ['midIt'] },
    { expression: 'g("text #h()#")', prefix: 'var rows = ', names: [] },
  ])('keeps sibling calls through $expression in a query after an unclosed hash', ({ expression, prefix, names }) => {
    const sibling = `queryExecute("SELECT ##fake()##, #f(/* # */ ${expression})#", [bindIt()]);`;
    const query = (ending: string, gap = '/**/') => component(
      `queryExecute${gap}("#a(/* # */ )${ending}", [billIt()]); ${prefix}${sibling}`,
    ).replace('beforeIt()', 'beforeIt("🦉")');
    const live = ['billIt', ...names, 'f', 'g', ...(expression.includes('h(') ? ['h'] : []), 'bindIt'];
    const control = query('#');
    const wantControl = expected(control, ['a', ...live]);
    expect(calls(query('#', '    '))).toEqual(wantControl);
    expect(calls(control)).toEqual(wantControl);

    const source = query('');
    expectCleanScript(source);
    expect(references(source)).toEqual(expected(source, [...live, ['queryExecute', sibling]])
      .map(ref => ({ ...ref, kind: 'calls' })));
  });

  check('preserves the unmasked parse when a damaged comment can reach a sibling', () => {
    const source = component('queryExecute/**/("#oops(/* # ", [charge()]); queryExecute("##fake()##, #f(/* # */ g())#");');
    expectCleanScript(source);
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
    // The raw grammar groups this damaged input as one ordinary call.
    expect(calls(source)).toEqual(expected(source, [['queryExecute', 'queryExecute/**/'], 'oops', 'g']));
  });

  check.each([
    ['a block comment', '/* # "); ghostIt() */ '],
    ['a line comment', '// # "); ghostIt()\r\n    '],
    ['a block comment with a comma', '/* # ", ghostIt() */ '],
    ['a block comment with a quoted decoy call', '/* # "); noteIt("pretend") */ '],
    ['a block comment with a second opener', '/* # ") nested /* */ '],
    ['a block comment with a comma and second opener', '/* # ", /* */ '],
  ])('keeps a closing quote in %s inside the SQL interpolation', (_label, comment) => {
    const query = (gap: string) => component(
      `wrapIt(queryExecute${gap}("#absIt(${comment}liveIt())#", [charge()], { timeout: timeIt() }));`,
    );
    const source = query('/**/');
    const control = query('    ');
    const want = expected(source, ['wrapIt', 'absIt', 'liveIt', 'charge', 'timeIt']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });

  check.each([',', ')'])('keeps a quoted argument starting with %s in a balanced SQL interpolation', punctuation => {
    const query = (gap: string) => component(
      `queryExecute${gap}("#absIt(/* # */"${punctuation}", liveIt())#", [charge()]);`,
    );
    const source = query('/**/');
    const control = query('    ');
    const want = expected(source, ['absIt', 'liveIt', 'charge']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });

  check('keeps statement punctuation inside a quoted interpolation argument', () => {
    const query = (gap: string) => component(
      `queryExecute${gap}("#absIt(/* # */"); var rows = noteIt(", liveIt())#", [charge()]);`,
    );
    const source = query('/**/');
    const control = query('    ');
    const want = expected(source, ['absIt', 'liveIt', 'charge']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });

  check('keeps a quoted argument before a comment hash in a balanced interpolation', () => {
    const query = (gap: string) => component(
      `queryExecute${gap}("#absIt(/* # */"); noteIt(", /* # */ liveIt())#", [charge()]);`,
    );
    const source = query('/**/');
    const control = query('    ');
    const want = expected(source, ['absIt', 'liveIt', 'charge']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });

  check('keeps nested string interpolation in a DEL-prefixed identifier', () => {
    const ordinary = `note("🦉"); \u007fqueryExecute/**/("#candyIt('#quoteIt("x #markIt()# y")#')#");`;
    const source = component(`${ordinary} queryExecute/**/("#value(/* # */leaf())#");`);
    expectCleanScript(component(ordinary));
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    expect(calls(source)).toEqual(expected(source, [
      'note', ['\u007fqueryExecute', '\u007fqueryExecute/**/'], 'candyIt', 'quoteIt', 'markIt', 'value', 'leaf',
    ]));
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('/* # */leaf()', '/*   */leaf()'));
  });

  check('keeps a valid sibling when a damaged query starts with callee trivia', () => {
    const valid = 'queryExecute("##fake()##, #f(/* # */ g())#");';
    const clean = component(valid);
    expectCleanScript(maskCfmlQueryCommentHashes(clean));
    expect(calls(clean)).toEqual(expected(clean, ['f', 'g']));

    const source = component(`queryExecute/**/("#oops(/* # */"); ${valid}`);
    expectCleanScript(source);
    expectCleanScript(maskCfmlQueryCommentHashes(source));
    // Recovery may read the sibling as an ordinary call with the same live references.
    expect([
      expected(source, ['f', 'g']),
      expected(source, [['queryExecute', valid], 'f', 'g']),
    ]).toContainEqual(calls(source));
  });

  check.each([
    ['zero-width space', '\u200b'],
    ['word joiner', '\u2060'],
  ])('keeps the member selector across %s and a comment', (_label, gap) => {
    const query = (trivia: string) => component(
      `db.${trivia} /* selector */ queryExecute /* query hint */ ("value #memberValue(/* # */ leaf())#");`,
    );
    const source = query(gap);
    const control = query(' ');
    const want = expected(source, [['db.queryExecute', 'db.'], 'memberValue', 'leaf']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
    expect(maskCfmlQueryCommentHashes(control)).toBe(control);
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
  });

  check.each([
    ['U+0085', '\u0085'],
    ['U+200C', '\u200c'],
    ['U+2061', '\u2061'],
  ])('keeps %s in ordinary callee identifiers', (_label, character) => {
    const callee = `queryExecute${character}`;
    const method = `${character}queryExecute`;
    const source = component([
      `${callee}("value #argValue(/* # */ argLeaf())#");`,
      `    db.${method}("value #memberValue(/* # */ memberLeaf())#");`,
    ].join('\r\n'));
    expect(calls(source)).toEqual(expected(source, [
      callee, 'argValue', 'argLeaf', `db.${method}`, 'memberValue', 'memberLeaf',
    ]));
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
  });

  check('recognizes a nested SQL literal after a dynamic query argument starts', () => {
    const source = component(
      `queryExecute /* outer */ (queryExecute /* inner */ ('select #innerValue(/* # */ leaf())#'), [bindIt()]);`,
    );
    expect(calls(source)).toEqual(expected(source, [
      ['queryExecute', 'queryExecute /* outer */'], 'innerValue', 'leaf', 'bindIt',
    ]));
  });

  check('keeps SQL interpolation when comments surround the opening parenthesis', () => {
    const source = component(
      `queryExecute /* callee hint */ ( /* argument hint */ "select #innerValue(/* # */ leaf())#");`,
    );
    expect(calls(source)).toEqual(expected(source, ['innerValue', 'leaf']));
  });

  check('recognizes callee trivia when a query interpolation is parsed separately', () => {
    const query = (gap: string) => component(
      `queryExecute("select #wrap(queryExecute${gap}('select #innerValue(/* # */ leaf())#'))#, #tail()#");`,
    );
    const gap = ' /* query hint */ ';
    const source = query(gap);
    const control = query(' '.repeat(gap.length));
    const want = expected(source, ['wrap', 'innerValue', 'leaf', 'tail']);
    expect(calls(control)).toEqual(want);
    expect(calls(source)).toEqual(want);
  });
});

describe('CFML query callee trivia masking', () => {
  it('protects member and ordinary-string interpolation from SQL masking', () => {
    const source = [
      'db. /* selector */ queryExecute /* hint */ ("value #memberValue(/* # */ leaf())#");',
      'queryExecuteExtra /* hint */ ("value #extraValue(/* # */ leaf())#");',
      'queryExecute /* hint */ (makeSql(), "value #argValue(/* # */ leaf())#");',
      `note('queryExecute /* hint */ ("value #argValue(/* # */ leaf())#")');`,
    ].join('\n');
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
  });

  it('keeps one committed mask across interrupted candidates and an unfinished comment', () => {
    const interrupted = 'queryExecute /* # */ = makeSql();\r\n'.repeat(1024);
    const query = 'queryExecute /* hint */ ("select #value(/* # */ leaf())#");\r\n';
    const unfinished = 'queryExecute /* unclosed\r\n' + 'queryExecute /* #\r\n'.repeat(8192);
    expect(maskCfmlQueryCommentHashes(interrupted + query + unfinished))
      .toBe(interrupted + query.replace('/* # */', '/*   */') + unfinished);
  });
});
