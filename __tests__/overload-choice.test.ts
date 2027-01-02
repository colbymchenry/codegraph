/**
 * Which method of a group a call means (`src/resolution/overload-choice.ts`):
 * a method is ruled out by a fact, preferred by a rule of the F# language
 * specification ("Method Application Resolution"), and never guessed.
 */
import { describe, it, expect } from 'vitest';
import { chooseMethod, type Argument, type Choice, type Method } from '../src/resolution/overload-choice';
import * as fsharpModules from '../src/resolution/fsharp-modules';
import { fsharpCallRules, type TypeRules } from '../src/resolution/overload-choice-fsharp';

/**
 * Types of the tests: `Cat` inherits `Animal`, `int` converts to `int64` and
 * `float`, `int?` holds an `int`, `'T` is a method's own, `?` is not known,
 * `ref int` is a reference cell. Which method each call means is what the F#
 * compiler says.
 */
const rules: TypeRules<string> = {
  convert: (from, to) => {
    if (to === "'T") return 'inferred';
    if (from === '?' || to === '?') return 'unknown';
    if (from === to) return 'same';
    if (to === 'obj' || (from === 'Cat' && to === 'Animal')) return 'subtype';
    if (from === 'int' && (to === 'int64' || to === 'float')) return 'directed';
    if (to === `${from}?`) return 'madeNullable';
    if (from === 'int' && to === 'int64?') return 'directedThenMadeNullable';
    return 'impossible';
  },
  compare: (a, b) => {
    if (a === b || a === "'T" || b === "'T") return 'same';
    if (a === '?' || b === '?') return 'unknown';
    const wider = (x: string, y: string): boolean => x === 'obj' || (x === 'Animal' && y === 'Cat');
    return wider(b, a) ? 'first' : wider(a, b) ? 'second' : 'neither';
  },
  cellContent: (type) => (type === '?' ? 'unknown' : type.startsWith('ref ') ? { of: type.slice(4) } : 'none'),
  nullableContent: (type) => (type === '?' ? 'unknown' : type.endsWith('?') ? { of: type.slice(0, -1) } : 'none'),
  isSame: (a, b) => (a === '?' || b === '?' ? null : a === b),
  holdsTypeParameter: (type) => type.includes("'T"),
  settles: () => 'yes',
};

type Written = string | { type: string; name?: string; passing?: 'ref' | 'out' | 'in'; optional?: true; elementType?: string; declaredAs?: string };

function method(id: string, parameters: Written[] | null, more: Partial<Method<string, string>> = {}): Method<string, string> {
  return {
    declarations: [id],
    parameters: parameters && parameters.map((p) => (typeof p === 'string'
      ? { type: p, passing: 'value' as const, optional: false }
      : { ...p, passing: p.passing ?? 'value' as const, optional: p.optional === true })),
    typeParameters: 0,
    typeParametersCounted: true,
    extension: null,
    ...more,
  };
}

const args = (...written: Array<string | { type: string; name?: string; byAddress?: true; asOption?: true; leftOpen?: true }>): Argument<string>[] =>
  written.map((a) => (typeof a === 'string' ? { type: a, byAddress: false } : { ...a, byAddress: a.byAddress === true }));

const chosen = (choice: Choice<string>): string => {
  switch (choice.is) {
    case 'one': return choice.declarations.join('+');
    case 'none': return 'none';
    case 'undecided': return `? ${choice.methods.map((m) => m.join('+')).join(' ')}`;
  }
};

const choose = (methods: Method<string, string>[], passed: Argument<string>[] | null, typeArguments = 0): string =>
  chosen(chooseMethod(methods, { arguments: passed, typeArguments }, fsharpCallRules(rules, Object.values(fsharpModules))));

/**
 * Types of the tests of type parameters: `'L` is limited to some types, which `Cat` is one of, `int` is not and
 * `Maybe` may be; `'H` is to have a member, which `Maybe` may have; `Raw` converts to a `Wrapped` of anything;
 * `'T` is one type for every argument it takes.
 */
const withTypeParameters: TypeRules<string> = {
  ...rules,
  convert: (from, to) => {
    if (to === "'L") return from === 'Cat' ? 'inferred' : from === 'Maybe' ? 'inferredIfWithin' : 'impossible';
    if (to === "'H") return from === 'Maybe' ? 'inferredIfHas' : 'inferred';
    if (from === 'Raw' && to === "Wrapped<'T>") return 'directed';
    return rules.convert(from, to);
  },
  compare: (a, b) => (a.startsWith("'") || b.startsWith("'") ? 'same' : rules.compare(a, b)),
  holdsTypeParameter: (type) => type.includes("'"),
  settles: (taken, given) => {
    const asOne = given.filter((_, i) => taken[i] === "'T");
    if (asOne.includes('?')) return 'unknown';
    return new Set(asOne).size > 1 ? 'no' : 'yes';
  },
};

