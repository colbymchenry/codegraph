/**
 * Which method of a group a call means (`src/resolution/overload-choice.ts`):
 * a method is ruled out by a fact, preferred by a rule of the F# language
 * specification ("Method Application Resolution"), and never guessed.
 */
import { describe, it, expect } from 'vitest';
import { chooseMethod, type Argument, type Choice, type Method, type TypeRules } from '../src/resolution/overload-choice';

/** Types of the tests: `Cat` inherits `Animal`, `int` converts to `int64`, `'T` is a method's own, `?` is not known. */
const rules: TypeRules<string> = {
  convert: (from, to) => {
    if (from === '?' || to === '?') return 'unknown';
    if (from === to || to === "'T") return 'same';
    if (to === 'obj' || (from === 'Cat' && to === 'Animal')) return 'subtype';
    if (from === 'int' && to === 'int64') return 'directed';
    return 'impossible';
  },
  compare: (a, b) => {
    if (a === b) return 'same';
    if (a === '?' || b === '?') return 'unknown';
    const wider = (x: string, y: string): boolean => x === "'T" || (x === 'obj' && y !== "'T") || (x === 'Animal' && y === 'Cat');
    return wider(b, a) ? 'first' : wider(a, b) ? 'second' : 'neither';
  },
};

type Written = string | { type: string; name?: string; passing?: 'ref' | 'out' | 'in'; optional?: true; elementType?: string };

function method(id: string, parameters: Written[] | null, more: Partial<Method<string, string>> = {}): Method<string, string> {
  return {
    declarations: [id],
    parameters: parameters && parameters.map((p) => (typeof p === 'string'
      ? { type: p, passing: 'value' as const, optional: false }
      : { ...p, passing: p.passing ?? 'value' as const, optional: p.optional === true })),
    typeParameters: 0,
    extension: null,
    ...more,
  };
}

const args = (...written: Array<string | { type: string; name?: string; byAddress?: true }>): Argument<string>[] =>
  written.map((a) => (typeof a === 'string' ? { type: a, byAddress: false } : { ...a, byAddress: a.byAddress === true }));

const chosen = (choice: Choice<string>): string => {
  switch (choice.is) {
    case 'one': return choice.declarations.join('+');
    case 'none': return 'none';
    case 'undecided': return `? ${choice.methods.map((m) => m.join('+')).join(' ')}`;
  }
};

const choose = (methods: Method<string, string>[], passed: Argument<string>[] | null): string => chosen(chooseMethod(methods, passed, rules));

describe('ruling a method out', () => {
  it('by how many arguments the call passes', () => {
    const group = [method('none', []), method('one', ['int']), method('two', ['int', 'int'])];
    expect(choose(group, args())).toBe('none');
    expect(choose(group, args('?'))).toBe('one');
    expect(choose(group, args('?', '?'))).toBe('two');
  });

  it('by an argument whose type cannot become the parameter\'s', () => {
    const group = [method('token', ['Token']), method('index', ['int64'])];
    expect(choose(group, args('Token'))).toBe('token');
    expect(choose(group, args('int'))).toBe('index');
  });

  it('by an address passed where a value is taken', () => {
    const group = [method('value', ['State']), method('ref', [{ type: 'State', passing: 'ref' }])];
    expect(choose(group, args({ type: 'State', byAddress: true }))).toBe('ref');
    expect(choose(group, args('State'))).toBe('value');
  });

  it('by a name no parameter has', () => {
    const group = [method('size', [{ type: 'int', name: 'size' }]), method('count', [{ type: 'int', name: 'count' }])];
    expect(choose(group, args({ type: '?', name: 'count' }))).toBe('count');
  });

  it('not by a name that may set a property of what the method returns', () => {
    const group = [method('size', [{ type: 'int', name: 'size' }]), method('made', [], { mayReturnSettable: (name) => name === 'size' })];
    expect(choose(group, args({ type: 'int', name: 'size' }))).toBe('? size made');
  });

  it('leaves none when every one is ruled out', () => {
    expect(chooseMethod([method('a', ['Token']), method('b', ['Cat'])], args('int'), rules)).toEqual({ is: 'none' });
  });
});

