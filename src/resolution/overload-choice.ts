/**
 * Which method of a group a call means: the methods that can take the call, and
 * of those the one the language of the call prefers.
 *
 * Which can take it is one question for every .NET language, answered here.
 * How a value is passed to a parameter, and which method is preferred, each
 * language states as a whole (`CallRules`), as F# does in
 * ./overload-choice-fsharp.
 *
 * Every step rests on a fact. What is not known rules no method out and speaks
 * for none, so a call the facts do not settle comes out undecided, with the
 * methods it may still mean; it is never the first of them. The order the
 * methods come in changes nothing.
 *
 * Pure: what a type is and how one converts to another is the caller's, so
 * methods read from F#, C# or an assembly are chosen between alike.
 */

/** How an argument of one type is passed where another is taken. */
export type Conversion =
  | 'same'
  /** To a type parameter of the method, which then stands for it. */
  | 'inferred'
  /** To what the type inherits or implements. */
  | 'subtype'
  /** By a conversion the compiler inserts: `int` to `int64`, `op_Implicit`. */
  | 'directed'
  /** To a `Nullable` of its own type: `int` to `Nullable<int>`. */
  | 'madeNullable'
  /** By two that the compiler inserts, the second to a `Nullable`: `int` to `Nullable<int64>`. */
  | 'directedThenMadeNullable'
  /** By a conversion the compiler inserts where the call's other arguments make the type taken the one it converts to, and not at all where they do not. */
  | 'directedIfSettled'
  /** To a type parameter of the method that is limited to some types, where the argument's type is one of them, which is not known; not at all where it is not. */
  | 'inferredIfWithin'
  /** The same, where all that is not known is whether the argument's type has the members the type parameter is to have. */
  | 'inferredIfHas'
  | 'impossible'
  | 'unknown';

/** What a language says of a call: how it passes arguments, and which of the methods that take them it prefers. */
export interface CallRules<T> {
  /** How `argument` is passed to a parameter that takes `type` by `passing`. */
  passed(argument: Argument<T>, type: T, passing: Passing): Conversion;
  /** Whether a call may leave `parameter` out. */
  mayLeaveOut(parameter: Parameter<T>): boolean;
  /** Whether a value of `type` is code itself. */
  isCode?(type: T): boolean;
  /** Whether `type` holds a type parameter of the method that takes it, which the call's arguments settle. */
  holdsTypeParameter(type: T): boolean;
  /**
   * Whether each type parameter of the method can be one type for every argument taken as it: `taken[i]` is what
   * `given[i]` is passed to. `M(x: 'T, y: 'T)` takes no `int` and `string`.
   */
  settles(taken: readonly T[], given: readonly T[]): 'yes' | 'no' | 'unknown';
  /** Of `possible`, every way a method takes the call `call`, those no other is known to be preferred to. */
  preferred<M>(possible: readonly Application<M, T>[], call: Call<T>): readonly Application<M, T>[];
}

export type Passing = 'value' | 'ref' | 'out' | 'in';

export interface Parameter<T> {
  name?: string;
  /** The type of what a call passes for it. */
  type: T;
  /** Its type as the method declares it, where that is another: `int option` for the `int` of `?size: int`, `Expr<int>` for the `int` whose code is taken. */
  declaredAs?: T;
  /** What a call passes is taken as its code, unless it is code already. */
  quoted?: true;
  passing: Passing;
  /** A call may leave it out. */
  optional: boolean;
  /** Set for a ParamArray: the type of each of the trailing arguments it collects. */
  elementType?: T;
}

/** Where the compiler meets the module or namespace that declares an extension member, among all that one `open` brings in. */
export interface MetAt {
  file: string;
  /** Which of the files compiled with the call it is; null where it is none of them, or that is not told. */
  place: number | null;
  line: number;
}

