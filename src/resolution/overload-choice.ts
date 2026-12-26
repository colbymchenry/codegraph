/**
 * Which method of a group an F# call means, as the F# language specification
 * decides it ("Method Application Resolution"): the methods that can take the
 * call, and of those the one its rules prefer.
 *
 * Every step rests on a fact. What is not known rules no method out and speaks
 * for none, so a call the facts do not settle comes out undecided, with the
 * methods it may still mean; it is never the first of them. The order the
 * methods come in changes nothing.
 *
 * Pure: what a type is and how one converts to another is the caller's
 * (`TypeRules`), so methods read from F#, C# or an assembly are chosen between
 * alike.
 */

/** How an argument of one type is passed where another is taken. */
export type Conversion =
  | 'same'
  /** To a type parameter of the method, which then stands for it. */
  | 'inferred'
  /** To what the type inherits or implements. */
  | 'subtype'
  /** By a conversion F# inserts: `int` to `int64`, `op_Implicit`. */
  | 'directed'
  | 'impossible'
  | 'unknown';

/**
 * Which of two types is the more specific: `Cat` of `Animal` and `Cat`. A type
 * parameter of a method is as specific as whatever it is compared with.
 */
export type Specificity = 'same' | 'first' | 'second' | 'neither' | 'unknown';

export interface TypeRules<T> {
  convert(from: T, to: T): Conversion;
  compare(first: T, second: T): Specificity;
  /** What a value of `type` holds when it is a reference cell, which F# passes where a reference is taken. */
  cellContent(type: T): { of: T } | 'none' | 'unknown';
}

export type Passing = 'value' | 'ref' | 'out' | 'in';

export interface Parameter<T> {
  name?: string;
  /** The type of what a call passes for it. */
  type: T;
  /** Its type as the method declares it, where that is another: `int option` for the `int` of `?size: int`. */
  declaredAs?: T;
  passing: Passing;
  /** A call may leave it out. */
  optional: boolean;
  /** Set for a ParamArray: the type of each of the trailing arguments it collects. */
  elementType?: T;
}

export interface Method<M, T> {
  /** One method can have several declarations: the branches of an `#if`. None for a method of another assembly. */
  declarations: readonly M[];
  /** Null where the declaration cannot be read. */
  parameters: readonly Parameter<T>[] | null;
  /** How many type parameters of its own it has. */
  typeParameters: number;
  /** Set for an extension member: the line its module was opened on, and the type it extends. */
  extension: { openedAt: number; of: T } | null;
  /** Whether what the method returns may have a property `name`, which `M(name = value)` then sets. */
  mayReturnSettable?: (name: string) => boolean;
}

export interface Argument<T> {
  /** `size` of `M(size = 2)`. */
  name?: string;
  /** Written `&x`. */
  byAddress: boolean;
  type: T;
}

export type Choice<M> =
  /** `converts`: an argument is known to be of another type than it takes, so a method that takes that type would be preferred to it. */
  | { is: 'one'; declarations: readonly M[]; converts: boolean }
  /** Every method of the group is ruled out. */
  | { is: 'none' }
  /** The methods left, two or more, by their declarations. */
  | { is: 'undecided'; methods: ReadonlyArray<readonly M[]> };

/** One way a method takes a call (a "prospective method call" of the specification). */
interface Application<M, T> {
  method: Method<M, T>;
  /** Every parameter of the method. */
  parameters: readonly Parameter<T>[];
  /** Those the arguments without a name fill one by one. */
  filled: readonly Parameter<T>[];
  /** What each argument is passed to, in the order of the call; null for one that sets a property. */
  taken: ReadonlyArray<T | null>;
  conversions: readonly Conversion[];
  /** The element type of the ParamArray the call fills with separate arguments. */
  collected: T | null;
  /** `out` parameters the call leaves out, whose values it returns. */
  returnsOut: boolean;
  /** Optional parameters the call leaves out. */
  leavesOptional: boolean;
}

type Preference = 'first' | 'second' | 'neither' | 'unknown';

