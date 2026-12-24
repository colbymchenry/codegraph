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

export type DotnetType =
  | { is: 'basic'; name: BasicType }
  /** A type the project declares: every declaration of it, a partial type's parts among them. */
  | { is: 'declared'; declarations: readonly [Node, ...Node[]] }
  | { is: 'array'; of: DotnetType }
  | { is: 'pointer'; of: DotnetType }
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
export function basicTypeNamed(name: string): BasicType | null {
  return BASIC_TYPES.has(name) ? (name as BasicType) : null;
}

/** What F# passes an `int` for besides itself (F# RFC FS-1093). */
const INT_WIDENS_TO: ReadonlySet<BasicType> = new Set(['System.Int64', 'System.IntPtr', 'System.Double']);

/** Types with `op_Implicit` of their own, from basic types this module does not list. */
const CONVERTS_FROM_OTHERS: ReadonlySet<BasicType> = new Set(['System.Decimal', 'System.Numerics.BigInteger']);

/** What the rules have to be told about the types a project declares. */
export interface DeclaredTypes {
  /** What tells a declared type from every other one. */
  identity(type: Node): string;
  /** Every type `type` inherits or implements, itself among them, by identity; `whole` is false where the project may declare more of them than were read. */
  ancestors(type: Node): { identities: ReadonlySet<string>; whole: boolean };
  /** Whether it is written with type arguments: then two uses of it can be two types. */
  isGeneric(type: Node): boolean;
  /** Whether values convert to or from it by what it declares (`op_Implicit`), or it only names another type: then its declaration alone rules nothing out. */
  convertsOtherwise(type: Node): boolean;
}

/** F#'s rules for passing a value of one type to a method's parameter of another. */
export function fsharpTypeRules(declared: DeclaredTypes): TypeRules<DotnetType> {
  const sameType = (a: DotnetType, b: DotnetType): boolean | null => {
    if (a.is === 'unknown' || b.is === 'unknown') return null;
    if (a.is !== b.is) return a.is === 'chosen' || b.is === 'chosen' ? null : settled(a) && settled(b) ? false : null;
    switch (a.is) {
      case 'basic': return a.name === (b as typeof a).name;
      case 'declared':
        if (declared.identity(a.declarations[0]) === declared.identity((b as typeof a).declarations[0])) return declared.isGeneric(a.declarations[0]) ? null : true;
        return settled(a) && settled(b) ? false : null;
      case 'array':
      case 'pointer': return sameType(a.of, (b as typeof a).of);
      // Which of its own type parameters each method means is not kept.
      case 'chosen': return null;
    }
  };
  /** Whether the type is what its declaration says and nothing converts to or from it. */
  const settled = (t: DotnetType): boolean => t.is !== 'declared' || !declared.convertsOtherwise(t.declarations[0]);

  const convert = (from: DotnetType, to: DotnetType): Conversion => {
    if (from.is === 'unknown' || to.is === 'unknown' || from.is === 'chosen') return 'unknown';
    if (to.is === 'chosen') return 'same';
    const same = sameType(from, to);
    if (same === true) return 'same';
    if (to.is === 'basic' && to.name === 'System.Object') return from.is === 'pointer' ? 'impossible' : 'subtype';
    if (from.is === 'declared' && to.is === 'declared') {
      const { identities, whole } = declared.ancestors(from.declarations[0]);
      if (identities.has(declared.identity(to.declarations[0]))) return declared.isGeneric(to.declarations[0]) ? 'unknown' : 'subtype';
      return whole && settled(from) && settled(to) ? 'impossible' : 'unknown';
    }
    if (from.is === 'basic' && to.is === 'basic') {
      if (from.name === 'System.Int32' && INT_WIDENS_TO.has(to.name)) return 'directed';
      return CONVERTS_FROM_OTHERS.has(to.name) || CONVERTS_FROM_OTHERS.has(from.name) ? 'unknown' : 'impossible';
    }
    if (same === null) return 'unknown';
    // An array of one reference type is passed for an array of what it inherits.
    if (from.is === 'array' && to.is === 'array') return convert(from.of, to.of) === 'subtype' ? 'subtype' : 'impossible';
    return settled(from) && settled(to) ? 'impossible' : 'unknown';
  };

  return {
    convert,
    compare(first, second): Specificity {
      if (first.is === 'chosen' || second.is === 'chosen') {
        if (first.is === second.is) return 'same';
        return first.is === 'unknown' || second.is === 'unknown' ? 'unknown' : first.is === 'chosen' ? 'second' : 'first';
      }
      if (sameType(first, second) === true) return 'same';
      const [down, up] = [convert(first, second), convert(second, first)];
      if (down === 'subtype') return 'first';
      if (up === 'subtype') return 'second';
      return down === 'unknown' || up === 'unknown' ? 'unknown' : 'neither';
    },
  };
}
