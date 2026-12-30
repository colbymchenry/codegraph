/**
 * A .NET type as a declaration or an expression states it, whichever language
 * wrote it, and how a value of one is passed where another is taken. What is
 * not known is `unknown`, which nothing is concluded from.
 */
import type { NumberKind, TypeKind } from '../extraction/languages/fsharp-store';
import type { Node } from '../types';
import { basesStatedBy, builtInBasesOf, implementsType, tupleTypeOf, type DotnetLibrary, type LibraryEntity, type LibraryMember, type LibraryType } from './dotnet-library';
import type { Conversion, Method, Parameter } from './overload-choice';
import type { Specificity, TypeRules } from './overload-choice-fsharp';
import type { HowMade } from './fsharp-inference';

const BASIC = [
  'System.Boolean', 'System.Byte', 'System.Char', 'System.Decimal', 'System.Double', 'System.Int16', 'System.Int32', 'System.Int64',
  'System.IntPtr', 'System.Object', 'System.SByte', 'System.Single', 'System.String', 'System.UInt16', 'System.UInt32', 'System.UInt64',
  'System.UIntPtr', 'System.Numerics.BigInteger', 'Microsoft.FSharp.Core.Unit',
] as const;

/** The types both languages have names of their own for (`int`, `string`), by their .NET names. */
export type BasicType = (typeof BASIC)[number];

/** Each of them. The compiler gives some of these members no declaration states (F# language specification, "Simulation of Solutions for Member Constraints"). */
export const BASIC_TYPES: ReadonlySet<string> = new Set(BASIC);

export type DotnetType =
  /** A type of FSharp.Core or .NET, by its .NET name: `` System.Collections.Generic.List`1 ``. */
  | { is: 'known'; name: string; arguments: readonly DotnetType[] }
  /** A type the project declares: every declaration of it, a partial type's parts among them. Null for type arguments that are not read. */
  | { is: 'declared'; declarations: readonly [Node, ...Node[]]; arguments: readonly DotnetType[] | null }
  /** A type the project does not declare, by the name it is written with and the namespaces open there: what else it is is not known. */
  | { is: 'outside'; name: string; opened: string; arguments: readonly DotnetType[] }
  /** A type F# tells by how it is made, and by no name: an anonymous record. */
  | { is: 'made'; how: HowMade; key: string; arguments: readonly DotnetType[] }
  | { is: 'array'; of: DotnetType }
  /** `T*` of C#, `nativeptr<T>` of F#. */
  | { is: 'pointer'; of: DotnetType }
  | { is: 'function'; from: DotnetType; to: DotnetType }
  | { is: 'tuple'; items: readonly DotnetType[] }
  /**
   * A type parameter of the method called, which the call chooses: among the types within `limit`, where it has
   * one. `name` tells it from the method's others, where the declaration is read with them: one name is one type.
   */
  | { is: 'chosen'; name?: string; limit?: TypeLimit }
  /**
   * A type parameter of the declaration the code is written in, by its name there: it is no other type, and a
   * value of it is passed only as what `limit` says it is. Null where what limits it is not read.
   */
  | { is: 'own'; name: string; limit: TypeLimit | null }
  /**
   * A type the code names without declaring it (`'T` of `(v: 'T when 'T: struct)`): the rest of the code says
   * which type it is, and it is one within `limit`. `name` is what the code calls it, where it gives it a name: one
   * name is one type.
   */
  | { is: 'named'; name?: string; limit: TypeLimit }
  /**
   * A type the code has not settled where a value of it is passed: the call settles it, as what the method called
   * takes there, among the types within `limit` where the code has asked anything of it; null where it has not.
   */
  | { is: 'open'; limit: TypeLimit | null }
  | { is: 'unknown' };

/**
 * What limits a type parameter (`#seq<int>`, `'T when 'T :> seq<int>`, `^T: (member Length: int)`): the types
 * it is, inherits or implements, and the names of the members it has, whatever those are to take and give.
 * `whole` is false where more limits it than these.
 */
export interface TypeLimit {
  atLeast: readonly DotnetType[];
  has: readonly string[];
  /** What a constraint says the type is to be: `'T: struct`, `'T: not struct`, `'T: null`. */
  kinds: readonly TypeKind[];
  whole: boolean;
}

export const UNKNOWN: DotnetType = { is: 'unknown' };

/** The types `type` is made of: its type arguments, what an array holds, a function takes and gives. None of a type not told whole. */
export function partsOf(type: DotnetType): readonly DotnetType[] {
  switch (type.is) {
    case 'known':
    case 'made':
    case 'outside': return type.arguments;
    case 'declared': return type.arguments ?? [];
    case 'array':
    case 'pointer': return [type.of];
    case 'function': return [type.from, type.to];
    case 'tuple': return type.items;
    case 'chosen': case 'own': case 'named': case 'open': case 'unknown': return [];
  }
}

/** `type` with each type in it that `by` gives another for replaced by that. */
function replaced(type: DotnetType, by: (type: DotnetType) => DotnetType | null): DotnetType {
  const other = by(type);
  if (other) return other;
  const read = (t: DotnetType): DotnetType => replaced(t, by);
  const limited = (limit: TypeLimit): TypeLimit => ({ ...limit, atLeast: limit.atLeast.map(read) });
  switch (type.is) {
    case 'known':
    case 'made':
    case 'outside': return { ...type, arguments: type.arguments.map(read) };
    case 'declared': return { ...type, arguments: type.arguments && type.arguments.map(read) };
    case 'array':
    case 'pointer': return { ...type, of: read(type.of) };
    case 'function': return { is: 'function', from: read(type.from), to: read(type.to) };
    case 'tuple': return { is: 'tuple', items: type.items.map(read) };
    case 'chosen': return type.limit ? { ...type, limit: limited(type.limit) } : type;
    case 'named': return { ...type, limit: limited(type.limit) };
    case 'open': return type.limit ? { is: 'open', limit: limited(type.limit) } : type;
    case 'own':
    case 'unknown': return type;
  }
}

