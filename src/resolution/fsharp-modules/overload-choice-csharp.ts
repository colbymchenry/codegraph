/**
 * How C# passes the arguments of a call, and which method it prefers: the C#
 * language specification's "Implicit conversions", "Type inference" and "Better
 * function member", with the order of its tie-breaks as the compiler has it.
 */
import { heldByNullable, isReadWhole, partsOf, UNKNOWN, withChosenAs, type BasicType, type DotnetType, type DotnetTypes } from '../dotnet-type';
import {
  ofTheType,
  unbeaten,
  without,
  type Application,
  type Argument,
  type CallRules,
  type Conversion,
  type Preference,
} from '../overload-choice';

/** The numeric types C# converts each one to by itself (C# language specification, "Implicit numeric conversions"). */
const WIDENED: ReadonlyMap<string, ReadonlySet<string>> = new Map(([
  ['System.SByte', ['System.Int16', 'System.Int32', 'System.Int64', 'System.IntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Byte', ['System.Int16', 'System.UInt16', 'System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Int16', ['System.Int32', 'System.Int64', 'System.IntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.UInt16', ['System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Int32', ['System.Int64', 'System.IntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.UInt32', ['System.Int64', 'System.UInt64', 'System.UIntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Int64', ['System.Single', 'System.Double', 'System.Decimal']],
  ['System.UInt64', ['System.Single', 'System.Double', 'System.Decimal']],
  ['System.IntPtr', ['System.Int64', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.UIntPtr', ['System.UInt64', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Char', ['System.UInt16', 'System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr', 'System.Single', 'System.Double', 'System.Decimal']],
  ['System.Single', ['System.Double']],
  ['System.Double', []],
  ['System.Decimal', []],
] satisfies Array<[BasicType, BasicType[]]>).map(([from, to]) => [from, new Set<string>(to)]));

/** The least and the greatest value a constant of another type may have to convert to each of these (C# language specification, "Implicit constant expression conversions"). */
const RANGES: Readonly<Partial<Record<string, { least: bigint; greatest: bigint }>>> = {
  'System.SByte': { least: -0x80n, greatest: 0x7fn },
  'System.Byte': { least: 0n, greatest: 0xffn },
  'System.Int16': { least: -0x8000n, greatest: 0x7fffn },
  'System.UInt16': { least: 0n, greatest: 0xffffn },
  'System.UInt32': { least: 0n, greatest: 0xffffffffn },
  'System.UInt64': { least: 0n, greatest: 0xffffffffffffffffn },
  'System.UIntPtr': { least: 0n, greatest: 0xffffffffn },
} satisfies Partial<Record<BasicType, { least: bigint; greatest: bigint }>>;

/** The types a constant converts to by its value: of an `int` every one of `RANGES`, of a `long` the one that has no wider signed type. */
const CONVERTED_BY_VALUE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['System.Int32', new Set(Object.keys(RANGES))],
  ['System.Int64', new Set(['System.UInt64'])],
]);

/** The unsigned types each signed one is preferred to (C# language specification, "Better conversion target"). */
const BEFORE_UNSIGNED: ReadonlyMap<string, ReadonlySet<string>> = new Map(([
  ['System.SByte', ['System.Byte', 'System.UInt16', 'System.UInt32', 'System.UInt64']],
  ['System.Int16', ['System.UInt16', 'System.UInt32', 'System.UInt64']],
  ['System.Int32', ['System.UInt32', 'System.UInt64']],
  ['System.Int64', ['System.UInt64']],
] satisfies Array<[BasicType, BasicType[]]>).map(([signed, unsigned]) => [signed, new Set<string>(unsigned)]));

/** The types an interpolated string converts to (C# language specification, "Implicit interpolated string conversions"). */
const FROM_INTERPOLATED: ReadonlySet<string> = new Set(['System.IFormattable', 'System.FormattableString']);

/** How two methods compare by one argument: `same` where both take it as one type. */
type Compared = 'same' | Preference;

const nameOf = (type: DotnetType): string | null => (type.is === 'known' ? type.name : null);

/** The value of a constant argument, null for one that is no constant; undefined where that is not told. */
type Constant = Argument<DotnetType>['constant'];

/** C#'s rules for a call, over what `types` says of the types in it. */
export function csharpCallRules(types: DotnetTypes): CallRules<DotnetType> {
  /** How a constant of type `from` converts to `to` by its value; `impossible` where no constant does. */
  const convertedByValue = (from: DotnetType, to: DotnetType, constant: Constant): Conversion => {
    const [one, other] = [nameOf(from), nameOf(to)];
    if (constant === null || one === null) return 'impossible';
    const isNumber = WIDENED.has(one) && one !== 'System.Char';
    if (isNumber && types.traitsOf(to).isEnum !== 'no') return constant === undefined || types.traitsOf(to).isEnum === 'unknown' ? 'unknown' : constant === 0n ? 'directed' : 'impossible';
    const range = other !== null && CONVERTED_BY_VALUE.get(one)?.has(other) === true ? RANGES[other] : undefined;
    if (!range) return 'impossible';
    return constant === undefined ? 'unknown' : range.least <= constant && constant <= range.greatest ? 'directed' : 'impossible';
  };

  /** Whether C# converts one generic interface or delegate type to another of the same name by what their type arguments convert to. */
  const varies = (from: DotnetType, to: DotnetType): Conversion => {
    if (to.is !== 'known' || to.arguments.length === 0) return 'impossible';
    const seen = types.seenAs(from, to.name);
    if (!seen || seen.arguments.length !== to.arguments.length) return 'impossible';
    // Which type parameters vary is not told: they may where one argument is a reference type that converts to the other.
    const mayVary = (a: DotnetType, b: DotnetType): boolean => types.isSame(a, b) !== false || [[a, b], [b, a]].some(([one, other]) => {
      const conversion = standard(one!, other!, null);
      return conversion === 'unknown' || (conversion === 'subtype' && types.traitsOf(one!).isValueType !== 'yes');
    });
    return seen.arguments.every((argument, i) => mayVary(argument, to.arguments[i]!)) ? 'unknown' : 'impossible';
  };

  /** How a value of `from` is passed where `to` is taken by the conversions no type declares ("Standard implicit conversions"). */
  const standard = (from: DotnetType, to: DotnetType, constant: Constant): Conversion => {
    const fits = types.fits(from, to);
    if (fits !== 'impossible') return fits;
    const [one, other] = [nameOf(from), nameOf(to)];
    if (one !== null && other !== null && WIDENED.get(one)?.has(other)) return 'directed';
    const [held, wanted] = [heldByNullable(from), heldByNullable(to)];
    if (wanted) {
      const converted = standard(held ?? from, wanted, held ? null : constant);
      return converted === 'subtype' ? 'impossible' : converted === 'same' || converted === 'inferred' ? 'directed' : converted;
    }
    if (held) {
      const boxed = standard(held, to, null);
      return boxed === 'subtype' || boxed === 'unknown' ? boxed : 'impossible';
    }
    if (from.is === 'array' && to.is === 'array') {
      const item = standard(from.of, to.of, null);
      if (item !== 'subtype' && item !== 'unknown') return 'impossible';
      const value = types.traitsOf(from.of).isValueType;
      return value === 'yes' ? 'impossible' : value === 'unknown' ? 'unknown' : item;
    }
    const byValue = convertedByValue(from, to, constant);
    return byValue === 'impossible' ? varies(from, to) : byValue;
  };

  /** How a value of `from` is passed where `to` is taken, by an `op_Implicit` too, or as an interpolated string, which its type alone does not tell. */
  const converted = (from: DotnetType, to: DotnetType, constant: Constant): Conversion => {
    const conversion = standard(from, to, constant);
    if (conversion !== 'impossible') return conversion;
    const [one, other] = [nameOf(from), nameOf(to)];
    if (one === 'System.String' && other !== null && FROM_INTERPOLATED.has(other)) return 'unknown';
    // No operator converts an interface, or to one ("User-defined implicit conversions").
    const interfaces = [types.traitsOf(from).isInterface, types.traitsOf(to).isInterface];
    if (interfaces.includes('yes')) return 'impossible';
    // What the operator takes and gives may each be converted once more ("Processing of user-defined implicit conversions").
    const made = types.madeByOperator(from, to, (operator) => {
      const steps = [standard(from, operator.from, constant), standard(operator.to, to, null)];
      return steps.includes('impossible') ? 'no' : steps.includes('unknown') ? 'unknown' : 'yes';
    }, true);
    if (made === 'no') return 'impossible';
    return made === 'yes' && !interfaces.includes('unknown') ? 'directed' : 'unknown';
  };

  const isSure = (conversion: Conversion): boolean => conversion === 'same' || conversion === 'inferred' || conversion === 'subtype' || conversion === 'directed';

  /** The one of `bounds` every other converts to, which a type parameter then is ("Fixing"); null where there is none, or it is not told. */
  const fixed = (bounds: readonly DotnetType[]): DotnetType | null =>
    bounds.find((bound) => bounds.every((other) => types.isSame(other, bound) === true || isSure(standard(other, bound, null)))) ?? null;

  /** What each argument of `application` is passed to, with the types its type parameters are for the call. */
  const settledTypes = (application: Application<unknown, DotnetType>, isGiven: boolean): Array<DotnetType | null> => {
    // Type arguments a call writes are not read into the parameters.
    const passed = application.taken.flatMap((type, i) => (type === null ? [] : [{ type, given: application.given[i]!.type }]));
    const bounds = isGiven ? new Map<string, DotnetType[]>() : types.standsFor(passed.map((p) => p.type), passed.map((p) => p.given));
    return application.taken.map((type) => type && withChosenAs(type, (name) => fixed((name !== undefined && bounds.get(name)) || []) ?? UNKNOWN));
  };

  /** Which of two types a value converts to better, where it is of neither ("Better conversion target"). */
  const betterTarget = (a: DotnetType, b: DotnetType): Preference => {
    const [down, up] = [converted(a, b, null), converted(b, a, null)];
    if ((!isSure(down) && down !== 'impossible') || (!isSure(up) && up !== 'impossible')) return 'unknown';
    if (down === 'impossible' && up === 'impossible') {
      const [one, other] = [nameOf(heldByNullable(a) ?? a), nameOf(heldByNullable(b) ?? b)];
      if (one === null || other === null) return 'neither';
      return BEFORE_UNSIGNED.get(one)?.has(other) ? 'first' : BEFORE_UNSIGNED.get(other)?.has(one) ? 'second' : 'neither';
    }
    return without(down === 'impossible', up === 'impossible');
  };

  /** Which of the types `a` and `b` takes a value of `given` better ("Better conversion from expression"). */
  const betterFor = (given: DotnetType, a: DotnetType, b: DotnetType): Compared => {
    const same = types.isSame(a, b);
    if (same !== false) return same ? 'same' : 'unknown';
    const [isA, isB] = [types.isSame(given, a), types.isSame(given, b)];
    if (isA === true || isB === true) return isA === true ? 'first' : 'second';
    const target = betterTarget(a, b);
    if ((isA === null && target !== 'first') || (isB === null && target !== 'second')) return 'unknown';
    return target;
  };

  /** Which of two types, as two methods declare them, is the more specific: any type is more so than a type parameter. */
  const moreSpecific = (a: DotnetType, b: DotnetType): Preference => {
    if (a.is === 'chosen' || b.is === 'chosen') return without(a.is === 'chosen', b.is === 'chosen');
    const [ofA, ofB] = [partsOf(a), partsOf(b)];
    return ofA.length === ofB.length ? together(ofA.map((type, i) => moreSpecific(type, ofB[i]!))) : 'neither';
  };

  return {
    passed(argument, type, passing) {
      // The value an extension method is called on is boxed or is what the method takes ("Extension method invocations").
      if (argument.isReceiver) {
        const conversion = standard(argument.type, type, null);
        return conversion === 'directed' ? 'impossible' : conversion;
      }
      if (argument.byAddress) return passing === 'value' ? 'impossible' : ofTheType(standard(argument.type, type, null));
      // A value is passed where a reference that is only read is taken, and no other.
      return passing === 'ref' || passing === 'out' ? 'impossible' : converted(argument.type, type, argument.constant);
    },
    mayLeaveOut: (parameter) => parameter.optional,
    holdsTypeParameter: types.holdsTypeParameter,
    settles(taken, given) {
      let settled: 'yes' | 'unknown' = 'yes';
      for (const [name, bounds] of types.standsFor(taken, given)) {
        const same = bounds.map((bound) => types.isSame(bounds[0]!, bound));
        if (same.every((is) => is === true)) continue;
        // An argument taken as a type that holds the type parameter says exactly what it is.
        const isWhole = taken.every((type) => (type.is === 'chosen' && type.name === name) || !types.holdsTypeParameter(type));
        if (same.includes(null) || !isWhole) settled = 'unknown';
        else if (fixed(bounds) === null) {
          if (bounds.every((bound) => bounds.every((other) => standard(other, bound, null) !== 'unknown'))) return 'no';
          settled = 'unknown';
        }
      }
      return settled;
    },
    preferred(possible, call) {
      const isGiven = call.typeArguments > 0;
      const read = possible
        // A method that takes the call as it is declared does not take it with its last parameter for separate arguments.
        .filter((a) => a.collected === null || !possible.some((b) => b.method === a.method && b.collected === null && b.settled === 'yes' && b.conversions.every(isSure)))
        .map((a) => (isGiven && a.taken.some((type) => type !== null && types.holdsTypeParameter(type)) ? { ...a, settled: 'unknown' as const } : a));
      const settled = new Map(read.map((a) => [a, settledTypes(a, isGiven)]));
      return unbeaten(read, (a, b) => {
        if (a.method === b.method) return 'neither';
        const nearer = nearerOf(a.method, b.method);
        if (nearer !== 'neither') return nearer;
        if (a.method.parameters === null || b.method.parameters === null) return 'unknown';
        const [ofA, ofB] = [settled.get(a)!, settled.get(b)!];
        const compared = a.given.map((argument, i): Compared => (ofA[i] && ofB[i] ? betterFor(argument.type, ofA[i], ofB[i]) : 'unknown'));
        const better = together(compared.map((c) => (c === 'same' ? 'neither' : c)));
        if (better !== 'neither' || (compared.includes('first') && compared.includes('second'))) return better;
        const isGeneric = (x: Application<unknown, DotnetType>): boolean | null => {
          if (x.method.typeParameters > 0 || x.parameters.some((p) => types.holdsTypeParameter(p.type))) return true;
          // A call that writes no type arguments takes them all from what it passes: no parameter says one here.
          return x.method.typeParametersCounted || (!isGiven && x.parameters.every((p) => isReadWhole(p.type))) ? false : null;
        };
        return tieBreak(a, b, compared.every((c) => c === 'same'), isGeneric, moreSpecific);
      }, types.isSame);
    },
  };
}

/** What several comparisons say together: the one that is before the other somewhere, and nowhere after it. */
function together(compared: readonly Preference[]): Preference {
  const [first, second] = [compared.includes('first'), compared.includes('second')];
  if (first && second) return 'neither';
  return compared.includes('unknown') ? 'unknown' : first ? 'first' : second ? 'second' : 'neither';
}

/**
 * The one of two methods a nearer type introduces: C# calls it wherever it takes the call, however much better one
 * of a type that one inherits would (C# language specification, "Method invocations"). An extension method comes
 * after every method of the type, and of two the one in the nearer scope first ("Extension method invocations").
 */
function nearerOf<M>(a: Application<M, DotnetType>['method'], b: Application<M, DotnetType>['method']): Preference {
  if (a.extension || b.extension) {
    return a.extension && b.extension ? without(a.extension.openedAt < b.extension.openedAt, b.extension.openedAt < a.extension.openedAt) : without(a.extension !== null, b.extension !== null);
  }
  const [one, other] = [a.introducedBy, b.introducedBy];
  if (one === undefined || other === undefined) return 'neither';
  if (one === 'unknown' || other === 'unknown') return 'unknown';
  if (one === 'beyond' || other === 'beyond') return without(one === 'beyond', other === 'beyond');
  return without(other.inherits.has(one.identity), one.inherits.has(other.identity));
}

/** How many parameters the call fills, those a default fills and the separate arguments of the last among them. */
function parametersUsed(application: Application<unknown, DotnetType>): number {
  const [declared, given] = [application.parameters.length, application.given.length];
  return application.collected === null ? declared : given < declared ? declared - 1 : given;
}

/**
 * Which of two methods no argument prefers comes first ("Better function member", its tie-breaking rules); `same`
 * where they take every argument as one type. Methods that fill a different number of parameters are told apart
 * before all else, as the compiler does.
 */
function tieBreak(
  a: Application<unknown, DotnetType>,
  b: Application<unknown, DotnetType>,
  same: boolean,
  isGeneric: (application: Application<unknown, DotnetType>) => boolean | null,
  moreSpecific: (a: DotnetType, b: DotnetType) => Preference,
): Preference {
  const [usedByA, usedByB] = [parametersUsed(a), parametersUsed(b)];
  const collects = without(a.collected !== null, b.collected !== null);
  // A value passed as one before a value passed by a reference that is only read.
  const byValue = without(...[a, b].map((x) => x.given.some((argument, i) => !argument.byAddress && x.passings[i] === 'in')) as [boolean, boolean]);
  if (!same || usedByA !== usedByB) {
    if (usedByA === usedByB) return byValue;
    if (collects !== 'neither') return collects;
    const all = without(usedByA !== a.given.length, usedByB !== b.given.length);
    return all === 'neither' ? byValue : all;
  }
  const [genericA, genericB] = [isGeneric(a), isGeneric(b)];
  if (genericA === null || genericB === null) return 'unknown';
  const steps: Preference[] = [
    without(genericA, genericB),
    collects,
    // Of two that collect separate arguments, the one that leaves fewer to its last parameter.
    a.collected !== null && b.collected !== null ? without(a.parameters.length < b.parameters.length, b.parameters.length < a.parameters.length) : 'neither',
    without(a.leavesOptional, b.leavesOptional),
    together(a.taken.map((type, i) => (type && b.taken[i] ? moreSpecific(type, b.taken[i]!) : 'neither'))),
    byValue,
  ];
  return steps.find((step) => step !== 'neither') ?? 'neither';
}
