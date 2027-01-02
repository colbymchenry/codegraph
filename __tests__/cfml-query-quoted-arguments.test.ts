import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction/tree-sitter';

const file = 'Bookings.cfc';
const nativeAvailable = process.env.CODEGRAPH_KERNEL !== '0' &&
  (!!getKernel() || process.env.CODEGRAPH_KERNEL_EXPECT === '1');

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml']);
});

afterEach(() => vi.unstubAllEnvs());

describe.each(['fallback', 'native'])('CFML quoted interpolation arguments (%s)', route => {
  const native = route === 'native';
  const check = it.skipIf(native && !nativeAvailable);

  function read(source: string) {
    vi.stubEnv('CODEGRAPH_KERNEL', native ? '1' : '0');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
    const result = native
      ? tryKernelExtract(file, source, 'cfml', 'cfml')
      : extractFromSource(file, source, 'cfml');
    if (!result) throw new Error('CFML native extraction deferred');
    const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
    return {
      owners: [...owners.values()],
      errors: result.errors,
      references: result.unresolvedReferences.map(ref => ({
        name: ref.referenceName, kind: ref.referenceKind, owner: owners.get(ref.fromNodeId),
        line: ref.line, column: ref.column,
      })).sort((a, b) => a.line - b.line || a.column - b.column),
    };
  }

  check.each([
    { label: 'another query', text: '); queryExecute(', comment: '/* # */', arg: '' },
    { label: 'a binding', text: ', [fakeIt()]); queryExecute(', comment: '/* # comment */', arg: '"arg"' },
    {
      label: 'a method declaration', text: ', [fakeIt()]); keepIt(); } function nextThing(){ queryExecute(',
      comment: '/* #funcIt() */', arg: '',
    },
  ])('keeps $label inside the first argument of fmtIt', ({ text, comment, arg }) => {
    const make = (quote: string) => [
      'component {',
      ' function make(){ startIt("🦉"); queryExecute/**/("#fmtIt(/* # */' +
        quote + text + quote + ', ' + comment + ' liveIt(' + arg + '))#", [chargeIt()]); nextIt(); }',
      ' function save(){ finishIt(); }',
      '}',
    ].join('\r\n');
    const source = make('"');
    const lines = source.split('\r\n');
    const expected = {
      owners: [file, 'Bookings.cfc::Bookings', 'Bookings::make', 'Bookings::save'],
      errors: [],
      references: ['startIt', 'fmtIt', 'liveIt', 'chargeIt', 'nextIt', 'finishIt'].map(name => {
        const line = name === 'finishIt' ? 3 : 2;
        return {
          name, kind: 'calls', owner: line === 3 ? 'Bookings::save' : 'Bookings::make',
          line, column: lines[line - 1]!.indexOf(name + '('),
        };
      }),
    };
    // Changing only the inner delimiter leaves the SQL and every call site intact.
    expect(read(make("'"))).toEqual(expected);
    expect(read(source.replace('/**/', '    '))).toEqual(expected);
    expect(read(source)).toEqual(expected);
  });

  check('retains a separate query after an unfinished interpolation when the SQL starts with a comma', () => {
    const source = 'component { function make(){ startIt("🦉"); queryExecute/**/("#fmtIt(/* # */", [billIt()]); ' +
      'keepIt(); } function nextThing(){ queryExecute(", id()) ##fake()##, #fmt2(/* # */ valueIt())#", ' +
      '[chargeIt()]); nextIt(); } function save(){ finishIt(); } }';
    const calls = (method: string, ...names: string[]) => names.map(name => ({
      name, kind: 'calls', owner: 'Bookings::' + method, line: 1, column: source.indexOf(name + '('),
    }));
    // The unclosed hash in make leaves an ordinary call in nextThing.
    expect(read(source)).toEqual({
      owners: [file, 'Bookings.cfc::Bookings', 'Bookings::make', 'Bookings::nextThing', 'Bookings::save'],
      errors: [],
      references: [
        ...calls('make', 'startIt', 'billIt', 'keepIt'),
        ...calls('nextThing', 'queryExecute', 'fmt2', 'valueIt', 'chargeIt', 'nextIt'),
        ...calls('save', 'finishIt'),
      ],
    });
  });

  function reports(prefix: string, quote: string, tail = 'priceIt()') {
    return [
      'component {',
      ' function sales(){ queryExecute/**/("#' + prefix + '/* # note */", [valueIt()]); auditIt(); }',
      " function costs(){ queryExecute('SELECT id FROM products WHERE id = ?', [pickIt()]); logIt(" + quote + ', // #sumIt(',
      ' ' + tail + ')#' + quote + '); afterIt(); }',
      ' function publish(){ publishIt(); }',
      '}',
    ].join('\r\n');
  }

  check.each([
    { prefix: 'enabled ? fmtIt(', tail: 'priceIt()' },
    { prefix: 'fmtIt(enabled ? chooseIt(), ', tail: 'priceIt()' },
    { prefix: 'fmtIt(', tail: 'priceIt(enabled ? fee)' },
    { prefix: 'NoT & fmtIt(', tail: 'priceIt()' },
    { prefix: 'fmtIt(not, ', tail: 'priceIt()' },
    { prefix: 'fmtIt(NOT(), ', tail: 'priceIt()' },
    { prefix: 'fmtIt(', tail: 'priceIt(not)' },
    { prefix: 'fmtIt(', tail: 'priceIt(/* mode */ NoT)' },
    { prefix: 'fmtIt(', tail: 'NOT()' },
    { prefix: 'var(', tail: 'priceIt()' },
    { prefix: 'VaR & fmtIt(', tail: 'priceIt()' },
    { prefix: 'ReQuIrEd(', tail: 'priceIt()' },
    { prefix: 'required & fmtIt(', tail: 'priceIt()' },
    { prefix: 'function(', tail: 'priceIt()' },
    { prefix: 'FuNcTiOn & fmtIt(', tail: 'priceIt()' },
    { prefix: 'fmtIt(function, ', tail: 'priceIt()' },
    { prefix: 'fmtIt(FUNCTION(), ', tail: 'priceIt()' },
    { prefix: 'fmtIt(', tail: 'function()' },
    { prefix: 'fmtIt(', tail: 'fUnCtIoN(fee)' },
    { prefix: 'fmtIt(', tail: 'priceIt(function)' },
    { prefix: 'fmtIt(', tail: 'priceIt(1, Function, region)' },
  ])('preserves costs and its SQL binding for incomplete #$prefix ... $tail', ({ prefix, tail }) => {
    const source = reports(prefix, '"', tail);
    const lines = source.split('\r\n');
    const calls = (method: string, line: number, ...names: string[]) => names.map(name => ({
      name, kind: 'calls', owner: 'Bookings::' + method, line, column: lines[line - 1]!.indexOf(name + '('),
    }));
    const expected = {
      owners: [file, 'Bookings.cfc::Bookings', 'Bookings::sales', 'Bookings::costs', 'Bookings::publish'],
      errors: [],
      references: [
        ...calls('sales', 2, 'valueIt', 'auditIt'),
        ...calls('costs', 3, 'pickIt', 'logIt', 'sumIt'),
        ...calls('costs', 4, ...(tail.startsWith('priceIt') ? ['priceIt'] : []), 'afterIt'),
        ...calls('publish', 5, 'publishIt'),
      ],
    };
    // Changing only logIt's delimiters makes the separate methods unambiguous.
    expect(read(reports(prefix, "'", tail))).toEqual(expected);
    expect(read(source)).toEqual(expected);
  });

  check('keeps costs when a middle argument is a bare NOT', () => {
    const source = reports('fmtIt(', '"', 'priceIt(1, NoT, region)');
    const broken = '#fmtIt(/* # note */';
    const repaired = read(source.replace(broken, '?'.padEnd(broken.length)));
    expect(repaired.owners).toContain('Bookings::costs');
    expect(repaired.references.filter(ref => ref.owner === 'Bookings::costs').map(ref => ref.name))
      .toEqual(['pickIt', 'logIt', 'sumIt', 'priceIt', 'afterIt']);
    expect(read(source)).toEqual(repaired);
  });

  check.each([
    { prefix: 'enabled & fmtIt(', tail: 'priceIt()', inner: [] },
    { prefix: 'variable & fmtIt(required, ', tail: 'priceIt(var)', inner: [] },
    { prefix: 'requiredId & fmtIt(var(), ', tail: 'priceIt(required)', inner: ['var'] },
    { prefix: 'fmtIt(value(), ', tail: 'priceIt()', inner: ['value'] },
    { prefix: 'notice & fmtIt(', tail: 'priceIt(note)', inner: [] },
    { prefix: 'fmtIt(notify(), ', tail: 'priceIt("NOT")', inner: ['notify'] },
    { prefix: 'fmtIt(note, ', tail: 'NOT(enabled)', inner: [] },
    { prefix: 'functionName & fmtIt(functions(), ', tail: 'priceIt("function")', inner: ['functions'] },
  ])('keeps the complete expression in #$prefix ... $tail', ({ prefix, tail, inner }) => {
    const source = reports(prefix, '"', tail);
    const lines = source.split('\r\n');
    const expected = {
      owners: [file, 'Bookings.cfc::Bookings', 'Bookings::sales', 'Bookings::publish'],
      errors: [],
      references: ['fmtIt', ...inner, ...(tail.startsWith('priceIt') ? ['priceIt'] : []), 'afterIt', 'publishIt'].map(name => {
        const line = name === 'publishIt' ? 5 : name === 'priceIt' || name === 'afterIt' ? 4 : 2;
        return {
          name, kind: 'calls', owner: line === 5 ? 'Bookings::publish' : 'Bookings::sales',
          line, column: lines[line - 1]!.indexOf(name + '('),
        };
      }),
    };
    expect(read(source.replace('/**/', '    '))).toEqual(expected);
    expect(read(source)).toEqual(expected);
  });

  check.each([
    { prefix: 'functionLabel(', tail: "functional('FUNCTION', functionId)", outer: 'functionLabel', last: 'functional' },
    { prefix: 'gross & var(', tail: 'required(fee)', outer: 'var', last: 'required' },
    { prefix: 'gross & required(', tail: 'var(fee)', outer: 'required', last: 'var' },
  ])('keeps calls in #$prefix ... $tail', ({ prefix, tail, outer, last }) => {
    const source = reports(prefix, '"', tail);
    const expected = read(source.replace('/**/', '    '));
    expect(expected.owners).toEqual([file, 'Bookings.cfc::Bookings', 'Bookings::sales', 'Bookings::publish']);
    expect(expected.references.map(ref => [ref.owner, ref.name])).toEqual([
      ['Bookings::sales', outer], ['Bookings::sales', last],
      ['Bookings::sales', 'afterIt'], ['Bookings::publish', 'publishIt'],
    ]);
    expect(read(source)).toEqual(expected);
  });
});