const chooseTyped = (methods: Method<string, string>[], passed: Argument<string>[], typeArguments = 0): string =>
  chosen(chooseMethod(methods, { arguments: passed, typeArguments }, fsharpCallRules(withTypeParameters, Object.values(fsharpModules))));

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
    expect(chooseMethod([method('a', ['Token']), method('b', ['Cat'])], { arguments: args('int'), typeArguments: 0 }, fsharpCallRules(rules, Object.values(fsharpModules)))).toEqual({ is: 'none' });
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

describe('the one method that takes the arguments as they are', () => {
  it('before one that takes them as a wider type, whatever else it has', () => {
    expect(choose([method('text', ['string', { type: 'int', optional: true }]), method('any', ['obj'])], args('string'))).toBe('text');
    expect(choose([method('many', ['string', { type: 'obj[]', elementType: 'obj' }]), method('any', ['obj'])], args('string'))).toBe('many');
    expect(choose([method('cat', ['Cat', { type: 'int', optional: true }]), method('animal', ['Animal'])], args('Cat'))).toBe('cat');
    expect(choose([method('left', ['obj', 'string']), method('right', ['string', 'obj']), method('both', ['string', 'string', { type: 'int', optional: true }])], args('string', 'string'))).toBe('both');
  });

  it('a number converted as F# converts one among them', () => {
    expect(choose([method('long', ['int64']), method('any', ['obj'])], args('int'))).toBe('long');
    expect(choose([method('float', ['float']), method('generic', ["'T"], { typeParameters: 1 })], args('int'))).toBe('float');
    expect(choose([method('any', ['int64', 'obj']), method('floats', ['int64', 'float'])], args('int', 'int'))).toBe('floats');
  });

  it('is none where the call is still to settle the type of an argument', () => {
    const group = [method('any', ['string', 'obj']), method('long', ['string', 'int64'])];
    expect(choose(group, args('string', 'int'))).toBe('long');
    expect(choose(group, args({ type: 'string', leftOpen: true }, 'int'))).toBe('any');
  });

  it('is not known where one more may be such a method', () => {
    const group = [method('text', ['string', { type: 'int', optional: true }]), method('any', ['obj'])];
    expect(choose(group, args('?'))).toBe('? text any');
    expect(choose([method('cat', ['Cat', 'obj']), method('open', ['Cat', '?', { type: 'int', optional: true }])], args('Cat', 'int'))).toBe('? cat open');
  });

  it('is none where two are', () => {
    expect(choose([method('long', ['int64']), method('float', ['float'])], args('int'))).toBe('? long float');
    expect(choose([method('exact', ['int']), method('long', ['int64'])], args('int'))).toBe('exact');
  });
});