/** The method of `group` a call passing `args` means; `args` is null for a method handed on as a value. */
export function chooseMethod<M, T>(group: readonly Method<M, T>[], args: readonly Argument<T>[] | null, rules: TypeRules<T>): Choice<M> {
  if (args === null) return choiceOf(group, new Set());
  const possible = group.flatMap((method) => {
    if (method.parameters === null) return [unread(method, args)];
    return applicationsOf(method, method.parameters, args, rules);
  });
  const converting = new Set(possible.filter((a) => a.conversions.some((c) => c === 'directed' || c === 'subtype')).map((a) => a.method));
  // F# takes the one method that takes the arguments as they are, before its rules prefer any.
  const exact = possible.filter((a) => takesAsTheyAre(a) === 'yes');
  const maybeExact = possible.filter((a) => takesAsTheyAre(a) === 'unknown');
  if (exact.length === 1 && maybeExact.length === 0) return choiceOf([exact[0]!.method], converting);
  const onlyExact = exact.length === 0 ? maybeExact : exact.length === 1 ? exact : [];

  const isCertain = (a: Application<M, T>): boolean => a.method.parameters !== null && !a.conversions.includes('unknown');
  const isBeaten = (a: Application<M, T>): boolean =>
    possible.some((b) => b !== a && isCertain(b) && preferenceOf(b, a, rules) === 'first');
  const left = new Set([...onlyExact, ...possible.filter((a) => !isBeaten(a))].map((a) => a.method));
  return choiceOf(group.filter((method) => left.has(method)), converting);
}

/** Whether every argument is of the very type taken, or one F# converts by itself to it. */
function takesAsTheyAre<M, T>(application: Application<M, T>): 'yes' | 'no' | 'unknown' {
  if (application.conversions.some((c) => c === 'subtype' || c === 'inferred')) return 'no';
  return application.method.parameters === null || application.conversions.includes('unknown') ? 'unknown' : 'yes';
}

function choiceOf<M, T>(left: readonly Method<M, T>[], converting: ReadonlySet<Method<M, T>>): Choice<M> {
  if (left.length === 0) return { is: 'none' };
  if (left.length === 1) return { is: 'one', declarations: left[0]!.declarations, converts: converting.has(left[0]!) };
  return { is: 'undecided', methods: left.map((m) => m.declarations) };
}

function unread<M, T>(method: Method<M, T>, args: readonly Argument<T>[]): Application<M, T> {
  return { method, parameters: [], filled: [], taken: [], conversions: args.map(() => 'unknown'), collected: null, returnsOut: false, leavesOptional: false };
}

/** The ways `method` can take `args`: none when a fact rules it out, two when a ParamArray is filled by an array or by separate arguments. */
function applicationsOf<M, T>(
  method: Method<M, T>,
  parameters: readonly Parameter<T>[],
  args: readonly Argument<T>[],
  rules: TypeRules<T>,
): Application<M, T>[] {
  const named = new Map<Argument<T>, Parameter<T>>();
  const setters = new Set<Argument<T>>();
  for (const arg of args) {
    if (arg.name === undefined) continue;
    const parameter = parameters.find((p) => p.name === arg.name);
    if (parameter) named.set(arg, parameter);
    else if (method.mayReturnSettable?.(arg.name)) setters.add(arg);
    else return [];
  }
  const filledByName = new Set(named.values());
  const formal = parameters.filter((p) => !filledByName.has(p));
  const unnamed = args.filter((a) => a.name === undefined);

  const last = formal[formal.length - 1];
  const forms: Array<{ formal: readonly Parameter<T>[]; collected: T | null }> = [{ formal, collected: null }];
  if (last?.elementType !== undefined) forms.push({ formal: formal.slice(0, -1), collected: last.elementType });

  return forms.flatMap((form): Application<M, T>[] => {
    if (form.collected === null && unnamed.length > form.formal.length) return [];
    const filled = form.formal.slice(0, unnamed.length);
    const omitted = form.formal.slice(unnamed.length);
    if (!omitted.every((p) => p.optional || p.passing === 'out')) return [];

    const taken: Array<T | null> = [];
    const conversions: Conversion[] = [];
    let position = 0;
    for (const arg of args) {
      if (setters.has(arg)) {
        taken.push(null);
        conversions.push('unknown');
        continue;
      }
      const parameter = named.get(arg) ?? filled[position++];
      const type = parameter ? parameter.type : form.collected!;
      taken.push(type);
      conversions.push(passed(arg, type, parameter?.passing ?? 'value', rules));
    }
    if (conversions.includes('impossible')) return [];
    return [{
      method, parameters, filled, taken, conversions, collected: form.collected,
      returnsOut: omitted.some((p) => !p.optional), leavesOptional: omitted.some((p) => p.optional),
    }];
  });
}

/** How `arg` is passed to a parameter of `type`. */
function passed<T>(arg: Argument<T>, type: T, passing: Passing, rules: TypeRules<T>): Conversion {
  if (arg.byAddress) {
    // A pointer to a `T` fills no parameter that takes a `T`, and only one to the very type fills a reference.
    return passing === 'value' ? 'impossible' : ofTheType(rules.convert(arg.type, type));
  }
  if (passing === 'value' || passing === 'in') return rules.convert(arg.type, type);
  const content = rules.cellContent(arg.type);
  switch (content) {
    case 'none': return 'impossible';
    case 'unknown': return 'unknown';
    default: return ofTheType(rules.convert(content.of, type));
  }
}