/** `type` with each type parameter of the declaration it is written in (`own`) as the type `stands` gives for its name. */
export function withOwnAs(type: DotnetType, stands: (name: string) => DotnetType): DotnetType {
  return replaced(type, (t) => (t.is === 'own' ? stands(t.name) : null));
}

/** `type` with each type parameter of the method called (`chosen`) as the type `stands` gives for its name, which it may not have. */
export function withChosenAs(type: DotnetType, stands: (name: string | undefined) => DotnetType): DotnetType {
  return replaced(type, (t) => (t.is === 'chosen' ? stands(t.name) : null));
}

/**
 * `type` as every language but F# has it: an F# function is an `FSharpFunc`, an F# tuple a `Tuple`, and a unit of
 * measure is nothing. `typeParameters` says how many type parameters the compiled type `declaration` declares has.
 */
export function asCompiled(type: DotnetType, typeParameters: (declaration: Node) => number | null, library: DotnetLibrary): DotnetType {
  const compiled = (types: readonly DotnetType[]): DotnetType[] => types.map((t) => asCompiled(t, typeParameters, library));
  return replaced(type, (t) => {
    if (t.is === 'function') return { is: 'known', name: 'Microsoft.FSharp.Core.FSharpFunc`2', arguments: compiled([t.from, t.to]) };
    if (t.is === 'tuple') return tupleTypeOf(compiled(t.items), knownType);
    if (t.is === 'known') {
      const plain = library.entity(t.name)?.unmeasured;
      return plain ? statedIn(plain, []) : null;
    }
    if (t.is === 'declared' && t.arguments !== null) {
      const count = typeParameters(t.declarations[0]);
      const left = count === 0 ? [] : t.arguments.filter((argument) => argument.is !== 'made' || argument.how.none === null);
      return { ...t, arguments: count === null || left.length === count ? compiled(left) : null };
    }
    return null;
  });
}

/** What a number without a unit of measure is written with: nothing. */
const NO_UNIT: DotnetType = { is: 'tuple', items: [] };

export const OPEN: DotnetType = { is: 'open', limit: null };

/** Whether every part of `type` is read: none is unknown, and none is a type parameter a call chooses. */
export function isReadWhole(type: DotnetType): boolean {
  return isTold(type) && !holdsChosen(type);
}

/** Whether `type` has a type parameter of a method in it. */
function holdsChosen(type: DotnetType): boolean {
  return type.is === 'chosen' || partsOf(type).some(holdsChosen);
}

/** `type` with each type parameter a call chooses in it free of its limit. */
function unlimited(type: DotnetType): DotnetType {
  return replaced(type, (t) => (t.is === 'chosen' ? { is: 'chosen', ...(t.name === undefined ? {} : { name: t.name }) } : null));
}

/** `type` with each type in it that neither the project nor the library declares left not told: what it is, and what is given for it, the source read does not say. */
export function withoutOutside(type: DotnetType): DotnetType {
  return replaced(type, (t) => (t.is === 'outside' ? UNKNOWN : null));
}

/** Whether no part of `type` is unknown: a type parameter a call chooses is told, as that. */
export function isTold(type: DotnetType): boolean {
  if (type.is === 'chosen') return type.limit === undefined || type.limit.atLeast.every(isTold);
  return !isOpen(type) && partsOf(type).every(isTold);
}

/** Whether what `type` is made of is not told: nothing of it is, or its type arguments are not. */
function isOpen(type: DotnetType): boolean {
  return type.is === 'unknown' || type.is === 'named' || type.is === 'open' || (type.is === 'declared' && type.arguments === null);
}

/** C#'s keywords for .NET types (C# language specification, "Simple types", "The object type", "The string type"). */
export const CSHARP_BASIC_TYPES: Readonly<Record<string, BasicType>> = {
  bool: 'System.Boolean', byte: 'System.Byte', char: 'System.Char', decimal: 'System.Decimal', double: 'System.Double', short: 'System.Int16',
  int: 'System.Int32', long: 'System.Int64', nint: 'System.IntPtr', object: 'System.Object', sbyte: 'System.SByte', float: 'System.Single',
  string: 'System.String', ushort: 'System.UInt16', uint: 'System.UInt32', ulong: 'System.UInt64', nuint: 'System.UIntPtr',
};

function knownType(name: string, args: readonly DotnetType[]): DotnetType {
  return { is: 'known', name, arguments: args };
}

export function basicType(name: BasicType): DotnetType {
  return knownType(name, []);
}

export const OPTION = 'Microsoft.FSharp.Core.FSharpOption`1';

/** Code as data, `<@@ … @@>` and `<@ … @>`: what an expression gives is not told of the first. */
export const UNTYPED_CODE = 'Microsoft.FSharp.Quotations.FSharpExpr';
export const CODE = `${UNTYPED_CODE}\`1`;

/** The pointers of F#, which .NET has no names for. */
const POINTER = 'Microsoft.FSharp.Core.nativeptr`1';
const VOID_POINTER = 'Microsoft.FSharp.Core.voidptr';

/** What `void*` points to. */
export const VOID: DotnetType = knownType('System.Void', []);

/** The name of the type F# has for a pointer to `type`, with its type arguments. */
export function namedPointer(type: DotnetType): { name: string; arguments: readonly DotnetType[] } {
  return type.is === 'known' && type.name === 'System.Void' ? { name: VOID_POINTER, arguments: [] } : { name: POINTER, arguments: [type] };
}

const NULLABLE = 'System.Nullable`1';

/** The `T?` of a value type `type`. */
export function nullableOf(type: DotnetType): DotnetType {
  return knownType(NULLABLE, [type]);
}

/** The `T` of `T?` where `type` is that; null where it is none. */
export function heldByNullable(type: DotnetType): DotnetType | null {
  return type.is === 'known' && type.name === NULLABLE ? (type.arguments[0] ?? UNKNOWN) : null;
}

