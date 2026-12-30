import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction';
import { maskCfmlQueryCommentHashes } from '../src/extraction/cfml-interpolation';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfscript']);
});

function read(source: string) {
  const result = extractFromSource('Query.cfc', source);
  const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
  return {
    nodes: result.nodes.map((node) => [node.kind, node.qualifiedName]),
    calls: result.unresolvedReferences.filter((reference) => reference.referenceKind === 'calls')
      .map(({ referenceName, line, column, fromNodeId }) => ({
        name: referenceName, line, column, owner: owners.get(fromNodeId),
      })),
    errors: result.errors,
  };
}

function checkQuery(source: string, queryCalls = ['wrap', 'deep', 'arg', 'tail']) {
  const lines = source.split(/\r?\n/);
  const call = (name: string, method: string) => {
    const row = lines.findIndex((line) => line.includes(name + '('));
    return { name, line: row + 1, column: lines[row].indexOf(name + '('), owner: `Query::${method}` };
  };
  expect(read(source)).toEqual({
    nodes: [
      ['file', 'Query.cfc'], ['class', 'Query.cfc::Query'], ['method', 'Query::run'], ['method', 'Query::later'],
    ],
    calls: [call('lastCall', 'later'), ...queryCalls.map((name) => call(name, 'run'))],
    errors: [],
  });
}

