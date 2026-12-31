import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { maskCfmlQueryCommentHashes } from '../src/extraction/cfml-interpolation';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

function calls(source: string, methods?: string[]) {
  const result = extractFromSource('Nested.cfc', source);
  expect(result.errors).toEqual([]);
  if (methods) {
    expect(result.nodes.filter((node) => node.kind === 'method').map((node) => node.name)).toEqual(methods);
  }
  const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
  return result.unresolvedReferences.map((ref) => ({
    kind: ref.referenceKind, name: ref.referenceName, line: ref.line, column: ref.column,
    owner: owners.get(ref.fromNodeId),
  }));
}

function expectCalls(source: (prefix: string) => string, comment: string, names: string[]) {
  const lines = source(comment).split('\n');
  const expected = names.map((name) => {
    const row = lines.findIndex((line) => line.includes(name + '('));
    return { kind: 'calls', name, line: row + 1, column: lines[row].indexOf(name + '('), owner: 'Nested::run' };
  });
  expect(calls(source(comment.replace(/[^\r\n]/g, ' ')))).toEqual(expected);
  expect(calls(source(comment))).toEqual(expected);
}

describe('comments before the SQL argument to queryExecute', () => {
  it.each([
    ['/* hint */', '\n', "'"],
    [' /* é😀 " # ignored() */ ', '\r\n', '"'],
    ['// hint\n  ', '\n', '"'],
    ['/* a */ // b\r\n  /* c */', '\r\n', "'"],
  ])('shields a comment hash in a wrapped query after %j', (comment, eol, quote) => {
    const source = (prefix: string) => [
      'component {',
      '  function run() {',
      `    wrap(queryExecute(${prefix}${quote}select sqlOnly(), #deep(/* # ghost() */ live())#, #tail()#${quote}));`,
      '  }',
      '}',
    ].join(eol);
    expectCalls(source, comment, ['wrap', 'deep', 'live', 'tail']);
  });

  it.each([
    ['/* hint */', '\n', '"', "'"],
    ['/* é😀 ignored() */', '\r\n', "'", '"'],
    ['// hint\n  ', '\n', "'", '"'],
    ['/* hint */ // ignored()\r\n  ', '\r\n', '"', "'"],
  ])('reads nested SQL after %j like equal-width whitespace', (comment, eol, outer, inner) => {
    const source = (prefix: string) => [
      'component {',
      '  function run() {',
      `    queryExecute(${outer}select #wrap(queryExecute(${prefix}${inner}select sqlOnly(), ##escaped()##, #deep()#${inner}))#, #tail()#${outer});`,
      '  }',
      '}',
    ].join(eol);
    expectCalls(source, comment, ['wrap', 'deep', 'tail']);
  });

  it('preserves calls after a damaged query with an unclosed nested operand', () => {
    const source = 'component { function task(){ queryExecute("select #a(#b(1#, #c#"); ' +
      'otherStore(queryExecute(/**/"select #f(/* # */ live())#")); kept(); } ' +
      'function finalAction(){ done(); } }';
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
    expect(calls(source)).toEqual([
      { kind: 'calls', name: 'kept', line: 1, column: source.indexOf('kept('), owner: 'Nested::task' },
      { kind: 'calls', name: 'done', line: 1, column: source.indexOf('done('), owner: 'Nested::finalAction' },
    ]);
  });

  it('keeps masking the next query after a damaged SQL literal with a leading comment', () => {
    const source = 'component { function task(){ queryExecute(/* yes */"select #oops(# END"); ' +
      "otherStore(queryExecute('select #f(/* # */ live())#')); kept(); } " +
      'function finalAction(){ done(); } }';
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('/* # */', '/*   */'));
    expect(calls(source)).toEqual(['otherStore', 'kept', 'done', 'f', 'live'].map((name) => ({
      kind: 'calls', name, line: 1, column: source.indexOf(name + '('),
      owner: name === 'done' ? 'Nested::finalAction' : 'Nested::task',
    })));
  });

  it('preserves the surrounding methods when a masked query precedes a damaged literal', () => {
    const source = "component { function task(){ queryExecute(/**/'select #f(/* # */ live())#'); " +
      "queryExecute('select #a(#b(1#, #c#'); kept(); } function finalAction(){ done(); } }";
    expect(calls(source, ['task', 'finalAction'])).toEqual([
      { kind: 'calls', name: 'kept', line: 1, column: 115, owner: 'Nested::task' },
      { kind: 'calls', name: 'done', line: 1, column: 149, owner: 'Nested::finalAction' },
      { kind: 'calls', name: 'f', line: 1, column: 55, owner: 'Nested::task' },
      { kind: 'calls', name: 'live', line: 1, column: 65, owner: 'Nested::task' },
    ]);
  });

  it('preserves calls across bounded sites after a damaged nested query', () => {
    const source = `component { function task(){ queryExecute("select #firstCall(queryExecute('select #a(#b(1#, #c#'))#, ` +
      `#secondCall(queryExecute(/**/'select #f(/* # */ live())#'))#, #lastCall()#"); kept(); } ` +
      'function finalAction(){ done(); } }';
    expect(calls(source, ['task', 'finalAction'])).toEqual([
      { kind: 'calls', name: 'kept', line: 1, column: 179, owner: 'Nested::task' },
      { kind: 'calls', name: 'done', line: 1, column: 213, owner: 'Nested::finalAction' },
      { kind: 'calls', name: 'firstCall', line: 1, column: 51, owner: 'Nested::task' },
      { kind: 'calls', name: 'lastCall', line: 1, column: 164, owner: 'Nested::task' },
    ]);
  });

  describe.each([
    ['"', "'"],
    ["'", '"'],
  ])('recovers damaged nested SQL with outer quote %s', (outer, inner) => {
    it.each([
      { damagedComment: '/**/', nextComment: '', line: 2, active: 133, last: 263, kept: 277 },
      { damagedComment: '/**/', nextComment: '/**/', line: 2, active: 133, last: 267, kept: 281 },
      {
        damagedComment: ' /* 🪴 # ghost() é */ // more\r\n /* ? */ ', nextComment: '',
        line: 3, active: 61, last: 191, kept: 205,
      },
      {
        damagedComment: ' /* 🪴 # ghost() é */ // more\r\n /* ? */ ', nextComment: '/**/',
        line: 3, active: 61, last: 195, kept: 209,
      },
    ])('preserves the original calls with $damagedComment and $nextComment', ({
      damagedComment, nextComment, line, active, last, kept,
    }) => {
      const source = [
        'component {',
        ` function work(){ beforeWork(); queryExecute(${outer}select #traceLeft(queryExecute(${damagedComment}` +
          `${inner}select #damaged(#halfOpen(2) /* # */ , sqlOnly(), #active()#${inner}))#, ` +
          `#traceRight(queryExecute(${nextComment}${inner}select sqlOnly(), ##escaped()##, ` +
          `#compute(/* # ghost() */ charge())#, #afterTax()#${inner}))#, #lastSql()#${outer}); kept(); }`,
        ' function later(){ done(); } }',
      ].join('\r\n');
      expect(calls(source, ['work', 'later'])).toEqual([
        { kind: 'calls', name: 'beforeWork', line: 2, column: 18, owner: 'Nested::work' },
        { kind: 'calls', name: 'kept', line, column: kept, owner: 'Nested::work' },
        { kind: 'calls', name: 'done', line: line + 1, column: 19, owner: 'Nested::later' },
        { kind: 'calls', name: 'traceLeft', line: 2, column: 54, owner: 'Nested::work' },
        { kind: 'calls', name: 'active', line, column: active, owner: 'Nested::work' },
        { kind: 'calls', name: 'lastSql', line, column: last, owner: 'Nested::work' },
      ]);
    });
  });

  it('preserves later calls when direct SQL recovery reaches a malformed leading-comment literal', () => {
    const source = [
      'component {',
      '  function debit() {',
      '    tapIn();',
      '    queryExecute(/**/"select #broken(##");',
      "    queryExecute(/**/'select #field(/*#*/ cash())#');",
      '    queryExecute("select #legacy(/*#*/ pending())#");',
      '    tapOut();',
      '  }',
      '  function audit() {',
      '    farewell();',
      '  }',
      '}',
    ].join('\n');
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
    const result = extractFromSource('Nested.cfc', source);
    expect(result.errors.map((error) => error.message)).toEqual([
      expect.stringContaining('parse produced no symbols (tree has errors)'),
    ]);
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(['Nested.cfc']);
    const owner = result.nodes[0].id;
    expect(result.unresolvedReferences.map((ref) =>
      [ref.referenceName, ref.line, ref.column, ref.referenceKind, ref.fromNodeId].join('|'),
    ).sort()).toEqual([
      `legacy|6|26|calls|${owner}`,
      `pending|6|39|calls|${owner}`,
      `tapIn|3|4|calls|${owner}`,
    ]);
  });

  it.each([false, true])('replays independent bounds with the damaged site first set to %s', (damagedFirst) => {
    const commented = "(queryExecute(/**/'select #f(/* # */ live())#'));\n";
    const damaged = "(queryExecute('select #a(#b(1#, #c#'));\n";
    const ordinary = "(queryExecute('select #tail(/* # */ stillLive())#'));\n";
    const sites = damagedFirst ? [damaged, commented, ordinary] : [commented, damaged, ordinary];
    let start = 0;
    const bounds = sites.map((site) => {
      const end = start + site.length;
      const bound = { start, end };
      start = end;
      return bound;
    });
    const source = sites.join('');
    expect(maskCfmlQueryCommentHashes(source, bounds)).toBe(
      source.replace('/* # */ stillLive()', '/*   */ stillLive()'),
    );
  });

  it('discards earlier tentative masks when the final query is unfinished', () => {
    const source = "queryExecute(/**/'select #f(/* # */ live())#'); queryExecute('select #unfinished";
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
  });

  it('shields a hash in an argument comment inside the query', () => {
    const source = `queryExecute(/* hint */ "select #wrap(/* # ignored() */ live())#");`;
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('# ignored()', '  ignored()'));
  });

  it.each([
    `queryExecute(/* no end "select #wrap(# live())#");`,
    `queryExecute(/* hint */ "select #wrap(/* # */ live())#`,
    `db.queryExecute(/* hint */ "select #wrap(/* # */ live())#");`,
    `queryExecute(/* hint */ variable, "select #wrap(/* # */ live())#");`,
    `other(/* hint */ "select #wrap(/* # */ live())#");`,
  ])('leaves non-query and incomplete input unchanged in %s', (source) => {
    expect(maskCfmlQueryCommentHashes(source)).toBe(source);
  });
});