/**
 * `entity` of FSharp.Core or .NET with `args`, as the type it is: another name of a type is that type, and a number
 * with no unit of measure is the number (`float<1>` is `float`). Null for a module, which is no type.
 */
export function libraryTypeOf(entity: LibraryEntity, args: readonly DotnetType[]): DotnetType | null {
  switch (entity.kind) {
    case 'module': return null;
    case 'abbreviation': return entity.abbreviated ? statedIn(entity.abbreviated, args) : null;
    default: {
      if (entity.fullName === POINTER) return { is: 'pointer', of: args[0] ?? UNKNOWN };
      if (entity.fullName === VOID_POINTER) return { is: 'pointer', of: VOID };
      const made: DotnetType = { is: 'known', name: entity.fullName, arguments: Array.from({ length: entity.typeParameters }, (_, i) => args[i] ?? UNKNOWN) };
      if (!entity.unmeasured) return made;
      const [unit] = args;
      if (unit?.is === 'made') return unit.key === unit.how.none ? statedIn(entity.unmeasured, []) : made;
      // A unit a call is to settle is whatever that makes it. One not told at all may be none, and the number then another type.
      return unit && (unit.is === 'chosen' || unit.is === 'open') ? made : UNKNOWN;
    }
  }
}

/**
 * A type a declaration of the library states, with `ofEntity` for the type
 * parameters of the type it is declared in and `ofMember` for each the
 * declaration lists itself, by its place in the list.
 */
function statedIn(type: LibraryType, ofEntity: readonly DotnetType[], ofMember: (index: number) => DotnetType = () => UNKNOWN): DotnetType {
  const read = (t: LibraryType): DotnetType => statedIn(t, ofEntity, ofMember);
  switch (type.is) {
    case 'unread': return UNKNOWN;
    case 'ofMember': return ofMember(type.index);
    case 'named': return libraryTypeOf(type.entity, type.arguments.map(read)) ?? UNKNOWN;
    case 'ofEntity': return ofEntity[type.index] ?? UNKNOWN;
    case 'function': return { is: 'function', from: read(type.from), to: read(type.to) };
    case 'tuple': return { is: 'tuple', items: type.items.map(read) };
    case 'array': return type.rank === 1 ? { is: 'array', of: read(type.of) } : UNKNOWN;
    case 'reference': return read(type.of);
  }
}

/**
 * A method of FSharp.Core or .NET as a call chooses between it and others
 * (`chooseMethod`), known to the caller as `declaration`: `ofEntity` is
 * what the type it is declared in is written with; `onValue` where it is an
 * extension method called on a value, which is then its first parameter.
 */
export function libraryMethodOf<M>(declaration: M, member: LibraryMember, ofEntity: readonly DotnetType[], onValue: boolean): Method<M, DotnetType> {
  const read = (t: LibraryType): DotnetType => statedIn(t, ofEntity, (index) => ({ is: 'chosen', name: String(index) }));
  const all = member.groups[0] ?? [];
  const self = onValue && member.isExtension ? all[0] : undefined;
  const parameters = (self ? all.slice(1) : all).map((p): Parameter<DotnetType> => {
    const type = read(p.type);
    return {
      type,
      passing: p.out ? 'out' : p.type.is === 'reference' ? 'ref' : 'value',
      optional: p.optional,
      ...(p.takesRest ? { elementType: type.is === 'array' ? type.of : UNKNOWN } : {}),
    };
  });
  return {
    declarations: [declaration],
    // What is applied one argument after another is no method a call chooses by its arguments.
    parameters: member.groups.length === 1 ? parameters : null,
    typeParameters: member.typeParameters,
    typeParametersCounted: true,
    extension: member.isExtension ? { openedAt: 0, receiver: self ? read(self.type) : null } : null,
  };
}

/** What a type of the library, an array or a tuple inherits and implements by itself. None is told of any other type. */
function libraryBasesOf(type: DotnetType, library: DotnetLibrary): DotnetType[] {
  switch (type.is) {
    case 'known': {
      const entity = library.entity(type.name);
      return entity ? basesStatedBy(entity).map((base) => statedIn(base, type.arguments)) : [];
    }
    case 'array':
    case 'tuple': return builtInBasesOf(type, knownType);
    case 'declared': case 'made': case 'outside': case 'pointer': case 'function': case 'chosen': case 'own': case 'named': case 'open': case 'unknown': return [];
  }
}

/**
 * The members named `name` that a value of `type`, of the library, an array or a tuple, has: its own and those it
 * inherits, each with the type that declares it. What a class or a struct implements is a member of the interface alone.
 */
function libraryMembersOf(type: DotnetType, name: string, library: DotnetLibrary): Array<{ member: LibraryMember; in: LibraryEntity; ofEntity: readonly DotnetType[] }> {
  const found: ReturnType<typeof libraryMembersOf> = [];
  const entityOf = (one: DotnetType): LibraryEntity | null => (one.is === 'known' ? library.entity(one.name) : null);
  const throughInterfaces = entityOf(type)?.kind === 'interface';
  const seen = new Set<LibraryEntity>();
  const pending = [type];
  for (let one = pending.pop(); one; one = pending.pop()) {
    const entity = entityOf(one);
    if (entity) {
      if (seen.has(entity)) continue;
      seen.add(entity);
      const ofEntity = one.is === 'known' ? one.arguments : [];
      for (const member of entity.members(name)) found.push({ member, in: entity, ofEntity });
    }
    pending.push(...libraryBasesOf(one, library).filter((base) => throughInterfaces || entityOf(base)?.kind !== 'interface'));
  }
  return found;
}

/**
 * The methods named `name` that a value of `type`, of the library, an array or a tuple, has: its own and those it
 * inherits. They have no declaration in the project.
 */
export function libraryMethodsNamed(name: string, type: DotnetType, library: DotnetLibrary): Method<never, DotnetType>[] {
  return libraryMembersOf(type, name, library).flatMap(({ member, ofEntity }) =>
    (member.kind === 'method' && !member.isStatic ? [{ ...libraryMethodOf(member, member, ofEntity, false), declarations: [] }] : []));
}

