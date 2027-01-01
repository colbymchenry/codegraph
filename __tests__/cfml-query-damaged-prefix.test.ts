import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

function read(source: string) {
  const result = extractFromSource('Ledger.cfc', source);
  const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
  return {
    errors: result.errors,
    methods: result.nodes.filter(node => node.kind === 'method').map(node => node.name),
    calls: result.unresolvedReferences.map(ref => [
      ref.referenceKind, ref.referenceName, ref.line, ref.column, owners.get(ref.fromNodeId),
    ]),
  };
}

describe.each([
  ['LF', '\n', '"', "'"],
  ['CRLF', '\r\n', "'", '"'],
])('nested SQL after a broken operand with %s lines', (_, eol, outer, inner) => {
  it('retains both wrappers and sibling calls when the operand ends at a comma after a comment hash', () => {
    const damaged = '#damaged(#halfOpen(2) /* # */ ';
    const source = [
      'component {',
      ` function work(){ beforeWork(); queryExecute(${outer}select 😀 ` +
        `#traceLeft(queryExecute(${inner}select ${damaged}, sqlOnly(), #active()#${inner}))#, ` +
        `#traceRight(queryExecute(/**/${inner}select ##escaped()##, #compute(/* # ghost() */ charge())#, #afterTax()#${inner}))#, ` +
        `#lastSql()#${outer}); kept(); }`,
      ' function later(){ done(); } }',
    ].join(eol);
    const lines = source.split(eol);
    const calls = [
      'beforeWork', 'kept', 'done', 'traceLeft', 'active', 'traceRight', 'compute', 'charge', 'afterTax', 'lastSql',
    ].map(name => {
      const row = name === 'done' ? 2 : 1;
      return ['calls', name, row + 1, lines[row].indexOf(name + '('), row === 2 ? 'Ledger::later' : 'Ledger::work'];
    });
    const expected = { errors: [], methods: ['work', 'later'], calls };
    expect(read(source.replace(damaged, ' '.repeat(damaged.length)))).toEqual(expected);
    expect(read(source)).toEqual(expected);
    expect(read(source.replace('/**/', '    '))).toEqual(expected);
  });

  it('keeps commas in call arguments and after a completed hash operand', () => {
    const source = [
      'component {',
      ` function work(){ queryExecute(${outer}select #wrap(queryExecute(${inner}select ` +
        `#pair(#first(/* # */ 2, tax()) + fee()#, second(<!--- #ghost()# ---> 3, rate()))#, ` +
        `sqlOnly(), ##escaped()##, #tail()#${inner}))#, #outside()#${outer}); }`,
      '}',
    ].join(eol);
    expect(read(source)).toEqual({
      errors: [],
      methods: ['work'],
      calls: ['wrap', 'pair', 'first', 'tax', 'fee', 'second', 'rate', 'tail', 'outside'].map(name => [
        'calls', name, 2, source.split(eol)[1].indexOf(name + '('), 'Ledger::work',
      ]),
    });
  });

  it('keeps SQL between a stranded hash operand and the next interpolation out of the calls', () => {
    const source = [
      'component {',
      ` function work(){ beforeWork(); queryExecute(${outer}SELECT ` +
        `#sink0(queryExecute(/**/${inner}SELECT #total(/* # */ net())#, #finalCall()#${inner}))#, ` +
        `#sink1(queryExecute(${outer}SELECT #other(/*#*/ unit())#${outer}))#, ` +
        `#sink2(queryExecute(${inner}SELECT #damaged(#halfOpen(1)#, sqlOnly(), #live()#${inner}))#, ` +
        `#outerCall()#${outer}); kept(); }`,
      ' function later(){ done(); } }',
    ].join(eol);
    // The outer parse still ends in error. Only expressions inside its recovered
    // query token can be read, with their original file owner and coordinates.
    const result = read(source);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'parse_error', severity: 'warning' })]);
    expect(result.methods).toEqual([]);
    expect(result.calls).toEqual([
      'beforeWork', 'other', 'unit', 'sink0', 'total', 'net', 'finalCall', 'live', 'outerCall',
    ].map(name => ['calls', name, 2, source.split(eol)[1].indexOf(name + '('), 'Ledger.cfc']));
    expect(read(source.replace('/**/', '    '))).toEqual(result);
  });

  it('keeps a following statement separate from an unfinished hash operand', () => {
    const source = [
      'component {',
      ` function work(){ beforeWork(); queryExecute \t(${inner}SELECT #damaged(#halfOpen(1)#, sqlOnly(), #live()#${inner}); ` +
        `queryExecute \t(/**/${inner}SELECT #total(/* # */ net())#, #finalCall()#${inner}); ` +
        `queryExecute \t(${outer}SELECT #other(/*#*/ unit())#${outer}); kept(); }`,
      ' function later(){ done(); } }',
    ].join(eol);
    const result = read(source);
    expect(result.errors).toEqual([]);
    expect(result.methods).toEqual(['work', 'later']);
    const line = source.split(eol)[1];
    expect(result.calls).toContainEqual(['calls', 'finalCall', 2, line.indexOf('finalCall('), 'Ledger::work']);
    expect(result.calls).toContainEqual(['calls', 'live', 2, line.indexOf('live('), 'Ledger::work']);
    expect(result.calls.map(call => call[1])).not.toContain('sqlOnly');
  });
});