describe('an unknown type', () => {
  it('neither rules a method out nor speaks for one', () => {
    expect(choose([method('text', ['string']), method('number', ['int'])], args('?'))).toBe('? text number');
  });

  it('is no sum: one argument that fits does not outweigh one that may not', () => {
    const group = [method('text', ['string', 'obj']), method('numbers', ['int', 'int'])];
    expect(choose(group, args('?', 'int'))).toBe('? text numbers');
  });

  it('does not matter where the methods take the same type', () => {
    const group = [method('short', ['Token']), method('long', ['Token', { type: 'int', optional: true }])];
    expect(choose([group[1]!, method('text', ['Token', 'string'])], args('?', 'string'))).toBe('text');
    expect(choose(group, args('Token'))).toBe('short');
  });

  it('of a method whose parameters cannot be read keeps the method', () => {
    expect(choose([method('read', ['int']), method('unread', null)], args('int'))).toBe('? read unread');
  });
});

describe('preferring one of several that take the call', () => {
  it('the one without a type-directed conversion', () => {
    expect(choose([method('long', ['int64']), method('any', ['obj'])], args('int'))).toBe('any');
  });

  it('the one that does not collect the arguments in a ParamArray', () => {
    const many = method('many', [{ type: 'int[]', elementType: 'int' }]);
    expect(choose([many, method('one', ['int'])], args('int'))).toBe('one');
    expect(choose([many, method('one', ['int'])], args('int', 'int', 'int'))).toBe('many');
    expect(choose([many, method('text', ['string'])], args())).toBe('many');
  });

  it('of two ParamArray methods, the one with the more precise element', () => {
    const of = (id: string, elementType: string): Method<string, string> => method(id, [{ type: `${elementType}[]`, elementType }]);
    expect(choose([of('animals', 'Animal'), of('cats', 'Cat')], args('Cat', 'Cat'))).toBe('cats');
  });

  it('the one that returns no `out` argument', () => {
    expect(choose([method('out', ['string', { type: 'int', passing: 'out' }]), method('plain', ['string'])], args('string'))).toBe('plain');
    expect(choose([method('out', ['string', { type: 'int', passing: 'out' }]), method('none', [])], args('string'))).toBe('out');
  });

  it('the one that leaves no optional argument out', () => {
    expect(choose([method('more', ['int', { type: 'int', optional: true }]), method('exact', ['int'])], args('int'))).toBe('exact');
  });

  it('the one with the more specific parameters', () => {
    expect(choose([method('animal', ['Animal']), method('cat', ['Cat'])], args('Cat'))).toBe('cat');
    expect(choose([method('left', ['Cat', 'Animal']), method('right', ['Animal', 'Cat'])], args('Cat', 'Cat'))).toBe('? left right');
  });

  it('a type\'s own method before an extension, and the extension opened last', () => {
    const early = method('early', ['int'], { extension: { openedAt: 2 } });
    const late = method('late', ['int'], { extension: { openedAt: 5 } });
    expect(choose([early, late, method('own', ['int'])], args('int'))).toBe('own');
    expect(choose([late, early], args('int'))).toBe('late');
  });

  it('the one that is not generic', () => {
    expect(choose([method('generic', ['int'], { typeParameters: 1 }), method('plain', ['int'])], args('int'))).toBe('plain');
  });

  it('whatever order the methods come in', () => {
    const group = [method('animal', ['Animal']), method('any', ['obj']), method('cat', ['Cat']), method('generic', ["'T"], { typeParameters: 1 })];
    for (const order of [group, [...group].reverse(), [group[2]!, group[0]!, group[3]!, group[1]!]]) {
      expect(choose(order, args('Cat'))).toBe('cat');
    }
  });

  it('only when that one is known to take the call', () => {
    expect(choose([method('cat', ['Cat', 'string']), method('animal', ['Animal', 'string'])], args('Cat', '?'))).toBe('? cat animal');
  });
});

describe('a method handed on without arguments', () => {
  it('is the only one of its name, or not decided', () => {
    expect(choose([method('only', ['int'])], null)).toBe('only');
    expect(choose([method('a', ['int']), method('b', ['string'])], null)).toBe('? a b');
  });
});