/** The type of FSharp.Core or .NET whose .NET name is `name` (`` System.Collections.Generic.List`1 ``), or null. */
export function knownTypeNamed(library: DotnetLibrary, name: string): string | null {
  const entity = library.entity(name);
  return entity && entity.kind !== 'module' && entity.kind !== 'measure' && entity.kind !== 'abbreviation' ? entity.fullName : null;
}

/** Whether a value of `entity`, whatever its type arguments, has a member named `name` besides those every value has of System.Object. */
export function declaresMember(entity: LibraryEntity, name: string, library: DotnetLibrary): boolean {
  return libraryMembersOf(knownType(entity.fullName, []), name, library).some((found) => found.in.fullName !== 'System.Object');
}

/** The names a member asked for as `name` can be declared with: a property `Length` is `get_Length` to a constraint. */
export function accessorNames(name: string): string[] {
  return name.startsWith('get_') || name.startsWith('set_') ? [name, name.slice(4)] : [name];
}

/** The members named `name` every value has, whatever its type: those of System.Object, which a type that names no base inherits. */
export function membersOfAny(name: string, library: DotnetLibrary): readonly LibraryMember[] {
  return (library.entity('System.Object')?.members(name) ?? []).filter((member) => member.kind === 'method');
}

/** The numbers of each kind a format takes. */
const NUMBERS: Record<NumberKind, ReadonlySet<string>> = {
  integer: new Set<BasicType>([
    'System.Byte', 'System.SByte', 'System.Int16', 'System.Int32', 'System.Int64', 'System.UInt16', 'System.UInt32', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr',
  ]),
  fraction: new Set<BasicType>(['System.Double', 'System.Single', 'System.Decimal']),
};

/** Whether no type is of both kinds. */
function areApart(one: TypeKind, other: TypeKind): boolean {
  const isNumber = (kind: TypeKind): boolean => kind === 'integer' || kind === 'fraction';
  if (isNumber(one) && isNumber(other)) return one !== other;
  return [one, other].includes('reference') && [one, other].some((kind) => kind === 'struct' || isNumber(kind));
}

/** The types F# converts an `int` to by itself (F# RFC FS-1093). */
const WIDENED_FROM_INT: ReadonlySet<string> = new Set(['System.Int64', 'System.IntPtr', 'System.Double']);

/** Whether F# converts an `int` by itself to the library type `name`. */
export function isWidenedFromInt(name: string): boolean {
  return WIDENED_FROM_INT.has(name);
}

/** What a type a project declares inherits or implements, by itself or through another. */
export interface Ancestors {
  /** Every type of the project among them by identity (`DeclaredTypes.identity`), the type itself first. */
  identities: ReadonlySet<string>;
  /** Those of FSharp.Core and .NET, what they are written with not told. */
  known: readonly DotnetType[];
  /** Those of FSharp.Core and .NET it may have: the source does not say. */
  possible: readonly DotnetType[];
  /** The names of all the project does not declare, without a namespace. */
  outsideNames: readonly string[];
  /** False where the project may declare more of them than were read. */
  whole: boolean;
  /** False where FSharp.Core or .NET may. */
  knownWhole: boolean;
  /** False where one of those not read has members that are the type's own: a class it inherits, or what an interface inherits. */
  membersWhole: boolean;
}

/** What the rules have to be told about the types a project declares. */
/** What a type is, whatever it is made of. */
export interface TypeTraits {
  /** Whether it is a struct or an enum. */
  isValueType: 'yes' | 'no' | 'unknown';
  isEnum: 'yes' | 'no' | 'unknown';
  isInterface: 'yes' | 'no' | 'unknown';
  /** Whether null is a value of it, as F# has it (F# language specification, "Nullness"): of a class of another language, and of one of F# declared so. */
  hasNull: 'yes' | 'no' | 'unknown';
  /** Whether another type can inherit or implement it. */
  mayBeInherited: 'yes' | 'no' | 'unknown';
}

export const NO_TRAIT_TOLD: TypeTraits = { isValueType: 'unknown', isEnum: 'unknown', isInterface: 'unknown', hasNull: 'unknown', mayBeInherited: 'unknown' };
/** The traits of a type that has none of them: a tuple. */
const NO_TRAIT: TypeTraits = { isValueType: 'no', isEnum: 'no', isInterface: 'no', hasNull: 'no', mayBeInherited: 'no' };

export interface DeclaredTypes {
  /** What tells a declared type from every other one. */
  identity(type: Node): string;
  ancestors(type: Node): Ancestors;
  /** Whether it, or a type it is declared in, has type parameters. */
  isGeneric(type: Node): boolean;
  /**
   * The conversions the `op_Implicit` members of `type` and of what it inherits make, as they are for the type
   * arguments `type` is written with. Null where they are not all
   * told, or values convert to it in another way its bases do not tell, as to a delegate.
   */
  conversions(type: DotnetType & { is: 'declared' }): readonly ImplicitConversion[] | null;
  /** Whether a value of `type` has a member named `name`, its own or inherited. */
  hasMember(type: Node, name: string): 'yes' | 'no' | 'unknown';
  traits(type: Node): TypeTraits;
}

/** Whether two types are one: `inferred` where they are once a type parameter of the method stands for what it meets. */
type Match = 'same' | 'inferred' | 'different' | 'unknown';

function all(matches: readonly Match[]): Match {
  return (['different', 'unknown', 'inferred'] as const).find((m) => matches.includes(m)) ?? 'same';
}

/** A conversion an `op_Implicit` makes, `implicit operator To(From value)` of C#. */
export interface ImplicitConversion {
  from: DotnetType;
  to: DotnetType;
}

