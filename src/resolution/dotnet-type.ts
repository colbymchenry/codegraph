/**
 * A .NET type as a declaration or an expression states it, whichever language
 * wrote it, and how a value of one is passed where another is taken. What is
 * not known is `unknown`, which nothing is concluded from.
 */
import type { Node } from '../types';
import type { Conversion, Specificity, TypeRules } from './overload-choice';

/** The types both languages have names of their own for (`int`, `string`), by their .NET names. */
export type BasicType =
  | 'System.Boolean' | 'System.Byte' | 'System.Char' | 'System.Decimal' | 'System.Double' | 'System.Int16' | 'System.Int32' | 'System.Int64'
  | 'System.IntPtr' | 'System.Object' | 'System.SByte' | 'System.Single' | 'System.String' | 'System.UInt16' | 'System.UInt32' | 'System.UInt64'
  | 'System.UIntPtr' | 'System.Numerics.BigInteger' | 'Microsoft.FSharp.Core.Unit';

/** The generic and reference types of FSharp.Core and .NET that F# names by itself (`int list`, `exn`), by their .NET names. */
export type CoreType =
  | 'Microsoft.FSharp.Collections.FSharpList`1' | 'Microsoft.FSharp.Collections.FSharpMap`2' | 'Microsoft.FSharp.Collections.FSharpSet`1'
  | 'Microsoft.FSharp.Core.FSharpOption`1' | 'Microsoft.FSharp.Core.FSharpValueOption`1' | 'Microsoft.FSharp.Core.FSharpResult`2'
  | 'Microsoft.FSharp.Core.FSharpRef`1' | 'Microsoft.FSharp.Control.FSharpAsync`1'
  | 'System.Collections.Generic.IEnumerable`1' | 'System.Collections.Generic.List`1' | 'System.Exception';

export type DotnetType =
  | { is: 'known'; name: BasicType | CoreType; arguments: readonly DotnetType[] }
  /** A type the project declares: every declaration of it, a partial type's parts among them. Null for type arguments that are not read. */
  | { is: 'declared'; declarations: readonly [Node, ...Node[]]; arguments: readonly DotnetType[] | null }
  /** A type the project does not declare, by the name it is written with and the namespaces open there: what else it is is not known. */
  | { is: 'outside'; name: string; opened: string; arguments: readonly DotnetType[] }
  | { is: 'array'; of: DotnetType }
  | { is: 'pointer'; of: DotnetType }
  | { is: 'function'; from: DotnetType; to: DotnetType }
  | { is: 'tuple'; items: readonly DotnetType[] }
  /** A type parameter of the method called, which the call chooses. */
  | { is: 'chosen' }
  | { is: 'unknown' };

export const UNKNOWN: DotnetType = { is: 'unknown' };

/** F#'s abbreviations of .NET types (F# language specification, "Basic Type Abbreviations"). */
export const FSHARP_BASIC_TYPES: Readonly<Record<string, BasicType>> = {
  bool: 'System.Boolean', byte: 'System.Byte', uint8: 'System.Byte', char: 'System.Char', decimal: 'System.Decimal',
  float: 'System.Double', double: 'System.Double', int16: 'System.Int16', int: 'System.Int32', int32: 'System.Int32', int64: 'System.Int64',
  nativeint: 'System.IntPtr', obj: 'System.Object', sbyte: 'System.SByte', int8: 'System.SByte', float32: 'System.Single', single: 'System.Single',
  string: 'System.String', uint16: 'System.UInt16', uint32: 'System.UInt32', uint: 'System.UInt32', uint64: 'System.UInt64',
  unativeint: 'System.UIntPtr', bigint: 'System.Numerics.BigInteger', unit: 'Microsoft.FSharp.Core.Unit',
};

/** C#'s keywords for .NET types (C# language specification, "Simple types", "The object type", "The string type"). */
export const CSHARP_BASIC_TYPES: Readonly<Record<string, BasicType>> = {
  bool: 'System.Boolean', byte: 'System.Byte', char: 'System.Char', decimal: 'System.Decimal', double: 'System.Double', short: 'System.Int16',
  int: 'System.Int32', long: 'System.Int64', nint: 'System.IntPtr', object: 'System.Object', sbyte: 'System.SByte', float: 'System.Single',
  string: 'System.String', ushort: 'System.UInt16', uint: 'System.UInt32', ulong: 'System.UInt64', nuint: 'System.UIntPtr',
};

