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
  /** To what the type inherits or implements. */
  | 'subtype'
  /** By a conversion F# inserts: `int` to `int64`, `op_Implicit`. */
  | 'directed'
  | 'impossible'
  | 'unknown';

/** Which of two types is the more specific: `Cat` of `Animal` and `Cat`. */
export type Specificity = 'same' | 'first' | 'second' | 'neither' | 'unknown';

export interface TypeRules<T> {
  convert(from: T, to: T): Conversion;
  compare(first: T, second: T): Specificity;
}

export type Passing = 'value' | 'ref' | 'out' | 'in';

export interface Parameter<T> {
  name?: string;
  type: T;
  passing: Passing;
  /** A call may leave it out. */
  optional: boolean;
  /** Set for a ParamArray: the type of each of the trailing arguments it collects. */
  elementType?: T;
}

export interface Method<M, T> {
  /** One method can have several declarations: the branches of an `#if`. */
  declarations: readonly M[];
  /** Null where the declaration cannot be read. */
  parameters: readonly Parameter<T>[] | null;
  /** How many type parameters of its own it has. */
  typeParameters: number;
  /** Set for an extension member, with the line its module was opened on. */
  extension: { openedAt: number } | null;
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
  | { is: 'one'; declarations: readonly M[] }
  /** Every method of the group is ruled out. */
  | { is: 'none' }
  /** The methods left, two or more, by their declarations. */
  | { is: 'undecided'; methods: ReadonlyArray<readonly M[]> };

/** One way a method takes a call (a "prospective method call" of the specification). */
interface Application<M, T> {
  method: Method<M, T>;
  /** What each argument is passed to, in the order of the call; null for one that sets a property. */
  taken: ReadonlyArray<T | null>;
  conversions: readonly Conversion[];
  /** The element type of the ParamArray the call fills with separate arguments. */
  collected: T | null;
  /** `out` parameters the call leaves out, whose values it returns. */
  returnsOut: boolean;
  /** Optional parameters the call leaves out. */
  leavesOptional: boolean;
  certain: boolean;
}

type Preference = 'first' | 'second' | 'neither' | 'unknown';

/** The method of `group` a call passing `args` means; `args` is null for a method handed on as a value. */
export function chooseMethod<M, T>(group: readonly Method<M, T>[], args: readonly Argument<T>[] | null, rules: TypeRules<T>): Choice<M> {
  if (args === null) return choiceOf(group);
  const possible = group.flatMap((method) => {
    if (method.parameters === null) return [unread(method, args)];
    return applicationsOf(method, method.parameters, args, rules);
  });
  const beaten = (a: Application<M, T>): boolean =>
    possible.some((b) => b !== a && b.certain && preferenceOf(b, a, args, rules) === 'first');
  const left = possible.filter((a) => !beaten(a));
  return choiceOf(group.filter((method) => left.some((a) => a.method === method)));
}

function choiceOf<M, T>(left: readonly Method<M, T>[]): Choice<M> {
  if (left.length === 0) return { is: 'none' };
  if (left.length === 1) return { is: 'one', declarations: left[0]!.declarations };
  return { is: 'undecided', methods: left.map((m) => m.declarations) };
}

function unread<M, T>(method: Method<M, T>, args: readonly Argument<T>[]): Application<M, T> {
  return { method, taken: [], conversions: args.map(() => 'unknown'), collected: null, returnsOut: false, leavesOptional: false, certain: false };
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
    if (form.collected === null ? unnamed.length > form.formal.length : unnamed.length < form.formal.length) return [];
    const omitted = form.formal.slice(unnamed.length);
    const returnsOut = omitted.length > 0 && omitted.every((p) => p.passing === 'out');
    const leavesOptional = !returnsOut && omitted.length > 0;
    if (leavesOptional && !omitted.every((p) => p.optional)) return [];

    const taken: Array<T | null> = [];
    const conversions: Conversion[] = [];
    let position = 0;
    for (const arg of args) {
      if (setters.has(arg)) {
        taken.push(null);
        conversions.push('unknown');
        continue;
      }
      const parameter = named.get(arg) ?? form.formal[position++];
      const type = parameter ? parameter.type : form.collected!;
      taken.push(type);
      conversions.push(passed(arg, type, parameter?.passing ?? 'value', rules));
    }
    if (conversions.includes('impossible')) return [];
    return [{ method, taken, conversions, collected: form.collected, returnsOut, leavesOptional, certain: !conversions.includes('unknown') }];
  });
}