export interface Method<M, T> {
  /** One method can have several declarations: the branches of an `#if`. None for a method of another assembly. */
  declarations: readonly M[];
  /** Null where the declaration cannot be read. */
  parameters: readonly Parameter<T>[] | null;
  /** How many type parameters of its own it has. */
  typeParameters: number;
  /** Whether those are every one it has: false where F# may infer some its declaration does not write. */
  typeParametersCounted: boolean;
  /**
   * Set for an extension member: how late it comes into scope where it is
   * called, the greater the nearer (in F#, the line of the file it is opened
   * on), and the type it extends where a call passes the value it is written
   * on to it — null for a static one, which takes no such value.
   */
  extension: { openedAt: number; metAt?: MetAt; receiver: T | null } | null;
  /**
   * The type that introduces it, where a call can mean methods of a type and of those it inherits: an override is
   * introduced where what it overrides is. `beyond` for one that is introduced by a type of another assembly,
   * which those of the project inherit; `unknown` where it is not told which type introduces it.
   */
  introducedBy?: IntroducingType | 'beyond' | 'unknown';
  /** Whether what the method returns may have a property `name`, which `M(name = value)` then sets. */
  mayReturnSettable?: (name: string) => boolean;
  /**
   * It takes the call only by making a type the calling code names a less general one (`'T` an `int`), which F#
   * does with a warning, and only where no other method takes the call.
   */
  narrows?: boolean;
  /**
   * Whether its type parameters can be chosen for the arguments, where the caller has tried the call on it:
   * `yes` where each has the members it is to have, `unknown` where that rests on something not found out,
   * a member one of them must have or a type one of them inherits.
   */
  settled?: 'yes' | 'unknown';
}

/** A type by what tells it from every other one, with every type it inherits or implements told so. */
export interface IntroducingType {
  identity: string;
  inherits: ReadonlySet<string>;
}

export interface Argument<T> {
  /** `size` of `M(size = 2)`. */
  name?: string;
  /** Written `?size = given`: an option of what the parameter takes, for a parameter a call may leave out. */
  asOption?: true;
  /** Written `&x`, or `ref x`. */
  byAddress: boolean;
  /** The value an extension method is called on: it is passed as what it is, by no conversion the compiler inserts. */
  isReceiver?: true;
  type: T;
  /** Some of its type is left for the call to settle, as in what `null` or an empty list is. */
  leftOpen?: true;
  /** The value of a constant whole number, by which a language may convert it; null for what is no constant, and left out where that is not told. */
  constant?: bigint | null;
}

/** A call as it is written; `arguments` is null for a method handed on as a value. */
export interface Call<T> {
  arguments: readonly Argument<T>[] | null;
  /** The type of the value it is written on, where an extension method is chosen by it as by an argument: an extension method takes it first. */
  receiver?: T;
  /** How many type arguments are written after the method's name: 1 for `M<int>(x)`. */
  typeArguments: number;
}

export type Choice<M> =
  /** `converts`: an argument is known to be of another type than it takes, so a method that takes that type would be preferred to it. */
  | { is: 'one'; declarations: readonly M[]; converts: boolean }
  /** Every method of the group is ruled out. */
  | { is: 'none' }
  /** The methods left, two or more, by their declarations. */
  | { is: 'undecided'; methods: ReadonlyArray<readonly M[]> };

/** `choice` with each method's declarations as `read` gives them. */
export function choiceOver<M, N>(choice: Choice<M>, read: (declarations: readonly M[]) => readonly N[]): Choice<N> {
  switch (choice.is) {
    case 'none': return choice;
    case 'one': return { ...choice, declarations: read(choice.declarations) };
    case 'undecided': return { is: 'undecided', methods: choice.methods.map(read) };
  }
}

/** One way a method takes a call (a "prospective method call" of the F# language specification). */
export interface Application<M, T> {
  method: Method<M, T>;
  /** Every parameter of the method. */
  parameters: readonly Parameter<T>[];
  /** Those the arguments without a name fill one by one. */
  filled: readonly Parameter<T>[];
  /** The arguments, in the order of the call. */
  given: readonly Argument<T>[];
  /** What each is passed to; null for one that sets a property. */
  taken: ReadonlyArray<T | null>;
  /** How what each is passed to takes it. */
  passings: readonly Passing[];
  conversions: readonly Conversion[];
  /** Whether its type parameters can be chosen for the arguments together, where each argument alone can be taken. */
  settled: 'yes' | 'unknown';
  /** The element type of the ParamArray the call fills with separate arguments. */
  collected: T | null;
  /** `out` parameters the call leaves out, whose values it returns. */
  returnsOut: boolean;
  /** Optional parameters the call leaves out. */
  leavesOptional: boolean;
}

/** Which of two is preferred: `unknown` where what is not known decides it. */
export type Preference = 'first' | 'second' | 'neither' | 'unknown';

