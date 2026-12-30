/**
 * The types F# gives the values of a declaration's body where the source
 * writes none: `x` of `xs |> List.map (fun x -> x.Name)`, `pf` of
 * `| Some pf -> pf.Prefix`, `r` of `let r = load id`.
 *
 * It reads a body (`extraction/languages/fsharp-body`) as F#'s own inference
 * does (F# language specification, "Inference Procedures"): statements in
 * order, a type variable for what is not known yet, each use adding what it
 * tells. The source is taken to compile, so whatever a use tells of a type is
 * true of it. What is not read tells nothing: a variable the compiler may know
 * more of than was read here is `partial`, and nothing is concluded from the
 * absence of knowledge about it.
 */
import type { Node } from '../types';
import { declaredAlone, declaredIn, type At, type Body, type BodyBinding, type BodyBound, type BodyExpr, type BodyMember, type BodyPattern, type BodyRule, type ChainStep, type Passed } from '../extraction/languages/fsharp-body';
import { typeArgumentsOf, withoutTypeArguments, withTypeArguments, type TypeKind, type WrittenType } from '../extraction/languages/fsharp-store';
import { CODE, UNTYPED_CODE, BASIC_TYPES, isWidenedFromInt } from './dotnet-type';
import type { FsharpRules, LeftToUses, MemberFound, TypesRead } from './fsharp-rules';
import { kindOfType } from './fsharp-type-kind';
import type { Argument as ChosenArgument, Choice } from './overload-choice';
import { basesStatedBy, builtInBasesOf, dotnetLibrary, structTupleName, type DotnetLibrary, type LibraryEntity, type LibraryMember, type LibraryPattern, type LibraryType } from './dotnet-library';

/** One way types are made, of whatever they are made of. */
export interface HowMade {
  /** The key of the one that is nothing, where there is one: a number written with it is the number alone. .NET has no type made so. */
  none: string | null;
  /** `type`, made so, by what is told of its parts now; null where a part is not told. */
  asTold(type: Type): Made | null;
}

/** A type told by how it is made: one with every type made in that way of the same. */
export interface Made {
  how: HowMade;
  key: string;
  arguments: readonly Type[];
}

const ANONYMOUS_RECORDS: HowMade = { none: null, asTold: (type) => (type.is === 'made' ? type : null) };

/** A field of an anonymous record, with its type. */
export interface AnonymousFieldType {
  name: string;
  type: Type;
}

/**
 * The type of an anonymous record of `fields`: one type for one set of field names, as F# has it, with the
 * fields' types for its arguments in the order of the names.
 */
export function anonymousRecord(fields: readonly AnonymousFieldType[], isStruct: boolean): Type {
  const sorted = byFieldName(fields);
  return { is: 'made', how: ANONYMOUS_RECORDS, key: JSON.stringify([isStruct, ...sorted.map((f) => f.name)]), arguments: sorted.map((f) => f.type) };
}