/** How what is passed by reference, not by value, is taken: no conversion of the value applies. */
function ofTheType(converted: Conversion): Conversion {
  return converted === 'subtype' || converted === 'directed' ? 'impossible' : converted;
}

/** Which of two applicable methods F# prefers, by the first of its rules that tells them apart. */
function preferenceOf<M, T>(a: Application<M, T>, b: Application<M, T>, rules: TypeRules<T>): Preference {
  if (a.method === b.method) return 'neither';
  if (a.method.parameters === null || b.method.parameters === null) return 'unknown';
  const conversions = withoutConversion(a, b, rules);
  if (conversions !== 'neither') return conversions;
  // What an extension extends is compared as an argument is.
  const extended = a.method.extension !== null && b.method.extension !== null ? [rules.compare(a.method.extension.of, b.method.extension.of)] : [];
  const steps: Preference[] = [
    a.collected !== null && b.collected !== null
      ? preferenceBy(rules.compare(a.collected, b.collected))
      : without(a.collected !== null, b.collected !== null),
    without(a.returnsOut, b.returnsOut),
    without(a.leavesOptional, b.leavesOptional),
    a.filled.length === b.filled.length ? moreSpecific([...extended, ...comparisons(a.filled, b.filled, rules)]) : 'neither',
    without(a.method.extension !== null, b.method.extension !== null),
    lastOpened(a.method.extension, b.method.extension),
    without(a.method.typeParameters > 0, b.method.typeParameters > 0),
    moreSpecific(comparisons(a.parameters, b.parameters, rules)),
  ];
  return steps.find((s) => s !== 'neither') ?? 'neither';
}

/** F# RFC FS-1093: the one that takes the call without a type-directed conversion. */
function withoutConversion<M, T>(a: Application<M, T>, b: Application<M, T>, rules: TypeRules<T>): Preference {
  // An argument both take as one type is converted for both or for neither.
  const alike = a.taken.map((type, i) => type !== null && b.taken[i] != null && rules.compare(type, b.taken[i]!) === 'same' && a.conversions[i] === b.conversions[i]);
  if (alike.some((same, i) => same && a.conversions[i] === 'directed')) return 'neither';
  const converts = (x: Application<M, T>): boolean | null => {
    const own = x.conversions.filter((_, i) => !alike[i]);
    return own.includes('directed') ? true : own.includes('unknown') ? null : false;
  };
  const [first, second] = [converts(a), converts(b)];
  if (first === null || second === null) return 'unknown';
  // Where a conversion both may make is not known, neither is what theirs decides.
  return first !== second && alike.some((same, i) => same && a.conversions[i] === 'unknown') ? 'unknown' : without(first, second);
}

/** The one that does not have what F# would rather do without. */
function without(first: boolean, second: boolean): Preference {
  return first === second ? 'neither' : first ? 'second' : 'first';
}

function preferenceBy(specificity: Specificity): Preference {
  return specificity === 'same' ? 'neither' : specificity;
}

/** How the parameters of two methods compare, one by one; nothing where they are not as many. */
function comparisons<T>(first: readonly Parameter<T>[], second: readonly Parameter<T>[], rules: TypeRules<T>): Specificity[] {
  if (first.length !== second.length) return [];
  return first.map((p, i) => {
    const q = second[i]!;
    const compared = rules.compare(p.declaredAs ?? p.type, q.declaredAs ?? q.type);
    if (p.passing === q.passing) return compared;
    // A reference is of no type a value is; of a `T` and an `inref<T>` F# prefers the `T`.
    if (compared === 'unknown') return 'unknown';
    if (compared !== 'same') return 'neither';
    return p.passing === 'value' && q.passing === 'in' ? 'first' : p.passing === 'in' && q.passing === 'value' ? 'second' : 'neither';
  });
}

/** The method with a parameter more specific than the other's, and none less so. */
function moreSpecific(compared: readonly Specificity[]): Preference {
  const has = (s: Specificity): boolean => compared.includes(s);
  if (has('first') && has('second')) return 'neither';
  if (has('unknown')) return 'unknown';
  return has('first') ? 'first' : has('second') ? 'second' : 'neither';
}

function lastOpened(a: { openedAt: number } | null, b: { openedAt: number } | null): Preference {
  if (a === null || b === null || a.openedAt === b.openedAt) return 'neither';
  return a.openedAt > b.openedAt ? 'first' : 'second';
}
