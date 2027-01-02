/**
 * How F# passes the arguments of a call, and which method it prefers, as the
 * F# language specification decides it ("Method Application Resolution").
 */
import type { FsharpRules } from './fsharp-rules';
import {
  ofTheType,
  passesAsItIs,
  unbeaten,
  without,
  type Application,
  type Argument,
  type CallRules,
  type Conversion,
  type Method,
  type Parameter,
  type Passing,
  type Preference,
} from './overload-choice';

/**
 * Which of two types is the more specific: `Cat` of `Animal` and `Cat`. A type
 * parameter of a method is as specific as whatever it is compared with.
 */
export type Specificity = 'same' | 'first' | 'second' | 'neither' | 'unknown';

/** What a type is to F#, for the rules here to ask. */
export interface TypeRules<T> extends Pick<CallRules<T>, 'holdsTypeParameter' | 'settles' | 'isCode'> {
  convert(from: T, to: T): Conversion;
  compare(first: T, second: T): Specificity;
  /** What a value of `type` holds when it is a reference cell, which F# passes where a reference is taken. */
  cellContent(type: T): { of: T } | 'none' | 'unknown';
  /** What a value of `type` may hold when it is a `Nullable`. */
  nullableContent(type: T): { of: T } | 'none' | 'unknown';
  /** Whether two types are one; null where that is not known. A type parameter of a method is one with another method's alone. */
  isSame(a: T, b: T): boolean | null;
}

/** F#'s rules for a call, over what `types` says of the types in it. */
export function fsharpCallRules<T>(types: TypeRules<T>, rules: readonly FsharpRules[]): CallRules<T> {
  return {
    passed: (argument, type, passing) => passed(argument, type, passing, types),
    // What an `out` parameter a call leaves out is given, the call returns.
    mayLeaveOut: (parameter) => parameter.optional || parameter.passing === 'out',
    isCode: types.isCode,
    holdsTypeParameter: types.holdsTypeParameter,
    settles: types.settles,
    preferred(possible) {
      // F# takes the one method that takes the arguments as they are, before its rules prefer any.
      const exact = possible.filter((a) => takesAsTheyAre(a) === 'yes');
      const maybeExact = possible.filter((a) => takesAsTheyAre(a) === 'unknown');
      if (exact.length === 1 && maybeExact.length === 0) return exact;
      const onlyExact = exact.length === 0 ? maybeExact : exact.length === 1 ? exact : [];
      return [...onlyExact, ...unbeaten(possible, (a, b) => preferenceOf(a, b, types, rules), types.isSame)];
    },
  };
}

/** Whether every argument is of the very type taken, with nothing of it left for the call to settle, or one F# converts by itself to it. */
function takesAsTheyAre<M, T>(application: Application<M, T>): 'yes' | 'no' | 'unknown' {
  if (application.given.some((argument) => argument.leftOpen)) return 'no';
  if (application.conversions.some((c) => c === 'subtype' || c === 'inferred' || c === 'inferredIfWithin' || c === 'inferredIfHas')) return 'no';
  if (application.method.parameters === null || application.settled === 'unknown') return 'unknown';
  return application.conversions.some((c) => c === 'unknown' || c === 'directedIfSettled') ? 'unknown' : 'yes';
}

/** How `arg` is passed to a parameter of `type`. */
function passed<T>(arg: Argument<T>, type: T, passing: Passing, rules: TypeRules<T>): Conversion {
  if (arg.byAddress) {
    // A pointer to a `T` fills no parameter that takes a `T`, and only one to the very type fills a reference.
    return passing === 'value' ? 'impossible' : ofTheType(rules.convert(arg.type, type));
  }
  if (passing === 'value') return rules.convert(arg.type, type);
  // A reference takes an address or a cell, and no value: `M(v)` is not a call of `M(a: inref<int>)`.
  const content = rules.cellContent(arg.type);
  switch (content) {
    case 'none': return 'impossible';
    case 'unknown': return 'unknown';
    default: return ofTheType(rules.convert(content.of, type));
  }
}

/** Which of two applicable methods F# prefers, by the first of its rules that tells them apart. */
function preferenceOf<M, T>(a: Application<M, T>, b: Application<M, T>, types: TypeRules<T>, rules: readonly FsharpRules[]): Preference {
  if (a.method === b.method) return 'neither';
  if (a.method.parameters === null || b.method.parameters === null) return 'unknown';
  const converted = lessConverted(a, b, types, rules);
  if (converted !== 'neither') return converted;
  // The value an extension is called on is an argument of it, compared as the others are.
  const [onA, onB] = [a.method.extension?.receiver ?? null, b.method.extension?.receiver ?? null];
  const extended = onA !== null && onB !== null ? [types.compare(onA, onB)] : [];
  const steps: Preference[] = [
    without(a.collected !== null, b.collected !== null),
    a.collected !== null && b.collected !== null ? preferenceBy(types.compare(a.collected, b.collected)) : 'neither',
    without(a.returnsOut, b.returnsOut),
    without(a.leavesOptional, b.leavesOptional),
    a.filled.length === b.filled.length ? moreSpecific([...extended, ...comparisons(a.filled, b.filled, types)]) : 'neither',
    without(a.method.extension !== null, b.method.extension !== null),
    lastOpened(a.method.extension, b.method.extension),
    without(a.method.typeParameters > 0, b.method.typeParameters > 0),
    moreSpecific(comparisons(a.parameters, b.parameters, types)),
  ];
  return steps.find((s) => s !== 'neither') ?? 'neither';
}