/** What holds of types in every .NET language. */
export interface DotnetTypes extends Pick<TypeRules<DotnetType>, 'isSame' | 'holdsTypeParameter' | 'isCode'> {
  /** How a value of `from` is passed where `to` is taken as it is, no conversion of the value applied: `impossible` where it needs one. */
  fits(from: DotnetType, to: DotnetType): Conversion;
  /**
   * Whether an `op_Implicit` that `from` or `to` has makes the one of the other: one `makes` says does, as the
   * language of the call has it. `ofFsharpCore` says whether that language goes by those of FSharp.Core.
   */
  madeByOperator(from: DotnetType, to: DotnetType, makes: (operator: ImplicitConversion) => 'yes' | 'no' | 'unknown', ofFsharpCore: boolean): 'yes' | 'no' | 'unknown';
  /** Each type parameter of a method that `taken` names, with what `given` has where it stands, read as far as the two are of one shape. */
  standsFor(taken: readonly DotnetType[], given: readonly DotnetType[]): ReadonlyMap<string, readonly DotnetType[]>;
  /** `type`, or what it inherits or implements, that is the type of the library named `name`; null where it is not told to be one. */
  seenAs(type: DotnetType, name: string): Extract<DotnetType, { is: 'known' }> | null;
  traitsOf(type: DotnetType): TypeTraits;
}

export type FsharpTypeRules = TypeRules<DotnetType> & DotnetTypes;