/** How `arg` is passed to a parameter of `type`. */
function passed<T>(arg: Argument<T>, type: T, passing: Passing, rules: TypeRules<T>): Conversion {
  const converted = rules.convert(arg.type, type);
  if (arg.byAddress) {
    // A pointer to a `T` fills no parameter that takes a `T`, and only one to the very type fills a reference.
    if (passing === 'value') return 'impossible';
    return converted === 'subtype' || converted === 'directed' ? 'impossible' : converted;
  }
  if (passing === 'value' || passing === 'in') return converted;
  // Without `&`, a reference takes a reference cell of the type, which the type itself is not.
  return converted === 'unknown' ? 'unknown' : 'impossible';
}

/** Which of two applicable methods F# prefers, by the first of its rules that tells them apart. */
function preferenceOf<M, T>(a: Application<M, T>, b: Application<M, T>, args: readonly Argument<T>[], rules: TypeRules<T>): Preference {
  if (a.method === b.method) return 'neither';
  if (a.method.parameters === null || b.method.parameters === null) return 'unknown';
  const compared = args.map((_, i): Specificity => {
    const [first, second] = [a.taken[i] ?? null, b.taken[i] ?? null];
    return first === null || second === null ? (first === second ? 'same' : 'unknown') : rules.compare(first, second);
  });

  // F# RFC FS-1093: a method that takes the call without a type-directed conversion comes first.
  const directed = (x: Application<M, T>): 'yes' | 'no' | 'unknown' => {
    const where = x.conversions.filter((_, i) => compared[i] !== 'same');
    return where.includes('directed') ? 'yes' : where.includes('unknown') ? 'unknown' : 'no';
  };
  const conversions = [directed(a), directed(b)];
  if (conversions.includes('unknown')) return 'unknown';
  const steps: Preference[] = [
    without(conversions[0] === 'yes', conversions[1] === 'yes'),
    a.collected !== null && b.collected !== null
      ? preferenceBy(rules.compare(a.collected, b.collected))
      : without(a.collected !== null, b.collected !== null),
    without(a.returnsOut, b.returnsOut),
    without(a.leavesOptional, b.leavesOptional),
    moreSpecific(compared.filter((_, i) => args[i]!.name === undefined)),
    without(a.method.extension !== null, b.method.extension !== null),
    lastOpened(a.method.extension, b.method.extension),
    without(a.method.typeParameters > 0, b.method.typeParameters > 0),
  ];
  return steps.find((s) => s !== 'neither') ?? 'neither';
}

/** The one that does not have what F# would rather do without. */
function without(first: boolean, second: boolean): Preference {
  return first === second ? 'neither' : first ? 'second' : 'first';
}

function preferenceBy(specificity: Specificity): Preference {
  return specificity === 'same' ? 'neither' : specificity;
}

/** The method whose every parameter is at least as specific, and one more so. */
function moreSpecific(compared: readonly Specificity[]): Preference {
  const has = (s: Specificity): boolean => compared.includes(s);
  if (has('neither') || (has('first') && has('second'))) return 'neither';
  if (has('unknown')) return 'unknown';
  return has('first') ? 'first' : has('second') ? 'second' : 'neither';
}

function lastOpened(a: { openedAt: number } | null, b: { openedAt: number } | null): Preference {
  if (a === null || b === null || a.openedAt === b.openedAt) return 'neither';
  return a.openedAt > b.openedAt ? 'first' : 'second';
}