describe('preferring one of several that take the call', () => {
  it('the one without a type-directed conversion', () => {
    expect(choose([method('long', ['int64', 'Animal']), method('any', ['obj', 'Animal'])], args('int', 'Cat'))).toBe('any');
  });

  it('neither for a conversion both make', () => {
    expect(choose([method('one', ['int64', 'float', 'Animal']), method('two', ['int64', 'int', 'Animal'])], args('int', 'int', 'Cat'))).toBe('? one two');
  });

  it('the one with no two conversions of an argument, then the one that only makes a value a Nullable', () => {
    expect(choose([method('two', ['int64?']), method('one', ['int64'])], args('int'))).toBe('one');
    expect(choose([method('held', ['int?']), method('long', ['int64'])], args('int'))).toBe('held');
    const rest = { type: 'int?[]', elementType: 'int?' };
    expect(choose([method('many', [rest]), method('long', ['int64'])], args('int'))).toBe('many');
    expect(choose([method('two', ['int?', 'int64?']), method('one', ['int64', 'float'])], args('int', 'int'))).toBe('one');
  });

  it('by the first argument each converts, as the method lists those passed by name', () => {
    const [a, b] = [{ name: 'a' }, { name: 'b' }];
    const group = [method('long', [{ ...a, type: 'int64' }, { ...b, type: 'int?' }]), method('held', [{ ...a, type: 'int?' }, { ...b, type: 'int64' }])];
    expect(choose(group, args('int', 'int'))).toBe('held');
    expect(choose(group, args({ ...b, type: 'int' }, { ...a, type: 'int' }))).toBe('held');
  });

  it('none where an argument not known may decide it', () => {
    expect(choose([method('held', ['float', 'int?']), method('long', ['float', 'int64'])], args('?', 'int'))).toBe('? held long');
    expect(choose([method('held', ['int?', 'string']), method('long', ['int64', 'Animal'])], args('int', '?'))).toBe('? held long');
  });

  it('a type to a Nullable of it, where both convert alike', () => {
    expect(choose([method('held', ['int64?', 'int64?']), method('long', ['int64?', 'int64'])], args('int', 'int'))).toBe('long');
  });

  it('the one taken without a warning only where neither converts', () => {
    expect(choose([method('warned', ['int?'], { narrows: true }), method('long', ['int64'])], args('int'))).toBe('warned');
    expect(choose([method('warned', ['int', 'Animal'], { narrows: true }), method('any', ['int', 'obj'])], args('int', 'Cat'))).toBe('any');
    expect(choose([method('warned', ['int64', 'Animal'], { narrows: true }), method('any', ['int64', 'obj'])], args('int', 'Cat'))).toBe('warned');
  });

  it('the one that does not collect the arguments in a ParamArray', () => {
    const many = method('many', [{ type: 'int[]', elementType: 'int' }]);
    expect(choose([many, method('one', ['int'])], args('int'))).toBe('one');
    expect(choose([many, method('one', ['int'])], args('int', 'int', 'int'))).toBe('many');
    expect(choose([many, method('text', ['string'])], args())).toBe('many');
  });

  it('of two ParamArray methods, the one with the more precise element', () => {
    const of = (id: string, elementType: string): Method<string, string> => method(id, [{ type: `${elementType}[]`, elementType }]);
    expect(choose([of('things', 'obj'), of('animals', 'Animal')], args('Cat', 'Cat'))).toBe('animals');
  });

  it('neither where they leave a different number to the ParamArray', () => {
    const rest = { type: 'obj[]', elementType: 'obj' };
    expect(choose([method('first', ['int', rest]), method('all', [rest])], args('int', 'int'))).toBe('? first all');
  });

  it('the one that returns no `out` argument', () => {
    expect(choose([method('out', ['string', { type: 'int', passing: 'out' }]), method('plain', ['string'])], args('string'))).toBe('plain');
    expect(choose([method('out', ['string', { type: 'int', passing: 'out' }]), method('none', [])], args('string'))).toBe('out');
  });

  it('the one that leaves no optional argument out', () => {
    expect(choose([method('more', ['int', { type: 'int', optional: true }]), method('exact', ['int'])], args('int'))).toBe('exact');
  });

  it('the one with the more specific parameters', () => {
    expect(choose([method('any', ['obj', 'string']), method('animal', ['Animal', 'obj'])], args('Cat', 'string'))).toBe('? any animal');
    expect(choose([method('any', ['obj', 'obj']), method('animal', ['Animal', 'obj'])], args('Cat', 'string'))).toBe('animal');
    expect(choose([method('left', ['Cat', 'Animal']), method('right', ['Animal', 'Cat'])], args('Cat', 'Cat'))).toBe('? left right');
  });

  it('a type parameter as no less specific than any type', () => {
    expect(choose([method('generic', ["'T", 'string'], { typeParameters: 1 }), method('any', ['obj', 'obj'])], args('string', 'string'))).toBe('generic');
    expect(choose([method('generic', ["'T"], { typeParameters: 1 }), method('any', ['obj'])], args('string'))).toBe('any');
    expect(choose([method('generic', ["'T"], { typeParameters: 1 }), method('animal', ['Animal'])], args('Cat'))).toBe('animal');
  });

  it('a type\'s own method before an extension, and the extension opened last', () => {
    const early = method('early', ['int'], { extension: { openedAt: 2, receiver: 'Cat' } });
    const late = method('late', ['int'], { extension: { openedAt: 5, receiver: 'Cat' } });
    expect(choose([early, late, method('own', ['int'])], args('int'))).toBe('own');
    expect(choose([late, early], args('int'))).toBe('late');
  });

  it('the extension of the more specific type', () => {
    const ofCat = method('cat', ['int'], { extension: { openedAt: 2, receiver: 'Cat' } });
    const ofAnimal = method('animal', ['int'], { extension: { openedAt: 5, receiver: 'Animal' } });
    expect(choose([ofAnimal, ofCat], args('int'))).toBe('cat');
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

  it('only when that one takes the call wherever the other does', () => {
    // What is not known of an argument both take as one type is the same for both.
    expect(choose([method('cat', ['Cat', 'string']), method('animal', ['Animal', 'string'])], args('Cat', '?'))).toBe('cat');
    expect(choose([method('cat', ['Cat', 'string']), method('animal', ['Animal', 'int'])], args('Cat', '?'))).toBe('? cat animal');
  });
});

describe('a reference', () => {
  const group = [method('value', ['int']), method('ref', [{ type: 'int', passing: 'ref' }])];

  it('takes a reference cell of the type, and no value', () => {
    expect(choose(group, args('ref int'))).toBe('ref');
    expect(choose(group, args('int'))).toBe('value');
    expect(choose(group, args('?'))).toBe('? value ref');
  });
});

describe('a method handed on without arguments', () => {
  it('is the only one of its name, or not decided', () => {
    expect(choose([method('only', ['int'])], null)).toBe('only');
    expect(choose([method('a', ['int']), method('b', ['string'])], null)).toBe('? a b');
  });
});

describe('a type parameter limited to some types', () => {
  const group = [method('limited', ["'L", 'int'], { typeParameters: 1 }), method('wide', ['obj', 'int64'])];

  it('takes a type that is one of them, and none that is not', () => {
    expect(chooseTyped(group, args('Cat', 'int'))).toBe('limited');
    expect(chooseTyped(group, args('int', 'int'))).toBe('wide');
  });

  it('neither takes nor refuses a type that may be one of them', () => {
    expect(chooseTyped(group, args('Maybe', 'int'))).toBe('? limited wide');
  });
});

describe('a type parameter that is to have a member', () => {
  const group = (settled?: 'yes' | 'unknown'): Method<string, string>[] =>
    [method('has', ["'H", 'int'], { typeParameters: 1, settled }), method('wide', ['obj', 'int64'])];

  it('is not known to take a type that may have it', () => {
    expect(chooseTyped(group(), args('Maybe', 'int'))).toBe('? has wide');
    expect(chooseTyped(group('unknown'), args('Maybe', 'int'))).toBe('? has wide');
  });

  it('takes it where the caller has tried the call and found the member', () => {
    expect(chooseTyped(group('yes'), args('Maybe', 'int'))).toBe('has');
  });
});

describe('a conversion to a type that holds a type parameter', () => {
  it('is not made where no other argument says what the type parameter is', () => {
    expect(chooseTyped([method('wrapped', ["Wrapped<'T>"], { typeParameters: 1 })], args('Raw'))).toBe('none');
  });

  it('may be made where another does, and does not speak for the method', () => {
    const wrapped = method('wrapped', ["Wrapped<'T>", "'T"], { typeParameters: 1 });
    expect(chooseTyped([wrapped], args('Raw', 'int'))).toBe('wrapped');
    expect(chooseTyped([wrapped, method('wide', ['obj', 'obj'])], args('Raw', 'int'))).toBe('wide');
  });

  it('is made where the call writes the type argument', () => {
    expect(chooseTyped([method('wrapped', ["Wrapped<'T>"], { typeParameters: 1 })], args('Raw'), 1)).toBe('wrapped');
  });
});

describe('one type parameter taking several arguments', () => {
  const same = method('same', ["'T", "'T"], { typeParameters: 1 });

  it('takes them where they are of one type, and not where they are of two', () => {
    expect(chooseTyped([same], args('int', 'int'))).toBe('same');
    expect(chooseTyped([same], args('int', 'string'))).toBe('none');
    expect(chooseTyped([same, method('other', ['int', 'Token'])], args('int', 'Token'))).toBe('other');
  });

  it('is not known to take them where the type of one is not known', () => {
    expect(chooseTyped([same, method('other', ['int', 'Token'])], args('int', '?'))).toBe('? same other');
  });
});

describe('a method that takes the call only by making a named type less general', () => {
  it('comes after one that takes it without', () => {
    const narrowing = method('narrowing', ["'T"], { typeParameters: 1, narrows: true });
    const plain = method('plain', ["'T"], { typeParameters: 1 });
    expect(chooseTyped([narrowing, plain], args('int'))).toBe('plain');
    expect(chooseTyped([plain, narrowing], args('int'))).toBe('plain');
    expect(chooseTyped([narrowing], args('int'))).toBe('narrowing');
  });
});

describe('an argument written `?name = value`', () => {
  const sized = method('sized', [{ type: 'int', name: 'size', optional: true, declaredAs: 'int option' }]);

  it('is an option of what the parameter takes', () => {
    expect(choose([sized], args({ type: 'int option', name: 'size', asOption: true }))).toBe('sized');
    expect(choose([sized], args({ type: 'int', name: 'size', asOption: true }))).toBe('none');
  });

  it('fills only a parameter a call may leave out', () => {
    expect(choose([method('needed', [{ type: 'int', name: 'size' }])], args({ type: 'int option', name: 'size', asOption: true }))).toBe('none');
  });
});