/** F#'s rules for passing a value of one type to a method's parameter of another. */
export function fsharpTypeRules(declared: DeclaredTypes, library: DotnetLibrary): FsharpTypeRules {
  const identity = (t: Extract<DotnetType, { is: 'declared' }>): string => declared.identity(t.declarations[0]);

  /** The unit of the number with a unit of measure `measured`, where `alone` is that number without one: `float<'u>` and `float`. */
  const unitWhereAlone = (measured: Extract<DotnetType, { is: 'known' }>, alone: Extract<DotnetType, { is: 'known' }>): DotnetType | null => {
    const plain = library.entity(measured.name)?.unmeasured;
    return plain?.is === 'named' && plain.entity.fullName === alone.name ? (measured.arguments[0] ?? UNKNOWN) : null;
  };

  /** Whether `a` and `b` are made in one way, whatever of: `Map<int, string>` and `Map<'K, 'V>`, two arrays. */
  const isOneShape = (a: DotnetType, b: DotnetType): boolean => {
    switch (a.is) {
      case 'known': return b.is === 'known' && a.name === b.name;
      case 'outside': return b.is === 'outside' && a.name === b.name && a.opened === b.opened;
      case 'made': return b.is === 'made' && a.how === b.how && a.key === b.key;
      case 'declared': return b.is === 'declared' && identity(a) === identity(b);
      case 'array': case 'pointer': case 'function': case 'tuple': return a.is === b.is;
      case 'chosen': case 'own': case 'named': case 'open': case 'unknown': return false;
    }
  };

  /** Compares two types; `chosen` compares them where one is a type parameter of a method. */
  const matcher = (chosen: (a: DotnetType, b: DotnetType) => Match): ((a: DotnetType, b: DotnetType) => Match) => {
    const matchAll = (a: readonly DotnetType[], b: readonly DotnetType[]): Match => (a.length === b.length ? all(a.map((t, i) => match(t, b[i]!))) : 'different');
    const match = (a: DotnetType, b: DotnetType): Match => {
      if (a.is === 'open') return settledAs(a, b);
      if (b.is === 'open') return settledAs(b, a);
      if (a.is === 'chosen' || b.is === 'chosen') return chosen(a, b);
      if (a.is === 'named' && b.is === 'named' && a.name !== undefined && a.name === b.name) return 'same';
      if (a.is === 'unknown' || b.is === 'unknown' || a.is === 'named' || b.is === 'named') return 'unknown';
      if (a.is === 'own' || b.is === 'own') return a.is === 'own' && b.is === 'own' && a.name === b.name ? 'same' : 'different';
      if (isOneShape(a, b)) {
        const isRead = [a, b].every((type) => type.is !== 'declared' || type.arguments !== null);
        return isRead ? matchAll(partsOf(a), partsOf(b)) : a.is === 'declared' && declared.isGeneric(a.declarations[0]) ? 'unknown' : 'same';
      }
      if (a.is === 'made' && b.is === 'made') return 'different';
      // An outside name can be another name of any type but one of the project's.
      if (a.is === 'outside' || b.is === 'outside') return a.is === 'declared' || b.is === 'declared' ? 'different' : 'unknown';
      // A number with a unit of measure is the number alone where its unit is none.
      const unit = a.is === 'known' && b.is === 'known' ? unitWhereAlone(a, b) ?? unitWhereAlone(b, a) : null;
      return unit && unit.is !== 'made' ? match(unit, NO_UNIT) : 'different';
    };
    return match;
  };
  /** Whether a type left open can be `type`: any within what the code has asked of it. */
  const settledAs = (open: Extract<DotnetType, { is: 'open' }>, type: DotnetType): Match => {
    if (open.limit === null || type.is === 'open') return 'same';
    // A type parameter of the method called takes what is asked of each; only a struct is no reference type.
    if (type.is === 'chosen') return type.limit !== undefined && type.limit.kinds.some((kind) => isOfKind(open, kind) === 'no') ? 'different' : 'same';
    const within = withinLimit(type, open.limit);
    return within === 'yes' ? 'same' : within === 'no' ? 'different' : 'unknown';
  };

  const match = matcher((a, b) => {
    // A type parameter stands for a type within its limit, and for no other.
    const [parameter, type] = a.is === 'chosen' && a.limit !== undefined ? [a, b] : [b, a];
    if (parameter.is !== 'chosen' || parameter.limit === undefined || type.is === 'chosen') return 'inferred';
    const within = withinLimit(type, parameter.limit);
    return within === 'yes' ? 'inferred' : within === 'no' ? 'different' : 'unknown';
  });
  const matchExactly: (a: DotnetType, b: DotnetType) => Match = matcher((a, b) => {
    if (a.is === 'unknown' || b.is === 'unknown') return 'unknown';
    if (a.is !== 'chosen' || b.is !== 'chosen') return 'different';
    const [one, other] = [a.limit, b.limit];
    if (one === undefined || other === undefined) return one === other ? 'same' : 'different';
    if (one.atLeast.length !== other.atLeast.length || one.has.length !== other.has.length || one.has.some((name) => !other.has.includes(name))) return 'different';
    if (one.kinds.length !== other.kinds.length || one.kinds.some((kind) => !other.kinds.includes(kind))) return 'different';
    const limits = all(one.atLeast.map((type, i) => matchExactly(type, other.atLeast[i]!)));
    // What a member is to take and give is not compared.
    return limits === 'same' && !(one.whole && other.whole && one.has.length === 0) ? 'unknown' : limits;
  });

  /** Each of `types`, and of what they inherit or implement, that is the type of the library named `name`. */
  function* namedAmong(types: readonly DotnetType[], name: string): Generator<Extract<DotnetType, { is: 'known' }>> {
    for (const type of types) {
      if (type.is === 'known' && type.name === name) yield type;
      const entity = type.is === 'known' ? library.entity(type.name) : null;
      if (entity && !implementsType(entity, name)) continue;
      const bases = type.is === 'declared' ? declared.ancestors(type.declarations[0]).known : libraryBasesOf(type, library);
      yield* namedAmong(bases, name);
    }
  }

  /** Whether one of `types` is `taken`, or inherits or implements it. */
  const areWithin = (types: readonly DotnetType[], taken: Extract<DotnetType, { is: 'known' }>): 'yes' | 'no' | 'unknown' => {
    let unknown = false;
    for (const one of namedAmong(types, taken.name)) {
      const matched = match(one, taken);
      if (matched === 'same' || matched === 'inferred') return 'yes';
      unknown ||= matched === 'unknown';
    }
    return unknown ? 'unknown' : 'no';
  };

  const seenAs: DotnetTypes['seenAs'] = (type, name) => {
    for (const one of namedAmong([type], name)) return one;
    return null;
  };

  /** Whether `a`, another type than `b`, inherits or implements it. */
  const inherits = (a: DotnetType, b: DotnetType): 'yes' | 'no' | 'unknown' => {
    if (b.is === 'known' && b.name === 'System.Object') return a.is === 'pointer' ? 'no' : 'yes';
    if (a.is === 'known' && a.name === 'System.Object') return 'no';
    if (a.is === 'own' || a.is === 'named') {
      // A type parameter is within what it is declared to be at least, and within nothing else; a type only named may be within more.
      if (a.limit === null) return 'unknown';
      const above = a.limit.atLeast.map((least) => isWithin(least, b));
      return above.includes('yes') ? 'yes' : a.is === 'own' && a.limit.whole && above.every((within) => within === 'no') ? 'no' : 'unknown';
    }
    if (a.is === 'open') {
      // The type left open is one that is `b` too, where a type can be both: `b` is what it is at least, or can be inherited.
      if (a.limit?.atLeast.some((least) => isWithin(least, b) === 'yes')) return 'yes';
      return traitsOf(b).mayBeInherited;
    }
    if (b.is === 'own') return 'no';
    if (b.is === 'named' || b.is === 'open') return 'unknown';
    if (a.is === 'declared') {
      const { identities, whole, outsideNames, known, possible, knownWhole } = declared.ancestors(a.declarations[0]);
      switch (b.is) {
        case 'declared': return !identities.has(identity(b)) ? (whole ? 'no' : 'unknown') : declared.isGeneric(b.declarations[0]) ? 'unknown' : 'yes';
        case 'known': {
          if (library.entity(b.name)?.isSealed === true) return 'no';
          const above = areWithin(known, b);
          return above === 'no' && (!knownWhole || areWithin(possible, b) !== 'no') ? 'unknown' : above;
        }
        case 'made':
        case 'outside': return 'unknown';
        case 'function':
        case 'tuple': return outsideNames.length > 0 || !whole ? 'unknown' : 'no';
        default: return 'no';
      }
    }
    // What another assembly declares inherits nothing of the project.
    if (b.is === 'declared') return 'no';
    if (b.is === 'outside' || a.is === 'outside') return 'unknown';
    return b.is === 'known' ? areWithin([a], b) : 'no';
  };

  /** Whether an `op_Implicit` that takes `taken` and gives `given` converts a value of `from` to `to` (F# RFC FS-1093). */
  const converts = (taken: DotnetType, given: DotnetType, from: DotnetType, to: DotnetType): 'yes' | 'no' | 'unknown' => {
    const gives = match(given, to);
    if (gives === 'different') return 'no';
    // A value of the very type the conversion takes is converted, and none of a type that inherits it.
    const takes = match(from, taken);
    return takes === 'different' ? 'no' : takes === 'unknown' || gives === 'unknown' ? 'unknown' : 'yes';
  };

  /** The conversions the `op_Implicit` members of a type of the library make, those of FSharp.Core's own types where `ofFsharpCore` says so. */
  const conversionsOfKnown = (type: Extract<DotnetType, { is: 'known' }>, ofFsharpCore: boolean): ImplicitConversion[] =>
    libraryMembersOf(type, 'op_Implicit', library).flatMap(({ member, in: declaring, ofEntity }) => {
      const [taken, ...others] = member.groups[0] ?? [];
      if (!member.isStatic || !taken || others.length > 0 || (declaring.inFSharpCore && !ofFsharpCore)) return [];
      return [{ from: statedIn(taken.type, ofEntity), to: statedIn(member.result, ofEntity) }];
    });

  /** Whether `type` is `sought` or has it among its type arguments, as far as they are read. */
  const mayMention = (type: DotnetType, sought: Extract<DotnetType, { is: 'declared' }>): boolean =>
    isOpen(type) || type.is === 'chosen' || (type.is === 'declared' && identity(type) === identity(sought)) || partsOf(type).some((t) => mayMention(t, sought));

  const madeByOperator: DotnetTypes['madeByOperator'] = (from, to, makes, ofFsharpCore) => {
    let unknown = false;
    for (const [one, other] of [[from, to], [to, from]] as const) {
      // A generic type of another assembly can convert what it is made of: `OneOf<Repo, int>`.
      if (one.is === 'declared' && other.is === 'outside' && mayMention(other, one)) return 'unknown';
      const conversions = one.is === 'declared' ? declared.conversions(one) : one.is === 'known' ? conversionsOfKnown(one, ofFsharpCore) : [];
      if (conversions === null) {
        unknown = true;
        continue;
      }
      for (const conversion of conversions) {
        const made = makes(conversion);
        if (made === 'yes') return 'yes';
        unknown ||= made === 'unknown';
      }
    }
    return unknown ? 'unknown' : 'no';
  };

  /** How F# passes a value of `from` where `to` is taken, which it neither is nor inherits. */
  const converted = (from: DotnetType, to: DotnetType): Conversion => {
    const holds = heldByNullable(to);
    if (holds !== null && heldByNullable(from) === null) {
      // A `Nullable` is made of the value, converted first to what it holds where that is another type (F# RFC FS-1093).
      const matched = match(from, holds);
      if (matched === 'unknown') return 'unknown';
      if (matched !== 'different') return 'madeNullable';
      const once = converted(from, holds);
      if (once !== 'directed') return once;
      // F# goes on to a `Nullable` only from a struct.
      const value = traitsOf(from).isValueType;
      return value === 'yes' ? 'directedThenMadeNullable' : value === 'no' ? 'impossible' : 'unknown';
    }
    // F# converts by no `op_Implicit` of its own library, which declares them for other languages: `M(3)` is no call of `M(x: int option)`.
    const made = madeByOperator(from, to, (operator) => converts(operator.from, operator.to, from, to), false);
    if (made !== 'no') return made === 'yes' ? 'directed' : 'unknown';
    // A function is given where a delegate is taken, and where code is taken as data (F# language specification, "Conversion to Delegates").
    if (from.is === 'function' && to.is === 'known' && (library.entity(to.name)?.kind === 'delegate' || to.name === 'System.Linq.Expressions.Expression`1')) return 'unknown';
    if (from.is === 'declared' || to.is === 'declared') return 'impossible';
    if (from.is === 'outside' || to.is === 'outside') return 'unknown';
    const widened = from.is === 'known' && from.name === 'System.Int32' && from.arguments.length === 0 && to.is === 'known' && isWidenedFromInt(to.name);
    return widened ? 'directed' : 'impossible';
  };

  /** Whether a value of `type` has a member named `name`, as a constraint on a type parameter asks: `^T: (member Name: …)`. */
  const hasMember = (type: DotnetType, name: string): 'yes' | 'no' | 'unknown' => {
    if (type.is === 'open') return 'yes';
    if (type.is === 'declared') return declared.hasMember(type.declarations[0], name);
    if (type.is === 'own' || type.is === 'named') {
      const names = accessorNames(name);
      if (names.some((n) => membersOfAny(n, library).length > 0)) return 'yes';
      if (type.limit === null) return 'unknown';
      if (type.limit.has.some((had) => accessorNames(had).some((n) => names.includes(n)))) return 'yes';
      const above = type.limit.atLeast.map((least) => hasMember(least, name));
      return above.includes('yes') ? 'yes' : type.is === 'own' && type.limit.whole && above.every((has) => has === 'no') ? 'no' : 'unknown';
    }
    const entity = type.is === 'known' ? library.entity(type.name) : null;
    if (!entity) return 'unknown';
    return accessorNames(name).some((n) => membersOfAny(n, library).length > 0 || declaresMember(entity, n, library)) ? 'yes' : 'no';
  };

  const traitsOf = (type: DotnetType): TypeTraits => {
    switch (type.is) {
      case 'known': {
        const entity = library.entity(type.name);
        if (!entity) return NO_TRAIT_TOLD;
        const base = entity.base?.is === 'named' ? entity.base.entity.fullName : null;
        return {
          isValueType: base === 'System.Enum' || (base === 'System.ValueType' && entity.fullName !== 'System.Enum') ? 'yes' : 'no',
          isEnum: entity.kind === 'enum' ? 'yes' : 'no',
          isInterface: entity.kind === 'interface' ? 'yes' : 'no',
          // FSharp.Core declares no type with null among its values.
          hasNull: !entity.inFSharpCore || entity.kind === 'delegate' ? 'yes' : 'no',
          mayBeInherited: entity.isSealed ? 'no' : 'yes',
        };
      }
      case 'declared': return declared.traits(type.declarations[0]);
      case 'array': return { ...NO_TRAIT, hasNull: 'yes' };
      case 'function': case 'tuple': return NO_TRAIT;
      case 'pointer': return { ...NO_TRAIT_TOLD, isInterface: 'no' };
      case 'own': case 'named': case 'open': case 'made': case 'outside': case 'chosen': case 'unknown': return NO_TRAIT_TOLD;
    }
  };

  /** Whether `type` is what `kind` says a type is to be. */
  const isOfKind = (type: DotnetType, kind: TypeKind): 'yes' | 'no' | 'unknown' => {
    // A type left open becomes of the kind asked, unless it was asked to be of one no type is with it.
    if (type.is === 'open') return type.limit?.kinds.some((asked) => areApart(asked, kind)) ? 'no' : 'yes';
    if (type.is === 'own' || type.is === 'named') {
      // A type parameter is what its own constraints say, and one that may be null is a reference type.
      if (type.limit === null) return 'unknown';
      const said = type.limit.kinds.includes(kind) || (kind === 'reference' && type.limit.kinds.includes('nullable'));
      return said ? 'yes' : type.is === 'own' && type.limit.whole ? 'no' : 'unknown';
    }
    const { isValueType: value, hasNull } = traitsOf(type);
    switch (kind) {
      // `Nullable<T>` is neither to F#.
      case 'struct': return value === 'yes' && heldByNullable(type) !== null ? 'no' : value;
      case 'reference': return value === 'yes' ? 'no' : value === 'no' ? 'yes' : 'unknown';
      case 'nullable': return value === 'yes' ? 'no' : value === 'no' ? hasNull : 'unknown';
      case 'integer':
      case 'fraction': {
        if (value !== 'yes') return value;
        const named = type.is === 'known' ? library.entity(type.name)?.unmeasured : null;
        const number = named?.is === 'named' ? named.entity.fullName : type.is === 'known' ? type.name : '';
        return NUMBERS[kind].has(number) ? 'yes' : 'no';
      }
    }
  };

  /** `ifHas`: within it but for the members the type is to have, which are not found out. */
  const withinLimit = (type: DotnetType, limit: TypeLimit): 'yes' | 'no' | 'ifHas' | 'unknown' => {
    const stated = [...limit.atLeast.map((least) => isWithin(type, least)), ...limit.kinds.map((kind) => isOfKind(type, kind))];
    const members = limit.has.map((name) => hasMember(type, name));
    if (stated.includes('no') || members.includes('no')) return 'no';
    if (!stated.every((held) => held === 'yes')) return 'unknown';
    return limit.whole && limit.has.length === 0 ? 'yes' : 'ifHas';
  };

  const fits = (from: DotnetType, to: DotnetType): Conversion => {
    if (to.is === 'chosen' && to.limit !== undefined && from.is !== 'chosen') {
      // A limited type parameter stands for the argument's own type, where that is within its limits.
      const within = withinLimit(from, to.limit);
      return within === 'no' ? 'impossible' : within === 'yes' ? 'inferred' : within === 'ifHas' ? 'inferredIfHas' : 'inferredIfWithin';
    }
    const matched = match(from, to);
    if (matched === 'same') return 'same';
    if (from.is === 'chosen') return 'unknown';
    if (matched === 'inferred') return 'inferred';
    // All that is not known is whether the type is within the limit of a type parameter inside what takes it.
    if (matched === 'unknown' && match(from, unlimited(to)) === 'inferred') return 'inferredIfWithin';
    if (from.is === 'unknown' || to.is === 'unknown') return 'unknown';
    switch (inherits(from, to)) {
      case 'yes': return 'subtype';
      case 'unknown': return 'unknown';
      case 'no': return matched === 'unknown' ? 'unknown' : 'impossible';
    }
  };

  const convert = (from: DotnetType, to: DotnetType): Conversion => {
    const conversion = fits(from, to);
    // A type parameter limited to types the value is not of takes no conversion of it.
    return conversion === 'impossible' && to.is !== 'chosen' ? converted(from, to) : conversion;
  };

  /** Whether every `narrow` is a `wide`. */
  const isWithin = (narrow: DotnetType, wide: DotnetType): 'yes' | 'no' | 'unknown' => {
    const matched = match(narrow, wide);
    if (matched === 'same' || matched === 'inferred') return 'yes';
    if (narrow.is === 'unknown' || wide.is === 'unknown') return 'unknown';
    const inherited = inherits(narrow, wide);
    return inherited === 'no' && matched === 'unknown' ? 'unknown' : inherited;
  };

  /** What a value of `type` holds when it is of the library type `holder`, which has one type parameter. */
  const contentOf = (type: DotnetType, holder: string): { of: DotnetType } | 'none' | 'unknown' => {
    switch (type.is) {
      case 'known': return type.name === holder ? { of: type.arguments[0] ?? UNKNOWN } : 'none';
      case 'made':
      case 'outside':
      case 'chosen':
      case 'named':
      case 'open':
      case 'unknown': return 'unknown';
      case 'declared':
      case 'array':
      case 'pointer':
      case 'function':
      case 'tuple':
      case 'own': return 'none';
    }
  };

  /** Each type parameter `taken` names, with what `given` has where it stands: read as far as the two are of one shape. */
  const chosenIn = (taken: DotnetType, given: DotnetType, found: Map<string, DotnetType[]>): void => {
    if (taken.is === 'chosen') {
      if (taken.name === undefined) return;
      const had = found.get(taken.name);
      if (had) had.push(given);
      else found.set(taken.name, [given]);
      return;
    }
    if (!isOneShape(taken, given)) return;
    const [parts, others] = [partsOf(taken), partsOf(given)];
    if (parts.length === others.length) parts.forEach((part, i) => chosenIn(part, others[i]!, found));
  };

  const standsFor: DotnetTypes['standsFor'] = (taken, given) => {
    const found = new Map<string, DotnetType[]>();
    taken.forEach((type, i) => chosenIn(type, given[i]!, found));
    return found;
  };

  return {
    convert,
    fits,
    madeByOperator,
    standsFor,
    seenAs,
    traitsOf,
    settles(taken, given) {
      const found = standsFor(taken, given);
      let settled: 'yes' | 'unknown' = 'yes';
      for (const [first, ...others] of found.values()) {
        for (const other of others) {
          const matched = matchExactly(first!, other);
          if (matched === 'different') return 'no';
          if (matched === 'unknown') settled = 'unknown';
        }
      }
      return settled;
    },
    holdsTypeParameter: holdsChosen,
    isCode: (type) => type.is === 'known' && (type.name === CODE || type.name === UNTYPED_CODE),
    isSame(a, b) {
      const matched = matchExactly(a, b);
      return matched === 'unknown' ? null : matched === 'same';
    },
    compare(first, second): Specificity {
      // Which of two parameters is the more specific is asked of what they are written as: a type parameter is any type there.
      const [one, other] = [unlimited(first), unlimited(second)];
      const [down, up] = [isWithin(one, other), isWithin(other, one)];
      if (down === 'unknown' || up === 'unknown') return 'unknown';
      if (down === up) return down === 'yes' ? 'same' : 'neither';
      return down === 'yes' ? 'first' : 'second';
    },
    cellContent: (type) => contentOf(type, 'Microsoft.FSharp.Core.FSharpRef`1'),
    nullableContent: (type) => contentOf(type, NULLABLE),
  };
}