/** The method of `all` the call `call` means. */
export function chooseMethod<M, T>(all: readonly Method<M, T>[], call: Call<T>, rules: CallRules<T>): Choice<M> {
  // Type arguments a call writes are the method's own type parameters, one for one.
  const group = call.typeArguments === 0 ? all : all.filter((m) => !m.typeParametersCounted || m.typeParameters === call.typeArguments);
  const args = call.arguments;
  if (args === null) return choiceOf(group, new Set());
  const possible = group.flatMap((method) => {
    if (method.parameters === null) return [unread(method, args)];
    return applicationsOf(method, method.parameters, args, call, rules);
  });
  const converting = new Set(possible.filter((a) => a.conversions.some((c) => c === 'subtype' || isInserted(c))).map((a) => a.method));
  const left = new Set(rules.preferred(possible, call).map((a) => a.method));
  return choiceOf(group.filter((method) => left.has(method)), converting);
}

/**
 * Those of `possible` no other beats: one that `prefers` puts first, and that takes the call wherever the beaten
 * one does. `isSame` says whether two types are one.
 */
export function unbeaten<M, T>(
  possible: readonly Application<M, T>[],
  prefers: (a: Application<M, T>, b: Application<M, T>) => Preference,
  isSame: (a: T, b: T) => boolean | null,
): Application<M, T>[] {
  /** Whether `b` takes the call wherever `a` does: each argument it is known to take, or takes as the very type `a` takes it as. */
  const takesWhere = (b: Application<M, T>, a: Application<M, T>): boolean =>
    b.method.parameters !== null && b.settled === 'yes' && b.conversions.every((conversion, i) => {
      if (conversion === 'directedIfSettled') return false;
      if (conversion !== 'unknown' && conversion !== 'inferredIfWithin' && conversion !== 'inferredIfHas') return true;
      const [mine, other] = [b.taken[i], a.taken[i]];
      return mine != null && other != null && isSame(mine, other) === true;
    });
  return possible.filter((a) => !possible.some((b) => b !== a && takesWhere(b, a) && prefers(b, a) === 'first'));
}

/** The one that does not have what the language would rather do without. */
export function without(first: boolean, second: boolean): Preference {
  return first === second ? 'neither' : first ? 'second' : 'first';
}

/** Whether the value passed is another than the argument, one the compiler makes of it. */
function isInserted(conversion: Conversion): boolean {
  switch (conversion) {
    case 'directed':
    case 'madeNullable':
    case 'directedThenMadeNullable':
    case 'directedIfSettled': return true;
    case 'same':
    case 'inferred':
    case 'subtype':
    case 'inferredIfWithin':
    case 'inferredIfHas':
    case 'impossible':
    case 'unknown': return false;
  }
}

/** Whether the value passed is known to be the argument itself. */
export function passesAsItIs(conversion: Conversion): boolean {
  return conversion !== 'unknown' && !isInserted(conversion);
}

/** How what is passed by reference, not by value, is taken: no conversion of the value applies. */
export function ofTheType(converted: Conversion): Conversion {
  return converted === 'subtype' || isInserted(converted) ? 'impossible' : converted;
}

function choiceOf<M, T>(left: readonly Method<M, T>[], converting: ReadonlySet<Method<M, T>>): Choice<M> {
  if (left.length === 0) return { is: 'none' };
  if (left.length === 1) return { is: 'one', declarations: left[0]!.declarations, converts: converting.has(left[0]!) };
  return { is: 'undecided', methods: left.map((m) => m.declarations) };
}

function unread<M, T>(method: Method<M, T>, args: readonly Argument<T>[]): Application<M, T> {
  return { method, parameters: [], filled: [], given: args, taken: [], passings: [], conversions: args.map(() => 'unknown'), settled: 'unknown', collected: null, returnsOut: false, leavesOptional: false };
}

