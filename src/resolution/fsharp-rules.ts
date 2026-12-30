/**
 * What F# decides by a rule of its own that the core does not have. The core
 * names each question here and asks it where it reads a program; the modules of
 * `fsharp-modules` answer. Where no module answers, the core reads the program
 * as if F# had no such rule.
 */
import type { BodyExpr, Passed } from '../extraction/languages/fsharp-body';
import type { TypeKind, WrittenType } from '../extraction/languages/fsharp-store';
import type { GivenByParts, ShapesDeclared } from './fsharp-given-bases';
import type { Requirement, Type, UnnamedCall, Variable } from './fsharp-inference';
import type { Application, Preference } from './overload-choice';
import type { TypeRules } from './overload-choice-fsharp';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/** The types of the body an expression is written in, as far as they are read there. */
export interface TypesRead {
  /** The type `expr` has where a value of `expected` is taken: undefined where nothing is known of what is. */
  typeOf(expr: BodyExpr, expected: Type | undefined): Type;
  /** The types of what a call is given, in the order it is written. */
  typesGiven(passed: Passed): readonly Type[];
  /** The type an annotation of the body writes. */
  written(type: WrittenType): Type;
  /** The type of the library whose .NET name is `name`, with `args`. */
  known(name: string, args?: readonly Type[]): Type;
  /** A type the code after this one is to tell. */
  open(): Type;
  /** One that is, inherits or implements each of `atLeast`, and is of `kinds`. */
  limited(atLeast: readonly Type[], kinds: readonly TypeKind[]): Type;
  /** A type nothing is known of. */
  untold(): Type;
  /** `a` and `b` are one type. */
  unify(a: Type, b: Type): void;
  /** A value of type `from` is given where one of type `to` is taken. */
  coerce(from: Type, to: Type): void;
  /** One of the types of `requirement` is to have its member. */
  require(requirement: Requirement): void;
  /** What looking for the member of `requirement`, by itself, finds in the types that are told, all it tells taken back; null where they cannot have it. */
  lookedFor(requirement: Requirement): MemberFound | null;
  /** The compiler may know more of `type` than is read here. */
  leaveUntold(type: Type): void;
  /** `variable`, not yet told, is `type`. */
  bind(variable: Variable, type: Type): void;
  /** `a` and `b` cannot be one type. */
  mismatch(a: Type, b: Type): void;
  /** Whether a type the code names without declaring it may be made another here, which F# does with a warning where nothing else fits: then it is taken to be. */
  narrows(): boolean;
  /** Whether `action` fits what is known; what it told is taken back where it does not. */
  fits(action: () => void): boolean;
}

/** What is found where a member is looked for. */
export interface MemberFound {
  /** The types told have that one member of the name and no more. */
  isSole: boolean;
  /** The call it makes where it is required; null where it is no member of the project's, or no place requires it. */
  call: UnnamedCall | null;
}

/** A member each use of the code that requires it finds, among those of the types the use gives. */
export interface LeftToUses {
  /** The calls it may make where it is required, as far as the code tells them. */
  calls: readonly UnnamedCall[];
}

/** What the core reads of a type the code writes. */
export interface TypeAsRead {
  /** The type, as far as the core tells it. */
  read: Type;
  /** The types it is written with: type arguments, the items of a tuple, the units of a measure. */
  parts: readonly Type[];
  /** What its name is where it is written with no type arguments. */
  alone(): Type;
}

/** What the code of another .NET language means of F#. */
export interface FromOtherLanguages {
  /** The F# declaration `ref` means by the rules of its own language; null where it means none. */
  meant(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null;
  /** Whether a name written in a file may mean something of F#, by the name alone: whatever moves an F# answer can move each of these. */
  mayMean(context: ResolutionContext): (referenceName: string, file: string) => boolean;
}

export interface FsharpRules {
  /** What type an expression has where a value of `expected` is taken; null where the rule is not of such an expression. */
  typeOfExpression?(expr: BodyExpr, expected: Type | undefined, types: TypesRead): Type | null;
  /** What type the code writes with `type`; null where it is the one the core read. */
  typeWritten?(type: WrittenType, as: TypeAsRead): Type | null;
  /** Make `a` and `b` one type, where a rule of these types' own says when they are; false where none does. */
  unify?(a: Type, b: Type, types: TypesRead): boolean;
  /** Tell what the member `requirement` names gives, where the types `of` have it with nothing declaring it; false where they do not. */
  simulates?(requirement: Requirement, of: readonly Type[], types: TypesRead): boolean;
  /** Whether F# equates and compares the values of the types a project declares, by what they hold. */
  givenByParts?(declared: ShapesDeclared): GivenByParts;
  /** Which of two methods F# prefers where it converts an argument for both to take the call. */
  prefersConversion?<M, T>(a: Application<M, T>, b: Application<M, T>, types: TypeRules<T>): Preference;
  /**
   * What F# leaves to each use of code written `inline` that requires a member of types it leaves open: null where
   * the code itself tells which member that is, or nothing does; `atEnd` where all that the code tells is told.
   */
  leftToUses?(requirement: Requirement, atEnd: boolean, types: TypesRead): LeftToUses | null;
  /** What a name written in another .NET language means of F#. */
  fromOtherLanguages?: FromOtherLanguages;
}