describe('CFML nested query hash operands', () => {
  it('keeps calls in order when an inner operand contains a block comment with a hash', () => {
    const query = (comment: string) =>
      `component { function run() { queryExecute("select #wrap(queryExecute('select #deep(#arg(${comment} 2)#)#'))#, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(query('       '));
    checkQuery(query('/* # */'));
  });

  it('keeps both methods and source positions with a nested CFML comment and escaped SQL hashes', () => {
    const query = (comment: string) => [
      'component {',
      '  function run() {',
      `    queryExecute('select é😀 ##hidden()##, #wrap(queryExecute("select é😀`,
      `      #deep(#arg(${comment} 2)#)#"))#, #tail()#');`,
      '  }',
      '  function later() { lastCall(); }',
      '}',
    ].join('\r\n');
    const comment = `<!--- # ' <!--- #ghost()#\r\n é😀 ---> " --->`;
    checkQuery(query(comment.replace(/[^\r\n]/g, ' ')));
    checkQuery(query(comment));
  });

  it.each(['', '/* # */ 2'])('recovers an unfinished inner operand before a later expression with arguments %j', (tailArgs) => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #bad(# FROM things'))#, #tail(${tailArgs})#"); } function later(){ lastCall(); } }`;
    checkQuery(source, ['wrap', 'tail']);
  });

  it.each([
    ['FROM t LIMIT ?', '', ['wrap', 'tail']],
    ['FROM t', ' /* ok */ ', ['wrap', 'tail']],
    ['FROM t', ' // ok\r\n', ['wrap', 'tail']],
    ['FROM t', ' <!--- ok ---> ', ['wrap', 'tail']],
    ['FROM t WHERE id IN (##escaped()##, #live()#)', '', ['wrap', 'live', 'tail']],
    ['FROM stuff <!--- #live()# ---> LIMIT #also()#', '', ['wrap', 'live', 'also', 'tail']],
  ] as const)('recovers nested query SQL %j before trailing text %j', (sql, trailing, calls) => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #bad(# ${sql}'${trailing}))#, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source, [...calls]);
  });

  it.each([
    ["", "", ['wrap', 'live', 'survivor', 'tail']],
    ["'https://example.org', ", "", ['wrap', 'live', 'survivor', 'tail']],
    ["", ", #other(queryExecute('select #deep(#arg(/* # */ 2)#)#'))#", ['wrap', 'live', 'survivor', 'other', 'deep', 'arg', 'tail']],
  ] as const)('recovers SQL before a coincidental closing group with prefix %j and sibling %j', (prefix, sibling, calls) => {
    const sql = '#bad(# FROM data <!--- #live()# ---> LIMIT #)#, #survivor()#';
    const source = `component { function run() { queryExecute("select ${prefix}#wrap(queryExecute('select ${sql}'))#${sibling}, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source, [...calls]);
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('/* # */', '/*   */'));
  });

  it('keeps an operand comment shielded between the hash and the call', () => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #deep(#<!--- #ghost()# ---> arg()#)#'))#, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source);
    expect(maskCfmlQueryCommentHashes(source)).toBe(source.replace('#ghost()#', ' ghost() '));
  });

  it('recovers a damaged inner query alongside a valid commented operand', () => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #bad(# FROM t LIMIT ?'))#, #deep(queryExecute('select #arg(#inner(/* # */ 2)#)#'))#, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source, ['wrap', 'deep', 'arg', 'inner', 'tail']);
  });

  it.each([
    ['LIMIT ?', '', ['wrap', 'pair', 'tail']],
    ['WHERE id IN (##escaped()##, #live()#)', '', ['wrap', 'pair', 'live', 'tail']],
    ['LIMIT ?', ", #more(queryExecute('select #bad(# FROM t LIMIT ?'))#", ['wrap', 'pair', 'more', 'tail']],
  ] as const)('preserves calls after independently damaged inner queries %j %j', (sql, extra, calls) => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #bad(# FROM t LIMIT ?'))#, #pair(queryExecute('select #bad(# FROM t ${sql}'))#${extra}, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source, [...calls]);
  });

  it.each(['', ' /* unrelated */'])('keeps the parent calls for a comment-free same-quote operand with outer trivia %j', (trivia) => {
    const source = [
      'component {',
      `  function run() {${trivia}`,
      `    queryExecute("select #wrap(queryExecute('select #deep(#arg(')')#)#'))#, #tail()#");`,
      '  }',
      '  function later() { lastCall(); }',
      '}',
    ].join('\r\n');
    checkQuery(source, ['wrap', 'deep', 'arg', 'tail']);
  });

  it.each([
    ["'https://example.org', ", '', '', ['tail']],
    ['/* hint */ ', '', '', ['tail']],
    ['', '/* hint */ ', '', ['tail']],
    ['', '', ', #extra(/* routine */ 4)#', ['extra', 'tail']],
    ['', '', ", #extra(queryExecute('select #pair(#item(/* # */ 4)#)#'))#", ['extra', 'pair', 'item', 'tail']],
  ] as const)('keeps unrelated markers in outer SQL %j, inner SQL %j and siblings %j local', (prefix, inner, sibling, calls) => {
    const source = [
      'component {',
      '  function run() {',
      `    queryExecute("select ${prefix}#wrap(queryExecute('select ${inner}#deep(#arg(')')#)#'))#${sibling}, #tail()#");`,
      '  }',
      '  function later() { lastCall(); }',
      '}',
    ].join('\r\n');
    checkQuery(source, ['wrap', 'deep', 'arg', ...calls]);
  });

  it('keeps nested punctuation when the argument and its SQL use different quotes', () => {
    const source = `component { function run() { queryExecute("select #wrap(queryExecute('select #deep(#arg(")", ",")#)#'))#, #tail()#"); } function later(){ lastCall(); } }`;
    checkQuery(source);
  });

  it('keeps closing parentheses and commas inside a single-quoted operand argument', () => {
    const source = `component { function run() { queryExecute('select #wrap(queryExecute("select #deep(#arg(')', ',', /* # */ 2)#)#"))#, #tail()#'); } function later(){ lastCall(); } }`;
    checkQuery(source);
  });

  it('shields only delimiters in the inner operand comment', () => {
    const code = (comment: string) =>
      `queryExecute("select ##hidden()##, #wrap(queryExecute('select #deep(#arg(${comment} 2)#)#'))#, #tail()#");`;
    const comment = `/* # ' " 😀 */`;
    expect(maskCfmlQueryCommentHashes(code(comment))).toBe(code(comment.replace(/[#'"]/g, ' ')));
  });
});