/** The ways `method` can take `args`: none when a fact rules it out, two when a ParamArray is filled by an array or by separate arguments. */
function applicationsOf<M, T>(
  method: Method<M, T>,
  passed: readonly Parameter<T>[],
  written: readonly Argument<T>[],
  call: Call<T>,
  rules: CallRules<T>,
): Application<M, T>[] {
  const typeArgumentsWritten = call.typeArguments > 0;
  const named = new Map<Argument<T>, Parameter<T>>();
  const extended = method.extension?.receiver;
  const receiver: Argument<T> | null = call.receiver !== undefined && extended != null ? { byAddress: false, isReceiver: true, type: call.receiver } : null;
  const taker: Parameter<T> | null = receiver && extended != null ? { type: extended, passing: 'value', optional: false } : null;
  if (receiver && taker) named.set(receiver, taker);
  // The value comes after the arguments here, so that these are at one place for every method.
  const args = receiver ? [...written, receiver] : written;
  const parameters = taker ? [...passed, taker] : passed;
  const setters = new Set<Argument<T>>();
  for (const arg of args) {
    if (arg.name === undefined) continue;
    const parameter = parameters.find((p) => p.name === arg.name);
    // Only a parameter a call may leave out is given an option of its value.
    if (parameter && arg.asOption && !parameter.optional) return [];
    if (parameter) named.set(arg, parameter);
    else if (method.mayReturnSettable?.(arg.name)) setters.add(arg);
    else return [];
  }
  const filledByName = new Set(named.values());
  const formal = parameters.filter((p) => !filledByName.has(p));
  const unnamed = written.filter((a) => a.name === undefined);

  const last = formal[formal.length - 1];
  const forms: Array<{ formal: readonly Parameter<T>[]; collected: T | null }> = [{ formal, collected: null }];
  if (last?.elementType !== undefined) forms.push({ formal: formal.slice(0, -1), collected: last.elementType });

  return forms.flatMap((form): Application<M, T>[] => {
    if (form.collected === null && unnamed.length > form.formal.length) return [];
    const filled = form.formal.slice(0, unnamed.length);
    const omitted = form.formal.slice(unnamed.length);
    if (!omitted.every(rules.mayLeaveOut)) return [];

    const taken: Array<T | null> = [];
    const passings: Passing[] = [];
    const conversions: Conversion[] = [];
    // What is passed by value, with what takes it: a type parameter is chosen for all of them together.
    const byValue: { taken: T[]; given: T[] } = { taken: [], given: [] };
    let position = 0;
    for (const arg of args) {
      if (setters.has(arg)) {
        taken.push(null);
        passings.push('value');
        conversions.push('unknown');
        continue;
      }
      const parameter = named.get(arg) ?? filled[position++];
      if (arg.asOption || (parameter?.quoted && rules.isCode?.(arg.type))) {
        const type = parameter?.declaredAs ?? null;
        taken.push(type);
        passings.push('value');
        conversions.push(type === null ? 'unknown' : rules.passed(arg, type, 'value'));
        if (type !== null) {
          byValue.taken.push(type);
          byValue.given.push(arg.type);
        }
        continue;
      }
      const type = parameter ? parameter.type : form.collected!;
      const passing = parameter?.passing ?? 'value';
      taken.push(type);
      passings.push(passing);
      conversions.push(rules.passed(arg, type, passing));
      if (!arg.byAddress && passing === 'value') {
        byValue.taken.push(type);
        byValue.given.push(arg.type);
      }
    }
    if (!typeArgumentsWritten) {
      // A value is converted only to a type known whole: a type parameter of the method in it is settled by another argument, or not at all.
      const open = taken.map((type) => type !== null && rules.holdsTypeParameter(type));
      const settledElsewhere = (i: number): boolean => open.some((isOpen, j) => isOpen && j !== i) || (method.extension?.receiver != null && rules.holdsTypeParameter(method.extension.receiver));
      conversions.forEach((conversion, i) => {
        if (isInserted(conversion) && open[i]) conversions[i] = settledElsewhere(i) ? 'directedIfSettled' : 'impossible';
      });
    }
    // The caller's trial has looked for the members.
    if (method.settled === 'yes') conversions.forEach((conversion, i) => { if (conversion === 'inferredIfHas') conversions[i] = 'inferred'; });
    if (conversions.includes('impossible')) return [];
    // Type arguments a call writes are not read into the parameters: nothing is said of what they make the same.
    const chosen = typeArgumentsWritten ? 'yes' : rules.settles(byValue.taken, byValue.given);
    if (chosen === 'no') return [];
    const settled = method.settled === 'unknown' ? 'unknown' : chosen;
    return [{
      method, parameters, filled, given: args, taken, passings, conversions, settled, collected: form.collected,
      returnsOut: omitted.some((p) => !p.optional), leavesOptional: omitted.some((p) => p.optional),
    }];
  });
}

