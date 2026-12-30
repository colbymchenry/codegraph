/**
 * Which of two methods F# prefers where it converts an argument for both
 * (F# RFC FS-1093): it would rather make a value a `Nullable` than another
 * type, and either than both in turn.
 */
import { without, type Application, type Conversion, type Preference } from '../overload-choice';
import type { TypeRules } from '../overload-choice-fsharp';
import type { FsharpRules } from '../fsharp-rules';

/** The type-directed conversions F# tells apart where it compares two methods, the one it would rather make first. */
const INSERTED = ['none', 'toNullable', 'other', 'otherThenToNullable'] as const;
type Inserted = (typeof INSERTED)[number];

/** What F# may insert where an argument is passed to `taken` by `conversion`; `taken` is null for one that sets a property. */
function insertedBy<T>(conversion: Conversion, taken: T | null, rules: TypeRules<T>): readonly Inserted[] {
  /** What it may insert where that is not known: a conversion to a `Nullable` ends in one, and one to another type does not. */
  const possible = (): readonly Inserted[] => {
    const content = taken === null ? 'unknown' : rules.nullableContent(taken);
    switch (content) {
      case 'unknown': return ['toNullable', 'other', 'otherThenToNullable'];
      case 'none': return ['other'];
      default: return ['toNullable', 'otherThenToNullable'];
    }
  };
  switch (conversion) {
    case 'same':
    case 'inferred':
    case 'subtype':
    case 'inferredIfWithin':
    case 'inferredIfHas': return ['none'];
    case 'madeNullable': return ['toNullable'];
    case 'directed': return ['other'];
    case 'directedThenMadeNullable': return ['otherThenToNullable'];
    case 'directedIfSettled': return possible();
    case 'unknown': return ['none', ...possible()];
    case 'impossible': return [];
  }
}

/** What stands for the conversions of a whole call: one in two steps wherever it is, else the first there is. */
function insertedFirst(before: Inserted, next: Inserted): Inserted {
  return before === 'none' || next === 'otherThenToNullable' ? next : before;
}

/** The arguments in the order F# passes them: those without a name, then the others as the method lists its parameters. */
function inOrderPassed<M, T>(application: Application<M, T>): number[] {
  const place = (i: number): number => {
    const { name } = application.given[i]!;
    return name === undefined ? -1 : application.parameters.findIndex((p) => p.name === name);
  };
  return application.given.map((_, i) => i).sort((i, j) => place(i) - place(j));
}

/**
 * F# RFC FS-1093: the method that takes the call without a type-directed conversion, then the one that needs no two
 * steps of one for an argument, then the one that only makes a value a `Nullable`, then the one it takes without a
 * warning. An inserted conversion is such a warning itself, so of two that need one neither is without.
 */
function lessConverted<M, T>(a: Application<M, T>, b: Application<M, T>, rules: TypeRules<T>): Preference {
  const [passedToA, passedToB] = [inOrderPassed(a), inOrderPassed(b)];
  // An argument both take as one type is converted alike for both.
  const alike = (i: number): boolean => a.taken[i] != null && b.taken[i] != null && rules.isSame(a.taken[i]!, b.taken[i]!) === true && a.conversions[i] === b.conversions[i];
  /** Whatever the two may insert between them, by rank, for the arguments passed so far. */
  let pairs: ReadonlyArray<readonly [Inserted, Inserted]> = [['none', 'none']];
  passedToA.forEach((i, at) => {
    const j = passedToB[at]!;
    const [byA, byB] = [insertedBy(a.conversions[i]!, a.taken[i] ?? null, rules), insertedBy(b.conversions[j]!, b.taken[j] ?? null, rules)];
    const next = i === j && alike(i) ? byA.map((one) => [one, one] as const) : byA.flatMap((one) => byB.map((other) => [one, other] as const));
    const found = pairs.flatMap(([first, second]) => next.map(([one, other]) => [insertedFirst(first, one), insertedFirst(second, other)] as const));
    pairs = [...new Map(found.map((pair) => [pair.join(), pair])).values()];
  });
  const narrowing = without(a.method.narrows === true, b.method.narrows === true);
  const preferences = new Set(pairs.map(([first, second]): Preference => {
    const difference = INSERTED.indexOf(first) - INSERTED.indexOf(second);
    if (difference === 0) return first === 'none' ? narrowing : 'neither';
    return difference < 0 ? 'first' : 'second';
  }));
  const [only] = preferences;
  return preferences.size === 1 ? only! : 'unknown';
}

export const insertedConversions: FsharpRules = {
  prefersConversion: lessConverted,
};