/**
 * The method that takes the arguments as they are, before one F# has to convert an argument for; and of two that both
 * take them so, the one it takes without a warning. Which it prefers of two that both convert one is a rule of its own.
 */
function lessConverted<M, T>(a: Application<M, T>, b: Application<M, T>, types: TypeRules<T>, rules: readonly FsharpRules[]): Preference {
  const [byA, byB] = [converts(a), converts(b)];
  if (byA === 'no' && byB === 'no') return without(a.method.narrows === true, b.method.narrows === true);
  if (byA !== 'unknown' && byB !== 'unknown' && byA !== byB) return without(byA === 'yes', byB === 'yes');
  // An argument both take as one type is converted alike for both.
  const isAlike = (i: number): boolean => a.taken[i] != null && b.taken[i] != null && a.conversions[i] === b.conversions[i] && types.isSame(a.taken[i]!, b.taken[i]!) === true;
  const isOneWay = (a.method.narrows === true) === (b.method.narrows === true)
    && a.given.every((_, i) => (passesAsItIs(a.conversions[i]!) && passesAsItIs(b.conversions[i]!)) || isAlike(i));
  if (isOneWay) return 'neither';
  return rules.map((rule) => rule.prefersConversion?.(a, b, types)).find((told) => told !== undefined) ?? 'unknown';
}

/** Whether F# has to convert an argument for the method to take it. */
function converts<M, T>({ conversions }: Application<M, T>): 'yes' | 'no' | 'unknown' {
  if (conversions.some((c) => c !== 'unknown' && !passesAsItIs(c))) return 'yes';
  return conversions.includes('unknown') ? 'unknown' : 'no';
}

function preferenceBy(specificity: Specificity): Preference {
  return specificity === 'same' ? 'neither' : specificity;
}

/** How the parameters of two methods compare, one by one; nothing where they are not as many. */
function comparisons<T>(first: readonly Parameter<T>[], second: readonly Parameter<T>[], rules: TypeRules<T>): Specificity[] {
  if (first.length !== second.length) return [];
  return first.map((p, i) => {
    const q = second[i]!;
    const [one, other] = [p.declaredAs ?? p.type, q.declaredAs ?? q.type];
    const compared = rules.compare(one, other);
    if (p.passing === q.passing) return compared === 'neither' ? plainOf(one, other, rules) : compared;
    // A reference is of no type a value is.
    return compared === 'unknown' ? 'unknown' : 'neither';
  });
}

/** F# counts a `T` as the more specific of it and a `Nullable<T>`, though neither is the other. */
function plainOf<T>(first: T, second: T, rules: TypeRules<T>): Specificity {
  const isHeldBy = (type: T, nullable: T): boolean | null => {
    const content = rules.nullableContent(nullable);
    switch (content) {
      case 'none': return false;
      case 'unknown': return null;
      default: return rules.isSame(type, content.of);
    }
  };
  const [firstHeld, secondHeld] = [isHeldBy(first, second), isHeldBy(second, first)];
  if (firstHeld === null || secondHeld === null) return 'unknown';
  return firstHeld ? 'first' : secondHeld ? 'second' : 'neither';
}

/** The method with a parameter more specific than the other's, and none less so. */
function moreSpecific(compared: readonly Specificity[]): Preference {
  const has = (s: Specificity): boolean => compared.includes(s);
  if (has('first') && has('second')) return 'neither';
  if (has('unknown')) return 'unknown';
  return has('first') ? 'first' : has('second') ? 'second' : 'neither';
}

type Opened = Pick<NonNullable<Method<unknown, unknown>['extension']>, 'openedAt' | 'metAt'>;

/** The extension that came into scope last. Of what one `open` brings in, the one F# met last: it goes through the files as it compiles them, and through each from the top. */
function lastOpened(a: Opened | null, b: Opened | null): Preference {
  if (a === null || b === null) return 'neither';
  const later = (first: number, second: number): Preference => (first === second ? 'neither' : first > second ? 'first' : 'second');
  if (a.openedAt !== b.openedAt || !a.metAt || !b.metAt) return later(a.openedAt, b.openedAt);
  if (a.metAt.file === b.metAt.file) return later(a.metAt.line, b.metAt.line);
  return a.metAt.place === null || b.metAt.place === null ? 'unknown' : later(a.metAt.place, b.metAt.place);
}
