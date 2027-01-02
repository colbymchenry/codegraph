/**
 * The bases F# gives a type that its declaration does not name (F# language
 * specification, the sections on each kind of type): an `exception` is a
 * `System.Exception`, an enum a `System.Enum`, a delegate a
 * `System.MulticastDelegate`, and a record, a union and a struct implement
 * the interfaces of equality and of comparison where their values are equated
 * and compared.
 */
import type { Node } from '../types';
import type { DotnetLibrary } from './dotnet-library';
import type { DotnetType } from './dotnet-type';
import type { TypeKindDeclared } from './fsharp-type-kind';

/** A base F# gives a type, by its .NET name. */
export interface GivenBase {
  name: string;
  /** It is of the type itself: the `IComparable<Row>` of `Row`. */
  ofItself: boolean;
  /** What the type inherits, not an interface it implements. */
  isClass: boolean;
  /** False where the source does not say whether F# gives it. */
  certain: boolean;
}

/** Something a value of a type holds: a record's field, a case's, what a struct is built of. */
export interface TypePart {
  /** With the type's own type parameters as such (`own`). */
  type: DotnetType;
  /** Whether each build that has the type has it. */
  always: boolean;
}

/** An F# type as far as what F# gives it rests on its declaration. */
export interface FsharpShape {
  is: TypeKindDeclared;
  isStruct: boolean;
  hasAttribute(name: string): boolean;
  parts(): readonly TypePart[];
  typeParameters: readonly string[];
}

/** What is told of the types a project declares. */
export interface ShapesDeclared {
  library: DotnetLibrary;
  /** Null for a type of another language. */
  shapeOf(type: Node): FsharpShape | null;
  /** Whether `type` implements `System.IComparable` by what its declaration, and those of what it inherits, name. */
  namesComparable(type: Node): Held;
}

export type Held = 'yes' | 'no' | 'unknown';
/** What F# may do with two values of a type by what the type holds. */
export type Asked = 'equality' | 'comparison';

/** Whether F# makes the values of a type a project declares equated, or compared, by itself. */
export type GivenByParts = (asked: Asked, type: Node) => Held;

const STRUCTURAL_EQUATABLE = { name: 'System.Collections.IStructuralEquatable', ofItself: false };
const EQUALITY_BASES = [{ name: 'System.IEquatable`1', ofItself: true }, STRUCTURAL_EQUATABLE];
const COMPARISON_BASES = [{ name: 'System.IComparable`1', ofItself: true }, { name: 'System.IComparable', ofItself: false }, { name: 'System.Collections.IStructuralComparable', ofItself: false }];

/** The bases F# gives `type`, which is as `shape` says. */
export function basesGiven(type: Node, shape: FsharpShape, given: GivenByParts): GivenBase[] {
  const inherits = (name: string): GivenBase => ({ name, ofItself: false, isClass: true, certain: true });
  const implementsAll = (bases: ReadonlyArray<{ name: string; ofItself: boolean }>, held: Held): GivenBase[] =>
    (held === 'no' ? [] : bases.map((base) => ({ ...base, isClass: false, certain: held === 'yes' })));
  switch (shape.is) {
    case 'enum': return [inherits('System.Enum')];
    case 'delegate': return [inherits('System.MulticastDelegate')];
    case 'exception': return [inherits('System.Exception'), ...implementsAll([STRUCTURAL_EQUATABLE], given('equality', type))];
    case 'record':
    case 'union':
    case 'struct': return [
      ...(shape.isStruct ? [inherits('System.ValueType')] : []),
      ...implementsAll(EQUALITY_BASES, given('equality', type)),
      ...implementsAll(COMPARISON_BASES, given('comparison', type)),
    ];
    case 'class': return shape.isStruct ? [inherits('System.ValueType')] : [];
    case 'interface': case 'alias': case 'other': return [];
  }
}
