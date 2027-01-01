import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfscript']);
});

type ExpectedCall = string | [name: string, expression: string];

function check(inner: string, sql: string, names: ExpectedCall[], outer = inner === "'" ? '"' : "'") {
  const source = [
    'component {',
    '  function run() {',
    `    queryExecute(${outer}SELECT 🐱 #wrap(queryExecute(${inner}SELECT é🙂 ${sql}, sqlOnly(), ##hidden()##, #tail()#${inner}))#, #outside()#${outer});`,
    '  }',
    '  function later() { lastCall(); }',
    '}',
  ].join('\r\n');
  const result = extractFromSource('Query.cfc', source);
  const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
  const calls = result.unresolvedReferences.filter(ref => ref.referenceKind === 'calls')
    .map(ref => [ref.referenceName, ref.line, ref.column, owners.get(ref.fromNodeId)]);
  const lines = source.split('\r\n');
  // The script walk visits the later method before scanning query expressions.
  const expected = ['lastCall', 'wrap', ...names, 'tail', 'outside'].map(call => {
    // A method reference points to the start of its receiver.
    const [name, expression] = typeof call === 'string' ? [call, call + '('] : call;
    const row = lines.findIndex(line => line.includes(expression));
    return [name, row + 1, lines[row].indexOf(expression), name === 'lastCall' ? 'Query::later' : 'Query::run'];
  });
  expect({ calls, errors: result.errors }).toEqual({ calls: expected, errors: [] });
}

describe.each(["'", '"'])('CFML operands inside %s-quoted nested SQL', (q) => {
  it.each([
    'code', 'code.id', 'code[1]', 'code[1].id', 'rows[keys[i]][2]',
    'uid & k', 'uid+k', 'uid * 2', 'rows[1].id & suffix',
    ' code \t/* #ghost()# */ [ index ] ', 'uid & // #ghost()#\r\n k',
  ])('keeps calls after #%s# and a quoted parenthesis', (operand) => {
    check(q, `#host(#${operand}#, #leaf(${q})${q})#)#`, ['host', 'leaf']);
  });

  it('keeps a call on the right of an operator before a quoted argument', () => {
    check(q, `#host(#n + fetchKey()#, #leaf(${q})${q})#)#`, ['host', 'fetchKey', 'leaf']);
  });

  it.each([
    ['a[b](x)', 'a[b]'],
    ['array[1].calc(col)', 'calc'],
    ['dbo .calc(col)', 'dbo.calc'],
    ['calc(col) EQ key', 'calc'],
    ['dbo.calc(col) EQ key', 'dbo.calc'],
  ])('keeps the call in #%s# before a quoted argument', (operand, name) => {
    check(q, `#host(#${operand}#, #leaf(${q})${q})#)#`, ['host', [name, operand], 'leaf']);
  });

  it.each([
    'x + y', 'x - abs(col)', 'items[col] - abs(col)', 'x * COALESCE(1,0)', 'x - abs(round(col))',
    'dbo.[calc](col)', 'mydb.[dbo].calc(col)', 'a[b](x)', 'array[1].calc(col)',
    'dbo .calc(col)', 'dbo /* skip */ .calc(col)', 'dbo.[calc](col) + SUM(y)',
  ])(
    'recovers a live SQL interpolation after %s and an unfinished operand', (expression) => {
      const sql = `#oops(# ${expression} FROM t <!--- #rescue()# ---> LIMIT #)#`;
      check(q, sql, ['rescue']);
      check(q, sql, ['rescue'], q);
    },
  );

  it('distinguishes escaped hashes from live calls after a subscript', () => {
    check(q, `#host(#code[1]#, #<!--- #ghost()# ---> leaf(${q}it${q}${q}s ##fake()## #real()#${q})#)#`,
      ['host', 'leaf', 'real']);
  });

  it('keeps the next interpolation when both queries share a quote', () => {
    check(q, `#host(#code[1]#)#, #pair(#leaf(${q})${q})#)#`, ['host', 'pair', 'leaf'], q);
  });

  it('preserves an argument using the other quote', () => {
    const other = q === "'" ? '"' : "'";
    check(q, `#host(#code[1]#, #leaf(${other})${other})#)#`, ['host', 'leaf']);
  });

  it.each(['code[1', 'uid &', 'code[1] FROM data'])('recovers after an unfinished operand %s', (operand) => {
    check(q, `#oops(#${operand}, COALESCE(#live()#, 0)`, ['live']);
  });
});