/** Fields in the order F# keeps an anonymous record's: by name. */
function byFieldName<F extends { name: string }>(fields: readonly F[]): F[] {
  return [...fields].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The fields of an anonymous record type, each with its type; null for any other type. */
function anonymousFields(type: Type): Map<string, Type> | null {
  if (type.is !== 'made' || type.how !== ANONYMOUS_RECORDS) return null;
  const [, ...names] = JSON.parse(type.key) as [boolean, ...string[]];
  return new Map(names.map((name, i) => [name, type.arguments[i]!]));
}

/** A type variable: what it is bound to once that is known. */
export interface Variable {
  id: number;
  bound: Type | null;
  /** The compiler may know more of it than was read here: nothing follows from it being unbound. */
  partial: boolean;
  /**
   * How deep in `let`s it was made: one made in a function's own body and left unbound is that function's type
   * parameter. Below zero where bodies still to be read may settle it (see `heldFor`).
   */
  level: number;
  /** Types it is at least: `'C :> seq<'T>`. Unbound at the end, it is the first of them. */
  atLeast: Type[];
  /** What the constraints it has met say it is to be: `'T: struct` of a method a value of it was given to. */
  kinds: TypeKind[];
  /** The members one use of a declaration requires of it: each is looked for once the variable is bound. */
  requires?: Requirement[];
  /** The code names it (`x: 'a`): F# makes it another type with a warning, where nothing else fits. */
  isNamed?: boolean;
  /** What a required member gives: which types have the members required of it is told once that one is found. */
  mayBeTold?: boolean;
}

/** A member one of some types must have, for one use of the declaration that requires it: `(^T or ^U): (static member (+): ^T * ^U -> ^V)`. */
export interface Requirement {
  /** The types one of which has the member. */
  of: readonly Type[];
  /** As F# source writes it: `(+)`, `Sqrt`, `get_Length`. */
  name: string;
  isStatic: boolean;
  /** What the member takes: first the value it is read on, where it is not static. */
  takes: readonly Type[];
  gives: Type;
  /** The member was looked for: found, or the types are left as not known. */
  settled: boolean;
  /** Where the code names what requires it, where that is a function of the library or an operator nothing declares: the member is called there. */
  at?: At;
  /** Required by a local function, where F# may have chosen one for all its uses: none is preferred for what one of them gives. */
  unpreferred?: true;
  /** No rule says how it is met: which member it is, neither the code that requires it nor a use of that tells. */
  untold?: true;
  /** The requirement whose member, once found, requires this one. */
  from?: Requirement;
}

/** The types a requirement is written with. */
const typesOf = ({ of, takes, gives }: Requirement): readonly Type[] => [...of, ...takes, gives];

/** A call of one of `methods` that the code does not name where it makes it: `a + b`, `let! x = e`. */
export interface UnnamedCall {
  /** What the call was found to mean is kept under this. */
  key: string;
  /** The declarations of the project it can mean, a nearer type's before what it inherits. */
  methods: readonly Declared['declaration'][];
  /** Of several methods that can take the call none is preferred: F# leaves it to each use, which may bring `another`, or may have chosen before it. */
  unpreferred?: { another: boolean };
}

/** What a name a body writes means, of what the project declares. */
export interface Meaning {
  /** The declarations it can mean: none where it means nothing the project declares. */
  declarations: readonly Declared['declaration'][];
  /** Where one of several methods is called: the call, and which of them it was found to mean. */
  called?: { call: MethodCall; choice: Choice<CalledMethod> };
  /** Each of `declarations` may be the one meant: what tells them apart is not known. */
  isUndecided?: true;
  /** So may one that is not among them. */
  mayBeAnother?: true;
}

export type Type =
  | { is: 'variable'; of: Variable }
  /** A type of FSharp.Core or .NET. */
  | { is: 'library'; entity: LibraryEntity; arguments: readonly Type[] }
  /** A type the project declares: `path` tells it from every other. */
  | { is: 'project'; path: string; declarations: readonly Node[]; arguments: readonly Type[] }
  /** A type neither declares, by a key that tells it from every other. */
  | { is: 'other'; key: string; arguments: readonly Type[] }
  | ({ is: 'made' } & Made)
  | { is: 'function'; from: Type; to: Type }
  | { is: 'tuple'; items: readonly Type[] }
  | { is: 'array'; of: Type }
  /**
   * A type parameter the source names: `'T`. `declared` where the declaration the code is written in lists it
   * (`f<'T>`): no other type is it then. `limit` is what the declaration says it is at least, null where that is
   * not read.
   */
  | { is: 'parameter'; name: string; declared: boolean; limit: ParameterLimit | null };

/** What a declaration says of a type parameter of its own: `'T when 'T :> IShape and 'T: (member Area: int)`. */
export interface ParameterLimit {
  /** What a constraint says the type is to be. */
  kinds: readonly TypeKind[];
  atLeast: readonly Type[];
  /** The names of the members it is to have. */
  has: readonly string[];
  /** False where more limits it than these. */
  whole: boolean;
}

export type ProjectType = Type & { is: 'project' };

/** A value, a member or a type the project declares, as the project knows the declaration, with the type of the value it is. */
export interface Declared {
  declaration: string;
  type: Type;
  /** Of a method whose parameters are read: each of them, in the order its type takes them. */
  parameters?: readonly DeclaredParameter[];
  /** The members it requires of the types in `type`: each use looks for them. */
  requires: readonly Requirement[];
  /** Of a member read on a value of a project type: that type, as the value has it. */
  on?: ProjectType;
  /** It is a method, whether or not what it takes is read. */
  isMethod?: true;
}

/** What a call may do with one parameter of a method the project declares. */
export interface DeclaredParameter {
  /** Null where the declaration gives it no name. */
  name: string | null;
  /** A call may leave it out. */
  optional: boolean;
  /** Written `?size: int`: a call gives an `int`, or as `?size = given` an `int option`. */
  asOption: boolean;
  /** It takes any number of trailing arguments. */
  takesRest: boolean;
  /** It takes the address of a value, or a cell that holds one: what the cell holds is of its type. */
  byReference: boolean;
  /** A call may leave it out and get it back beside the result. */
  out: boolean;
  /** A call gives it an expression as its code: `[<ReflectedDefinition>] e: Expr<int>`. */
  quoted: boolean;
}

/**
 * A namespace or a module that is open, with the line it was opened on: 0 for one the code stands in, and less for
 * what F# opens in every file, one path after another.
 */
export interface Opened {
  path: string;
  line: number;
}

/** What the first `taken` names of a path name in the project, where nothing of the library is what F# reads it as. */
export interface Named {
  /**
   * The value named, one for each method of the name; a type named, which
   * applied builds a value of it (`builds`), with that type.
   */
  declared: readonly Declared[];
  taken: number;
  /** Whether the types it leaves open are its own type parameters, which each use chooses anew. */
  generic: boolean;
  builds?: true;
  /** What each of the names taken means: a module is no declaration of any. */
  means: ReadonlyArray<readonly Declared['declaration'][]>;
  /** They are members the project adds to a type of the library, which has its own: `type Async with …`. */
  adds?: true;
}

/** A type the project does not declare, with what it inherits: an extension is of one of them. */
export interface Extended {
  extended: ReadonlyArray<Type & { is: 'library' }>;
}

/** What the project around a body declares, as the body's place in it sees it. */
export interface InferenceScope {
  /** The rules of F# beyond those here. */
  rules: readonly FsharpRules[];
  library: DotnetLibrary;
  /** What is open where the body is written, the latest opened first. */
  opened: readonly Opened[];
  /** What `path` names in the library where the body is written, with how many of its names. */
  inLibrary(path: readonly string[]): LibraryPath | null;
  /** The class an attribute written `path` is of there, with the type arguments `given`. */
  attribute(path: readonly string[], given: readonly Type[]): Type;
  /** The case a pattern written `path` names in the library there. */
  caseInLibrary(path: readonly string[]): LibraryCase | null;
  /**
   * What the head of a path names in the project — a value, a function, a
   * case, a type built — and how many of the path's names it takes. Its
   * unbound variables are its own type parameters where `generic` says so.
   * `typeArguments` are those written beside each name of the path, which starts at `at`.
   */
  named(path: readonly string[], at: At | undefined, typeArguments: ReadonlyArray<readonly Type[]>): Named | null;
  /**
   * The type an annotation of the body writes; a type variable the declaration names is a `parameter`, one that only
   * its body names what `ofBody` makes, each `_` what `inferred` makes, and each type limited to those within others
   * (`#seq<int>`) what `limited` makes of those.
   */
  written(type: WrittenType, inferred: () => Type, limited: (atLeast: readonly Type[]) => Type, ofBody: (name: string, limit: ParameterLimit | null) => Type): Type;
  /**
   * What reading member `name` gives on a value of a project type, or of
   * one the project does not declare and may extend, by the names it and what
   * it inherits are written with: a method as a function of its arguments,
   * and one type for each method of the name. None where it has no such member.
   */
  members(on: ProjectType | Extended, name: string, at?: At, typeArguments?: readonly Type[]): readonly Declared[];
  /** The methods named `name` every value has, of System.Object, that none of `declared`, those of a project type, overrides or takes the same as. */
  ofEveryValue(declared: readonly Declared[], name: string): readonly LibraryMember[];
  /** The same of the static members a project type has. */
  statics(on: ProjectType, name: string): readonly Declared[];
  /** The types a project type inherits or implements: those its declaration names, and those F# gives it. */
  bases(of: ProjectType): Type[];
  /** The types F# may give a project type beside those: the source does not say. */
  possibleBases(of: ProjectType): Type[];
  /** Whether a project type declares a conversion F# inserts by itself (`op_Implicit`), or may: one whose declaration is not read. */
  converts(on: ProjectType): boolean;
  /** What a path names in a pattern: a case, an exception or a constant (see `named`). */
  matched(path: readonly string[], at: At | undefined): Named | null;
  /** The field named `name` of the case `path` names, and where among the fields it stands; null where the case, or the name, is not known. */
  caseField(path: readonly string[], name: string): { index: number; declaration: Declared['declaration'] | null } | null;
  /** The record types these labels can be of, as F# decides it there: one where that is told; `isCopy` where they are written of a copy, whose type decides. */
  records(labels: ReadonlyArray<readonly string[]>, isCopy: boolean): readonly ProjectType[];
  /** Which name of `label` is the field of `record`: those after it are fields of what it holds. `ofType` is what the name before it means: the record, or a module, which is no declaration. */
  fieldAt(label: readonly string[], record: ProjectType): { index: number; ofType: ReadonlyArray<Declared['declaration']> };
  /** Whether the project adds a member `name` to types it does not declare. */
  extends(name: string): boolean;
  /** The extension methods named `name` that are in scope. */
  extensionMethods(name: string): readonly ExtensionMethod[];
  /** The methods of a builder of the project that a computation expression calls as `name` (`[<CustomOperation("where")>]`). */
  operations(on: ProjectType, name: string): readonly CustomOperation[];
  /** Whether attribute `attribute` is written on a declaration. */
  isMarked(declaration: Declared['declaration'], attribute: string): boolean;
  /** Which of the methods that can take `call` F# means (F# language specification, "Method Application Resolution"); none where its rules rule out all. */
  choose(call: MethodCall): Choice<CalledMethod>;
  /** The active pattern of the project that `path` names a case of; null where it names none. */
  activePattern(path: readonly string[]): ActivePattern | null;
  /** The constructors of a project type, each as a function from what it takes to `of`; none where the project does not tell them. */
  constructors(of: ProjectType): readonly Declared[];
  /**
   * The type of the constructor parameter named `name` of the type the body
   * is written in, where the parameter writes none: one variable for every
   * body of the types F# infers together, which those bodies tell between
   * them. Null where the type has no such parameter.
   */
  outer(name: string): Type | null;
  /**
   * The declaration whose name is written at `at` is of type `type`, as far as its head says: its body is read from
   * here on. Gives what it was to the bodies read before that use it (see `inferHeads`); null where none does.
   */
  begun(at: At, type: Type): Type | null;
  /** A number no other variable has of the bodies inferred together with this one. */
  numbered(): number;
  /** The type a member's body is written in. */
  self: Type | null;
  /** The body is the function a program starts with, `[<EntryPoint>]`: F# has it take the arguments of the command line and give a number, whatever is written. */
  startsProgram: boolean;
}

/** A custom operation of a builder. */
export interface CustomOperation {
  method: Declared;
  /** It is given what was run before it by `Bind` and `Return`, not `For` and `Yield`: `MaintainsVariableSpaceUsingBind`. */
  usesBind: boolean;
  /** Which of its arguments it is given as functions of the names bound before them: `[<ProjectionParameter>]`. */
  projected: readonly boolean[];
}

export interface Inferred {
  /** The type of each declaration the body makes, by where its name is written: a function and a method with what they take. */
  declared: ReadonlyMap<string, Type>;
  /** What a declaration written `inline` requires of its own types: each use of it looks for the members with the types it gives. */
  pending: readonly Requirement[];
  /** What each name the body writes means, by `nameKey`: that of a name in what is not read is not here. */
  meanings: ReadonlyMap<string, Meaning>;
  /** What the calls of methods the code does not name mean, by the place that makes them (`placeKey`). */
  unnamed: ReadonlyMap<string, readonly Meaning[]>;
}

/** An active pattern, by one of its cases. */
export interface ActivePattern {
  /** The function it is: of each argument it is given before the value matched, then of that value. */
  type: Type;
  /** How many arguments it is given before the value matched. */
  arguments: number;
  /** Which of its cases the name is, of how many. */
  index: number;
  cases: number;
  /** It may match none of them: `(|Even|_|)`. */
  partial: boolean;
}

/** A method a call may mean: one the project declares — `extended` where it is an extension method called on a value — or one of the library. */
export type CalledMethod = (
  | { declaration: string; extended: boolean; on: ProjectType | null }
  | { member: LibraryMember; of: readonly Type[]; onValue: boolean; /** Of an extension, the module or type that declares it. */ extendsFrom: LibraryEntity | null }
) & {
  /** It takes the call only by making a type the code names without declaring it another type, which F# does with a warning. */
  narrows: boolean;
  /** Whether it takes the call rests on a member one of its types must have, which was not found out. */
  settled: 'yes' | 'unknown';
};

/** What an argument of a call is where the call is read; `leftOpen` where some of its type is left for the call to settle. */
export interface Given {
  type: Type;
  leftOpen: boolean;
}

/** A call and the methods that can take it, with what it gives them: each argument without a name in order, then those with one. */
export interface MethodCall {
  methods: readonly CalledMethod[];
  /** `given` is null where the type is not told. */
  arguments: ReadonlyArray<Pick<ChosenArgument<Type>, 'name' | 'asOption' | 'byAddress'> & { given: Given | null }>;
  /** F# leaves it to each use which of the methods is called: none is preferred here. */
  unpreferred: boolean;
}

/** A method the project adds to the type of its first parameter (`[<Extension>]`). */
export interface ExtensionMethod {
  /** The method's declaration, as the project knows it. */
  declaration: string;
  /** Its type: a function of the value it is called on with what else it takes, or of that value alone. */
  declared: Type;
  /** Its parameters where they are read, the value it is called on first. */
  parameters?: readonly DeclaredParameter[];
  /** The members it requires of the types in `declared`. */
  requires: readonly Requirement[];
}

const isRecord = (declaration: Node): boolean => kindOfType(declaration) === 'record';

export const placeKey = (at: At): string => `${at[0]}:${at[1]}`;

/** What a record expression is kept as among the names a body writes, where its brace is. */
export const RECORD = '{';

/** How name `name` written at `at` is kept: two can start at one place, `xs` and the `Item` that `xs.[i]` reads. */
export const nameKey = (at: At, name: string): string => `${placeKey(at)} ${withoutTypeArguments(name)}`;
/** A type nothing is known of, for a declaration's type as the project states it: each use of the declaration makes its own of it. */
export function unknownType(): Type {
  return { is: 'variable', of: { id: -1, bound: null, partial: true, level: Number.MAX_SAFE_INTEGER, atLeast: [], kinds: [] } };
}

/** A type parameter of a declaration's type as the project states it: each use of the declaration chooses it. */
export function chosenType(): Type & { is: 'variable' } {
  return { is: 'variable', of: { id: -1, bound: null, partial: false, level: Number.MAX_SAFE_INTEGER, atLeast: [], kinds: [] } };
}

const PLAIN_NUMBERS = new WeakMap<LibraryEntity, Type>();

/** A number with a unit of measure whose unit is none is the number itself: `float<1>` is `float`. */
function withoutNoUnit(type: Type & { is: 'library' }, plain: LibraryType): Type {
  const unit = type.arguments[0];
  const made = unit && resolved(unit);
  if (made?.is !== 'made' || made.how.none === null || made.how.asTold(made)?.key !== made.how.none) return type;
  let number = PLAIN_NUMBERS.get(type.entity);
  if (!number) PLAIN_NUMBERS.set(type.entity, (number = statedType(plain, [], [])));
  return number;
}

/** What `type` is bound to, as far as that is known. */
export function resolved(type: Type): Type {
  let current = type;
  while (current.is === 'variable' && current.of.bound) current = current.of.bound;
  return current.is === 'library' && current.entity.unmeasured ? withoutNoUnit(current, current.entity.unmeasured) : current;
}

/** The types `type` is written with: its type arguments, what an array holds, a function takes and gives. */
export function partsOf(type: Type): readonly Type[] {
  switch (type.is) {
    case 'library': case 'project': case 'other': case 'made': return type.arguments;
    case 'function': return [type.from, type.to];
    case 'tuple': return type.items;
    case 'array': return [type.of];
    case 'variable': case 'parameter': return [];
  }
}

/** `type` with each type in it that is not told, or that the source names a parameter, replaced by what `leaf` says it is. */
export function rewritten(type: Type, leaf: (type: Type & { is: 'variable' | 'parameter' }) => Type): Type {
  const read = (t: Type): Type => rewritten(t, leaf);
  const known = resolved(type);
  switch (known.is) {
    case 'variable': case 'parameter': return leaf(known);
    case 'library': case 'project': case 'other': case 'made': return { ...known, arguments: known.arguments.map(read) };
    case 'function': return functionOf(read(known.from), read(known.to));
    case 'tuple': return { is: 'tuple', items: known.items.map(read) };
    case 'array': return { is: 'array', of: read(known.of) };
  }
}

/** Whether two types, as they stand, are one but for the types they are written with (`partsOf`). */
function areAlike(x: Type, y: Type): boolean {
  switch (x.is) {
    case 'library': return y.is === 'library' && x.entity === y.entity;
    case 'project': return y.is === 'project' && x.path === y.path;
    case 'other': return y.is === 'other' && x.key === y.key;
    case 'made': return y.is === 'made' && x.how === y.how && x.key === y.key;
    case 'function': case 'array': return y.is === x.is;
    case 'tuple': return y.is === 'tuple' && x.items.length === y.items.length;
    case 'variable': return y.is === 'variable' && x.of === y.of;
    case 'parameter': return y.is === 'parameter' && x.name === y.name;
  }
}

/** How much of `type` is known: the types, bound ones, it is written with. */
function toldOf(type: Type): number {
  const known = resolved(type);
  return known.is === 'variable' ? 0 : partsOf(known).reduce((sum, part) => sum + toldOf(part), 1);
}

/** Whether `type` is a number with a unit of measure: `float<m>`. */
export function isMeasured(type: Type): type is Type & { is: 'library' } {
  return type.is === 'library' && type.entity.unmeasured !== null;
}

/** Whether `type` is a format, which a string literal is read as where one is taken. */
export function isFormat(type: Type): type is Type & { is: 'library' } {
  return type.is === 'library' && type.entity.fullName.startsWith('Microsoft.FSharp.Core.PrintfFormat`');
}

/** `type` without its unit of measure, where it is a number with one. */
export function withoutUnit(type: Type): Type {
  const known = resolved(type);
  return known.is === 'library' && known.entity.unmeasured ? statedType(known.entity.unmeasured, [], []) : known;
}

/** `type` as a member is looked up on it: an unbound variable, and a type parameter, is the first type it is at least. */
export function asReceiver(type: Type): Type {
  const known = resolved(type);
  if (known.is === 'variable' && known.of.atLeast.length > 0) return asReceiver(known.of.atLeast[0]!);
  return known.is === 'parameter' && known.limit && known.limit.atLeast.length > 0 ? asReceiver(known.limit.atLeast[0]!) : known;
}

/** `entity` with `args`: an abbreviation is what it abbreviates. */
export function libraryType(entity: LibraryEntity, args: readonly Type[]): Type {
  const given = Array.from({ length: entity.typeParameters }, (_, i) => args[i] ?? unknownType());
  if (entity.kind === 'abbreviation' && entity.abbreviated) return statedType(entity.abbreviated, given, []);
  return { is: 'library', entity, arguments: given };
}

/** A type a library declaration states, with what its type parameters stand for. */
function statedType(type: LibraryType, ofEntity: readonly Type[], ofMember: readonly Type[]): Type {
  const read = (t: LibraryType): Type => statedType(t, ofEntity, ofMember);
  switch (type.is) {
    case 'unread': return unknownType();
    case 'named': return libraryType(type.entity, type.arguments.map(read));
    case 'ofEntity': return ofEntity[type.index] ?? unknownType();
    case 'ofMember': return ofMember[type.index] ?? unknownType();
    case 'function': return { is: 'function', from: read(type.from), to: read(type.to) };
    case 'tuple': return { is: 'tuple', items: type.items.map(read) };
    case 'array': return { is: 'array', of: read(type.of) };
    case 'reference': return read(type.of);
  }
}

const join = (holder: string, name: string): string => (holder === '' ? name : `${holder}.${name}`);

/** What a path names in the library. */
type LibraryNamed =
  | { is: 'values'; members: readonly LibraryMember[]; in: LibraryEntity; taken: number }
  | { is: 'field'; type: LibraryType; in: LibraryEntity; taken: number }
  | { is: 'case'; union: LibraryEntity; name: string; taken: number }
  | { is: 'types'; entities: readonly LibraryEntity[]; taken: number };

/** What a library type holds under `name` that is read through the type, not on a value of it. */
function staticOf(entity: LibraryEntity, name: string, taken: number): LibraryNamed | null {
  const members = entity.members(name).filter((m) => m.isStatic);
  if (members.length > 0) return { is: 'values', members, in: entity, taken };
  if (entity.cases.has(name)) return { is: 'case', union: entity, name, taken };
  const field = entity.fields.get(name);
  return field?.isStatic ? { is: 'field', type: field.type, in: entity, taken } : null;
}

/**
 * The type a value is built of where a name that types of the library share is applied without type arguments:
 * the first of them, by how many they take, that can be built. `Nullable 1` is a `Nullable<int>`: the class
 * `Nullable` has no constructor. Null where none of several takes no type argument, which F# does not compile.
 */
function libraryTypeBuilt(entities: readonly LibraryEntity[]): LibraryEntity | null {
  const [only, ...more] = entities;
  if (!only || more.length === 0) return only ?? null;
  if (!entities.some((entity) => entity.typeParameters === 0)) return null;
  const ordered = [...entities].sort((a, b) => a.typeParameters - b.typeParameters);
  return ordered.find((entity) => entity.kind === 'struct' || entity.allMembers().some((member) => member.kind === 'constructor')) ?? ordered[0]!;
}

/**
 * Whether a type's name alone is what an expression reads, ahead of a value
 * of that name opened before it: a class, a struct, a delegate, an enum or an
 * exception is, and another name of one. An interface, a record and a union
 * are not: `seq { … }` is the function `seq`, though `seq<'T>` is opened after it.
 */
export function libraryTypeNamesItself(entity: LibraryEntity): boolean {
  switch (entity.kind) {
    case 'class': case 'struct': case 'delegate': case 'enum': case 'exception': return true;
    case 'abbreviation': return entity.abbreviated?.is === 'named' && libraryTypeNamesItself(entity.abbreviated.entity);
    case 'module': case 'measure': case 'union': case 'record': case 'interface': return false;
  }
}

/**
 * What `path` names from `from` on, read in the namespace, module or type
 * `holder`; `anyType` where a type that does not name itself in
 * expressions is read too, which is so once nothing else has the name.
 */
function namedIn(library: DotnetLibrary, holder: string, path: readonly string[], from: number, through: 'modules' | 'types', anyType: boolean): LibraryNamed | null {
  const written = path[from];
  if (written === undefined) return null;
  const [name, count] = [withoutTypeArguments(written), typeArgumentsOf(written)];
  const dot = holder.lastIndexOf('.');
  const self = library.named(dot < 0 ? '' : holder.slice(0, dot), holder.slice(dot + 1)).find((e) => e.kind === 'module');
  const own = self?.members(name) ?? [];
  if (self && own.length > 0) return { is: 'values', members: own, in: self, taken: from + 1 };
  const unions = library.unionsWithCase(holder, name);
  if (unions.length > 0) return { is: 'case', union: unions[unions.length - 1]!, name, taken: from + 1 };
  const entities = library.named(holder, name).filter((e) => count === 0 || e.typeParameters === count);
  const next = path[from + 1];
  if (entities.length > 0 && next !== undefined) {
    for (const entity of through === 'types' ? entities : []) {
      const held = staticOf(entity, next, from + 2);
      if (held) return held;
    }
    const nested = namedIn(library, join(holder, name), path, from + 1, through, anyType);
    if (nested) return nested;
  }
  // What opens itself is opened after the types beside it: `int x` is the function `int`, not the type.
  for (const opened of library.selfOpened(holder)) {
    const found = namedIn(library, join(opened.path, opened.name), path, from, through, anyType);
    if (found) return found;
  }
  // A type is named by the whole of a path: after one, only what it holds itself is read.
  const types = next === undefined ? entities.filter((e) => e.kind !== 'module' && (anyType || libraryTypeNamesItself(e))) : [];
  if (types.length > 0) return { is: 'types', entities: types, taken: from + 1 };
  if (next !== undefined && library.holdsEntities(join(holder, name))) return namedIn(library, join(holder, name), path, from + 1, through, anyType);
  return null;
}

/** What a path names in the library, through its modules alone or through a type, and the line that brought it into scope. */
export type LibraryPath = LibraryNamed & Entry;

/** How a name came into scope: the line of the `open` that brought it, and where a path to it is read through a type or through modules alone, which of the two. */
export interface Entry {
  line: number;
  through?: 'modules' | 'types';
}

/** The whole path of a namespace, a module or a type names it whatever is open. */
export const WHOLE_PATH: Opened = { path: '', line: Number.NEGATIVE_INFINITY };

/**
 * What a path names in the library where `opened` is open, the latest opened
 * first. Of a module and a type of one name, F# reads the path through the
 * module where the module holds what follows: `Array.exists` under `open System`.
 */
export function libraryPath(library: DotnetLibrary, opened: readonly Opened[], path: readonly string[]): LibraryPath | null {
  if (path[0] === undefined) return null;
  const first = withoutTypeArguments(path[0]);
  // Most names of a project are its own, and one of the library is in few of the places that are open.
  const readIn = [...opened, WHOLE_PATH].filter((open) => library.beginsPathIn(open.path, first));
  const ways: ReadonlyArray<'modules' | 'types'> = path.length > 1 ? ['modules', 'types'] : ['types'];
  for (const through of ways) {
    for (const anyType of [false, true]) {
      for (const { path: root, line } of readIn) {
        const found = namedIn(library, root, path, 0, through, anyType);
        if (found) return { ...found, through, line };
      }
    }
  }
  return null;
}

/** A case of a union of the library, or of one of its active patterns, and the line that brought it into scope. */
export type LibraryCase = ((LibraryNamed & { is: 'case' }) | { is: 'active'; pattern: LibraryPattern }) & { line: number };

/** The case a pattern written `path` names in the library where `opened` is open, the latest opened first. */
export function libraryCase(library: DotnetLibrary, opened: readonly Opened[], path: readonly string[]): LibraryCase | null {
  const name = path[path.length - 1]!;
  const activeIn = (holder: string): LibraryPattern | undefined =>
    library.patternsWithCase(holder, name)[0]
    ?? library.selfOpened(holder).map((module) => activeIn(join(module.path, module.name))).find((found) => found !== undefined);
  for (const { path: root, line } of [...opened, WHOLE_PATH]) {
    const pattern = activeIn(path.slice(0, -1).reduce(join, root));
    if (pattern) return { is: 'active', pattern, line };
    const found = namedIn(library, root, path, 0, 'types', false);
    if (found?.is === 'case' && found.taken === path.length) return { ...found, line };
  }
  return null;
}

/** The line that brought what `holder` of the library declares into scope, bare: null where nothing has. */
export function openedOn(library: DotnetLibrary, opened: readonly Opened[], holder: LibraryEntity): number | null {
  const lineOf = (path: string): number[] => opened.flatMap((open) => (open.path === path ? [open.line] : []));
  const lines = holder.kind === 'module' ? [] : lineOf(holder.path);
  // A module that opens itself is opened with what it is declared in.
  for (let module: LibraryEntity | null = holder; module?.kind === 'module'; module = module.opensItself ? library.entity(module.path) : null) {
    lines.push(...lineOf(join(module.path, module.name)), ...(module.opensItself ? lineOf(module.path) : []));
  }
  return lines.length > 0 ? Math.max(...lines) : null;
}

/** The expression an argument of an active pattern is, which is written as a pattern; null for a form that is not read. */
function asExpression(pattern: BodyPattern): BodyExpr | null {
  const all = (patterns: readonly BodyPattern[]): BodyExpr[] | null => {
    const read = patterns.map(asExpression);
    return read.every((expr): expr is BodyExpr => expr !== null) ? read : null;
  };
  switch (pattern.p) {
    case 'const': return pattern.type === null ? { e: 'null' } : { e: 'const', type: pattern.type };
    case 'var': {
      const at = pattern.capital ?? pattern.at;
      return at ? { e: 'name', path: [pattern.name], ats: [at] } : null;
    }
    case 'case': {
      const args = all(pattern.items);
      const fn: BodyExpr = { e: 'name', path: pattern.path, ats: pattern.ats };
      if (!args) return null;
      return pattern.together ? { e: 'apply', fn, arg: { e: 'tuple', items: args } } : args.reduce<BodyExpr>((applied, arg) => ({ e: 'apply', fn: applied, arg }), fn);
    }
    case 'tuple': case 'list': case 'array': {
      const items = all(pattern.items);
      return items && { e: pattern.p, items, ...(pattern.p === 'tuple' && pattern.struct ? { struct: true } : {}) };
    }
    case 'any': case 'declared': case 'typed': case 'optional': case 'fields': case 'cons': case 'record': case 'is': case 'either': case 'both': case 'unread': return null;
  }
}

/** The operators that take a number of bits to move by after the value. */
const SHIFTS: ReadonlySet<string> = new Set(['(<<<)', '(>>>)']);
/** The operators an enumeration has of the integers it is made of. */
const OF_INTEGERS: ReadonlySet<string> = new Set(['(+)', '(-)', '(*)', '(/)', '(%)', '(&&&)', '(|||)', '(^^^)', '(~~~)', ...SHIFTS]);

/** The methods that .NET lets a type declare several of for one argument, by what they give (ECMA-335, "Conversion Operators"). */
export const CONVERSIONS: ReadonlySet<string> = new Set(['op_Explicit', 'op_Implicit']);

const REQUIRED = new WeakMap<LibraryMember, ReadonlySet<number>>();

/** The type parameters of `member` that a member it requires names. */
function requiredOf(member: LibraryMember): ReadonlySet<number> {
  let named = REQUIRED.get(member);
  if (named) return named;
  const found = new Set<number>();
  const read = (type: LibraryType): void => {
    switch (type.is) {
      case 'ofMember': found.add(type.index); return;
      case 'named': type.arguments.forEach(read); return;
      case 'function': read(type.from); read(type.to); return;
      case 'tuple': type.items.forEach(read); return;
      case 'array': case 'reference': read(type.of); return;
      case 'ofEntity': case 'unread': return;
    }
  };
  for (const required of member.requires) [...required.of, ...required.takes, required.gives].forEach(read);
  REQUIRED.set(member, (named = found));
  return named;
}

/**
 * The members the compiler gives a type with nothing declaring them, by the names a requirement can be written
 * with (F# language specification, "Simulation of Solutions for Member Constraints"; the compiler's own list is
 * longer than the specification's, and this is the compiler's).
 */
const MADE_UP: ReadonlySet<string> = new Set([
  'get_Zero', 'get_One', 'DivideByInt', 'get_Item', 'set_Item', 'get_Sign', 'Abs', 'Sqrt', 'Sin', 'Cos', 'Tan', 'Sinh', 'Cosh', 'Tanh',
  'Atan', 'Acos', 'Asin', 'Exp', 'Ceiling', 'Floor', 'Round', 'Truncate', 'Log10', 'Log', 'Pow', 'Atan2',
]);

/** Whether `name` is one of them: an operator, written `(+)` or `op_Addition`, or a name of the list. */
const isMadeUp = (name: string): boolean => name.startsWith('(') || name.startsWith('op_') || MADE_UP.has(name);

/** The library lists an operator and an active pattern by what their name is written around: `(|>)` is `|>` there. */
export const libraryName = (name: string): string => (name.startsWith('(') && name.endsWith(')') ? name.slice(1, -1) : name);

/** What the .NET name of a property's getter starts with (ECMA-335, "Properties"). */
const GETTER = 'get_';

/** Whether `name` is an operator's, as F# writes it. An active pattern is written so too, of names between bars. */
const isOperator = (name: string): boolean => name.startsWith('(') && ![...name].some((c) => c === '_' || c.toLowerCase() !== c.toUpperCase());

/** How many operands the operator `name` takes where no declaration says (F# language specification, "Operator Names"). */
function operandsOf(name: string): number {
  const op = libraryName(name);
  if (op === '?<-') return 3;
  return op.startsWith('~') || (op.startsWith('!') && op !== '!=') ? 1 : 2;
}

/**
 * Whether `expr`, an operand of an operator nothing declares, is read only once the member is looked for: F# reads
 * the operands up to the first of these, looks for the member, and reads the others against what it takes
 * (`TcImplicitOpItemThen` of the F# compiler, and its `isSimpleArgument`).
 */
function isReadLate(expr: BodyExpr): boolean {
  switch (expr.e) {
    // What is not read gives a type that is not told, and the member is looked for with that.
    case 'const': case 'null': case 'local': case 'name': case 'measured': case 'unread': return false;
    case 'dot': return isReadLate(expr.on);
    case 'apply': return isReadLate(expr.fn) || isReadLate(expr.arg);
    // `x?Name` is read first whatever `x` is.
    case 'chain': return expr.steps.every((step) => step.op !== '?') && (isReadLate(expr.first) || expr.steps.some((step) => isReadLate(step.right)));
    case 'operator': case 'typed': case 'new': case 'quote': return isReadLate(expr.of);
    case 'prefix': return expr.op === 'assert' || isReadLate(expr.of);
    case 'named': return isReadLate(expr.left) || isReadLate(expr.value);
    case 'if': return isReadLate(expr.test) || isReadLate(expr.then) || (expr.else !== undefined && isReadLate(expr.else));
    case 'tuple': return expr.items.some(isReadLate);
    case 'record': return (expr.copy !== undefined && isReadLate(expr.copy)) || expr.fields.some((field) => isReadLate(field.value));
    // `xs[i]` is written as `xs` applied to a list.
    case 'index': return expr.undotted === true || isReadLate(expr.on);
    case 'list': case 'array': return expr.items.length > 0;
    case 'trait': case 'anonymous': case 'object': case 'fun': case 'function': case 'block': case 'let': case 'bind': case 'do': case 'match': case 'try':
    case 'for': case 'count': case 'while': case 'build': case 'yield': case 'lazy': case 'set': case 'range': return true;
  }
}

/** What a function is applied to: a type already read, `isReadLate` where what was read is; or an expression read against what the function takes. */
type Argument = { type: Type; isReadLate?: boolean } | { expr: BodyExpr };

/** One argument of a call of a method: `value`, `name = value`, or `?name = value`, which is `asOption`. */
interface MethodGiven { name: string | null; /** Where the name is written. */ at?: At; asOption: boolean; value: Argument }

/** The arguments `args` write. Those with a name fill the parameter of that name, or set a property of what the method gives; F# has them written after the others. */
function methodGiven(args: readonly Argument[]): MethodGiven[] {
  const given = args.map((arg): MethodGiven =>
    ('expr' in arg && arg.expr.e === 'named' ? { name: arg.expr.name, at: arg.expr.at, asOption: arg.expr.optional === true, value: { expr: arg.expr.value } } : { name: null, asOption: false, value: arg }));
  return [...given.filter((arg) => arg.name === null), ...given.filter((arg) => arg.name !== null)];
}

const isLate = (arg: Argument): boolean => ('expr' in arg ? isReadLate(arg.expr) : arg.isReadLate === true);

/** What is applied or read: a value of a type, or the methods of one name, of which a call chooses. */
type Callee =
  /** `method` where the value is the one method of its name: a call that names an argument is read by its parameters. */
  | { is: 'value'; type: Type; /** The declaration of it in the project. */ declaration?: Declared['declaration']; method?: DeclaredMethod; /** No member of the name was found: `type` is unknown. */ notFound?: true; /** What an operator nothing declares requires of its operands, looked for once those F# reads first are read. */ requires?: Requirement }
  /** `gives` where the methods are a type's constructors: the type, which whichever is called builds. */
  | { is: 'methods'; methods: readonly Method[]; /** Where the code names them (see `nameKey`). */ key?: string; gives?: Type };

type Method = LibraryMethod | DeclaredMethod;

/** The declarations of the project `callee` can be. */
const declarationsOf = (callee: Callee): Meaning['declarations'] =>
  (callee.is === 'methods' ? callee.methods.flatMap((method) => ('declared' in method ? [method.declaration] : [])) : callee.declaration === undefined ? [] : [callee.declaration]);

/** `members` of one name, of a type of these arguments, as a call that writes the type arguments `given` has them: those that take as many, where one does. */
function libraryMethods(members: readonly LibraryMember[], of: readonly Type[], given: readonly Type[] | undefined): LibraryMethod[] {
  if (!given) return members.map((member) => ({ member, of }));
  const taking = members.filter((member) => member.typeParameters === given.length);
  return (taking.length > 0 ? taking : members).map((member) => ({ member, of, given }));
}

/** What a method takes in one call of it, but for the value an extension method is called on, and what it gives. */
interface Signature {
  /** Null where it is not told how many there are. */
  parameters: readonly DeclaredParameter[] | null;
  /** The type of each; null where they are not told. */
  types: readonly Type[] | null;
  gives: Type;
}

/** A parameter told by its place alone. */
const inPlace = (): DeclaredParameter => ({ name: null, optional: false, asOption: false, takesRest: false, byReference: false, out: false, quoted: false });

/** How a trial went: `narrows` where it made a type the code names without declaring it another, `assumes` where a member its types must have was not found out. */
interface Fit { fits: boolean; narrows: boolean; assumes: boolean }

interface DeclaredMethod {
  declared: Type;
  /** The members it requires of the types in `declared`. */
  requires: readonly Requirement[];
  declaration: string;
  parameters?: readonly DeclaredParameter[];
  /** For an extension method, the value it is called on, which is its first parameter. */
  extended?: { on: Type };
  /** The type of the value it is a member of, as that value has it. */
  on?: ProjectType;
}

const asMethod = ({ declaration, type, parameters, requires, on }: Declared): DeclaredMethod => ({ declared: type, requires, declaration, ...(parameters ? { parameters } : {}), ...(on ? { on } : {}) });

/** Whether a call's arguments alone do not tell which parameters it fills. */
const takesByMoreThanPosition = (parameters: readonly DeclaredParameter[]): boolean => parameters.some((p) => p.optional || p.takesRest || p.out);

interface LibraryMethod {
  member: LibraryMember;
  /** The type arguments of the type it is a member of. */
  of: readonly Type[];
  /** The type arguments the call writes for its own type parameters. */
  given?: readonly Type[];
  /** The value a C# extension method is called on, which is its first parameter. */
  on?: Type;
  /** Of an extension, the module or type that declares it. */
  extendsFrom?: LibraryEntity;
}

/** `[ … ]`, `seq { … }`: every `yield` gives one item, and so does each of `statements` that gives a value. */
interface Comprehension { item: Type; statements: ReadonlySet<BodyExpr> }

/** A computation expression being read. */
interface Computation {
  builder: Type;
  /** Where its brace is: the place of each call no word of it makes. */
  at: At;
  /** Whether a value where a statement can be is yielded with no `yield` (F# RFC FS-1069). */
  yieldsValues: boolean;
}

/** What a part of a computation gives, made of what the part after it does. */
type Continued = (rest: Type) => Type;
const sameType: Continued = (type) => type;

export const functionOf = (from: Type, to: Type): Type => ({ is: 'function', from, to });

/** The type of what a cell (`ref x`) of type `type` holds; null for any other type. */
function heldByCell(type: Type): Type | null {
  const known = resolved(type);
  return known.is === 'library' && known.entity.fullName === 'Microsoft.FSharp.Core.FSharpRef`1' ? known.arguments[0]! : null;
}

/** What a call gives, or a group of parameters takes, as the one argument it is: none is a unit, several a tuple. */
export function asOne(types: readonly Type[]): Type {
  const [first, ...rest] = types;
  if (first !== undefined) return rest.length === 0 ? first : { is: 'tuple', items: types };
  const unit = dotnetLibrary().entity('Microsoft.FSharp.Core.Unit');
  return unit ? libraryType(unit, []) : unknownType();
}

/** What the name of a case is in an expression: a function of what the case holds, or a value where it holds nothing. */
export const caseOf = (fields: readonly Type[], built: Type): Type => (fields.length === 0 ? built : functionOf(asOne(fields), built));

/** A function of `takes`, given one after another. */
export const curried = (takes: readonly Type[], gives: Type): Type => takes.reduceRight<Type>((to, from) => functionOf(from, to), gives);

/** A statement of a computation that is a computation itself. */
type ComputationPart = BodyExpr & { e: 'yield' | 'if' | 'match' | 'try' | 'for' | 'count' | 'while' };

/** The builder's method each word calls with what is after it; `runs` where that is itself a computation. */
const YIELDED_BY = {
  yield: { method: 'Yield', runs: false },
  'yield!': { method: 'YieldFrom', runs: true },
  return: { method: 'Return', runs: false },
  'return!': { method: 'ReturnFrom', runs: true },
} as const;

/** The statements of a computation, one after another: those of a block among them are its own. */
const itemsOf = (body: BodyExpr): readonly BodyExpr[] => (body.e === 'block' ? body.items.flatMap(itemsOf) : [body]);

/** The bodies control flow `body` runs, one after another or one of them; null for any other expression. */
function bodiesRun(body: BodyExpr): readonly BodyExpr[] | null {
  switch (body.e) {
    case 'block': return body.items;
    case 'if': return [body.then, ...(body.else ? [body.else] : [])];
    case 'match': return body.rules.map((rule) => rule.body);
    case 'try': return [body.body, ...(body.rules ?? []).map((rule) => rule.body)];
    case 'for': case 'count': case 'while': return [body.body];
    default: return null;
  }
}

/** Whether nothing of `body` is written with `yield` where its computation runs it. */
function isYieldFree(body: BodyExpr): boolean {
  if (body.e === 'yield') return body.how !== 'yield';
  return !(body.e === 'for' && body.gives !== undefined) && (bodiesRun(body) ?? []).every(isYieldFree);
}

/** What F# takes for the items of `body`, control flow with no `yield` in it: the expressions that are statements of it, however deep. */
function statementsOf(body: BodyExpr): readonly BodyExpr[] {
  if (body.e === 'let' || body.e === 'bind' || body.e === 'do' || body.e === 'yield') return [];
  return bodiesRun(body)?.flatMap(statementsOf) ?? [body];
}

/** Whether `body`, a statement of a computation, is an expression alone: nothing in it calls the builder. */
function isRunFree(body: BodyExpr): boolean {
  switch (body.e) {
    case 'for': case 'count': case 'while': case 'bind': case 'yield': return false;
    case 'do': case 'match': if (body.run !== undefined) return false; break;
    case 'try': if (body.finally !== undefined) return false; break;
    default:
  }
  return (bodiesRun(body) ?? []).every(isRunFree);
}

const NO_TYPES: readonly Type[] = [];

/** Whether nothing in `type` is left for the code to settle: it is the same type wherever it is read. */
function isSettled(type: Type): boolean {
  const known = resolved(type);
  return known.is !== 'variable' && partsOf(known).every(isSettled);
}

/** A type and what it inherits or implements, the nearest first; `whole` where all of that is read. */
interface WithBases { types: readonly Type[]; whole: boolean }

/** A library type that takes no type argument, with what it inherits or implements: read once, where all of it is settled. */
const SETTLED_BASES = new WeakMap<LibraryEntity, WithBases>();

/** A local, with the members each use of it is to find in the types it is `generic` in. */
interface Local { type: Type; generic: ReadonlySet<Variable>; requires: readonly Requirement[] }

/** What the head of a declaration says it takes, and gives: undefined where it does not say. */
interface DeclaredHead { taken: Type[]; gives: Type | undefined }

/** Whether what is open of a declaration is each use's to choose. It is not while a body still to be read may settle it. */
export const isLeftToUses = (variable: Variable): boolean => variable.level >= 0;

/** The level of a variable that body `last`, and those read before it, may settle: the later the body, the lower, so that of two bound to one another the later holds. */
const heldFor = (last: number): number => -1 - last;

/** Say that body `last`, and those read before it, may settle each of `variables`. */
export function holdFor(last: number, variables: Iterable<Variable>): void {
  for (const variable of variables) variable.level = Math.min(variable.level, heldFor(last));
}

/** Leave to uses those of `variables` that no body after `last` may settle. */
export function leaveToUses(last: number, variables: Iterable<Variable>): void {
  for (const variable of variables) if (variable.level >= heldFor(last)) variable.level = Math.max(variable.level, 0);
}

/** The types still open that `type` is written with, added to `open`. */
function addOpen(type: Type, open: Set<Variable>): void {
  const known = resolved(type);
  if (known.is === 'variable') open.add(known.of);
  for (const part of partsOf(known)) addOpen(part, open);
}

/** The types still open that any of `types` is written with. */
export function openIn(types: Iterable<Type>): Set<Variable> {
  const open = new Set<Variable>();
  for (const type of types) addOpen(type, open);
  return open;
}

class Inference implements TypesRead {
  private level = 0;
  private readonly locals = new Map<number, Local>();
  /** What each type variable the code names is; one of a local function until that is generic in it. */
  private readonly variablesNamed = new Map<string, Type>();
  /** Whether what is being read is the head of a declaration: a type variable it names is a parameter of that. */
  private inHead = false;
  private readonly own = new Map<string, Type>();
  private readonly comprehensions: Comprehension[] = [];
  /** The requirements no member was looked for yet: those of types still to be bound. */
  private readonly required: Requirement[] = [];
  /** How many of `required`, from the first, are settled for good. */
  private settledBefore = 0;
  readonly pending: Requirement[] = [];
  /** The requirement whose member is being looked for. */
  private solving: Requirement | undefined;
  /** Whether the body is of a declaration written `inline`: what it requires of its own types is each use's to find. */
  private inline = false;
  /** How many of the methods the last call could mean can take it. */
  private taking = 0;
  /** Inside a trial: how to take back what it has bound. Null outside one. */
  private undo: Array<() => void> | null = null;
  private failed = false;
  /** The members read of values whose type nothing had told by then: what is read later may. */
  private readonly readEarly: Array<{ on: Type; name: string; at: At }> = [];
  readonly declared = new Map<string, Type>();
  private readonly calls = new Map<string, { call: MethodCall; choice: Choice<CalledMethod> }>();
  private readonly callsUnnamed = new Map<string, UnnamedCall[]>();
  private readonly namesRead = new Map<string, Meaning>();
  /** Set while a fit is tried: it made a type the code names without declaring it another type. */
  private narrowed = false;
  /** Set while a fit is tried: a member its types must have was not found out. */
  private assumed = false;

  constructor(private readonly scope: InferenceScope) {}

  private get library(): DotnetLibrary {
    return this.scope.library;
  }

  // ---- types ----

  open(partial = false): Type & { is: 'variable' } {
    return { is: 'variable', of: { id: this.scope.numbered(), bound: null, partial, level: this.level, atLeast: [], kinds: [] } };
  }

  /** A type nothing is known of. */
  untold(): Type {
    return this.open(true);
  }

  /** `struct (a, b)` of `items`. */
  private structTuple(items: readonly Type[]): Type {
    return this.known(structTupleName(items.length), items);
  }

  /** The library type of full name `fullName`, with `args`. */
  known(fullName: string, args: readonly Type[] = NO_TYPES): Type {
    const entity = this.library.entity(fullName);
    return entity ? libraryType(entity, args) : this.untold();
  }

  private get unit(): Type { return this.known('Microsoft.FSharp.Core.Unit'); }
  private get bool(): Type { return this.known('System.Boolean'); }
  private listOf(item: Type): Type { return this.known('Microsoft.FSharp.Collections.FSharpList`1', [item]); }
  /** What a loop over `source` goes through. */
  private itemOf(source: Type): Type {
    const read = this.enumerated(source);
    if (read) return read;
    const item = this.open();
    this.coerce(source, this.seqOf(item));
    return item;
  }

  private seqOf(item: Type): Type { return this.known('System.Collections.Generic.IEnumerable`1', [item]); }

  /** The type an annotation writes. */
  written(type: WrittenType): Type {
    return this.scope.written(type, () => this.open(), (atLeast) => this.limited(atLeast, []), (name, limit) => {
      const known = this.variablesNamed.get(name);
      if (known) return known;
      const variable = this.limited(limit?.atLeast ?? NO_TYPES, limit?.kinds ?? []);
      variable.of.isNamed = true;
      const made: Type = this.inHead ? { is: 'parameter', name, declared: false, limit } : variable;
      this.change(() => { this.variablesNamed.set(name, made); }, () => { this.variablesNamed.delete(name); });
      return made;
    });
  }

  /** Whether a function's parameter of type `type` takes any type that is at least it (F# language specification, "Implicit Insertion of Flexibility for Uses of Functions"). */
  private isOpen(type: Type): boolean {
    const known = resolved(type);
    if (known.is === 'library') return known.entity.kind === 'class' || known.entity.kind === 'interface';
    // A record is a class no type inherits.
    return known.is === 'project' && known.declarations.some((d) => (d.kind === 'class' && !isRecord(d)) || d.kind === 'interface');
  }

  /** What a parameter of type `type` takes. */
  private taken(type: Type): Type {
    if (!this.isOpen(type)) return type;
    const flexible = this.open();
    flexible.of.atLeast.push(type);
    return flexible;
  }

  /** A function's type at one use of it: each parameter takes any type that is at least what it states. */
  private flexible(type: Type): Type {
    const known = resolved(type);
    if (known.is !== 'function') return type;
    const from = resolved(known.from);
    return { is: 'function', from: from.is === 'tuple' ? { is: 'tuple', items: from.items.map((t) => this.taken(t)) } : this.taken(from), to: this.flexible(known.to) };
  }

  // ---- unification ----

  private change(apply: () => void, revert: () => void): void {
    apply();
    this.undo?.push(revert);
  }

  /** `of` has `value` for `key` from now on. */
  private set<T, K extends keyof T>(of: T, key: K, value: T[K]): void {
    const before = of[key];
    this.change(() => { of[key] = value; }, () => { of[key] = before; });
  }

  private add<T>(list: T[], ...items: readonly T[]): void {
    const before = list.length;
    this.change(() => { list.push(...items); }, () => { list.length = before; });
  }

  /** The name `name` written at `at` means `declarations`. */
  private means(name: string, at: At | undefined, declarations: Meaning['declarations'], isUndecided = false): void {
    if (!at) return;
    const key = nameKey(at, name);
    const before = this.namesRead.get(key);
    this.change(() => { this.namesRead.set(key, { declarations, ...(isUndecided ? { isUndecided } : {}) }); }, () => { if (before) this.namesRead.set(key, before); else this.namesRead.delete(key); });
  }

  /** The first `count` names of `path`, written at `ats`, mean what `named` says: nothing of the project where that says nothing. */
  private pathMeans(path: readonly string[], ats: readonly At[], named: Named | null, count: number): void {
    for (let i = 0; i < count; i++) this.means(path[i]!, ats[i], named?.means[i] ?? []);
  }

  /** The two are not one type: in a trial the trial fails; elsewhere something was not read, and nothing more is known of either. */
  mismatch(a: Type, b: Type): void {
    // One that neither the library nor the project declares may be another name of any type.
    if (this.undo && [a, b].some((type) => type.is === 'other')) this.assumed = true;
    else if (this.undo) this.failed = true;
    else {
      this.leaveUntold(a);
      this.leaveUntold(b);
    }
  }

  narrows(): boolean {
    if (!this.undo) return false;
    this.narrowed = true;
    return true;
  }

  /** Whatever of `type` is not bound may be known to the compiler. */
  leaveUntold(type: Type, seen = new Set<Variable>()): void {
    const known = resolved(type);
    for (const part of partsOf(known)) this.leaveUntold(part, seen);
    if (known.is !== 'variable' || seen.has(known.of)) return;
    const variable = known.of;
    seen.add(variable);
    if (!variable.partial) this.set(variable, 'partial', true);
    // What it is at least is what something unread was given as: no more is known of that.
    for (const least of variable.atLeast) this.leaveUntold(least, seen);
  }

  private occurs(variable: Variable, type: Type): boolean {
    const known = resolved(type);
    if (known.is !== 'variable') return partsOf(known).some((part) => this.occurs(variable, part));
    if (known.of === variable) return true;
    if (known.of.level > variable.level) this.set(known.of, 'level', variable.level);
    return false;
  }

  bind(variable: Variable, type: Type): void {
    if (type.is === 'variable') {
      const other = type.of;
      this.set(variable, 'bound', type);
      this.set(other, 'level', Math.min(other.level, variable.level));
      this.add(other.atLeast, ...variable.atLeast);
      this.add(other.kinds, ...variable.kinds);
      if (variable.requires?.length) this.set(other, 'requires', [...(other.requires ?? []), ...variable.requires]);
      if (variable.isNamed) this.set(other, 'isNamed', true);
      if (variable.mayBeTold) this.set(other, 'mayBeTold', true);
      // Nothing is known of an unread type, nor of what it is at least: the two are one type now.
      if (variable.partial || other.partial) this.leaveUntold(type);
      return;
    }
    if (this.occurs(variable, type)) return this.mismatch(type, type);
    if (variable.isNamed && this.undo) this.narrowed = true;
    this.set(variable, 'bound', type);
    if (variable.partial) this.leaveUntold(type);
    for (const least of variable.atLeast) this.coerce(type, least);
    for (const requirement of variable.requires ?? []) this.settle(requirement, false);
  }

  /** A type yet to be settled, within each of `atLeast`. */
  limited(atLeast: readonly Type[], kinds: readonly TypeKind[]): Type & { is: 'variable' } {
    const variable = this.open();
    variable.of.atLeast.push(...atLeast);
    variable.of.kinds.push(...kinds);
    return variable;
  }

  /** `a` and `b` are one type. */
  unify(a: Type, b: Type): void {
    const [x, y] = [resolved(a), resolved(b)];
    if (x === y) return;
    if (this.scope.rules.some((rule) => rule.unify?.(x, y, this) === true)) return;
    if (areAlike(x, y)) {
      const parts = partsOf(y);
      return partsOf(x).slice(0, parts.length).forEach((part, i) => this.unify(part, parts[i]!));
    }
    if (x.is === 'variable') return this.bind(x.of, y);
    if (y.is === 'variable') return this.bind(y.of, x);
    if (x.is === 'library' && y.is === 'library' && this.sameNamed(withoutUnit(x), withoutUnit(y))) return;
    if (((x.is === 'parameter' && !x.declared) || (y.is === 'parameter' && !y.declared)) && this.narrows()) return;
    this.mismatch(x, y);
  }

  /** The types `type` inherits or implements, itself aside. */
  private bases(type: Type): Type[] {
    const known = resolved(type);
    switch (known.is) {
      case 'library': return basesStatedBy(known.entity).map((base) => statedType(base, known.arguments, NO_TYPES));
      case 'project': return this.scope.bases(known).map((base) => this.instance(base, true));
      case 'array':
      case 'tuple': return builtInBasesOf<Type>(known, (name, args) => this.known(name, args));
      default: return [];
    }
  }

  private withBases(type: Type): WithBases {
    const first = resolved(type);
    const alone = first.is === 'library' && first.arguments.length === 0 ? first.entity : null;
    const read = alone ? SETTLED_BASES.get(alone) : undefined;
    if (read) return read;
    const types: Type[] = [];
    let whole = true;
    const seen = new Set<string>();
    const pending = [type];
    for (const one of pending) {
      const known = resolved(one);
      const key = known.is === 'library' ? `l ${known.entity.fullName}` : known.is === 'project' ? `p ${known.path}` : known.is === 'array' || known.is === 'tuple' ? known.is : null;
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      types.push(known);
      const bases = this.bases(known).map(resolved);
      whole &&= bases.every((base) => base.is === 'library' || base.is === 'project' || base.is === 'array');
      pending.push(...bases);
    }
    const all = { types, whole };
    if (alone && types.every(isSettled)) SETTLED_BASES.set(alone, all);
    return all;
  }

  private sameNamed(a: Type, b: Type): boolean {
    return (a.is === 'library' || a.is === 'project') && areAlike(a, b);
  }

  /** A delegate as the function a lambda is given for it: one argument for each parameter of `Invoke`. */
  private asFunction(type: Type): Type | null {
    const known = resolved(type);
    if (known.is !== 'library' || known.entity.kind !== 'delegate') return null;
    const [invoke] = known.entity.members('Invoke');
    if (!invoke) return null;
    const result = statedType(invoke.result, known.arguments, NO_TYPES);
    const parameters = (invoke.groups[0] ?? []).map((p) => statedType(p.type, known.arguments, NO_TYPES));
    return curried(parameters.length === 0 ? [this.unit] : parameters, result);
  }

  /** A value of type `from` is given where one of type `to` is taken. */
  coerce(from: Type, to: Type): void {
    const [given, taken] = [resolved(from), resolved(to)];
    if (given === taken) return;
    if (taken.is === 'variable') return this.unify(given, taken);
    if (given.is === 'variable') {
      if (!this.isOpen(taken)) return this.unify(given, taken);
      const variable = given.of;
      this.add(variable.atLeast, taken);
      // What an unread value is tells what the type taking it is written with: nothing here does.
      if (variable.partial) this.leaveUntold(taken);
      return;
    }
    if (given.is === 'function') {
      const fn = this.asFunction(taken);
      if (fn) return this.unify(given, fn);
      // A delegate of the project's, and what code is taken as data by, are given a function: what they take is not told here.
      if ((taken.is === 'project' || taken.is === 'library') && this.takesLambda(taken)) {
        this.assumed = true;
        return;
      }
    }
    if (taken.is === 'library' || taken.is === 'project') {
      const { types, whole } = this.withBases(given);
      const same = types.find((t) => this.sameNamed(t, taken));
      if (same) return this.unify(same, taken);
      // Every value is an object.
      if (taken.is === 'library' && taken.entity.fullName === 'System.Object') return;
      // An expression given where its code is taken: the code is of what the expression gives.
      if (taken.is === 'library' && taken.entity.fullName === CODE) return this.coerce(given, taken.arguments[0]!);
      // F# converts some values by itself.
      if (this.converts(given, taken)) return;
      // What a type inherits from one that is not read may be the type taken, and so may what F# gives it without the source saying so.
      if (!whole || this.possibleBases(types).some((base) => this.withBases(base).types.some((t) => this.sameNamed(t, taken)))) {
        this.assumed = true;
        return;
      }
    }
    this.unify(given, taken);
  }

  /** The types F# may give one of `types` for bases. */
  private possibleBases(types: readonly Type[]): Type[] {
    return types.flatMap((known) => (known.is === 'project' ? this.scope.possibleBases(known) : []));
  }

  /**
   * Whether F# may give a value of `given` where `taken`, another type, is
   * taken, converting it by itself (F# RFC FS-1093): an `int` to a wider
   * number, a value to a `Nullable` of its type, through an `op_Implicit`
   * either type has. And a string literal to a format, a conversion older than
   * the RFC.
   */
  private converts(given: Type, taken: Type): boolean {
    if (taken.is === 'library') {
      const name = taken.entity.fullName;
      const from = given.is === 'library' ? given.entity.fullName : null;
      if (from === 'System.Int32' && isWidenedFromInt(name)) return true;
      if (from === 'System.String' && isFormat(taken)) return true;
      if (name === 'System.Nullable`1') return true;
    }
    const sources = this.withBases(given).types;
    return [...sources, ...this.withBases(taken).types].some((holder) => {
      if (holder.is === 'project') return this.scope.converts(holder);
      if (holder.is !== 'library') return false;
      return holder.entity.members('op_Implicit').some((member) => {
        const [parameter] = member.groups[0] ?? [];
        const [source, result] = [parameter ? resolved(statedType(parameter.type, holder.arguments, NO_TYPES)) : null, resolved(statedType(member.result, holder.arguments, NO_TYPES))];
        const isNamed = (type: Type | null): type is Type => type !== null && (type.is === 'library' || type.is === 'project');
        // One whose types are not both named converts what cannot be told here.
        if (!isNamed(source) || !isNamed(result)) return true;
        return this.sameNamed(result, taken) && sources.some((type) => this.sameNamed(type, source));
      });
    });
  }

  /** Whether `action` fits what is known; what it bound is taken back where it does not. */
  fits(action: () => void): boolean {
    const { fits, narrows } = this.trial(action, true);
    return fits && !narrows;
  }

  /** Whether `action` would fit what is known; whatever it bound is taken back. */
  private wouldFit(action: () => void): boolean {
    const { fits, narrows } = this.trial(action, false);
    return fits && !narrows;
  }

  /** How `action` goes through; what it bound stays where that is `kept` and it fits what is known. */
  private trial(action: () => void, kept: boolean): Fit {
    const [outerUndo, outerFailed, outerNarrowed, outerAssumed] = [this.undo, this.failed, this.narrowed, this.assumed];
    const mine: Array<() => void> = [];
    [this.undo, this.failed, this.narrowed, this.assumed] = [mine, false, false, false];
    action();
    const tried: Fit = { fits: !this.failed, narrows: this.narrowed, assumes: this.assumed };
    const stays = kept && tried.fits && !tried.narrows;
    if (!stays) for (let i = mine.length - 1; i >= 0; i--) mine[i]!();
    [this.undo, this.failed, this.narrowed, this.assumed] = [outerUndo, outerFailed, outerNarrowed, outerAssumed || (stays && tried.assumes)];
    if (stays) outerUndo?.push(...mine);
    return tried;
  }

  /**
   * A copy of a declaration's type for one use of it: its own type parameters are whatever this use makes them,
   * and the members the declaration `requires` of them are this use's to find.
   */
  private instance(type: Type, generic: boolean | ReadonlySet<Variable>, requires: readonly Requirement[] = []): Type {
    const copies = new Map<Variable, Type>();
    const copy = (t: Type): Type => rewritten(t, (leaf) => {
      if (leaf.is === 'parameter' || !isLeftToUses(leaf.of)) return leaf;
      if (generic !== true && generic !== false && !generic.has(leaf.of)) return leaf;
      const made = copies.get(leaf.of);
      if (made) return made;
      // What a use's types must have is not looked for again at another use: what the copy is stays not told.
      const variable = this.open(leaf.of.partial || generic === false || leaf.of.requires?.some((r) => !r.settled) === true);
      copies.set(leaf.of, variable);
      variable.of.atLeast.push(...leaf.of.atLeast.map(copy));
      variable.of.kinds.push(...leaf.of.kinds);
      return variable;
    });
    const made = copy(type);
    for (const requirement of requires) {
      const { of, takes, gives } = requirement;
      this.require({ ...requirement, of: of.map(copy), takes: takes.map(copy), gives: copy(gives), settled: false });
    }
    return made;
  }

  // ---- names and members ----

  /** One group of a declaration's parameters as the one argument it is: none is unit, several a tuple. */
  private group(types: readonly Type[]): Type {
    return asOne(types.map((t) => this.taken(t)));
  }

  /** What a library member's own type parameters are for one use of it. */
  private memberArguments(member: LibraryMember, given: readonly Type[] | undefined): Type[] {
    // One resolved by the members of what a call gives is what those members say; where the declaration names none for it, it is not told.
    return Array.from({ length: member.typeParameters }, (_, i) => given?.[i] ?? this.open(member.solvedByMembers.includes(i) && !requiredOf(member).has(i)));
  }

  /** `at` where the code names the member. */
  private constrain(member: LibraryMember, ofEntity: readonly Type[], ofMember: readonly Type[], at?: At): void {
    for (const { parameter, type } of member.atLeast) {
      const variable = resolved(ofMember[parameter] ?? this.untold());
      const least = statedType(type, ofEntity, ofMember);
      if (variable.is === 'variable') variable.of.atLeast.push(least);
      else this.coerce(variable, least);
    }
    for (const required of member.requires) {
      const read = (t: LibraryType): Type => statedType(t, ofEntity, ofMember);
      this.require({ of: required.of.map(read), name: required.name, isStatic: required.isStatic, takes: required.takes.map(read), gives: read(required.gives), settled: false, ...(at ? { at } : {}) });
    }
  }

  /** The type of the operator `name`, written at `at`, where no declaration of it is in scope: F# asks one of its operands' types for it, as it does for `+`. */
  private ofOperands(name: string, at: At | undefined): Callee {
    const takes = Array.from({ length: operandsOf(name) }, () => this.open());
    const gives = this.open();
    const requires: Requirement = { of: takes, name, isStatic: true, takes, gives, settled: false, ...(at ? { at } : {}) };
    return { is: 'value', type: curried(takes, gives), requires };
  }

  /** Keep that one of `methods` is called at `at` with no name of it there; what the call's facts are to be kept under. */
  private calledUnnamed(at: At | undefined, methods: readonly Method[]): string | undefined {
    const declared = methods.flatMap((method) => ('declared' in method ? [method] : []));
    if (!at || declared.length === 0) return undefined;
    const place = placeKey(at);
    const made = this.callsAt(at);
    const key = `${place}/${made.length}`;
    const call: UnnamedCall = {
      key, methods: declared.map((m) => m.declaration),
      ...(this.solving?.unpreferred ? { unpreferred: { another: false } } : {}),
    };
    this.add(made, call);
    // A trial that was taken back may have left what the call it made was found to mean.
    this.calls.delete(key);
    return key;
  }

  /** The calls made at `at` of what the code does not name there. */
  private callsAt(at: At): UnnamedCall[] {
    const place = placeKey(at);
    let calls = this.callsUnnamed.get(place);
    if (!calls) this.callsUnnamed.set(place, (calls = []));
    return calls;
  }

  /** One of the types of `requirement` is to have its member: looked for now where they are bound, and when one of them is bound later. */
  require(requirement: Requirement): void {
    if (this.solving) requirement.from = this.solving;
    const given = new Set<Variable>();
    addOpen(requirement.gives, given);
    for (const variable of given) if (!variable.mayBeTold) this.set(variable, 'mayBeTold', true);
    this.add(this.required, requirement);
    for (const source of requirement.of) {
      const known = resolved(source);
      if (known.is === 'variable') this.add(known.of.requires ??= [], requirement);
    }
    this.settle(requirement, false);
  }

  /**
   * Whether `type` has no member `name` where none is found: each of its members is one a declaration states,
   * and none of the declarations is unread. The compiler gives a number, a string, an enumeration and an array
   * the members of `MADE_UP` with nothing declaring them.
   */
  private lacksUnfound(type: Type, name: string): boolean {
    const known = resolved(type);
    const makesUp = isMadeUp(name);
    switch (known.is) {
      case 'library': return !(makesUp && (known.entity.kind === 'enum' || BASIC_TYPES.has(known.entity.fullName)));
      case 'project': return known.declarations.every((d) => d.language === 'fsharp' && !(makesUp && d.kind === 'enum')) && this.withBases(known).whole;
      case 'array': return !makesUp;
      case 'tuple': case 'function': return true;
      // Its own type parameter has the members its declaration requires of it, and no other.
      case 'parameter': return known.declared && known.limit !== null && known.limit.whole && known.limit.atLeast.length === 0;
      case 'variable': case 'other': case 'made': return false;
    }
  }

  /**
   * Look for the member `requirement` names once every type that may have it is bound, and make what it gives
   * the requirement's (F# language specification, "Solving Member Constraints"). `atEnd`, when the body is
   * read: a type still unbound is whatever the member of the others takes; where none of them is bound, or one is
   * not read, nothing is known of what the requirement names.
   */
  private settle(requirement: Requirement, atEnd: boolean): void {
    if (requirement.settled) return;
    const sources = requirement.of.map(resolved);
    // A type parameter of a declaration written `inline` is each use's to choose, as a type still unbound is.
    const open = sources.filter((source) => source.is === 'variable' || (this.inline && source.is === 'parameter'));
    if (open.length > 0 && !atEnd) return;
    this.set(requirement, 'settled', true);
    const around = this.solving;
    this.solving = requirement;
    this.solve(requirement, sources, open);
    this.solving = around;
  }

  /**
   * Whether looking for the member of `requirement`, a type of which is open, only leads back to it: what requires
   * it was the same member of types no less told. `$` of an unbound type takes the overload that requires `$` of
   * another, without end.
   */
  private leadsBack(requirement: Requirement): boolean {
    const told = ({ of, takes }: Requirement): number => [...of, ...takes].reduce((sum, type) => sum + toldOf(type), 0);
    const now = told(requirement);
    for (let from = requirement.from; from; from = from.from) if (from.name === requirement.name && told(from) <= now) return true;
    return false;
  }

  /**
   * Look for the member of `requirement`, whose types `sources` are, `open` of them unbound. True where the types bound
   * have one member of the name and no more, and it takes what the member is given: F# then calls that one.
   */
  private solve(requirement: Requirement, sources: readonly Type[], open: readonly Type[]): boolean {
    const untold = (): false => {
      for (const type of typesOf(requirement)) this.leaveUntold(type);
      return false;
    };
    const unknown = (): false => {
      this.assumed = true;
      return untold();
    };
    /** A fact rules the requirement out: a trial of it fails; elsewhere something was read wrong. */
    const unmet = (): false => {
      if (this.undo) this.failed = true;
      else untold();
      return false;
    };
    if (requirement.untold || open.length === sources.length || open.some((source) => source.is === 'variable' && source.of.partial)) return unknown();
    if (open.length > 0 && this.leadsBack(requirement)) return unknown();
    const bound = sources.filter((source, i) => source.is !== 'variable' && sources.findIndex((other) => this.same(other, source)) === i);
    if (requirement.isStatic) {
      const number = bound.find(isMeasured);
      if (this.scope.rules.some((rule) => rule.simulates?.(requirement, bound, this) === true)) return false;
      // Any other operator of a number with a unit of measure is the one of the number alone.
      const alone = (type: Type): Type => (number ? withoutUnit(type) : type);
      const property = requirement.takes.length === 0 ? this.staticProperty(bound, requirement.name) : null;
      if (property) {
        this.calledUnnamed(requirement.at, [property]);
        this.fits(() => this.unify(this.instance(property.declared, true, property.requires), requirement.gives));
        return true;
      }
      const named = bound.flatMap((source) => this.staticsNamed(alone(source), requirement.name))
        .filter((method, i, all) => !('declared' in method) || all.findIndex((other) => 'declared' in other && other.declaration === method.declaration) === i);
      const methods = CONVERSIONS.has(requirement.name) ? this.converting(named, requirement.gives) : named;
      if (methods.length > 0) {
        const gives = this.called(methods, requirement.takes.map((type) => ({ type: alone(type) })), undefined, this.calledUnnamed(requirement.at, methods));
        // None of them takes what the member is given: the requirement is not met.
        const isSole = methods.length === 1 && this.taking === 1;
        if (this.taking === 0 && open.length === 0) return unmet();
        this.fits(() => this.unify(gives, requirement.gives));
        return isSole;
      }
      const assumed = bound.find((source) => this.assumes(source, requirement.name));
      if (!assumed) {
        if (number) return unknown();
        // A type parameter of the code's own has the member where its declaration requires it: of what, is not told.
        const promised = bound.some((source) => source.is === 'parameter' && source.limit?.has.includes(requirement.name) === true);
        if (promised) return untold();
        // None of the types has a member of the name, and each states all it has.
        if (open.length === 0 && bound.every((source) => this.lacksUnfound(source, requirement.name))) return unmet();
        return unknown();
      }
      const [first, ...rest] = requirement.takes;
      this.fits(() => {
        if (first) this.unify(first, assumed);
        for (const other of rest) this.unify(other, SHIFTS.has(requirement.name) ? this.known('System.Int32') : assumed);
        this.unify(requirement.gives, assumed);
      });
      return false;
    }
    const [taken, ...rest] = requirement.takes;
    if (!taken) return unknown();
    // A member of a number with a unit of measure is the one of the number alone.
    const self = withoutUnit(taken);
    // A property is read through a method named `get_` and its name (ECMA-335, "Properties").
    const property = rest.length === 0 && requirement.name.startsWith(GETTER) ? this.member(self, requirement.name.slice(GETTER.length), undefined) : null;
    const read = property?.is === 'value' ? resolved(property.type) : null;
    if (read && !(read.is === 'variable' && read.of.partial)) {
      const known = resolved(self);
      const [declared, ...others] = known.is === 'project' ? this.scope.members(known, requirement.name.slice(GETTER.length)) : [];
      if (declared && others.length === 0) this.calledUnnamed(requirement.at, [asMethod(declared)]);
      this.fits(() => this.unify(read, requirement.gives));
      return others.length === 0;
    }
    const callee = this.member(self, requirement.name, undefined);
    if (callee.is === 'methods') {
      const gives = this.called(callee.methods, rest.map((type) => ({ type })), undefined, this.calledUnnamed(requirement.at, callee.methods), callee.gives);
      const isSole = callee.methods.length === 1 && this.taking === 1;
      this.fits(() => this.unify(gives, requirement.gives));
      return isSole;
    }
    // The type states all it has, and none is of the name.
    if (callee.notFound && open.length === 0 && this.lacksUnfound(self, requirement.name)) return unmet();
    const fn = resolved(callee.type);
    if (fn.is !== 'function') return unknown();
    this.fits(() => {
      this.unify(this.group(rest), fn.from);
      this.unify(fn.to, requirement.gives);
    });
    return false;
  }

  /** Of `methods`, conversions, those that give what is wanted: a type's conversions can differ in that alone. All of them where none is found to. */
  private converting(methods: readonly Method[], gives: Type): readonly Method[] {
    const fitting = methods.filter((method) => this.wouldFit(() => {
      if ('declared' in method) {
        const type = resolved(this.instance(method.declared, true));
        if (type.is === 'function') this.unify(type.to, gives);
      } else this.unify(statedType(method.member.result, method.of, this.memberArguments(method.member, undefined)), gives);
    }));
    return fitting.length > 0 ? fitting : methods;
  }

  /** The one static property of a type of the project among `types` that `getter`, a getter's name, reads; null where none is, or several. */
  private staticProperty(types: readonly Type[], getter: string): DeclaredMethod | null {
    if (!getter.startsWith(GETTER)) return null;
    const read = types.map(resolved).flatMap((type) => (type.is === 'project' ? this.scope.statics(type, getter.slice(GETTER.length)) : []));
    const [only, ...others] = read;
    return only && others.length === 0 && !only.isMethod ? asMethod(only) : null;
  }

  /** The static members named `name` of `type` and of what it inherits or implements: an operator a type declares, one an interface it implements states. */
  private staticsNamed(type: Type, name: string): Method[] {
    const known = resolved(type);
    const declared = known.is === 'project' ? this.scope.statics(known, name).map(asMethod) : [];
    const stated = this.withBases(known).types.flatMap((holder): Method[] =>
      holder.is === 'library' ? holder.entity.members(libraryName(name)).filter((member) => member.isStatic && !member.isExtension && member.kind === 'method').map((member) => ({ member, of: holder.arguments })) : []);
    return [...declared, ...stated];
  }

  /**
   * Whether `type` is taken to declare the operator `name` though nothing declares it: a string is added to a
   * string, and an enumeration takes the operators of the integers it is made of (F# language specification,
   * "Simulation of Solutions for Member Constraints"). What they give is the type itself.
   */
  private assumes(type: Type, name: string): boolean {
    const known = resolved(type);
    if (known.is === 'library' && known.entity.fullName === 'System.String') return name === '(+)';
    const enumeration = known.is === 'library' ? known.entity.kind === 'enum' : known.is === 'project' && known.declarations.some((declaration) => declaration.kind === 'enum');
    return enumeration && OF_INTEGERS.has(name);
  }

  /** When the body is read: what each name it writes means, and each call it makes of what it does not name. */
  found(): Pick<Inferred, 'meanings' | 'unnamed'> {
    const withCall = (key: string, meaning: Meaning): Meaning => {
      const called = this.calls.get(key);
      return called ? { ...meaning, called } : meaning;
    };
    return {
      meanings: new Map([...this.namesRead].map(([key, meaning]) => [key, withCall(key, meaning)])),
      unnamed: new Map([...this.callsUnnamed].map(([place, calls]) => [place, calls.map(({ key, methods, unpreferred }) =>
        withCall(key, { declarations: methods, ...(unpreferred ? { isUndecided: true } : {}), ...(unpreferred?.another ? { mayBeAnother: true } : {}) }))])),
    };
  }

  /** When the body is read: what each member read of a value means whose type was told after it. */
  readLate(): void {
    for (const { on, name, at } of this.readEarly.splice(0)) if (resolved(on).is !== 'variable') this.member(on, name, at);
  }

  /** When the body is read: what is still required is looked for with what is bound by then. */
  settleAll(): void {
    const isLeft = (requirement: Requirement): boolean => this.inline && this.leftToUses(requirement, true) !== null;
    const isTold = (requirement: Requirement): boolean => requirement.of.some((source) => resolved(source).is !== 'variable');
    const settleAmong = (isReady: (requirement: Requirement) => boolean): void => {
      // An operator may be read before an operand, and a name is before its uses: each way through finds what the other tells.
      for (let [found, back] = [true, false]; found; back = !back) {
        found = false;
        const inOrder = back ? [...this.required].reverse() : this.required;
        for (let i = 0; i < inOrder.length; i++) {
          const requirement = inOrder[i]!;
          if (requirement.settled || !isReady(requirement) || isLeft(requirement)) continue;
          this.settle(requirement, true);
          found = true;
        }
      }
    };
    // One of which no type is told waits for what the others tell.
    settleAmong(isTold);
    if (this.required.some((requirement) => !requirement.settled && !isTold(requirement))) settleAmong(() => true);
    const left = this.required.filter((requirement) => !requirement.settled);
    // What is left to the uses is no longer this body's to look for.
    for (const requirement of left) {
      for (const source of requirement.of) {
        const known = resolved(source);
        if (known.is === 'variable' && known.of.requires) known.of.requires = known.of.requires.filter((held) => held !== requirement);
      }
    }
    for (const requirement of left) {
      const { calls } = this.leftToUses(requirement, true) ?? { calls: [] };
      if (requirement.at && calls.length > 0) this.callsAt(requirement.at).push(...calls);
    }
    for (const requirement of left) {
      // Functions made of such local ones, one calling another, would have each use choose along every way through them.
      if (requirement.unpreferred) typesOf(requirement).forEach((type) => this.leaveUntold(type));
      else this.pending.push(this.forUses(requirement));
    }
  }

  /** An argument of `type`, as it stands: what is open in it is so until the call binds it. */
  private asGiven(type: Type | null): Given | null {
    if (!type) return null;
    const open = new Set<Variable>();
    addOpen(type, open);
    return { type, leftOpen: [...open].some((variable) => !variable.partial) };
  }

  /**
   * Before it chooses among several methods, F# looks for the members required of the types still open in the
   * arguments with what is bound by then, as it does when the body is read: `x * 1.0` is a `float` there, and `x`
   * with it. One no type of which is bound stays to be looked for; where nothing is known of one of them, nor is it
   * of what the member gives.
   */
  private settleIn(types: ReadonlyArray<Type | null>): void {
    const open = new Set<Variable>();
    for (const type of types) if (type) addOpen(type, open);
    if (open.size === 0) return;
    if (!this.undo) while (this.settledBefore < this.required.length && this.required[this.settledBefore]!.settled) this.settledBefore++;
    const names = (type: Type): boolean => {
      const within = new Set<Variable>();
      addOpen(type, within);
      for (const variable of within) if (open.has(variable)) return true;
      return false;
    };
    for (let i = this.settledBefore; i < this.required.length; i++) {
      const requirement = this.required[i]!;
      if (requirement.settled || (this.inline && this.leftToUses(requirement, false) !== null)) continue;
      if (!typesOf(requirement).some(names)) continue;
      const sources = requirement.of.map(resolved);
      if (sources.some((source) => source.is !== 'variable')) this.settle(requirement, true);
      else if (sources.some((source) => source.is === 'variable' && source.of.partial)) this.leaveUntold(requirement.gives);
    }
  }

  /** What `requirement`, of code written `inline`, leaves to each use of that code; null where it is for the code itself to meet. */
  private leftToUses(requirement: Requirement, atEnd: boolean): LeftToUses | null {
    const answers = this.scope.rules.flatMap((rule) => (rule.leftToUses ? [rule.leftToUses(requirement, atEnd, this)] : []));
    const left = answers.filter((answer) => answer !== null);
    if (answers.length > 0) return left.length > 0 ? { calls: left.flatMap(({ calls }) => calls) } : null;
    const sources = requirement.of.map(resolved);
    const isRead = sources.every((source) => source.is !== 'variable' || !source.of.partial);
    return isRead && sources.some((source) => source.is === 'variable' || source.is === 'parameter') ? { calls: [] } : null;
  }

  /** `requirement` as each use of the code is to meet it. */
  private forUses(requirement: Requirement): Requirement {
    return this.scope.rules.some((rule) => rule.leftToUses) ? requirement : { ...requirement, untold: true };
  }

  lookedFor(requirement: Requirement): MemberFound | null {
    const { at } = requirement;
    let found: MemberFound | null = null;
    const fits = this.wouldFit(() => {
      const calls = (): readonly UnnamedCall[] => (at && this.callsUnnamed.get(placeKey(at))) ?? [];
      const before = calls().length;
      const asked: Requirement = { ...requirement, settled: true };
      const sources = asked.of.map(resolved);
      const [solving, settledBefore] = [this.solving, this.settledBefore];
      // No other requirement is of these types.
      [this.solving, this.settledBefore] = [asked, this.required.length];
      const isSole = this.solve(asked, sources, sources.filter((source) => source.is === 'variable'));
      [this.solving, this.settledBefore] = [solving, settledBefore];
      found = { isSole, call: calls()[before] ?? null };
    });
    return fits ? found : null;
  }

  /** A library value or property as a value: a function of each argument it is curried over. `at` where the code names it. */
  private valueOf(member: LibraryMember, ofEntity: readonly Type[], given?: readonly Type[], at?: At): Type {
    const ofMember = this.memberArguments(member, given);
    this.constrain(member, ofEntity, ofMember, at);
    const read = (t: LibraryType): Type => statedType(t, ofEntity, ofMember);
    const result = read(member.result);
    if (member.kind === 'property' && member.groups.every((g) => g.length === 0)) return result;
    return member.groups.reduceRight<Type>((to, group) => ({ is: 'function', from: this.group(group.map((p) => read(p.type))), to }), result);
  }

  private entityArguments(entity: LibraryEntity, given?: readonly Type[]): Type[] {
    return Array.from({ length: entity.typeParameters }, (_, i) => given?.[i] ?? this.open());
  }

  /** What a path that no local starts names, and the members read from it. */
  private named(path: readonly string[], ats: readonly At[], typeArguments: ReadonlyArray<readonly Type[]>): Callee {
    const given = (i: number): readonly Type[] | undefined => (typeArguments[i]?.length ? typeArguments[i] : undefined);
    const read = (found: LibraryNamed, of = given(found.taken - 2)): Callee => this.libraryNamed(found, given(found.taken - 1), of, ats[found.taken - 1]);
    const [head] = path;
    const mine = head !== undefined ? this.own.get(head) : undefined;
    let callee: Callee | null = null;
    let taken = 0;
    if (mine) {
      [callee, taken] = [{ is: 'value', type: mine }, 1];
      this.pathMeans(path, ats, this.scope.named([head!], ats[0], []), 1);
    }
    const project = callee ? null : this.scope.named(path, ats[0], typeArguments);
    this.pathMeans(path, ats, project, project?.taken ?? 0);
    if (project?.builds) {
      const type = this.instance(project.declared[0]?.type ?? this.untold(), true);
      const named = resolved(type);
      const next = path[project.taken];
      // Through another name of a library type, what follows is what that type holds.
      const held = named.is === 'library' && next !== undefined ? staticOf(named.entity, next, project.taken + 1) : null;
      if (held && named.is === 'library') {
        [callee, taken] = [read(held, named.arguments), held.taken];
        this.means(next!, ats[held.taken - 1], []);
      } else [callee, taken] = [this.built(type), project.taken];
    } else if (project) {
      // What the project adds to a type of the library is chosen among that type's own methods of the name, those not known of among them.
      const own = project.adds ? this.scope.inLibrary(path.slice(0, project.taken)) : null;
      const beside = own?.is === 'values' && own.taken === project.taken && own.members.every((m) => m.kind === 'method') ? libraryMethods(own.members, this.entityArguments(own.in), undefined) : [];
      const [name, at] = [path[project.taken - 1]!, ats[project.taken - 1]];
      callee = project.adds ? { is: 'methods', methods: [...project.declared.map(asMethod), ...beside], ...(at ? { key: nameKey(at, name) } : {}) } : this.declaredAs(project.declared, project.generic, at && nameKey(at, name));
      taken = project.taken;
    }
    if (!callee) {
      const found = this.scope.inLibrary(path);
      if (found) [callee, taken] = [read(found), found.taken];
      this.pathMeans(path, ats, null, found ? taken : path.length);
    }
    if (!callee && head !== undefined && path.length === 1 && isOperator(head)) return this.ofOperands(head, ats[0]);
    if (!callee) return { is: 'value', type: this.untold() };
    for (let i = taken; i < path.length; i++) callee = this.member(this.valueType(callee), path[i]!, ats[i] ?? ats[ats.length - 1]!, given(i));
    return callee;
  }

  /** `at` where the code names it. */
  private libraryNamed(found: LibraryNamed, typeArguments: readonly Type[] | undefined, of?: readonly Type[], at?: At): Callee {
    switch (found.is) {
      case 'values': {
        const ofEntity = this.entityArguments(found.in, of);
        const [only, ...more] = found.members;
        if (only && more.length === 0 && only.kind !== 'method' && only.kind !== 'constructor') return { is: 'value', type: this.valueOf(only, ofEntity, typeArguments, at) };
        return { is: 'methods', methods: libraryMethods(found.members, ofEntity, typeArguments) };
      }
      case 'field': return { is: 'value', type: statedType(found.type, this.entityArguments(found.in, of), NO_TYPES) };
      case 'case': {
        const union = libraryType(found.union, this.entityArguments(found.union, of));
        const fields = (found.union.cases.get(found.name) ?? []).map((t) => statedType(t, union.is === 'library' ? union.arguments : NO_TYPES, NO_TYPES));
        return { is: 'value', type: caseOf(fields, union) };
      }
      case 'types': {
        // A type applied builds a value of it: its constructors are what is called.
        const written = typeArguments ? found.entities.find((e) => e.typeParameters === typeArguments.length) : libraryTypeBuilt(found.entities);
        const entity = written ?? found.entities[0]!;
        return this.built(libraryType(entity, this.entityArguments(entity, typeArguments)));
      }
    }
  }

  /** What a function that takes `from` takes as a method: `count` arguments, where its declaration tells how many; null where neither does. */
  private takenAs(from: Type, count?: number): readonly Type[] | null {
    const known = resolved(from);
    if (count === 1) return [known];
    if (known.is === 'tuple') return count === undefined || known.items.length === count ? known.items : null;
    if (count !== undefined) return count === 0 ? [] : null;
    if (known.is === 'variable') return known.of.atLeast.length === 1 ? [known] : null;
    return this.sameNamed(known, this.unit) ? [] : [known];
  }

  /** How `method` reads at one use of it; null where it is no function. */
  private signature(method: Method): Signature | null {
    if ('declared' in method) {
      const type = resolved(this.instance(method.declared, true, method.requires));
      if (type.is !== 'function') return null;
      const types = this.takenAs(type.from, method.parameters?.length);
      const own = method.parameters ?? types?.map(inPlace);
      if (!own) return { parameters: null, types: null, gives: type.to };
      if (method.extended && types) this.coerce(method.extended.on, types[0]!);
      // One given back to the call is not read.
      const read = types?.map((t, i) => (own[i]!.out ? this.untold() : t)) ?? null;
      const from = method.extended ? 1 : 0;
      return { parameters: own.slice(from), types: read && read.slice(from), gives: type.to };
    }
    const { member } = method;
    const ofMember = this.memberArguments(member, method.given);
    this.constrain(member, method.of, ofMember);
    const all = (member.groups[0] ?? []).map((p) => ({ parameter: { ...inPlace(), optional: p.optional, takesRest: p.takesRest, byReference: p.type.is === 'reference', out: p.out }, type: statedType(p.type, method.of, ofMember) }));
    // The value an extension method is called on is its first parameter.
    if (method.on && all[0]) this.coerce(method.on, all[0].type);
    const own = method.on ? all.slice(1) : all;
    return { parameters: own.map((p) => p.parameter), types: own.map((p) => p.type), gives: statedType(member.result, method.of, ofMember) };
  }

  /** What a name the project declares is, the extension methods `added` of the name among it: the one declaration's value, or the methods of the name. */
  private declaredAs(declared: readonly Declared[], generic: boolean, key: string | undefined, added: readonly Method[] = []): Callee {
    const [only, ...more] = declared;
    if (!only && added.length === 0) return { is: 'value', type: this.untold() };
    if (only && more.length + added.length === 0 && !(generic && only.parameters && takesByMoreThanPosition(only.parameters))) {
      return { is: 'value', type: this.flexible(this.instance(only.type, generic, only.requires)), declaration: only.declaration, ...(generic && only.parameters ? { method: asMethod(only) } : {}) };
    }
    return { is: 'methods', methods: [...declared.map(asMethod), ...added], ...(key ? { key } : {}) };
  }

  /** The type of the field the label `path`, written at `ats`, names of one of `records`; null where no one is known, or it has no one such field. */
  private labelled(records: readonly Type[], path: readonly string[], ats: readonly At[]): Type | null {
    let holders = records.map(resolved);
    const own = holders.flatMap((holder) => (holder.is === 'project' ? [this.scope.fieldAt(path, holder)] : []));
    const first = own[0]?.index ?? path.length;
    if (first > 0 && own.length > 0) this.means(path[first - 1]!, ats[first - 1], own.flatMap(({ ofType }) => ofType), own.length > 1);
    for (let i = first; i < path.length; i++) {
      const fields = holders.map((holder) => (holder.is === 'project' ? this.scope.members(holder, path[i]!, ats[i]) : []));
      this.means(path[i]!, ats[i], fields.flat().map((field) => field.declaration), holders.length > 1);
      const [only, ...more] = holders.length === 1 ? fields[0]! : [];
      if (!only || more.length > 0) return null;
      holders = [resolved(this.instance(only.type, true))];
    }
    return holders.length === 1 ? holders[0]! : null;
  }

  /** What a type applied gives: a value of it, built by one of its constructors where the library tells them. */
  private built(type: Type): Callee {
    const known = resolved(type);
    const anyhow: Callee = { is: 'value', type: { is: 'function', from: this.untold(), to: type } };
    if (known.is === 'project') {
      const constructors = this.scope.constructors(known);
      // Where the project does not tell them, there is one that takes nothing that is told: a call may still set by name what the type has.
      const untold = known.declarations.map(({ id }): Declared => ({ declaration: id, type: functionOf(this.untold(), type), requires: [] }));
      return { is: 'methods', methods: (constructors.length > 0 ? constructors : untold.slice(0, 1)).map(asMethod), gives: type };
    }
    if (known.is !== 'library') return anyhow;
    // A delegate is built of the function it calls.
    if (known.entity.kind === 'delegate') return { is: 'value', type: { is: 'function', from: this.asFunction(known) ?? this.untold(), to: known } };
    const constructors = known.entity.allMembers().filter((m) => m.kind === 'constructor');
    return constructors.length === 0 ? anyhow : { is: 'methods', methods: constructors.map((member) => ({ member, of: known.arguments })), gives: type };
  }

  /**
   * What `callee` is as a value. Methods that are not called are a function
   * of what the place takes them as: its argument chooses among them, and
   * the parameters a call may leave out are left out (F# language
   * specification, "Method Application Resolution": a method group used as
   * a first-class function value). Where the place does not tell what it
   * gives them, several are chosen among as taking one argument of a type
   * yet to be settled, and one alone is a function of its own parameters.
   */
  private valueType(callee: Callee, expected?: Type): Type {
    if (callee.is === 'value') return this.appliedTo(callee, [], undefined);
    const { gives } = callee;
    const anyhow = (): Type => (gives ? { is: 'function', from: this.untold(), to: gives } : this.untold());
    const told = expected ? (this.asFunction(expected) ?? resolved(expected)) : this.open();
    // A place that asks nothing of them takes them as a function all the same.
    const wanted: Type = told.is === 'variable' && !told.of.partial ? { is: 'function', from: this.open(), to: this.open() } : told;
    if (wanted.is !== 'function') return anyhow();
    if (told !== wanted) this.unify(told, wanted);
    const from = resolved(wanted.from);
    if (from.is === 'variable' && !from.of.partial && callee.methods.length < 2) {
      const [only] = callee.methods;
      if (!only || 'declared' in only) return anyhow();
      const required = (only.member.groups[0] ?? []).slice(only.on ? 1 : 0).filter((p) => !p.optional && !p.out && !p.takesRest);
      if (required.length !== 1) return anyhow();
    }
    const items = from.is === 'tuple' ? from.items : this.sameNamed(from, this.unit) ? [] : [from];
    return { is: 'function', from, to: this.called(callee.methods, items.map((type) => ({ type })), wanted.to, callee.key, gives) };
  }

  /**
   * A value of type `on` as a member is looked up on it. One whose type is
   * not determined yet is the latest record in scope with a field of that
   * name (F# language specification, "Name Resolution for Members": a lookup
   * on a variable type is resolved through the field labels in scope).
   */
  private receiver(on: Type, name: string): Type {
    const known = asReceiver(on);
    if (known.is !== 'variable' || known.of.partial) return known;
    const [declared, ...others] = this.scope.records([[name]], false);
    if (!declared || others.length > 0) return known;
    const record = this.instance(declared, true);
    this.unify(known, record);
    return resolved(record);
  }

  /** Member `name` read on a value of type `on`, where its name is written at `at`: nowhere, for one F# reads without the code naming it. */
  private member(on: Type, name: string, at: At | undefined, typeArguments?: readonly Type[]): Callee {
    const callee = this.memberOf(on, name, at, typeArguments);
    this.means(name, at, declarationsOf(callee));
    return callee;
  }

  private memberOf(on: Type, name: string, at: At | undefined, typeArguments?: readonly Type[]): Callee {
    const key = at && nameKey(at, name);
    const receiver = this.receiver(on, name);
    const unknown: Callee = { is: 'value', type: this.untold() };
    const field = anonymousFields(receiver)?.get(name);
    if (field) return { is: 'value', type: field };
    if (receiver.is === 'project') {
      const declared = this.scope.members(receiver, name, at, typeArguments);
      // An extension method of the name, and one every value has, is called as the type's own methods are: F# chooses among them all.
      const beside = declared.every((d) => d.isMethod) ? [...this.extensionMethodsOn(receiver, name), ...libraryMethods(this.scope.ofEveryValue(declared, name), NO_TYPES, typeArguments)] : [];
      if (declared.length > 0) return this.declaredAs(declared, true, key, beside);
    }
    // What an interface declares is read on a value taken as that interface, not on one of a type that implements it.
    const asInterface = receiver.is === 'library' ? receiver.entity.kind === 'interface' : receiver.is === 'project' ? receiver.declarations.some((d) => d.kind === 'interface') : true;
    const holders = this.withBases(receiver).types;
    for (const holder of holders) {
      if (holder.is !== 'library' || (holder.entity.kind === 'interface' && !asInterface)) continue;
      const field = holder.entity.fields.get(name);
      if (field && !field.isStatic) return { is: 'value', type: statedType(field.type, holder.arguments, NO_TYPES) };
      const members = holder.entity.members(name).filter((m) => !m.isStatic && !m.isExtension);
      const [only, ...more] = members;
      if (!only) continue;
      if (more.length === 0 && only.kind === 'property') return { is: 'value', type: this.valueOf(only, holder.arguments) };
      // What the project adds to the type is chosen among them.
      const added = members.every((m) => m.kind === 'method') ? [...this.addedToLibrary(holders, name, at, typeArguments).map(asMethod), ...this.extensionMethodsOn(receiver, name)] : [];
      return { is: 'methods', methods: [...libraryMethods(members, holder.arguments, typeArguments), ...added], ...(key && added.length > 0 ? { key } : {}) };
    }
    if (receiver.is === 'variable' && at) this.add(this.readEarly, { on: receiver, name, at });
    if (receiver.is === 'variable' || receiver.is === 'other' || receiver.is === 'made' || receiver.is === 'parameter') return unknown;
    const addedMethods = this.extensionMethodsOn(receiver, name);
    const declared = this.addedToLibrary(holders, name, at, typeArguments);
    if (declared.length + addedMethods.length > 0) return this.declaredAs(declared, true, key, addedMethods);
    if (this.scope.extends(name)) return unknown;
    // Members other types add to this one: an extension in an opened namespace or module.
    const methods = this.libraryExtensionsOn(receiver, holders, name);
    return methods.length > 0 ? { is: 'methods', methods } : { ...unknown, notFound: true };
  }

  /** The extensions named `name` that the library declares in what is opened, for `receiver`, which is each of `holders`. */
  private libraryExtensionsOn(receiver: Type, holders: readonly Type[], name: string): LibraryMethod[] {
    return this.library.extensions(name).flatMap(({ member, in: extendsFrom }): LibraryMethod[] => {
      if (openedOn(this.library, this.scope.opened, extendsFrom) === null) return [];
      if (!member.extended) return [{ member, of: NO_TYPES, on: receiver, extendsFrom }];
      const holder = holders.find((h) => h.is === 'library' && h.entity === member.extended);
      return holder?.is === 'library' ? [{ member, of: holder.arguments, extendsFrom }] : [];
    });
  }

  /** The members named `name` the project adds to a type of the library, one of `holders`. */
  private addedToLibrary(holders: readonly Type[], name: string, at?: At, typeArguments?: readonly Type[]): readonly Declared[] {
    if (!this.scope.extends(name)) return [];
    const object = this.known('System.Object');
    const extended = [...holders, ...(holders.some((h) => h.is === 'library' && h.entity.fullName === 'System.Object') ? [] : [object])].filter((h) => h.is === 'library');
    return this.scope.members({ extended }, name, at, typeArguments);
  }

  /** The extension methods named `name` a value of type `receiver` can be given to: one whose first parameter is not told is not ruled out. */
  private extensionMethodsOn(receiver: Type, name: string): DeclaredMethod[] {
    return this.scope.extensionMethods(name).map((method): DeclaredMethod => ({ ...method, extended: { on: receiver } }))
      .filter((method) => this.wouldFit(() => { this.signature(method); }));
  }

  /** What `callee` gives called with no argument; null where it is not called so. */
  private invoked(callee: Callee): Type | null {
    if (callee.is === 'methods') return this.called(callee.methods, [], undefined, undefined, callee.gives);
    const fn = resolved(callee.type);
    return fn.is === 'function' && this.fits(() => this.unify(this.unit, fn.from)) ? fn.to : null;
  }

  /**
   * What `for … in` reads of a value of type `source`, one at a time, where the type says how it is gone
   * through: the `Current` of what its `GetEnumerator()` gives and, where that is any object, what its
   * `Item` gives (F# language specification, "Sequence Iteration Expressions"). Null where the type has no
   * such method, or what it gives is not read: the value is then a sequence of what it reads.
   */
  private enumerated(source: Type): Type | null {
    const known = resolved(source);
    if (known.is !== 'project' && known.is !== 'library') return null;
    const enumerator = this.invoked(this.member(known, 'GetEnumerator', undefined));
    const through = enumerator ? resolved(enumerator) : null;
    if (through?.is !== 'project' && through?.is !== 'library') return null;
    const current = resolved(this.valueType(this.member(through, 'Current', undefined)));
    if (current.is === 'variable') return null;
    const isObject = (type: Type): boolean => type.is === 'library' && type.entity.fullName === 'System.Object';
    if (!isObject(current)) return current;
    // What `Item` gives is what is gone through, where every `Item` gives the same and one of them takes a number, or any object, alone.
    const indexer = this.member(known, 'Item', undefined);
    const indexed = indexer.is === 'value' ? resolved(indexer.type) : null;
    const items = indexer.is === 'methods' ? indexer.methods.flatMap((method) => this.signature(method) ?? [])
      : indexed?.is === 'function' ? [{ types: this.takenAs(indexed.from), gives: indexed.to }] : [];
    const [first, ...others] = items.map((item) => resolved(item.gives));
    if (!first || [first, ...others].some((gives) => gives.is === 'variable')) return current;
    const byNumber = items.some(({ types }) => {
      const [only, ...more] = (types ?? []).map(resolved);
      return only !== undefined && more.length === 0 && (isObject(only) || (only.is === 'library' && only.entity.fullName === 'System.Int32'));
    });
    return byNumber && others.every((other) => this.fits(() => this.unify(first, other))) ? first : current;
  }

  // ---- application ----

  /** An argument's type, read against `expected`, the type taken where it is given: a lambda's parameters are what is taken there. Null where nothing is known of what takes it. */
  private given(arg: Argument, expected: Type | null): Type {
    const type = 'type' in arg ? arg.type : this.typeOf(arg.expr, expected ?? this.untold());
    if (expected) this.coerce(type, expected);
    else this.leaveUntold(type);
    return type;
  }

  private isLambda(arg: Argument): boolean {
    return 'expr' in arg && (arg.expr.e === 'fun' || arg.expr.e === 'function');
  }

  /** A function of type `fn` applied to one argument. */
  private applied(fn: Type, arg: Argument): Type {
    const known = resolved(fn);
    if (known.is === 'function') {
      const type = 'type' in arg ? arg.type : this.typeOf(arg.expr, known.from);
      this.coerce(type, known.from);
      return known.to;
    }
    const type = 'type' in arg ? arg.type : this.typeOf(arg.expr, known.is === 'variable' && !known.of.partial ? undefined : this.untold());
    if (known.is !== 'variable') {
      this.leaveUntold(type);
      return this.untold();
    }
    const result = this.open(known.of.partial);
    this.unify(known, { is: 'function', from: type, to: result });
    return result;
  }

  /** Whether a parameter of type `type` can be given a lambda: a function, a delegate, an expression of one, any object, or a type that is not told. */
  private takesLambda(type: Type): boolean {
    const known = resolved(this.exact(type));
    switch (known.is) {
      case 'function': case 'variable': case 'parameter': case 'other': case 'made': return true;
      case 'tuple': case 'array': return false;
      case 'project': return known.declarations.some((d) => kindOfType(d) === 'delegate' || d.language !== 'fsharp');
      case 'library': return known.entity.kind === 'delegate' || known.entity.fullName === 'System.Object' || known.entity.fullName === 'System.Linq.Expressions.Expression`1';
    }
  }

  /** `type` with every type in it that is known written out: it stays what it is when what bound them is taken back. */
  private whole(type: Type): Type {
    return rewritten(type, (leaf) => leaf);
  }

  /** Whether `a` and `b` are one type as they stand: nothing is bound to make them so. */
  private same(a: Type, b: Type): boolean {
    const [x, y] = [resolved(a), resolved(b)];
    const [xs, ys] = [partsOf(x), partsOf(y)];
    return areAlike(x, y) && xs.length === ys.length && xs.every((part, i) => this.same(part, ys[i]!));
  }

  /**
   * What a lambda given to one of several methods is read as, `taken` being what each of them takes there: each
   * of its parameters is what every method that takes a function of as many takes for it, where they all take
   * the same; what follows the first they differ on, and what the lambda gives, is not told (F# language
   * specification, "Method Application Resolution": the candidates' argument types are propagated into a lambda).
   */
  private lambdaAmong(lambda: BodyExpr, taken: readonly Type[]): Type {
    const count = lambda.e === 'fun' ? lambda.parameters.length : 1;
    // One of them takes what is not read: whether it takes the same is not known.
    if (taken.some((type) => { const known = resolved(type); return known.is === 'variable' && known.of.partial; })) return this.untold();
    const chains = taken.flatMap((type): Type[][] => {
      const chain: Type[] = [];
      let fn = this.asFunction(type) ?? resolved(type);
      for (let k = 0; k < count; k++) {
        if (fn.is !== 'function') return [];
        chain.push(fn.from);
        fn = resolved(fn.to);
      }
      return [chain];
    });
    const [first, ...others] = chains;
    if (!first) return this.untold();
    const agreed: Type[] = [];
    for (let k = 0; k < count && others.every((other) => this.same(first[k]!, other[k]!)); k++) agreed.push(first[k]!);
    return curried(Array.from({ length: count }, (_, k) => agreed[k] ?? this.open()), this.open());
  }

  /** The arguments a method is called with: `M()` none, `M(a, b)` two, `M x` one. */
  private arguments({ arg, single }: Passed): Argument[] {
    if (single) return [{ expr: arg }];
    if (arg.e === 'const' && arg.type === 'unit') return [];
    return (arg.e === 'tuple' && !arg.struct ? arg.items : [arg]).map((expr) => ({ expr }));
  }

  /** What calling one of `methods` with `args` gives; `expected` is what the call's value is given as, and `key` what the call's meaning is kept under. */
  private called(methods: readonly Method[], args: readonly Argument[], expected: Type | undefined, key: string | undefined, gives?: Type): Type {
    const passed = methodGiven(args);
    const count = passed.filter((arg) => arg.name === null).length;
    /** What one method takes of this call: each argument's parameter, null for a name that is no parameter of its. */
    interface Call { takes: ReadonlyArray<Type | null>; byReference?: readonly boolean[]; result: Type }
    /** Give the call argument `i`, of type `type`. */
    const give = ({ takes, byReference }: Call, i: number, type: Type): void => {
      const taken = takes[i];
      if (taken) this.coerce(byReference?.[i] ? heldByCell(type) ?? type : type, taken);
    };
    const shape = (method: Method): Call | null => {
      const signature = this.signature(method);
      if (!signature) return null;
      const { parameters: own, types: items, gives: result } = signature;
      // What it takes is not told: any arguments may be its.
      if (!own) return { takes: passed.map((arg) => (arg.name === null ? this.untold() : null)), result };
      const last = own[own.length - 1];
      const mayBeLeftOut = (p: DeclaredParameter): boolean => p.optional || p.out || p.takesRest;
      if (passed.length === 0 && last && own.length === 1 && !mayBeLeftOut(last)) {
        // `M()` gives the one parameter a unit.
        if (items) this.unify(items[0]!, this.unit);
        return { takes: [], result };
      }
      if (count > own.length && !last?.takesRest) {
        // One parameter takes several arguments as a tuple.
        if (own.length !== 1 || count < passed.length) return null;
        const parts = passed.map(() => this.open());
        if (items) this.unify({ is: 'tuple', items: parts }, items[0]!);
        return { takes: parts, result };
      }
      /** The place of the parameter each argument fills. */
      const filled = passed.map(({ name }, i) => (name === null ? Math.min(i, own.length - 1) : own.findIndex((p, at) => at >= count && p.name === name)));
      // Only a parameter a call may leave out is given `?size = given`.
      if (passed.some((arg, i) => arg.asOption && own[filled[i]!]?.optional === false)) return null;
      const leftOut = own.filter((_, at) => !filled.includes(at));
      // Where a parameter's name is not told, a name no other has may be its.
      const lacking = leftOut.filter((p) => !mayBeLeftOut(p));
      if (lacking.some((p) => p.name !== null) || lacking.length > filled.filter((at) => at < 0).length) return null;
      const returned = own.flatMap((p, at) => (p.out && !filled.includes(at) ? [items?.[at] ?? this.untold()] : []));
      const takes = passed.map(({ name, asOption, value }, i): Type | null => {
        const at = filled[i]!;
        if (at < 0) return null;
        if (!items) return this.untold();
        // A lambda whose code is taken is read as the function that code is of.
        const code = own[at]!.quoted && this.isLambda(value) ? resolved(items[at]!) : null;
        if (code?.is === 'library' && code.arguments[0]) return this.taken(code.arguments[0]);
        // `?size = given`: what may be no value, for a parameter written `?size`.
        if (asOption) return own[at]!.asOption ? this.known('Microsoft.FSharp.Core.FSharpOption`1', [items[at]!]) : this.untold();
        if (name !== null || at < own.length - 1 || !last?.takesRest) return this.taken(items[at]!);
        // The one argument there is the array or its one item; more are its items.
        const array = count > own.length ? resolved(items[at]!) : null;
        return array?.is === 'array' ? this.taken(array.of) : this.untold();
      });
      return { takes, byReference: filled.map((at) => own[at]?.byReference === true), result: returned.length === 0 ? result : { is: 'tuple', items: [result, ...returned] } };
    };
    /** What the names of arguments mean where the call `of` is made: a parameter is no declaration; any other name is of a property the call sets on what it gives. */
    const namesMean = ({ takes, result }: Call): void => passed.forEach(({ name, at }, i) => {
      if (name !== null) this.means(name, at, takes[i] ? [] : declarationsOf(this.member(result, name, undefined)));
    });
    /** The call of one of `among`, that can each take it, with arguments of these types. */
    const callOf = (among: readonly Method[], types: ReadonlyArray<Type | null>, fits?: ReadonlyMap<Method, Fit>): MethodCall => ({
      methods: among.map((method): CalledMethod => {
        const tried = { narrows: fits?.get(method)?.narrows === true, settled: fits?.get(method)?.assumes ? 'unknown' : 'yes' } as const;
        return 'declared' in method
          ? { declaration: method.declaration, extended: method.extended !== undefined, on: method.on ?? null, ...tried }
          : { member: method.member, of: method.of.map((t) => this.whole(t)), onValue: method.on !== undefined, extendsFrom: method.extendsFrom ?? null, ...tried };
      }),
      arguments: passed.map(({ name, asOption, value }, i) => {
        const type = types[i];
        return {
          ...(name === null ? {} : { name }), ...(asOption ? { asOption: true as const } : {}), given: this.asGiven(type ? this.whole(type) : null),
          byAddress: 'expr' in value && value.expr.e === 'prefix' && (value.expr.op === '&' || value.expr.op === '&&'),
        };
      }),
      unpreferred: this.solving?.unpreferred === true,
    });
    // One method alone takes as many arguments: what it takes is what each argument is read as (F# language
    // specification, "Method Application Resolution": a unique candidate's parameters are the arguments' initial types).
    const [sole, ...othersTaking] = methods.filter((method) => this.wouldFit(() => { if (!shape(method)) this.failed = true; }));
    if (sole && othersTaking.length === 0) {
      this.taking = 1;
      const call = shape(sole)!;
      if (expected) this.fits(() => this.unify(call.result, expected));
      const types = passed.map(({ value }, i): Type | null => {
        const type = this.given(value, call.takes[i] ?? null);
        return this.isLambda(value) ? null : type;
      });
      namesMean(call);
      if (key) {
        const only = callOf([sole], types);
        this.calls.set(key, { call: only, choice: this.scope.choose(only) });
      }
      return call.result;
    }
    // What is written before a lambda is read first: its type tells what the lambda takes.
    const types = passed.map(({ value }) => ('type' in value ? value.type : this.isLambda(value) ? null : this.typeOf(value.expr, undefined)));
    this.settleIn(types);
    const tried = (method: Method): Fit => this.trial(() => {
      const call = shape(method);
      if (!call) this.failed = true;
      call?.takes.forEach((parameter, i) => {
        const type = types[i];
        if (type) give(call, i, type);
        else if (parameter && !this.takesLambda(parameter)) this.failed = true;
      });
    }, false);
    let fits = new Map(methods.map((method) => [method, tried(method)]));
    let fitting = methods.filter((method) => fits.get(method)!.fits);
    /** The type of argument `i`, a lambda, read by what each method left takes there, with what is written before it. */
    const lambdaRead = (i: number): Type => {
      const { value } = passed[i]!;
      if ('type' in value) return value.type;
      const taken = fitting.flatMap((method): Type[] => {
        let parameter: Type | null = null;
        this.wouldFit(() => {
          const call = shape(method)!;
          types.forEach((one, j) => { if (one) give(call, j, one); });
          parameter = call.takes[i] ? this.whole(this.exact(call.takes[i]!)) : null;
        });
        return parameter ? [parameter] : [];
      });
      return this.typeOf(value.expr, this.lambdaAmong(value.expr, taken));
    };
    let call = callOf(fitting, types, fits);
    let choice = this.scope.choose(call);
    if (choice.is !== 'one' && fitting.length > 1 && types.includes(null)) {
      // What a lambda gives tells them apart where what is written before it does not.
      types.forEach((type, i) => { types[i] = type ?? lambdaRead(i); });
      // What the lambdas give is part of what each method is to take.
      const again = new Map(fitting.map((method) => [method, tried(method)]));
      const still = fitting.filter((method) => again.get(method)!.fits);
      if (still.length > 0) [fits, fitting] = [again, still];
      call = callOf(fitting, types, fits);
      choice = this.scope.choose(call);
    }
    const chosen = choice.is === 'one' ? choice.declarations : choice.is === 'undecided' ? choice.methods.flat() : call.methods;
    const meant = fitting.filter((_, i) => chosen.includes(call.methods[i]!));
    this.taking = fitting.length;
    if (key) this.calls.set(key, { call, choice });
    const [only, ...more] = meant;
    if (only && more.length === 0) {
      const made = shape(only)!;
      const { takes, result } = made;
      if (expected) this.fits(() => this.unify(result, expected));
      namesMean(made);
      passed.forEach(({ value }, i) => { this.given(types[i] ? { type: types[i]! } : value, takes[i] ?? null); });
      return result;
    }
    // Which method is called is not known: nor what it makes of its arguments.
    for (const type of types) if (type) this.leaveUntold(type);
    types.forEach((type, i) => { if (!type) this.leaveUntold(lambdaRead(i)); });
    const calls = fitting.map((method) => shape(method)!);
    // A name that is a parameter of one of them may be that.
    passed.forEach(({ name, at }, i) => { if (name !== null && calls.some(({ takes }) => takes[i])) this.means(name, at, []); });
    const [first, ...others] = calls.map(({ result }) => result);
    // What they give is known where each gives the same as they stand: one is not made the other.
    if (first && others.every((other) => this.same(first, other))) return first;
    return gives ?? this.untold();
  }

  /** What operator `op` gives of `left` and `right`: it is a function of the two, read by its name. */
  private operation({ op, at, local, right }: ChainStep, left: Argument, expected: Type | undefined): Type {
    if (op === '::') {
      const item = this.open();
      const list = this.listOf(item);
      return this.appliedTo({ is: 'value', type: functionOf(item, functionOf(list, list)) }, [left, { expr: right }], expected);
    }
    return this.operator(`(${op})`, at, local, [left, { expr: right }], expected);
  }

  /** `fn` applied to `args`, one after another. */
  private apply(fn: BodyExpr, args: readonly Passed[], expected: Type | undefined): Type {
    let callee = this.callee(fn);
    let rest = args;
    if (callee.is === 'value' && callee.method && rest[0] && this.arguments(rest[0]).some((a) => 'expr' in a && a.expr.e === 'named')) {
      callee = { is: 'methods', methods: [callee.method] };
    }
    if (callee.is === 'methods') {
      const [first, ...more] = rest;
      callee = { is: 'value', type: this.called(callee.methods, first ? this.arguments(first) : [], more.length === 0 ? expected : undefined, callee.key, callee.gives) };
      rest = more;
    }
    const [only, ...more] = rest;
    const built = callee.is === 'value' && only && more.length === 0 ? this.builtByFields(fn, callee.type, only) : null;
    if (built) return built;
    return this.appliedTo(callee, rest.map(({ arg }) => ({ expr: arg })), expected);
  }

  /** What case `fn`, of type `type`, builds of fields given by their names: `Circle(radius = 2.0)`. Null where they are not. */
  private builtByFields(fn: BodyExpr, type: Type, passed: Passed): Type | null {
    const given = this.arguments(passed);
    if (fn.e !== 'name' || !given.some((arg) => 'expr' in arg && arg.expr.e === 'named')) return null;
    const known = resolved(type);
    if (known.is !== 'function') return null;
    const fields = given.map((arg, i) => ('expr' in arg && arg.expr.e === 'named' ? { name: arg.expr.name, at: arg.expr.at, value: { expr: arg.expr.value }, field: this.scope.caseField(fn.path, arg.expr.name) } : { name: '', value: arg, field: { index: i, declaration: null } }));
    if (fields.some(({ field }) => field === null)) return null;
    const from = resolved(known.from);
    const taken = from.is === 'tuple' ? from.items : [from];
    for (const { name, at, value, field } of fields) {
      this.means(name, at, field?.declaration ? [field.declaration] : []);
      this.given(value, taken[field!.index] ?? null);
    }
    return known.to;
  }

  /** The operator `name`, a local or read by its name, applied to `operands`. */
  private operator(name: string, at: At, local: number | undefined, operands: readonly Argument[], expected: Type | undefined): Type {
    const callee: Callee = local === undefined ? this.named([name], [at], []) : { is: 'value', type: this.local(local) };
    return this.appliedTo(callee.is === 'value' ? callee : { is: 'value', type: this.valueType(callee) }, operands, expected);
  }

  /** The value `fn` applied to `args`, one after another. */
  private appliedTo({ type: fn, requires }: Callee & { is: 'value' }, args: readonly Argument[], expected: Type | undefined): Type {
    let type = fn;
    if (expected && args.length > 0) {
      // What the whole application is given as tells what the function takes, before its arguments are read.
      let result: Type | null = type;
      for (let i = 0; i < args.length && result; i++) {
        const known: Type = resolved(result);
        result = known.is === 'function' ? known.to : null;
      }
      if (result) {
        const [to, wanted] = [result, expected];
        this.fits(() => this.coerce(to, wanted));
      }
    }
    const late = requires ? args.findIndex(isLate) : -1;
    args.forEach((arg, i) => {
      if (requires && i === late) this.require(requires);
      type = this.applied(type, arg);
    });
    if (requires && late < 0) this.require(requires);
    return type;
  }

  /** What is applied: methods stay methods until they are called. */
  private callee(expr: BodyExpr): Callee {
    if (expr.e === 'name') return this.named(expr.path, expr.ats, (expr.typeArguments ?? []).map((given) => given.map((t) => this.written(t))));
    if (expr.e === 'dot') return this.member(this.typeOf(expr.on, undefined), expr.name, expr.at, expr.typeArguments?.map((t) => this.written(t)));
    // What is written after `new` is a type, whatever else its name is.
    if (expr.e === 'new') {
      if (expr.of.e !== 'name') return this.callee(expr.of);
      const given = expr.of.typeArguments?.[expr.of.path.length - 1] ?? [];
      if (expr.attribute) return this.built(this.scope.attribute(expr.of.path, given.map((t) => this.written(t))));
      return this.built(this.written({ kind: 'name', name: withTypeArguments(expr.of.path.join('.'), given.length), arguments: given }));
    }
    return { is: 'value', type: this.typeOf(expr, undefined) };
  }

  /** The methods named `name` a value of type `on` is called with: its own, those of what it inherits, and every extension of either in scope. */
  private methodsNamed(on: Type, name: string): Method[] {
    const receiver = asReceiver(on);
    const holders = this.withBases(receiver).types;
    const declared = receiver.is === 'project' ? this.scope.members(receiver, name) : [];
    const holder = holders.find((h) => h.is === 'library' && h.entity.members(name).some((m) => !m.isStatic));
    const own = holder?.is === 'library' ? holder.entity.members(name).filter((m) => !m.isStatic).map((member): LibraryMethod => ({ member, of: holder.arguments })) : [];
    return [
      ...declared.map(asMethod), ...own, ...this.addedToLibrary(holders, name).map(asMethod),
      ...this.extensionMethodsOn(receiver, name), ...this.libraryExtensionsOn(receiver, holders, name),
    ];
  }

  // ---- computation expressions ----

  /** The call of the builder's method `name` that `of` makes at `at`; null where the builder has none of the name. */
  private invoke(of: Computation, name: string, args: readonly Type[], at: At): Type | null {
    const methods = this.methodsNamed(of.builder, name);
    return methods.length === 0 ? null : this.called(methods, args.map((type) => ({ type })), undefined, this.calledUnnamed(at, methods));
  }

  /** The call of a method F# requires of the builder: where none is known, the builder was not read. */
  private needed(of: Computation, name: string, args: readonly Type[], at: At): Type {
    const made = this.invoke(of, name, args, at);
    if (made) return made;
    for (const arg of args) this.leaveUntold(arg);
    return this.untold();
  }

  private has(of: Computation, name: string): boolean {
    return this.methodsNamed(of.builder, name).length > 0;
  }

  /** What `Delay` makes of a computation that gives `type`; as it is, where the builder has none. */
  private delayed(type: Type, of: Computation): Type {
    return this.invoke(of, 'Delay', [functionOf(this.unit, type)], of.at) ?? type;
  }

  /** What `builder` reads `value` as where it is run: its `Source` of it, where it has one. */
  private sourceOf(of: Computation, value: Type, at: At): Type {
    return this.invoke(of, 'Source', [value], at) ?? value;
  }

  /**
   * What the computation `with { body }` gives, read as F# translates it (F# language specification, "Computation
   * Expressions"): each `let!`, `yield` and the rest is a call of the builder's method of that meaning.
   */
  private computation(expr: BodyExpr & { e: 'build' }, builder: Type): Type {
    const read: Computation = { builder, at: expr.at, yieldsValues: false };
    const of = { ...read, yieldsValues: this.has(read, 'Yield') && this.has(read, 'Combine') && this.has(read, 'Delay') && isYieldFree(expr.body) };
    const delayed = this.delayed(this.computed(itemsOf(expr.body), 0, of, sameType, false), of);
    const isQuoted = this.has(of, 'Quote');
    // One of the library that is given its braces as a quotation has words of its own there (`select`), which the library does not tell.
    if (isQuoted && asReceiver(builder).is === 'library') {
      this.leaveUntold(delayed);
      return this.untold();
    }
    const given = isQuoted ? this.known(CODE, [delayed]) : delayed;
    return this.invoke(of, 'Run', [given], of.at) ?? given;
  }

  /**
   * What the computation `items` write from `from` on gives, handed to `around`, what is made of it by the code
   * it is in. `names` is whether a name is bound before them.
   */
  private computed(items: readonly BodyExpr[], from: number, of: Computation, around: Continued, names: boolean): Type {
    // What each statement makes of the ones after it: the first statement is the outermost.
    const made: Continued[] = [around];
    const whole = (last: Type): Type => made.reduceRight((rest, make) => make(rest), last);
    for (let i = from; i < items.length; i++) {
      const item = items[i]!;
      const isLast = i === items.length - 1;
      if (this.operationIn(item, of)) return this.operated(items, i, of, whole, names);
      switch (item.e) {
        case 'let': {
          names = true;
          const [used] = item.bindings;
          if (item.use && used) made.push(this.using(this.typeOf(used.value, undefined), used.pattern, item.use, of));
          else this.bindings(item.bindings, item.recursive);
          break;
        }
        case 'bind': {
          names = true;
          const run = this.run(item.bound, of, item.use === undefined && this.returnsSimply(items, i + 1, of));
          if (item.use) {
            const [only] = item.bound;
            made.push(run.make, this.using(run.given[0]!, only!.pattern, only!.at, of));
            break;
          }
          item.bound.forEach(({ pattern }, k) => this.pattern(pattern, run.given[k]!));
          made.push(run.make);
          if (run.takesValue) return whole(this.returned(items, i + 1));
          break;
        }
        case 'do': {
          if (!item.run) {
            this.typeOf(item.of, undefined);
            break;
          }
          const returns = isLast && this.has(of, 'Return') && !this.methodsNamed(of.builder, 'Zero').some((m) => 'declared' in m && this.scope.isMarked(m.declaration, 'DefaultValue'));
          const run = this.run([{ at: item.run, pattern: { p: 'any' }, value: item.of }], of, returns || (!isLast && this.returnsSimply(items, i + 1, of)));
          this.fits(() => this.unify(run.given[0]!, this.unit));
          made.push(run.make);
          if (run.takesValue) return whole(isLast ? this.unit : this.returned(items, i + 1));
          if (returns) return whole(this.needed(of, 'Return', [this.unit], of.at));
          break;
        }
        case 'yield': case 'if': case 'match': case 'try': case 'for': case 'count': case 'while': {
          if (isLast) return this.part(item, of, whole, names);
          const first = this.part(item, of, sameType, names);
          made.push((rest) => this.needed(of, 'Combine', [first, this.delayed(rest, of)], of.at));
          break;
        }
        default: {
          const type = this.typeOf(item, undefined);
          const gives = of.yieldsValues ? this.givesValue(type) : 'nothing';
          if (gives === 'unknown') {
            this.leaveUntold(type);
            made.push((rest) => { this.leaveUntold(rest); return this.untold(); });
          } else if (gives === 'value') {
            const one = this.needed(of, 'Yield', [type], of.at);
            if (isLast) return whole(one);
            made.push((rest) => this.needed(of, 'Combine', [one, this.delayed(rest, of)], of.at));
          }
        }
      }
    }
    return whole(this.needed(of, 'Zero', [], of.at));
  }

  /** Whether a statement of type `type` gives a value: one yet to be settled gives none, F# makes it a unit. */
  private givesValue(type: Type): 'value' | 'nothing' | 'unknown' {
    const known = resolved(type);
    if (known.is === 'variable') {
      if (known.of.partial) return 'unknown';
      this.unify(known, this.unit);
      return 'nothing';
    }
    return this.same(known, this.unit) ? 'nothing' : 'value';
  }

  /** What part `item` of a computation, one that is control flow or gives something, gives, handed to `around`. */
  private part(item: ComputationPart, of: Computation, around: Continued, names: boolean): Type {
    const branch = (body: BodyExpr): Type => this.computed(itemsOf(body), 0, of, sameType, names);
    const overItems = (body: BodyExpr) => (rest: Continued): Type => this.computed(itemsOf(body), 0, of, rest, true);
    switch (item.e) {
      case 'yield': {
        const { method, runs } = YIELDED_BY[item.how];
        const value = this.typeOf(item.of, undefined);
        return around(this.needed(of, method, [runs ? this.sourceOf(of, value, item.at) : value], item.at));
      }
      case 'if': {
        this.given({ expr: item.test }, this.bool);
        const { then, else: otherwise } = item;
        return around(this.branches([() => branch(then), () => (otherwise ? branch(otherwise) : this.needed(of, 'Zero', [], of.at))], undefined));
      }
      case 'match': {
        if (!item.run) return around(this.rules(item.rules, this.typeOf(item.of, undefined), undefined, branch));
        const run = this.run([{ at: item.run, pattern: { p: 'any' }, value: item.of }], of, false);
        return around(run.make(this.rules(item.rules, run.given[0]!, undefined, branch)));
      }
      case 'try': {
        const body = this.delayed(branch(item.body), of);
        if (item.finally) return around(this.needed(of, 'TryFinally', [body, functionOf(this.unit, this.typeOf(item.finally, undefined))], item.at));
        const raised = this.known('System.Exception');
        return around(this.needed(of, 'TryWith', [body, functionOf(raised, this.rules(item.rules ?? [], raised, undefined, branch))], item.at));
      }
      case 'for': {
        const source = this.sourceOf(of, this.typeOf(item.in, undefined), item.at);
        const body = item.gives ? (rest: Continued): Type => rest(this.needed(of, 'Yield', [this.typeOf(item.body, undefined)], of.at)) : overItems(item.body);
        return this.each(source, item.at, of, (one) => this.pattern(item.pattern, one), body, around);
      }
      case 'count': {
        const int = this.known('System.Int32');
        this.typeOf(item.from, int);
        this.typeOf(item.to, int);
        const { local } = item;
        return this.each(this.sourceOf(of, this.seqOf(int), item.at), item.at, of, () => { if (local !== undefined) this.bindLocal(local, int); }, overItems(item.body), around);
      }
      case 'while':
        this.given({ expr: item.test }, this.bool);
        return around(this.needed(of, 'While', [functionOf(this.unit, this.bool), this.delayed(branch(item.body), of)], item.at));
    }
  }

  /** The builder's `For` of what `source` holds: `bind` is given what one of it is, `body` what to make of the computation run for each. */
  private each(source: Type, at: At, of: Computation, bind: (one: Type) => void, body: (rest: Continued) => Type, around: Continued): Type {
    if (!this.has(of, 'For')) {
      // The builder was not read: what it goes through is still what `source` holds.
      bind(this.itemOf(source));
      return body(() => around(this.untold()));
    }
    const [one, gives] = [this.open(), this.open()];
    const made = this.needed(of, 'For', [source, functionOf(one, gives)], at);
    bind(one);
    return body((rest) => {
      this.coerce(rest, gives);
      return around(made);
    });
  }

  /** `use p = e` for a value `e` of type `value`: the builder's `Using` of it and of the rest, a function of `p`. */
  private using(value: Type, pattern: BodyPattern, at: At, of: Computation): Continued {
    const [held, gives] = [this.open(), this.open()];
    const made = this.needed(of, 'Using', [value, functionOf(held, gives)], at);
    this.pattern(pattern, held);
    return (rest) => {
      this.coerce(rest, gives);
      return made;
    };
  }

  /**
   * The call that runs the value of each of `bound`, together where there are several (F# RFC FS-1063), for the
   * code after them: `let! p = e` is `builder.Bind(builder.Source e, fun p -> …)`. What each value gives, and what
   * is made of the rest. Where that only `returns` a value and the builder has `BindReturn`, F# calls it and the
   * rest is that value: `takesValue`.
   */
  private run(bound: readonly BodyBound[], of: Computation, returns: boolean): { given: Type[]; make: Continued; takesValue: boolean } {
    const sources = bound.map(({ value, at }) => this.sourceOf(of, this.typeOf(value, undefined), at));
    const given = bound.map(() => this.open());
    const [first] = bound;
    const at = first?.at ?? of.at;
    const gives = this.open();
    const call = (method: string, from: readonly Type[], one: Type): { made: Type; takesValue: boolean } | null => {
      const args = [...from, functionOf(one, gives)];
      const ofValue = returns ? this.invoke(of, `${method}Return`, args, at) : null;
      const made = ofValue ?? this.invoke(of, method, args, at);
      return made && { made, takesValue: ofValue !== null };
    };
    const together = sources.length > 1 ? call(`Bind${sources.length}`, sources, { is: 'tuple', items: given }) : null;
    const merged = together ? null : this.merged(of, sources, given, bound);
    const called = together ?? (merged && call('Bind', [merged.source], merged.from));
    if (!called) for (const type of [...sources, ...given, gives]) this.leaveUntold(type);
    return {
      given,
      takesValue: called?.takesValue ?? false,
      make: (rest) => {
        this.coerce(rest, gives);
        return called?.made ?? this.untold();
      },
    };
  }

  /**
   * The one source the builder makes of `sources`, those of `bound`, and what running it gives, made of what each
   * gives; null where it makes none. `MergeSources3` makes one of three: of the most the builder has a method for,
   * the last is made of the rest.
   */
  private merged(of: Computation, sources: readonly Type[], given: readonly Type[], bound: readonly BodyBound[]): { source: Type; from: Type } | null {
    if (sources.length === 1) return { source: sources[0]!, from: given[0]! };
    const methodOf = (count: number): string => (count === 2 ? 'MergeSources' : `MergeSources${count}`);
    const most = sources.map((_, i) => i + 1).filter((count) => count > 1 && this.has(of, methodOf(count))).pop();
    if (most === undefined) return null;
    const last = this.merged(of, sources.slice(most - 1), given.slice(most - 1), bound.slice(most - 1));
    const source = last && this.invoke(of, methodOf(most), [...sources.slice(0, most - 1), last.source], bound[1]!.at);
    return source ? { source, from: { is: 'tuple', items: [...given.slice(0, most - 1), last.from] } } : null;
  }

  /** Whether the statements `items` from `from` on only return a value, with nothing run on the way to it: what F# gives `BindReturn`. */
  private returnsSimply(items: readonly BodyExpr[], from: number, of: Computation): boolean {
    for (let i = from; i < items.length - 1; i++) {
      const item = items[i]!;
      if ((item.e === 'let' && item.use !== undefined) || !isRunFree(item) || this.operationIn(item, of)) return false;
    }
    const last = from < items.length ? items[items.length - 1] : undefined;
    if (!last) return false;
    const each = (body: BodyExpr): boolean => this.returnsSimply(itemsOf(body), 0, of);
    switch (last.e) {
      case 'yield': return last.how === 'return';
      case 'if': return last.else !== undefined && each(last.then) && each(last.else);
      case 'match': return last.run === undefined && last.rules.every((rule) => each(rule.body));
      default: return false;
    }
  }

  /** The value that statements `returnsSimply` holds for return. */
  private returned(items: readonly BodyExpr[], from: number): Type {
    for (let i = from; i < items.length - 1; i++) this.typeOf(items[i]!, undefined);
    const last = items[items.length - 1]!;
    const each = (body: BodyExpr): Type => this.returned(itemsOf(body), 0);
    switch (last.e) {
      case 'yield': return this.typeOf(last.of, undefined);
      case 'if': {
        this.given({ expr: last.test }, this.bool);
        const { then, else: otherwise } = last;
        return this.branches(otherwise ? [() => each(then), () => each(otherwise)] : [() => each(then)], undefined);
      }
      case 'match': return this.rules(last.rules, this.typeOf(last.of, undefined), undefined, each);
      default: return this.typeOf(last, undefined);
    }
  }

  /** The custom operation of the builder that `item` is a use of, with its arguments; null for any other statement. */
  private operationIn(item: BodyExpr, of: Computation): { at: At; args: readonly Passed[]; operations: readonly CustomOperation[] } | null {
    const builder = resolved(of.builder);
    if (builder.is !== 'project') return null;
    const { fn, args } = item.e === 'apply' ? this.spine(item) : { fn: item, args: [] };
    const written = fn.e === 'name' && fn.path.length === 1 ? { name: fn.path[0]!, at: fn.ats[0]! } : fn.e === 'local' ? fn.statement : undefined;
    const operations = written ? this.scope.operations(builder, written.name) : [];
    return written && operations.length > 0 ? { at: written.at, args, operations } : null;
  }

  /**
   * What the custom operations `items` write from `from` on make of the computation before them, `before`, which
   * gives the names it binds: each is the builder's method of what is before it and of the operation's arguments.
   */
  private operated(items: readonly BodyExpr[], from: number, of: Computation, before: Continued, names: boolean): Type {
    const usesBind = this.operationIn(items[from]!, of)?.operations.some((operation) => operation.usesBind) === true;
    let made = before(this.needed(of, usesBind ? 'Return' : 'Yield', [names ? this.untold() : this.unit], of.at));
    for (let i = from; i < items.length; i++) {
      const used = this.operationIn(items[i]!, of);
      if (!used) {
        // What follows the operations is run for each thing they give.
        const [one, gives] = [this.open(), this.open()];
        const run = this.needed(of, usesBind ? 'Bind' : 'For', [made, functionOf(one, gives)], of.at);
        this.coerce(this.computed(items, i, of, sameType, names), gives);
        return run;
      }
      const args = used.args.map(({ arg }, k): Argument =>
        (used.operations.some((operation) => operation.projected[k]) ? { type: functionOf(this.untold(), this.typeOf(arg, undefined)) } : { expr: arg }));
      const methods = used.operations.map((operation) => asMethod(operation.method));
      made = this.called(methods, [{ type: made }, ...args], undefined, this.calledUnnamed(used.at, methods));
    }
    return made;
  }

  // ---- expressions ----

  private constant(name: string): Type {
    if (name.endsWith('[]')) return { is: 'array', of: this.constant(name.slice(0, -2)) };
    for (const holder of ['Microsoft.FSharp.Core', 'Microsoft.FSharp.Collections']) {
      const entity = this.library.named(holder, name).find((e) => e.kind !== 'module' && e.typeParameters === 0);
      if (entity) return libraryType(entity, NO_TYPES);
    }
    return this.untold();
  }

  private local(id: number): Type {
    const known = this.locals.get(id);
    if (!known) return this.untold();
    return known.generic.size === 0 ? known.type : this.instance(known.type, known.generic, known.requires);
  }

  /** Give local `id` its type; one bound twice (both sides of `|`) is one type. */
  private bindLocal(id: number, type: Type, generic: ReadonlySet<Variable> = new Set(), requires: readonly Requirement[] = []): void {
    const known = this.locals.get(id);
    if (known) this.unify(known.type, type);
    else this.locals.set(id, { type, generic, requires });
  }

  /** A case, or an active pattern's, that `path` names, as a function from what it holds to what it is matched against or builds. */
  private caseNamed(path: readonly string[], ats: readonly At[]): Type | null {
    const project = this.scope.matched(path, ats[0]);
    this.pathMeans(path, ats, project, path.length);
    if (project) return project.taken === path.length && !project.builds && project.declared.length === 1 ? this.instance(project.declared[0]!.type, project.generic) : null;
    const found = this.scope.caseInLibrary(path);
    return found?.is === 'case' ? this.valueType(this.libraryNamed(found, undefined)) : null;
  }

  /** The active pattern `path` names a case of: the project's, else the library's where the project has nothing of the name. */
  private activePattern(path: readonly string[], ats: readonly At[]): ActivePattern | null {
    const declared = this.scope.activePattern(path);
    this.pathMeans(path, ats, this.scope.matched(path, ats[0]), path.length);
    if (declared) return { ...declared, type: this.instance(declared.type, true) };
    const found = this.scope.matched(path, ats[0]) ? null : this.scope.caseInLibrary(path);
    if (found?.is !== 'active') return null;
    const { member, in: holder, index, cases, partial } = found.pattern;
    return { type: this.valueOf(member, this.entityArguments(holder)), arguments: member.groups.length - 1, index, cases, partial };
  }

  /** The argument `pattern` an active pattern takes before the value it matches, where it takes one of type `taken`: written as a pattern, it is an expression, and binds nothing. */
  private expression(pattern: BodyPattern, taken: Type): void {
    const expr = asExpression(pattern);
    if (expr) this.given({ expr }, taken);
    else this.pattern(pattern, this.untold());
  }

  /**
   * A value of type `type` matched by a case of `active`: the pattern is given its arguments, which bind nothing,
   * then the value, and what it gives for the case is taken apart by what is written after them (F# language
   * specification, "Active Patterns").
   */
  private matchedBy(active: ActivePattern, pattern: BodyPattern & { p: 'case' }, type: Type): void {
    const written = pattern.together ? 1 : pattern.items.length;
    const unknown = (): void => this.patterns(pattern.items, []);
    if (written !== active.arguments && written !== active.arguments + 1) return unknown();
    let fn = resolved(active.type);
    const takes: Type[] = [];
    for (let i = 0; i < active.arguments; i++) {
      if (fn.is !== 'function') return unknown();
      takes.push(fn.from);
      fn = resolved(fn.to);
    }
    if (fn.is !== 'function') return unknown();
    this.coerce(type, fn.from);
    const given = pattern.together && active.arguments > 0 ? pattern.items : pattern.items.slice(0, active.arguments);
    given.forEach((item, i) => this.expression(item, pattern.together ? this.untold() : takes[i]!));
    const rest = pattern.items.slice(given.length);
    if (rest.length === 0) return;
    const result = resolved(fn.to);
    const one = (): Type | null => {
      if (!active.partial && active.cases === 1) return result;
      if (result.is !== 'library') return null;
      const name = result.entity.fullName;
      if (active.partial) return name === 'Microsoft.FSharp.Core.FSharpOption`1' || name === 'Microsoft.FSharp.Core.FSharpValueOption`1' ? (result.arguments[0] ?? null) : null;
      return name === `Microsoft.FSharp.Core.FSharpChoice\`${active.cases}` ? (result.arguments[active.index] ?? null) : null;
    };
    const held = one();
    const [only, ...more] = rest;
    if (!held) return this.patterns(rest, []);
    if (more.length === 0) return this.pattern(only!, held);
    const items = rest.map(() => this.open());
    this.unify(held, { is: 'tuple', items });
    this.patterns(rest, items);
  }

  /** The spine of an application: `f a b` is `f` applied to `a`, then to `b`. */
  private spine(expr: BodyExpr & { e: 'apply' }): { fn: BodyExpr; args: Passed[] } {
    const args: Passed[] = [];
    let fn: BodyExpr = expr;
    let isWhole = false;
    while (fn.e === 'apply' && !isWhole) {
      args.unshift(fn);
      isWhole = fn.ofWhole === true;
      fn = fn.fn;
    }
    return { fn, args };
  }

  /** What branches that all give one value give, each of `reads` reading one of them against what those before it told of the value. */
  private branches(reads: ReadonlyArray<(wanted: Type) => Type>, expected: Type | undefined): Type {
    const result = this.open();
    if (expected) this.fits(() => this.coerce(result, expected));
    for (const read of reads) this.coerce(read(result), result);
    return result;
  }

  /** What the rules give for a value of type `matched`, `read` reading the body of each. */
  private rules(rules: readonly BodyRule[], matched: Type, expected: Type | undefined, read: (body: BodyExpr, wanted: Type) => Type): Type {
    return this.branches(rules.map((rule) => (wanted) => {
      this.pattern(rule.pattern, matched);
      if (rule.guard) this.given({ expr: rule.guard }, this.bool);
      return read(rule.body, wanted);
    }), expected);
  }

  /** The items a list, an array or a sequence expression writes: each is one, or a loop or a `yield` that gives some. */
  private items(items: readonly BodyExpr[], expected: Type | undefined, holding: (item: Type) => Type): Type {
    const item = this.open();
    // What the whole is given as tells what each item is, before the items are read.
    if (expected) this.fits(() => this.coerce(holding(item), expected));
    const statements = items.every(isYieldFree) ? items.filter((one) => this.yields(one)).flatMap(statementsOf) : [];
    this.comprehensions.push({ item, statements: new Set(statements) });
    for (const one of items) {
      if (one.e === 'range') this.coerce(this.typeOf(one, undefined), this.seqOf(item));
      else if (this.yields(one)) this.typeOf(one, undefined);
      else this.coerce(this.typeOf(one, item), item);
    }
    this.comprehensions.pop();
    return holding(item);
  }

  /** Whether `expr` is control flow, whose items are what its `yield`s give, not its own value. */
  private yields(expr: BodyExpr): boolean {
    return expr.e === 'for' || expr.e === 'while' || expr.e === 'count' || expr.e === 'yield' || expr.e === 'block' || expr.e === 'if' || expr.e === 'match' || expr.e === 'let' || expr.e === 'try' || expr.e === 'do';
  }

  /** The type of what `expr` evaluates to; `expected` is the type it is given as, when the code around it tells one. */
  typeOf(expr: BodyExpr, expected: Type | undefined): Type {
    const around = this.comprehensions[this.comprehensions.length - 1];
    if (!around?.statements.has(expr)) return this.valueRead(expr, expected);
    const value = this.valueRead(expr, undefined);
    if (this.givesValue(value) !== 'nothing') this.coerce(value, around.item);
    return this.unit;
  }

  typesGiven(passed: Passed): readonly Type[] {
    return this.arguments(passed).map((arg) => ('type' in arg ? arg.type : this.typeOf(arg.expr, undefined)));
  }

  /** As `expr`, of one that is no item of a list around it. */
  private valueRead(expr: BodyExpr, expected: Type | undefined): Type {
    const taken = expected && this.exact(expected);
    for (const rule of this.scope.rules) {
      const type = rule.typeOfExpression?.(expr, taken, this);
      if (type) return type;
    }
    switch (expr.e) {
      case 'const': {
        for (const value of expr.filled ?? []) this.typeOf(value, undefined);
        const format = taken ? resolved(taken) : null;
        // The literal is a format there, and what it formats no rule told.
        if (expr.type === 'string' && format && isFormat(format)) {
          this.leaveUntold(format);
          return format;
        }
        return this.constant(expr.type);
      }
      case 'null': {
        // `null` is a value of any type that has it as one (F# language specification, "The null Expression").
        const type = this.open();
        type.of.kinds.push('nullable');
        return type;
      }
      case 'local': {
        // What the pattern matched is no new value: the name means here what it does around the pattern.
        if (expr.capital && this.caseNamed([expr.capital.name], [expr.capital.at])) return this.valueType(this.named([expr.capital.name], [expr.capital.at], []), expected);
        return this.local(expr.local);
      }
      case 'name':
      case 'dot':
        return this.valueType(this.callee(expr), expected);
      case 'trait': {
        const gives = this.untold();
        this.require({ of: expr.of.map((type) => this.written(type)), name: expr.name, isStatic: expr.isStatic, takes: this.typesGiven(expr), gives, settled: false, untold: true });
        return gives;
      }
      case 'apply': {
        const { fn, args } = this.spine(expr);
        return this.apply(fn, args, expected);
      }
      case 'new': {
        if (expr.of.e !== 'apply') return this.typeOf(expr.of, expected);
        const { fn, args } = this.spine(expr.of);
        return this.apply({ ...expr, of: fn }, args, expected);
      }
      case 'chain': {
        let left: Argument = { expr: expr.first };
        let type = this.untold();
        expr.steps.forEach((step, i) => {
          const isLast = i === expr.steps.length - 1;
          type = this.operation(step, left, isLast ? expected : undefined);
          if (!isLast) left = { type, isReadLate: isLate(left) || isReadLate(step.right) };
        });
        return type;
      }
      case 'prefix': {
        if (expr.op === 'assert') {
          this.typeOf(expr.of, this.bool);
          return this.unit;
        }
        // A cast up or down gives the type the place it is written at takes.
        if (expr.op === 'upcast' || expr.op === 'downcast') {
          this.typeOf(expr.of, undefined);
          return expected ?? this.untold();
        }
        if (expr.op === '&' || expr.op === '&&') return this.typeOf(expr.of, expected);
        // `?x` is no operator: what may be no value is given as it is.
        if (expr.op === '?') {
          this.leaveUntold(this.typeOf(expr.of, this.untold()));
          return this.untold();
        }
        return this.typeOf(expr.of, undefined);
      }
      case 'operator':
        return this.operator(expr.name, expr.at, expr.local, [{ expr: expr.of }], undefined);
      case 'named': {
        this.means(expr.name, expr.at, []);
        this.unify(this.typeOf(expr.left, undefined), this.typeOf(expr.value, undefined));
        return this.bool;
      }
      case 'fun': {
        let wanted = expected ? (this.asFunction(expected) ?? resolved(expected)) : null;
        const parameters = expr.parameters.map((parameter) => {
          const type = this.open(wanted !== null && wanted.is !== 'function' && !(wanted.is === 'variable' && !wanted.of.partial));
          if (wanted?.is === 'function') {
            this.unify(type, wanted.from);
            wanted = resolved(wanted.to);
          } else if (wanted) wanted = this.untold();
          this.pattern(parameter, type);
          return type;
        });
        const body = this.typeOf(expr.body, wanted ?? undefined);
        return curried(parameters, body);
      }
      case 'function': {
        const wanted = expected ? resolved(expected) : null;
        const matched = this.open(wanted !== null && wanted.is !== 'function' && !(wanted.is === 'variable' && !wanted.of.partial));
        if (wanted?.is === 'function') this.unify(matched, wanted.from);
        return { is: 'function', from: matched, to: this.rules(expr.rules, matched, wanted?.is === 'function' ? wanted.to : undefined, (body, given) => this.typeOf(body, given)) };
      }
      case 'block': {
        let last: Type = this.unit;
        expr.items.forEach((item, i) => { last = this.typeOf(item, i === expr.items.length - 1 ? expected : undefined); });
        return last;
      }
      case 'let':
        this.bindings(expr.bindings, expr.recursive);
        return this.unit;
      // Run by no computation expression, which would have read it (`computed`): what it gives is not told.
      case 'bind':
        for (const { pattern, value } of expr.bound) {
          this.leaveUntold(this.typeOf(value, undefined));
          this.pattern(pattern, this.untold());
        }
        return this.unit;
      case 'do': return this.typeOf(expr.of, undefined);
      case 'if': {
        this.given({ expr: expr.test }, this.bool);
        const { then, else: otherwise } = expr;
        if (!otherwise) return this.typeOf(then, expected);
        return this.branches([(wanted) => this.typeOf(then, wanted), (wanted) => this.typeOf(otherwise, wanted)], expected);
      }
      case 'match': {
        const of = this.typeOf(expr.of, undefined);
        if (expr.run) this.leaveUntold(of);
        return this.rules(expr.rules, expr.run ? this.untold() : of, expected, (rule, wanted) => this.typeOf(rule, wanted));
      }
      case 'try': {
        const { body, rules } = expr;
        const made = this.branches([
          (wanted) => this.typeOf(body, wanted),
          ...(rules ? [(wanted: Type) => this.rules(rules, this.known('System.Exception'), wanted, (rule, given) => this.typeOf(rule, given))] : []),
        ], expected);
        if (expr.finally) this.typeOf(expr.finally, undefined);
        return made;
      }
      case 'tuple': {
        const wanted = expected ? resolved(expected) : null;
        if (expr.struct) return this.structTuple(expr.items.map((item) => this.typeOf(item, undefined)));
        // What an item is tells what is taken of those after it: `(orders, fun o -> o.Total)` given where `'a list * ('a -> 'b)` is.
        return { is: 'tuple', items: expr.items.map((item, i) => {
          const taken = wanted?.is === 'tuple' ? wanted.items[i] : undefined;
          const type = this.typeOf(item, taken);
          if (taken) this.coerce(type, taken);
          return type;
        }) };
      }
      case 'list': return this.items(expr.items, expected, (item) => this.listOf(item));
      case 'array': return this.items(expr.items, expected, (of) => ({ is: 'array', of }));
      case 'record': {
        const copied = expr.copy ? this.typeOf(expr.copy, expected) : null;
        // What it copies is what it builds; else the record it is given as, or the class whose fields a constructor sets, and else what its labels say.
        const wanted = copied ?? (expected ? this.exact(expected) : undefined);
        const known = wanted ? resolved(wanted) : null;
        const isBuilt = (type: ProjectType): boolean => copied !== null || type.declarations.some(isRecord) || (this.scope.self !== null && this.sameNamed(type, resolved(this.scope.self)));
        const records = known?.is === 'project' && isBuilt(known) ? [known] : this.recordsOf(expr.fields.map((f) => f.label), expr.copy !== undefined);
        const record = records.length === 1 ? records[0]! : null;
        this.means(RECORD, expr.at, records.flatMap((one) => (one.is === 'project' ? one.declarations.map((d) => d.id) : [])), records.length > 1);
        if (copied && record) this.unify(copied, record);
        for (const { label, ats, value } of expr.fields) {
          const field = this.labelled(records, label, ats);
          if (field) this.given({ expr: value }, field);
          else this.leaveUntold(this.typeOf(value, this.untold()));
        }
        return record ?? copied ?? this.untold();
      }
      case 'index': {
        const on = this.typeOf(expr.on, undefined);
        const receiver = asReceiver(on);
        const dimensions = expr.arg.e === 'tuple' && !expr.single ? expr.arg.items : [expr.arg];
        const isSlice = dimensions.some((d) => d.e === 'range');
        if (receiver.is === 'array') {
          const index = this.typeOf(expr.arg, undefined);
          // A slice of an array is an array of the same items.
          if (isSlice) return this.leaveUntold(index), receiver;
          // One item of an array is at an `int`; one of an array of several dimensions at as many, which a tuple writes.
          if (expr.arg.e !== 'tuple') this.fits(() => this.unify(index, this.known('System.Int32')));
          return receiver.of;
        }
        if (isSlice) {
          // F# cuts a string itself; of any other type it calls `GetSlice`, with each bound as an option.
          if (receiver.is === 'library' && receiver.entity.fullName === 'System.String') return this.leaveUntold(this.typeOf(expr.arg, undefined)), receiver;
          const slice = this.member(on, 'GetSlice', expr.at);
          const bound = (of: BodyExpr | undefined): Argument => ({ type: this.known('Microsoft.FSharp.Core.FSharpOption`1', [of ? this.typeOf(of, undefined) : this.open()]) });
          const given = dimensions.flatMap((d): Argument[] => (d.e !== 'range' ? [{ expr: d }] : d.items.length === 2 ? d.items.map(bound) : [bound(d.items[0]), bound(undefined)]));
          if (slice.is === 'methods') return this.called(slice.methods, given, expected, slice.key);
          const types = given.map((one) => ('type' in one ? one.type : this.typeOf(one.expr, undefined)));
          return this.applied(slice.type, { type: asOne(types) });
        }
        const item = this.member(on, receiver.is === 'library' ? receiver.entity.indexer : 'Item', expr.at);
        return item.is === 'methods' ? this.called(item.methods, this.arguments(expr), expected, item.key) : this.applied(item.type, { expr: expr.arg });
      }
      case 'measured': {
        // Of another type than the number is without its unit.
        this.typeOf(expr.of, undefined);
        return this.untold();
      }
      case 'anonymous': {
        const wanted = expected ? anonymousFields(resolved(this.exact(expected))) : null;
        const copied = expr.copy ? anonymousFields(resolved(this.typeOf(expr.copy, undefined))) : null;
        const written = expr.fields.map(({ name, value }) => ({ name, type: this.typeOf(value, wanted?.get(name)) }));
        // What it copies is not an anonymous record whose fields are told: what the new one has is not either.
        if (expr.copy && !copied) return this.untold();
        const names = new Set(written.map((f) => f.name));
        const kept = [...(copied ?? [])].flatMap(([name, type]) => (names.has(name) ? [] : [{ name, type }]));
        return anonymousRecord([...kept, ...written], expr.struct === true);
      }
      case 'typed': {
        const type = this.written(expr.type);
        if (expr.how === ':') this.coerce(this.typeOf(expr.of, type), type);
        else this.typeOf(expr.of, undefined);
        return expr.how === ':?' ? this.bool : type;
      }
      case 'object': {
        const made = resolved(this.valueType(this.callee(expr.of)));
        const type = expr.of.e === 'apply' ? this.typeOf(expr.of, undefined) : made.is === 'function' ? made.to : made;
        for (const member of expr.members) this.memberBody(member, member.of ? this.written(member.of) : type, type, true);
        return type;
      }
      case 'for': {
        const source = this.typeOf(expr.in, undefined);
        this.pattern(expr.pattern, this.itemOf(source));
        const body = this.typeOf(expr.body, undefined);
        if (expr.gives) this.yielded('yield', body);
        return this.unit;
      }
      case 'count': {
        const int = this.known('System.Int32');
        if (expr.local !== undefined) this.bindLocal(expr.local, int);
        this.typeOf(expr.from, int);
        this.typeOf(expr.to, int);
        this.typeOf(expr.body, undefined);
        return this.unit;
      }
      case 'while':
        this.given({ expr: expr.test }, this.bool);
        this.typeOf(expr.body, undefined);
        return this.unit;
      case 'build': {
        const builder = this.typeOf(expr.with, undefined);
        const known = resolved(builder);
        if (known.is === 'function') {
          // `seq { … }` applies a function to the sequence its braces write.
          const sequence = this.items([expr.body], known.from, (item) => this.seqOf(item));
          this.coerce(sequence, known.from);
          return known.to;
        }
        return this.computation(expr, builder);
      }
      case 'yield':
        this.yielded(expr.how, this.typeOf(expr.of, this.comprehensions.length > 0 ? undefined : this.untold()));
        return this.unit;
      case 'lazy': return this.known('System.Lazy`1', [this.typeOf(expr.of, undefined)]);
      case 'quote': {
        const quoted = this.typeOf(expr.of, undefined);
        return expr.raw ? this.known(UNTYPED_CODE) : this.known(CODE, [quoted]);
      }
      case 'set': {
        const target = this.typeOf(expr.target, undefined);
        this.given({ expr: expr.value }, target);
        return this.unit;
      }
      case 'range': {
        const item = this.open();
        for (const one of expr.items) this.unify(this.typeOf(one, undefined), item);
        return this.seqOf(item);
      }
      case 'unread':
        for (const id of expr.locals) {
          const known = this.locals.get(id);
          if (known) this.leaveUntold(known.type);
        }
        return this.untold();
    }
  }

  /** The record types `labels` can be of (see `InferenceScope.records`). */
  private recordsOf(labels: ReadonlyArray<readonly string[]>, isCopy: boolean): Type[] {
    return this.scope.records(labels, isCopy).map((record) => this.instance(record, true));
  }

  /** What a `yield` or a `return` gives the comprehension around it. */
  private yielded(how: 'yield' | 'yield!' | 'return' | 'return!', value: Type): void {
    const around = this.comprehensions[this.comprehensions.length - 1];
    if (!around) return this.leaveUntold(value);
    if (how === 'yield') this.coerce(value, around.item);
    else if (how === 'yield!') this.coerce(value, this.seqOf(around.item));
    else this.leaveUntold(value);
  }

  // ---- patterns ----

  /** Each of `patterns` matched against the type in its place among `types`: nothing is known of what one with none there matches. */
  private patterns(patterns: readonly BodyPattern[], types: readonly Type[]): void {
    patterns.forEach((pattern, i) => this.pattern(pattern, types[i] ?? this.untold()));
  }

  /** The type each of `parameters` takes, as its pattern tells it. */
  private parameters(parameters: readonly BodyPattern[]): Type[] {
    return parameters.map((parameter) => {
      const type = this.open();
      this.pattern(parameter, type);
      return type;
    });
  }

  /** What matching a value of type `type` against `pattern` tells of it, and the type of each name the pattern binds. */
  private pattern(pattern: BodyPattern, type: Type): void {
    switch (pattern.p) {
      case 'any': return;
      case 'var': {
        const made = pattern.capital ? this.caseNamed([pattern.name], [pattern.capital]) : null;
        if (made) return this.unify(made, type);
        return this.bindLocal(pattern.local, type);
      }
      case 'declared': {
        const before = this.scope.begun(pattern.at, type);
        if (before) this.unify(before, type);
        this.declared.set(placeKey(pattern.at), type);
        return;
      }
      case 'typed': {
        const written = this.written(pattern.type);
        this.coerce(written, type);
        return this.pattern(pattern.of, written);
      }
      case 'case': {
        if (pattern.local) {
          const given = pattern.given ?? 0;
          for (const item of pattern.items.slice(0, given)) this.expression(item, this.untold());
          return this.patterns(pattern.items.slice(given), []);
        }
        const active = this.activePattern(pattern.path, pattern.ats);
        if (active) return this.matchedBy(active, pattern, type);
        const made = this.caseNamed(pattern.path, pattern.ats);
        const known = made ? resolved(made) : null;
        // An active pattern, or a case of something not read: what it takes apart is not known.
        if (known?.is !== 'function') {
          if (known) this.unify(known, type);
          return this.patterns(pattern.items, []);
        }
        this.coerce(known.to, type);
        const held = resolved(known.from);
        const [only, ...more] = pattern.items;
        if (only?.p === 'fields') {
          const fields = held.is === 'tuple' ? held.items : [held];
          for (const field of only.fields) {
            const named = this.scope.caseField(pattern.path, field.name);
            this.means(field.name, field.at, named?.declaration ? [named.declaration] : []);
            this.pattern(field.of, fields[named?.index ?? -1] ?? this.untold());
          }
          return;
        }
        if (only && more.length === 0) return this.pattern(only, held);
        return this.patterns(pattern.items, held.is === 'tuple' && held.items.length === pattern.items.length ? held.items : []);
      }
      case 'optional': return this.pattern(pattern.of, this.known('Microsoft.FSharp.Core.FSharpOption`1', [type]));
      case 'fields': return this.patterns(pattern.fields.map((field) => field.of), []);
      case 'tuple': {
        const items = pattern.items.map(() => this.open());
        this.unify(type, pattern.struct ? this.structTuple(items) : { is: 'tuple', items });
        return this.patterns(pattern.items, items);
      }
      case 'cons': {
        const item = this.open();
        this.unify(type, this.listOf(item));
        this.pattern(pattern.head, item);
        return this.pattern(pattern.tail, this.listOf(item));
      }
      case 'list':
      case 'array': {
        const item = this.open();
        this.unify(type, pattern.p === 'list' ? this.listOf(item) : { is: 'array', of: item });
        for (const one of pattern.items) this.pattern(one, item);
        return;
      }
      case 'record': {
        const known = resolved(type);
        const records = known.is === 'project' ? [known] : this.recordsOf(pattern.fields.map((f) => f.label), false);
        if (records.length === 1) this.unify(type, records[0]!);
        for (const { label, ats, value } of pattern.fields) {
          this.pattern(value, this.labelled(records, label, ats) ?? this.untold());
        }
        return;
      }
      case 'is':
        if (pattern.named) this.pattern(pattern.named, this.written(pattern.type));
        return;
      case 'const':
        if (pattern.type !== null) this.unify(type, this.constant(pattern.type));
        return;
      case 'either':
      case 'both':
        for (const item of pattern.items) this.pattern(item, type);
        return;
      case 'unread':
        for (const id of pattern.locals) this.bindLocal(id, this.untold());
        return;
    }
  }

  // ---- declarations ----

  /** The type of what a binding binds: a function of its parameters, or its value. `stated` is what F# has it be before it is read. */
  private bound(binding: BodyBinding, self: Type | null, stated: Type | null): Type {
    const { taken: parameters, gives } = this.bindingHead(binding);
    const result = stated ? this.open() : undefined;
    if (stated && result) this.fits(() => this.unify(stated, curried(parameters, result)));
    const type = this.checked(declaredAlone(binding.pattern)?.at, parameters, gives ?? result, binding.value);
    if (self) this.unify(self, type);
    return type;
  }

  /**
   * The type of a declaration named at `at` that takes `taken` and gives what `value` does: `gives`, where that is told
   * before. One used by a body read before it, or by its own, is one type there and here.
   */
  private checked(at: At | undefined, taken: readonly Type[], gives: Type | undefined, value: BodyExpr): Type {
    const given = gives ?? this.open();
    const type = curried(taken, given);
    const before = at ? this.scope.begun(at, type) : null;
    if (before) this.unify(before, type);
    const expected = before ? given : gives;
    const read = this.typeOf(value, expected);
    if (expected) this.coerce(read, expected);
    else this.unify(given, read);
    return expected ? type : curried(taken, read);
  }

  /** What the head of a binding says it takes, and gives. */
  private bindingHead(binding: BodyBinding): DeclaredHead {
    this.inHead = declaredIn(binding.pattern).length > 0;
    const taken = this.parameters(binding.parameters);
    const returns = binding.returns ? this.written(binding.returns) : null;
    this.inHead = false;
    return { taken, gives: returns ?? (binding.parameters.length === 0 && binding.pattern.p === 'typed' ? this.written(binding.pattern.type) : undefined) };
  }

  /** The variables of `types` made inside the binding that has just been read. */
  private madeInside(types: readonly Type[]): Set<Variable> {
    return new Set([...openIn(types)].filter((variable) => variable.level > this.level && !variable.partial));
  }

  /**
   * Local `local` is a function of type `type`, generic in what is made inside it. Of what it `requires`, each use finds
   * the members where it is `inline`; where it is not, a type a member is still required of is whatever the uses make
   * it, one type for all of them (F# language specification, "Generalization").
   */
  private localFunction(local: number, type: Type, inline: boolean, required: readonly Requirement[]): void {
    const own = inline ? required.filter((requirement) => this.madeInside(requirement.of).size > 0 && this.leftToUses(requirement, false) !== null) : [];
    for (const requirement of own) this.set(requirement, 'settled', true);
    const held = inline ? new Set<Variable>() : this.madeInside(required.flatMap(typesOf));
    const generic = new Set([...this.madeInside([type, ...own.flatMap(typesOf)])].filter((variable) => !held.has(variable)));
    this.bindLocal(local, type, generic, own.map((requirement) => ({ ...this.forUses(requirement), unpreferred: true })));
    // Another function that names one of them has its own.
    for (const [name, named] of this.variablesNamed) {
      const known = resolved(named);
      if (known.is === 'variable' && generic.has(known.of)) this.change(() => { this.variablesNamed.delete(name); }, () => { this.variablesNamed.set(name, named); });
    }
  }

  /** The bindings of one `let`. `stated` is what the first is, where F# itself says so. */
  private bindings(bindings: readonly BodyBinding[], recursive: boolean, stated: Type | null = null): void {
    const before = this.required.length;
    this.level++;
    const selves = bindings.map(({ pattern }) => {
      if (!recursive) return null;
      const self = this.open();
      if (pattern.p === 'declared') this.own.set(pattern.name, self);
      else if (pattern.p === 'var') this.bindLocal(pattern.local, self);
      return self;
    });
    const types = bindings.map((binding, i) => this.bound(binding, selves[i] ?? null, i === 0 ? stated : null));
    this.level--;
    const required = this.required.slice(before).filter((requirement) => !requirement.settled);
    bindings.forEach((binding, i) => {
      const type = types[i]!;
      // Bound before its value was read.
      if (recursive && binding.pattern.p === 'var') return;
      // Only a function is generic: a value's unbound type is whatever its later uses make it.
      if (binding.pattern.p === 'var' && binding.parameters.length > 0) this.localFunction(binding.pattern.local, type, binding.inline === true, required);
      else this.pattern(binding.pattern, type);
    });
  }

  /** A member's body: see `memberHead`. */
  private memberBody(member: BodyMember, slotIn: Type | null, self: Type | null, inherited: boolean): Type {
    if (member.self !== undefined) this.bindLocal(member.self, self ?? this.untold());
    const { taken, gives } = this.memberHead(member, slotIn, self, inherited);
    return this.checked(member.accessor === 'set' ? undefined : member.at, taken, gives, member.value);
  }

  /**
   * What the head of a member says it takes, and gives. `slotIn` is the type
   * whose member of that name it implements — an interface, an object
   * expression's type — or `inherited`, where it overrides one of what its
   * type inherits.
   */
  private memberHead(member: BodyMember, slotIn: Type | null, self: Type | null, inherited: boolean): DeclaredHead {
    const holders = slotIn ? (inherited ? this.withBases(slotIn).types : [slotIn]) : [];
    let slot: Type | null = null;
    for (const holder of holders) {
      const known = resolved(holder);
      if (known.is === 'project') {
        // Of the methods of the name, the one that takes as many arguments is implemented.
        const named = self && this.sameNamed(known, resolved(self)) ? [] : this.scope.members(known, member.name).map((declared) => declared.type);
        const mayTake = (type: Type): boolean => type.is !== 'function' || (this.takenAs(type.from)?.length ?? this.takes(member)) === this.takes(member);
        const taking = named.length > 1 ? named.filter((type) => mayTake(resolved(type))) : named;
        if (taking.length === 1) slot = this.instance(taking[0]!, true);
      } else if (known.is === 'library') {
        const candidates = known.entity.members(member.name).filter((m) => !m.isStatic && (m.groups[0]?.length ?? 0) === this.takes(member));
        if (candidates.length === 1) slot = this.valueOf(candidates[0]!, known.arguments);
      }
      if (slot) break;
    }
    let wanted = slot && member.accessor !== 'set' ? resolved(slot) : null;
    // What the slot takes is what it states, not any type at least it.
    this.inHead = true;
    const taken = member.parameters.map((parameter) => {
      const type = this.open(slotIn !== null && wanted?.is !== 'function');
      if (wanted?.is === 'function') {
        this.unify(type, this.exact(wanted.from));
        wanted = resolved(wanted.to);
      }
      this.pattern(parameter, type);
      return type;
    });
    const returns = member.returns ? this.written(member.returns) : null;
    this.inHead = false;
    return { taken, gives: returns ?? (wanted && member.parameters.length > 0 ? wanted : wanted?.is === 'function' ? null : wanted) ?? undefined };
  }

  /** A parameter's type as its declaration states it: `taken` made it any type at least that. */
  private exact(type: Type): Type {
    const known = resolved(type);
    if (known.is === 'variable' && known.of.atLeast.length === 1) return known.of.atLeast[0]!;
    if (known.is === 'tuple') return { is: 'tuple', items: known.items.map((item) => this.exact(item)) };
    return known;
  }

  /** How many arguments a member's first parameter takes: the items of a tuple pattern. */
  private takes(member: BodyMember): number {
    const [first] = member.parameters;
    if (!first) return 0;
    const inner = first.p === 'typed' ? first.of : first;
    return inner.p === 'tuple' ? inner.items.length : inner.p === 'const' && inner.type === 'unit' ? 0 : 1;
  }

  /** What each declaration of `body` is before the body is read: what its head says, and a type yet to be settled for all else. */
  heads(body: Body): void {
    const state = (at: At, { taken, gives }: DeclaredHead): void => { this.declared.set(placeKey(at), curried(taken, gives ?? this.open())); };
    switch (body.root) {
      case 'let':
        for (const binding of body.bindings) {
          const { taken, gives } = this.bindingHead(binding);
          this.pattern(binding.pattern, curried(taken, gives ?? this.open()));
        }
        return;
      case 'member': {
        if (body.member.accessor !== 'set') state(body.member.at, this.declaredMemberHead(body));
        return;
      }
      case 'constructor':
        if (this.scope.self) state(body.at, { taken: this.constructorTakes(body), gives: this.scope.self });
        return;
      case 'do': case 'unread': return;
    }
  }

  /** The type whose member `body` implements, and whether it is one its own type inherits. */
  private slotOf({ member, overrides }: Body & { root: 'member' }): { slotIn: Type | null; inherited: boolean } {
    return member.of ? { slotIn: this.written(member.of), inherited: false } : { slotIn: overrides ? this.scope.self : null, inherited: true };
  }

  private declaredMemberHead(body: Body & { root: 'member' }): DeclaredHead {
    const { slotIn, inherited } = this.slotOf(body);
    return this.memberHead(body.member, slotIn, this.scope.self, inherited);
  }

  private constructorTakes(body: Body & { root: 'constructor' }): Type[] {
    this.inHead = true;
    const taken = this.parameters(body.parameters);
    this.inHead = false;
    return taken;
  }

  body(body: Body): void {
    for (const { local, name, type } of body.outer) this.bindLocal(local, type ? this.written(type) : (this.scope.outer(name) ?? this.untold()));
    switch (body.root) {
      case 'unread':
        return;
      case 'let':
        this.inline = body.inline;
        return this.bindings(body.bindings, body.recursive, this.scope.startsProgram ? functionOf({ is: 'array', of: this.known('System.String') }, this.known('System.Int32')) : null);
      case 'do':
        this.typeOf(body.value, undefined);
        return;
      case 'member': {
        const { member } = body;
        this.inline = body.inline;
        const { slotIn, inherited } = this.slotOf(body);
        this.level++;
        const type = this.memberBody(member, slotIn, this.scope.self, inherited);
        this.level--;
        if (member.accessor !== 'set') this.declared.set(placeKey(member.at), type);
        return;
      }
      case 'constructor': {
        const { self } = this.scope;
        if (body.self !== undefined) this.bindLocal(body.self, self ?? this.untold());
        this.level++;
        const taken = this.constructorTakes(body);
        const before = self ? this.scope.begun(body.at, curried(taken, self)) : null;
        if (self && before) this.unify(before, curried(taken, self));
        const built = this.typeOf(body.builds, self ?? undefined);
        if (self) this.coerce(built, self);
        for (const step of body.then) this.typeOf(step, undefined);
        this.level--;
        if (self) this.declared.set(placeKey(body.at), curried(taken, self));
        return;
      }
    }
  }
}

/**
 * The type of each declaration of `body`, by where its name is written, as those know it that use it before the body
 * is read: what its head writes, what it overrides, and for the rest types that those uses and the body tell between
 * them (F# language specification, "Checking and Elaborating Recursive Bindings").
 */
export function inferHeads(body: Body, scope: InferenceScope): ReadonlyMap<string, Type> {
  const inference = new Inference(scope);
  inference.heads(body);
  return inference.declared;
}

/** The types of a body's values, as far as the body and the declarations around it tell them. */
export function inferBody(body: Body, scope: InferenceScope): Inferred {
  const inference = new Inference(scope);
  inference.body(body);
  inference.settleAll();
  inference.readLate();
  return { declared: inference.declared, pending: inference.pending, ...inference.found() };
}