const BASIC_TYPES: ReadonlySet<string> = new Set([...Object.values(FSHARP_BASIC_TYPES), ...Object.values(CSHARP_BASIC_TYPES)]);

/** The basic type of full name `name` (`System.Int32`), or null. */
function basicTypeNamed(name: string): BasicType | null {
  return BASIC_TYPES.has(name) ? (name as BasicType) : null;
}

export function basicType(name: BasicType): DotnetType {
  return { is: 'known', name, arguments: [] };
}

export const OPTION: CoreType = 'Microsoft.FSharp.Core.FSharpOption`1';

/** FSharp.Core's abbreviations of its own and .NET's types, by name and number of type arguments (see `withTypeArguments`). */
export const FSHARP_CORE_TYPES: Readonly<Record<string, CoreType>> = {
  'list`1': 'Microsoft.FSharp.Collections.FSharpList`1', 'Map`2': 'Microsoft.FSharp.Collections.FSharpMap`2', 'Set`1': 'Microsoft.FSharp.Collections.FSharpSet`1',
  'option`1': OPTION, 'Option`1': OPTION, 'voption`1': 'Microsoft.FSharp.Core.FSharpValueOption`1', 'ValueOption`1': 'Microsoft.FSharp.Core.FSharpValueOption`1',
  'Result`2': 'Microsoft.FSharp.Core.FSharpResult`2', 'ref`1': 'Microsoft.FSharp.Core.FSharpRef`1', 'Ref`1': 'Microsoft.FSharp.Core.FSharpRef`1',
  'Async`1': 'Microsoft.FSharp.Control.FSharpAsync`1', 'seq`1': 'System.Collections.Generic.IEnumerable`1',
  'ResizeArray`1': 'System.Collections.Generic.List`1', exn: 'System.Exception',
};

/** The methods every .NET type has of System.Object, by name; each takes objects. */
export const OBJECT_METHODS: ReadonlyMap<string, ReadonlyArray<{ isStatic: boolean; takes: number }>> = new Map([
  ['Equals', [{ isStatic: false, takes: 1 }, { isStatic: true, takes: 2 }]],
  ['GetHashCode', [{ isStatic: false, takes: 0 }]],
  ['GetType', [{ isStatic: false, takes: 0 }]],
  ['MemberwiseClone', [{ isStatic: false, takes: 0 }]],
  ['ReferenceEquals', [{ isStatic: true, takes: 2 }]],
  ['ToString', [{ isStatic: false, takes: 0 }]],
]);

/** The known types another type can inherit or implement. */
const OPEN_TYPES: ReadonlySet<BasicType | CoreType> = new Set(['System.Object', 'System.Collections.Generic.IEnumerable`1', 'System.Collections.Generic.List`1', 'System.Exception']);

const CORE_TYPE_NAMES: ReadonlySet<string> = new Set(Object.values(FSHARP_CORE_TYPES));

/** The known type of full name `name` (`` System.Collections.Generic.List`1 ``), or null. */
export function knownTypeNamed(name: string): BasicType | CoreType | null {
  return basicTypeNamed(name) ?? (CORE_TYPE_NAMES.has(name) ? (name as CoreType) : null);
}

/** What the known types that are sequences hold; for a map, a type of pairs that is not among the known. */
const SEQUENCES: ReadonlyMap<BasicType | CoreType, (args: readonly DotnetType[]) => DotnetType> = new Map([
  ['System.String', () => basicType('System.Char')],
  ['Microsoft.FSharp.Collections.FSharpList`1', (args) => args[0] ?? UNKNOWN],
  ['Microsoft.FSharp.Collections.FSharpSet`1', (args) => args[0] ?? UNKNOWN],
  ['Microsoft.FSharp.Collections.FSharpMap`2', () => UNKNOWN],
  ['System.Collections.Generic.List`1', (args) => args[0] ?? UNKNOWN],
] as const satisfies ReadonlyArray<readonly [BasicType | CoreType, (args: readonly DotnetType[]) => DotnetType]>);

const INTEGERS = ['System.Byte', 'System.SByte', 'System.Int16', 'System.UInt16', 'System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64'] as const;

/** The conversions between the known types that F# makes by itself: from `int` (F# RFC FS-1093), and by the `op_Implicit` .NET declares. */
const CONVERTED_FROM: ReadonlyMap<BasicType | CoreType, ReadonlySet<BasicType | CoreType>> = new Map<BasicType | CoreType, ReadonlySet<BasicType | CoreType>>([
  ['System.Int64', new Set(['System.Int32'])],
  ['System.IntPtr', new Set(['System.Int32'])],
  ['System.Double', new Set(['System.Int32'])],
  ['System.Decimal', new Set([...INTEGERS, 'System.Char'])],
  ['System.Numerics.BigInteger', new Set([...INTEGERS, 'System.IntPtr', 'System.UIntPtr', 'System.Char'])],
]);

