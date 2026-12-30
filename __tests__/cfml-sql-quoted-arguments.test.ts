import { spawnSync } from 'child_process';
import * as path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const fixtures = [
  { name: 'parenthesis', sql: "#duo(#alpha(')')#)#, #simple(#beta(2)#)#", calls: ['duo', 'alpha', 'simple', 'beta'] },
  { name: 'word', sql: "#duo(#alpha('abc')#)#", calls: ['duo', 'alpha'] },
  { name: 'opposite', sql: '#duo(#alpha(")")#)#', calls: ['duo', 'alpha'] },
  { name: 'doubled', sql: "''sqlOnly()'', ##escaped()##, #duo(#alpha('don''t ##literal()## #live()#')#)#", calls: ['duo', 'alpha', 'live'] },
  { name: 'sibling', sql: "#duo(#alpha(')')#, #beta(/* # */ 2)#)#", calls: ['duo', 'alpha', 'beta'] },
  { name: 'spaced', sql: "#duo(#  alpha(')')#)#", calls: ['duo', 'alpha'] },
  { name: 'damaged', sql: '#bad(# FROM data', calls: [] },
  { name: 'plain', sql: "#alpha(')')#, abs(1), #beta(2)#", calls: ['alpha', 'beta'] },
];

const nested = fixtures.flatMap(({ name, sql, calls }) => ["'", '"'].map((quote) => {
  const inner = quote === "'" ? sql : sql.replace(/['"]/g, (ch) => ch === "'" ? '"' : "'");
  const outer = quote === "'" ? '"' : "'";
  const lines = [
    'component {',
    '  function search(){',
    `    queryExecute(${outer}SELECT #wrap(queryExecute(${quote}select é😀 ${inner}${quote}))#, #stamp()#${outer});`,
    '  }',
    '  function finish(){report();}',
    '}',
  ];
  return {
    name: `${name} with ${quote} SQL`,
    source: lines.join('\r\n'),
    // The script walk emits its calls before the query expressions.
    expected: [
      { name: 'report', line: 5, column: lines[4].indexOf('report('), owner: 'Case::finish' },
      ...['wrap', ...calls, 'stamp'].map((name) => ({
        name, line: 3, column: lines[2].indexOf(name + '('), owner: 'Case::search',
      })),
    ],
  };
}));

const direct = ["'", '"'].map((quote) => {
  const source = `component { function search(){ queryExecute(${quote}SELECT #duo(#alpha(${quote})${quote})#)#, sqlOnly(), #stamp()#${quote}); } }`;
  return {
    name: `direct with ${quote} SQL`,
    source,
    expected: ['duo', 'alpha', 'stamp'].map((name) => ({
      name, line: 1, column: source.indexOf(name + '('), owner: 'Case::search',
    })),
  };
});

const siblings = ['/* normal */', '/* # */', '/* " */', "/* ' */"].map((comment) => {
  const predicate = comment.includes("'") ? 'x IN (##hidden()##, #live()#)' : 'x = COALESCE(#live()#, 0)';
  const broken = `#wrap(queryExecute('select #oops(# FROM rows WHERE ${predicate}'))#`;
  const following = `#sib(queryExecute('select #origin(#signal(${comment} 1)#)#'))#`;
  const source = `component { function search(){ queryExecute("SELECT ${broken}, ${following}, #stamp()#"); } }`;
  return {
    name: `damaged SQL before a sibling with ${comment}`,
    source,
    expected: ['wrap', 'live', 'sib', 'origin', 'signal', 'stamp'].map((name) => ({
      name, line: 1, column: source.indexOf(name + '('), owner: 'Case::search',
    })),
  };
});

const sqlGroups = ['FROM (SELECT 1) t WHERE z=#live()#', 'WHERE (z=#live()#)', 'COALESCE(#live()#, 0)']
  .flatMap((sql) => ["'", '"'].map((quote) => {
    const outer = quote === "'" ? '"' : "'";
    const source = `component { function search(){ queryExecute(${outer}select #wrap(queryExecute(${quote}select #oops(# ${sql}${quote}))#, #sib(queryExecute(${quote}select #more()#${quote}))#, #later()#${outer}); } }`;
    return {
      name: `damaged nested SQL before ${sql} with ${quote} SQL`,
      source,
      expected: ['wrap', 'live', 'sib', 'more', 'later'].map((name) => ({
        name, line: 1, column: source.indexOf(name + '('), owner: 'Case::search',
      })),
    };
  }));

const sqlAliases = [false, true].flatMap((sibling) => ["'", '"'].map((quote) => {
  const outer = quote === "'" ? '"' : "'";
  const following = sibling ? `, #sib(queryExecute(${quote}select #more()#${quote}))#` : '';
  const source = `component { function search(){ queryExecute(${outer}select #wrap(queryExecute(${quote}select #oops(# FROM (SELECT #live()#) t${quote}))#${following}, #later()#${outer}); } }`;
  const calls = sibling ? ['wrap', 'live', 'sib', 'more', 'later'] : ['wrap', 'live', 'later'];
  return {
    name: `damaged nested SQL before a subquery alias ${sibling ? 'with a sibling' : 'without a sibling'} using ${quote}`,
    source,
    expected: calls.map((name) => ({
      name, line: 1, column: source.indexOf(name + '('), owner: 'Case::search',
    })),
  };
}));

const followingMethods = ["'", '"'].map((quote) => {
  const inner = quote === "'" ? '"' : "'";
  const lines = [
    'component {',
    'function check() {',
    ` beforeScan(); queryExecute(${quote}SELECT 😺 #lost(#foo(1#, #outerTwo(queryExecute(${inner}SELECT #outerFun(#midFun(/* ${inner} # ${quote} bogus() */ 7)#)#${inner}))#, #outTail()#${quote}); afterScan();`,
    '}',
    `function finalStep(){ lastStep(); queryExecute(${quote}select #endCheck()#${quote}); }`,
    '}',
  ];
  return {
    name: `damaged direct query before the next method with ${quote} SQL`,
    source: lines.join('\n'),
    expected: ['beforeScan', 'afterScan', 'lastStep', 'outerFun', 'midFun', 'endCheck'].map((name) => {
      const method = name === 'lastStep' || name === 'endCheck' ? 'finalStep' : 'check';
      const line = method === 'finalStep' ? 5 : 3;
      return { name, line, column: lines[line - 1].indexOf(name + '('), owner: `Case::${method}` };
    }),
  };
});

const boundaryCases = ["'", '"'].flatMap((inner) => {
  const outer = inner === "'" ? '"' : "'";
  const neighbor = `#outerTwo(queryExecute(${inner}SELECT #outerFun(#midFun(/* ${inner} # ${outer} bogus() */ 7)#)#${inner}))#`;
  const plain = `#outerTwo(queryExecute(${inner}SELECT #midFun()#${inner}))#`;
  const fixture = (sql: string, calls: string[], sibling = neighbor, eol = '\n') => {
    const lines = [
      'component {',
      'function check() {',
      ` beforeScan(); queryExecute(${outer}SELECT 😺 #outerOne(queryExecute(${inner}SELECT 瓜🙂 ${sql}, #inTail()#${inner}))#, ${sibling}, #outTail()#${outer}); afterScan();`,
      '}',
      `function finalStep(){ lastStep(); queryExecute(${outer}select #endCheck()#${outer}); }`,
      '}',
    ];
    const source = lines.join(eol);
    return {
      name: `${sql} with ${inner} SQL and ${eol.length === 1 ? 'LF' : 'CRLF'}`,
      source,
      expected: ['beforeScan', 'afterScan', 'lastStep', ...calls, 'endCheck'].map((name) => {
        const prefix = source.slice(0, source.indexOf(name)).split('\n');
        const method = name === 'lastStep' || name === 'endCheck' ? 'finalStep' : 'check';
        return { name, line: prefix.length, column: prefix[prefix.length - 1].length, owner: `Case::${method}` };
      }),
    };
  };
  const good = ['outerOne', 'host', 'leaf', 'inTail', 'outerTwo', 'outerFun', 'midFun', 'outTail'];
  return [
    ...['\n', '\r\n'].flatMap((eol) => [
      fixture(`#host(# /* lead */ leaf(${inner})${inner})#)#`, good, neighbor, eol),
      fixture(`#host(# leaf /* mid */ (${inner})${inner})#)#`, good, neighbor, eol),
      fixture(`#host(# // lead${eol} leaf <!--- <!--- nested ---> ---> (${inner})${inner})#)#`, good, neighbor, eol),
    ]),
    // An odd hash in the damaged query pairs with one inside the next
    // comment. Blanking that hash alone can swallow the following method.
    fixture('#lost(#foo(1)#', []),
    fixture(`#lost(#foo(${inner}x${inner})#`, []),
    fixture(`#lost(#foo(${inner})${inner})# x`, []),
    fixture('#lost(#foo(', ['outerOne', 'inTail', 'outerTwo', 'midFun', 'outTail'], plain),
    fixture(`#lost(# /* # ${inner} */`, ['outerOne', 'inTail', 'outerTwo', 'outerFun', 'midFun', 'outTail']),
  ];
});

const separatorCases = ["'", '"'].flatMap((inner) => {
  const outer = inner === "'" ? '"' : "'";
  return ['\u2028', '\u2029'].flatMap((separator) => [
    `#host(#// no()${separator} leaf(${inner})${inner})#)#`,
    `#host(#leaf // no()${separator} (${inner})${inner})#)#`,
  ].map((sql, index) => {
    const source = `component { function search(){ queryExecute(${outer}SELECT #wrap(queryExecute(${inner}SELECT ${sql}${inner}))#${outer}); } }`;
    return {
      name: `U+${separator.charCodeAt(0).toString(16)} ${index === 0 ? 'before the name' : 'before the parenthesis'} with ${inner} SQL`,
      source,
      expected: ['wrap', 'host', 'leaf'].map((name) => ({
        name, line: 1, column: source.indexOf(name), owner: 'Case::search',
      })),
    };
  }));
});

const variableCases = ["'", '"'].flatMap((inner) => {
  const outer = inner === "'" ? '"' : "'";
  return [
    { sql: `#host(#id#, #leaf(${inner})${inner})#)#`, calls: ['wrap', 'host', 'leaf'], where: 'in the same host' },
    { sql: `#host(#id#)#, #second(#leaf(${inner})${inner})#)#`, calls: ['wrap', 'host', 'second', 'leaf'], where: 'in a preceding host' },
  ].map(({ sql, calls, where }) => {
    const source = `component { function search(){ queryExecute(${outer}SELECT #wrap(queryExecute(${inner}SELECT ${sql}${inner}))#${outer}); } }`;
    return {
      name: `variable ${where} with ${inner} SQL`,
      source,
      expected: calls.map((name) => ({
        name, line: 1, column: source.indexOf(name + '('), owner: 'Case::search',
      })),
    };
  });
});

const commaRecoveryCases = ["'", '"'].flatMap((quote) => {
  const opposite = quote === "'" ? '"' : "'";
  const fixture = (name: string, query: string, bodyCalls: string[], recovered: string[]) => {
    const source = [
      'component {',
      ' function start(){',
      `    beforeScan(); ${query}; afterScan();`,
      `    queryExecute(${opposite}SELECT #nextScan()#${opposite});`,
      ' }',
      ` function again(){ againScan(); queryExecute(${quote}SELECT #finalScan()#${quote}); }`,
      '}',
    ].join('\n');
    const lines = source.split('\n');
    const expected = [...bodyCalls, 'againScan', ...recovered, 'nextScan', 'finalScan'].map((name) => {
      const line = lines.findIndex((text) => text.includes(name + '('));
      const method = name === 'againScan' || name === 'finalScan' ? 'again' : 'start';
      return { name, line: line + 1, column: lines[line].indexOf(name + '('), owner: `Case::${method}` };
    });
    return { name: `${name} with ${quote} SQL`, source, expected };
  };
  const recovery = `#innerScan()#, #secondWrap(queryExecute(${quote}SELECT #hostScan(#leafScan(/* # */ 3)#)#${quote}))#, #tailScan()#`;
  const exposed = `queryExecute(${quote}SELECT #oops(#`;
  return [
    ...[
      { name: 'block comment before the comma', comment: `<!--- ${opposite} ${quote} # no() --->` },
      { name: 'line comment before the comma', comment: `// ${opposite} ${quote} # no()\n` },
    ].map(({ name, comment }) => fixture(
      name,
      `${exposed} ${comment}, ${recovery}${quote})`,
      ['beforeScan', 'afterScan'],
      ['innerScan', 'secondWrap', 'hostScan', 'leafScan', 'tailScan'],
    )),
    fixture(
      'damaged call before the comma',
      `queryExecute(${opposite}SELECT #firstWrap(${exposed}missing(/* # ${opposite} ${quote} no() */ 9), #innerScan()#${quote}), queryExecute(${quote}SELECT #hostScan(#leafScan(/* ${quote} ${opposite} # no() */ 3)#)#${quote}))#, #tailScan()#${opposite})`,
      ['beforeScan', 'queryExecute', 'firstWrap', 'tailScan', 'afterScan'],
      ['innerScan', 'hostScan', 'leafScan'],
    ),
  ];
});

const damagedBatchSiblings = ["'", '"'].flatMap((quote) => {
  const outer = quote === "'" ? '"' : "'";
  const damaged = '#oops(# SQLFUNC(#rvKeep()#,0) AS q, #)#';
  return [
    { argument: ')', sqlTail: '', tailCalls: [] },
    { argument: ')', sqlTail: ', bogusSQL(), ##hidden()##, #subTail()#', tailCalls: ['subTail'] },
    { argument: '##fake()##', sqlTail: ', #subTail()#', tailCalls: ['subTail'] },
    { argument: 'x', sqlTail: ', #subTail()#', tailCalls: ['subTail'] },
  ].map(({ argument, sqlTail, tailCalls }) => {
    const lines = [
      'component {',
      ' function start(){',
      `    rvBefore(); queryExecute(${outer}SELECT #rvOne(queryExecute(${quote}SELECT ${damaged}, #rvInner()#${quote}), queryExecute(${quote}SELECT #rvHost(#rvLeaf(${quote}${argument}${quote})#)#${sqlTail}${quote}))#, #rvTail()#${outer}); rvAfter();`,
      `    queryExecute(${outer}SELECT #rvSecond()#${outer});`,
      ' }',
      ` function again(){ rvAgain(); queryExecute(${quote}SELECT #rvFinal()#${quote}); }`,
      '}',
    ];
    return {
      name: `damaged first query in the same batch site before ${quote}${argument}${quote}${sqlTail}`,
      source: lines.join('\n'),
      expected: [
        'rvBefore', 'rvAfter', 'rvAgain', 'rvOne', 'rvKeep', 'rvInner', 'rvHost', 'rvLeaf',
        ...tailCalls, 'rvTail', 'rvSecond', 'rvFinal',
      ].map((name) => {
        const line = lines.findIndex((text) => text.includes(name + '('));
        return { name, line: line + 1, column: lines[line].indexOf(name + '('), owner: `Case::${line === 5 ? 'again' : 'start'}` };
      }),
    };
  });
});

const damagedCommentSiblings = ["'", '"'].flatMap((quote) => {
  const outer = quote === "'" ? '"' : "'";
  return [
    { sql: '#mid()#', calls: ['mid'] },
    { sql: `#host(#leaf(${quote})${quote})#)#`, calls: ['host', 'leaf'] },
  ].map(({ sql, calls }) => {
    const lines = [
      'component {',
      `function run(){ prior(); queryExecute(${outer}SELECT é💜 #leftWrap(queryExecute(${quote}select #oops(# <!--- # ${quote} ${outer} fake() ---> , sqlFunc(), #inTail()#${quote}))#, #rightWrap(queryExecute(${quote}select ${sql}${quote}))#, #outTail()#${outer}); later(); }`,
      `function other(){ finalCall(); queryExecute(${quote}select #lastLive()#${quote}); }`,
      '}',
    ];
    return {
      name: `damaged commented query before ${sql} using ${quote}`,
      source: lines.join('\n'),
      expected: ['prior', 'later', 'finalCall', 'leftWrap', 'inTail', 'rightWrap', ...calls, 'outTail', 'lastLive'].map((name) => {
        const line = lines.findIndex((text) => text.includes(name + '('));
        return { name, line: line + 1, column: lines[line].indexOf(name + '('), owner: `Case::${line === 1 ? 'run' : 'other'}` };
      }),
    };
  });
});

const damagedCommentTrailers = ["'", '"'].flatMap((quote) => {
  const outer = quote === "'" ? '"' : "'";
  return [
    { comment: `<!--- # ${quote} ${outer} fake() --->`, kind: 'CFML block comment' },
    { comment: `// # ${quote} ${outer} fake()\r\n`, kind: 'CRLF line comment' },
  ].flatMap(({ comment, kind }) => [
    { sql: '#mid()#', calls: ['mid'], kind: 'plain sibling' },
    { sql: `#host(#leaf(${quote})${quote})#)#`, calls: ['host', 'leaf'], kind: 'quoted sibling' },
  ].map(({ sql, calls, kind: sibling }) => {
    const source = [
      'component {',
      `function run(){ prior(); queryExecute(${outer}SELECT é💜 #leftWrap(queryExecute(${quote}select #oops(#xx(1) ${comment} , sqlFunc(), #inTail()#${quote}))#, #rightWrap(queryExecute(${quote}select ${sql}${quote}))#, #outTail()#${outer}); later(); }`,
      `function other(){ finalCall(); queryExecute(${quote}select #lastLive()#${quote}); }`,
      '}',
    ].join('\n');
    const filePath = 'Probe.cfc';
    const lines = source.split('\n');
    return {
      name: `damaged query with ${kind} before a ${sibling} using ${quote}`,
      source,
      filePath,
      expected: ['prior', 'leftWrap', 'inTail', 'rightWrap', ...calls, 'outTail'].map((name) => {
        const line = lines.findIndex((text) => text.includes(name + '('));
        return { name, line: line + 1, column: lines[line].indexOf(name + '('), owner: filePath };
      }),
      errors: [{
        message: 'Probe.cfc: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
        severity: 'warning',
        code: 'parse_error',
      }],
    };
  }));
});

function slashQuoteFixture(sql: string, names: string[], fileOwner?: string) {
  const source = [
    'component {',
    'function lookup(){',
    `  entryCue(); queryExecute(${sql}); exitCue();`,
    '  queryExecute("SELECT #followCue()#");',
    '}',
    "function second(){ secondCue(); queryExecute('select #finishCue()#'); }",
    '}',
  ].join('\r\n');
  const lines = source.split('\n');
  return {
    source,
    expected: names.map((name) => {
      const call = new RegExp('\\b' + name + '\\(');
      const line = lines.findIndex((line) => call.test(line));
      const owner = fileOwner ?? `Case::${['secondCue', 'finishCue'].includes(name) ? 'second' : 'lookup'}`;
      return { name, line: line + 1, column: lines[line].search(call), owner };
    }),
  };
}

const slashQuotedArguments = ["'", '"'].flatMap((inner) => {
  const outer = inner === "'" ? '"' : "'";
  return ['https://example.com', '/', '// ) with phantom()', '/*', '#dynamicCue()#'].map((value) => ({
    name: `a nested ${inner}-quoted query with a ${outer}-quoted ${value} before a sibling query`,
    ...slashQuoteFixture(
      `${outer}select #shellCue(queryExecute(${inner}select #pairCue(#leafCue(${outer}${value}${outer})#)#${inner}))# , #anotherCue(queryExecute(${inner}select #otherCue()#${inner}))#, #tailCue()#${outer}`,
      ['entryCue', 'exitCue', 'secondCue', 'shellCue', 'pairCue', 'leafCue',
        ...(value.includes('dynamicCue') ? ['dynamicCue'] : []), 'anotherCue', 'otherCue',
        'tailCue', 'followCue', 'finishCue'],
    ),
  }));
});

const damagedQuotedArguments = ["'", '"'].flatMap((quote) => {
  const other = quote === "'" ? '"' : "'";
  return [`<!--- # ${other} ${quote} --->`, '/* # */'].flatMap((comment) =>
    ['FROM t WHERE key=', '+ '].map((after) => ({
      name: `a damaged query with a ${quote}-quoted operand before ${comment} ${after}`,
      ...slashQuoteFixture(
        `${quote}select ☀️🌏 #oops(#fn(${quote}x${quote}) ${comment} ${after}#keepCue()#, #postCue()#${quote}`,
        ['entryCue', 'exitCue', 'secondCue', 'keepCue', 'postCue', 'followCue', 'finishCue'],
      ),
    })),
  );
});

const damagedOperatorTrailer = {
  name: 'a damaged nested query with a dangling operator after a line comment',
  filePath: 'Probe.cfc',
  ...slashQuoteFixture(
    `"select λ🦊 #shellCue(queryExecute('select ☀️🌏 #oops(# // # ' "\r\n FROM t WHERE key=#keepCue()#, #postCue()#'))#, #sideCue(queryExecute('select #extraCue()#'))#, #tailCue()#"`,
    ['entryCue', 'shellCue', 'keepCue', 'postCue', 'sideCue', 'extraCue', 'tailCue', 'followCue'],
    'Probe.cfc',
  ),
  errors: [{
    message: 'Probe.cfc: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
    severity: 'warning',
    code: 'parse_error',
  }],
};

const trailingArguments = [
  { comment: '/* # " \' */', tail: ', []))' },
  { comment: '// # " \'\r\n', tail: '),side())' },
  { comment: '// # " \'\r\n', tail: ', [bind()]),side())' },
].map(({ comment, tail }) => {
  const source = `component { function run(){ queryExecute('select #wrap(queryExecute("select #lost(# ${comment} + #live()#"${tail}#, #tail()#'); queryExecute("select #after()#"); } }`;
  const lines = source.split('\n');
  return {
    name: `a split query with ${comment} and trailing arguments ${tail}`,
    source,
    filePath: 'Probe.cfc',
    expected: ['wrap', 'live', 'tail'].map((name) => {
      const line = lines.findIndex((text) => text.includes(name + '('));
      return { name, line: line + 1, column: lines[line].indexOf(name + '('), owner: 'Probe.cfc' };
    }),
    errors: damagedOperatorTrailer.errors,
  };
});

const damagedArgumentSibling = {
  name: 'a damaged query with bindings and a wrapper argument before a sibling query',
  filePath: 'Probe.cfc',
  ...slashQuoteFixture(
    `"select #shellCue(queryExecute('select #oops(# // # ' " phantom()\r\n FROM t WHERE key=#keepCue()#, ##hidden()##, sqlOnly(), #postCue()#', [bindCue()]),sideCue())#, #neighborCue(queryExecute('select #extraCue()#'))#, #tailCue()#"`,
    ['entryCue', 'shellCue', 'keepCue', 'postCue', 'neighborCue', 'extraCue', 'tailCue', 'followCue'],
    'Probe.cfc',
  ),
  errors: damagedOperatorTrailer.errors,
};

const validArgumentSiblings = ["'", '"'].map((quote) => {
  const outer = quote === "'" ? '"' : "'";
  return {
    name: `intact ${quote} SQL with a quoted comma in the bindings and a wrapper argument`,
    ...slashQuoteFixture(
      `${outer}select #shellCue(queryExecute(${quote}select #keepCue()#, ##hidden()##, sqlOnly(), #postCue()#${quote}, [bindCue(${quote},${quote})]),sideCue())#, #neighborCue(queryExecute(${quote}select #extraCue()#${quote}))#, #tailCue()#${outer}`,
      ['entryCue', 'exitCue', 'secondCue', 'shellCue', 'bindCue', 'sideCue', 'keepCue', 'postCue',
        'neighborCue', 'extraCue', 'tailCue', 'followCue', 'finishCue'],
    ),
  };
});

const splitQuerySiblings = [
  { name: 'an outer SQL call', innerTail: '', bindings: '', outerTail: ', abs(1), ' },
  { name: 'an outer SQL alias', innerTail: '', bindings: '', outerTail: ' AS k, ' },
  { name: 'an inner SQL alias before a binding', innerTail: ' AS x', bindings: ', []', outerTail: ', ' },
  { name: 'quoted escaped hashes in the bindings', innerTail: '', bindings: ', [bind("##,")]', outerTail: ', ' },
].map(({ name, innerTail, bindings, outerTail }) => {
  const source = `component { function run(){ queryExecute('select é🙂 #wrap(queryExecute("select 瓜🙂 #lost(# /* # " ' */ + #live()#${innerTail}"${bindings}))#${outerTail}#tail()#'); queryExecute("select #after()#"); } }`;
  return {
    name: `a split query before ${name}`,
    source,
    filePath: 'Probe.cfc',
    expected: ['wrap', 'live', 'tail'].map((name) => ({
      name, line: 1, column: source.indexOf(name + '('), owner: 'Probe.cfc',
    })),
    errors: damagedOperatorTrailer.errors,
  };
});

const intactQuerySiblings = [
  { name: 'an outer SQL call and alias', bindings: '', outerTail: ', abs(1) AS k, ' },
  { name: 'quoted escaped hashes in the bindings', bindings: ", [bind('##,')]", outerTail: ', ' },
].map(({ name, bindings, outerTail }) => {
  const source = `component { function run(){ queryExecute("select é🙂 #wrap(queryExecute('select 瓜🙂 #host(#leaf(',')#)# AS x'${bindings}))#${outerTail}#tail()#"); queryExecute("select #after()#"); } }`;
  return {
    name: `an intact query before ${name}`,
    source,
    expected: ['wrap', ...(bindings ? ['bind'] : []), 'host', 'leaf', 'tail', 'after'].map((name) => ({
      name, line: 1, column: source.indexOf(name + '('), owner: 'Case::run',
    })),
  };
});

const cases = [
  ...validArgumentSiblings, ...intactQuerySiblings,
  ...slashQuotedArguments, ...damagedQuotedArguments,
  ...boundaryCases, ...direct, ...nested, ...siblings, ...sqlGroups, ...sqlAliases, ...followingMethods,
  ...separatorCases, ...variableCases, ...commaRecoveryCases, ...damagedBatchSiblings, ...damagedCommentSiblings,
];

interface Result {
  calls: Array<{ name: string; line: number; column: number; owner: string }>;
  errors: unknown[];
}

describe('CFML quoted arguments in nested SQL interpolation', () => {
  let results: Record<string, Result>;
  beforeAll(() => {
    // Isolate the external query scanner under the same hard deadline as cfml-query-scanner.
    const script = `
const { readFileSync } = require('fs');
const { initGrammars, loadGrammarsForLanguages } = require('./extraction/grammars.js');
const { extractFromSource } = require('./extraction/index.js');
(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  const out = {};
  for (const { name, source, filePath } of JSON.parse(readFileSync(0, 'utf8'))) {
    const { nodes, unresolvedReferences, errors } = extractFromSource(filePath, source);
    const owners = new Map(nodes.map(n => [n.id, n.qualifiedName]));
    out[name] = {
      calls: unresolvedReferences.filter(r => r.referenceKind === 'calls').map(r => ({
        name: r.referenceName, line: r.line, column: r.column, owner: owners.get(r.fromNodeId),
      })),
      errors,
    };
  }
  process.stdout.write(JSON.stringify(out));
})();
`;
    const input = [
      ...cases.map(({ name, source }) => ({ name, source, filePath: 'Case.cfc' })),
      ...damagedCommentTrailers, damagedOperatorTrailer, ...trailingArguments, damagedArgumentSibling, ...splitQuerySiblings,
    ];
    const child = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script], {
      input: JSON.stringify(input),
      cwd: path.resolve(__dirname, '../dist'), encoding: 'utf8', timeout: 20_000,
    });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    results = JSON.parse(child.stdout);
  }, 30_000);

  it.each(cases)('keeps calls, positions and owners for $name', ({ name, expected }) => {
    expect(results[name]).toEqual({ calls: expected, errors: [] });
  });

  it.each([...damagedCommentTrailers, damagedOperatorTrailer, ...trailingArguments, damagedArgumentSibling, ...splitQuerySiblings])('keeps file-owned calls, positions and warnings for $name', ({ name, expected, errors }) => {
    expect(results[name]).toEqual({ calls: expected, errors });
  });
});