/** What the rules have to be told about the types a project declares. */
export interface DeclaredTypes {
  /** What tells a declared type from every other one. */
  identity(type: Node): string;
  /**
   * Every type `type` inherits or implements, itself among them, by identity.
   * `whole` is false where the project may declare more of them than were
   * read; `outside` is true where it has one the project does not declare.
   */
  ancestors(type: Node): { identities: ReadonlySet<string>; whole: boolean; outside: boolean };
  /** Whether it, or a type it is declared in, has type parameters. */
  isGeneric(type: Node): boolean;
  /** Whether values may convert to or from it in a way its bases do not tell: by an `op_Implicit` it has or may inherit, or as a delegate. */
  convertsOtherwise(type: Node): boolean;
}

/** Whether two types are one: `inferred` where they are once a type parameter of the method stands for what it meets. */
type Match = 'same' | 'inferred' | 'different' | 'unknown';

function all(matches: readonly Match[]): Match {
  return (['different', 'unknown', 'inferred'] as const).find((m) => matches.includes(m)) ?? 'same';
}

export interface FsharpTypeRules extends TypeRules<DotnetType> {
  /** Whether two types are one, a method's type parameter being one with another method's alone. */
  isSame(a: DotnetType, b: DotnetType): boolean | null;
}

/** F#'s rules for passing a value of one type to a method's parameter of another. */
export function fsharpTypeRules(declared: DeclaredTypes): FsharpTypeRules {
  const identity = (t: Extract<DotnetType, { is: 'declared' }>): string => declared.identity(t.declarations[0]);

  /** Compares two types; `chosen` compares them where one is a type parameter of a method. */
  const matcher = (chosen: (a: DotnetType, b: DotnetType) => Match): ((a: DotnetType, b: DotnetType) => Match) => {
    const matchAll = (a: readonly DotnetType[], b: readonly DotnetType[]): Match => (a.length === b.length ? all(a.map((t, i) => match(t, b[i]!))) : 'different');
    const match = (a: DotnetType, b: DotnetType): Match => {
      if (a.is === 'chosen' || b.is === 'chosen') return chosen(a, b);
      if (a.is === 'unknown' || b.is === 'unknown') return 'unknown';
      if (a.is === 'outside' && b.is === 'outside') return a.name === b.name && a.opened === b.opened ? matchAll(a.arguments, b.arguments) : 'unknown';
      // An outside name can be another name of any type but one of the project's.
      if (a.is === 'outside' || b.is === 'outside') return a.is === 'declared' || b.is === 'declared' ? 'different' : 'unknown';
      if (a.is !== b.is) return 'different';
      switch (a.is) {
        case 'known': return a.name === (b as typeof a).name ? matchAll(a.arguments, (b as typeof a).arguments) : 'different';
        case 'declared': {
          const other = b as typeof a;
          if (identity(a) !== identity(other)) return 'different';
          if (a.arguments === null || other.arguments === null) return declared.isGeneric(a.declarations[0]) ? 'unknown' : 'same';
          return matchAll(a.arguments, other.arguments);
        }
        case 'array':
        case 'pointer': return match(a.of, (b as typeof a).of);
        case 'function': return all([match(a.from, (b as typeof a).from), match(a.to, (b as typeof a).to)]);
        case 'tuple': return matchAll(a.items, (b as typeof a).items);
      }
    };
    return match;
  };
  const match = matcher(() => 'inferred');
  const matchExactly = matcher((a, b) => (a.is === b.is ? 'same' : a.is === 'unknown' || b.is === 'unknown' ? 'unknown' : 'different'));

  /** Whether `a`, another type than `b`, inherits or implements it. */
  const inherits = (a: DotnetType, b: DotnetType): 'yes' | 'no' | 'unknown' => {
    if (b.is === 'known' && b.name === 'System.Object') return a.is === 'pointer' ? 'no' : 'yes';
    if (a.is === 'known' && a.name === 'System.Object') return 'no';
    if (a.is === 'declared') {
      const { identities, whole, outside } = declared.ancestors(a.declarations[0]);
      switch (b.is) {
        case 'declared': return !identities.has(identity(b)) ? (whole ? 'no' : 'unknown') : declared.isGeneric(b.declarations[0]) ? 'unknown' : 'yes';
        case 'known': return OPEN_TYPES.has(b.name) && (outside || !whole) ? 'unknown' : 'no';
        case 'outside': return 'unknown';
        case 'function':
        case 'tuple': return outside || !whole ? 'unknown' : 'no';
        default: return 'no';
      }
    }
    // What another assembly declares inherits nothing of the project.
    if (b.is === 'declared') return 'no';
    if (b.is === 'outside' || a.is === 'outside') return 'unknown';
    if (b.is !== 'known' || b.name !== 'System.Collections.Generic.IEnumerable`1') return 'no';
    const item = a.is === 'array' ? a.of : a.is === 'known' ? SEQUENCES.get(a.name)?.(a.arguments) : undefined;
    if (!item) return 'no';
    const matched = match(item, b.arguments[0] ?? UNKNOWN);
    return matched === 'unknown' ? 'unknown' : matched === 'different' ? 'no' : 'yes';
  };

  /** Whether `type` is `sought` or has it among its type arguments, as far as they are read. */
  const mayMention = (type: DotnetType, sought: Extract<DotnetType, { is: 'declared' }>): boolean => {
    switch (type.is) {
      case 'unknown':
      case 'chosen': return true;
      case 'declared': return identity(type) === identity(sought) || type.arguments === null || type.arguments.some((t) => mayMention(t, sought));
      case 'known':
      case 'outside': return type.arguments.some((t) => mayMention(t, sought));
      case 'array':
      case 'pointer': return mayMention(type.of, sought);
      case 'function': return mayMention(type.from, sought) || mayMention(type.to, sought);
      case 'tuple': return type.items.some((t) => mayMention(t, sought));
    }
  };

  /** How a value of `from` is passed where `to` is taken, which it neither is nor inherits. */
  const converted = (from: DotnetType, to: DotnetType): Conversion => {
    for (const [one, other] of [[from, to], [to, from]] as const) {
      if (one.is !== 'declared') continue;
      if (declared.convertsOtherwise(one.declarations[0])) return 'unknown';
      // A generic type of another assembly can convert what it is made of: `OneOf<Repo, int>`.
      if (other.is === 'outside' && mayMention(other, one)) return 'unknown';
    }
    if (from.is === 'declared' || to.is === 'declared') return 'impossible';
    if (from.is === 'outside' || to.is === 'outside') return 'unknown';
    return from.is === 'known' && to.is === 'known' && CONVERTED_FROM.get(to.name)?.has(from.name) === true ? 'directed' : 'impossible';
  };

  const convert = (from: DotnetType, to: DotnetType): Conversion => {
    const matched = match(from, to);
    if (matched === 'same') return 'same';
    if (from.is === 'chosen') return 'unknown';
    if (matched === 'inferred') return 'inferred';
    if (from.is === 'unknown' || to.is === 'unknown') return 'unknown';
    switch (inherits(from, to)) {
      case 'yes': return 'subtype';
      case 'unknown': return 'unknown';
      case 'no': return matched === 'unknown' ? 'unknown' : converted(from, to);
    }
  };

  /** Whether every `narrow` is a `wide`. */
  const isWithin = (narrow: DotnetType, wide: DotnetType): 'yes' | 'no' | 'unknown' => {
    const matched = match(narrow, wide);
    if (matched === 'same' || matched === 'inferred') return 'yes';
    if (narrow.is === 'unknown' || wide.is === 'unknown') return 'unknown';
    const inherited = inherits(narrow, wide);
    return inherited === 'no' && matched === 'unknown' ? 'unknown' : inherited;
  };

  return {
    convert,
    isSame(a, b) {
      const matched = matchExactly(a, b);
      return matched === 'unknown' ? null : matched === 'same';
    },
    compare(first, second): Specificity {
      const [down, up] = [isWithin(first, second), isWithin(second, first)];
      if (down === 'unknown' || up === 'unknown') return 'unknown';
      if (down === up) return down === 'yes' ? 'same' : 'neither';
      return down === 'yes' ? 'first' : 'second';
    },
    cellContent(type) {
      switch (type.is) {
        case 'known': return type.name === 'Microsoft.FSharp.Core.FSharpRef`1' ? { of: type.arguments[0] ?? UNKNOWN } : 'none';
        case 'outside':
        case 'chosen':
        case 'unknown': return 'unknown';
        default: return 'none';
      }
    },
  };
}
