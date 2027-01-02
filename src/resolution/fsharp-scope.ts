/**
 * F# scope: which declarations a name written in one file can mean.
 *
 * F# has no ambient project-wide namespace. What a name binds to depends on how
 * it is written:
 * - unqualified (`helper`): a scope enclosing the reference (in this file or another), the
 *   contents of a namespace or module the file `open`s (an `[<AutoOpen>]`
 *   module inside an opened one included), or `namespace global`. A module that
 *   merely sits inside an opened namespace is not opened, a type's members are
 *   never in scope bare, and neither is the case of a .NET-style `enum`;
 * - through a module or type (`Calc.helper`, `Other.Lib.Fn.helper`, a module
 *   alias): the container whose full path that is, taken as written, relative
 *   to an `open`, or relative to a scope enclosing the reference;
 * - through a value (`x.Add`), or a chain of properties (`Settings.Current.Save`):
 *   a member of the value's type, then of what that type inherits. The type is
 *   the one the value's binding states: a local's, as the extractor read it from
 *   the syntax tree (the reference's `receiver`), or a declaration's — a
 *   module's or a class's `let`, a function, a member — its `returnType`, read
 *   where that declaration is written. A member of a value the source does not
 *   type is never guessed.
 *
 * The extractor records each name as written (`Calc.helper`, `r.Save`, `_.Add`
 * for a member on an expression) at the name itself, so the resolver reads no
 * source text to find a qualifier.
 *
 * A same-named function in a namespace none of that reaches — `map`, `bind`,
 * `format` — is never what the name means.
 *
 * Another .NET language names an F# declaration as .NET sees it
 * (`fsharpDotnetDeclaration`): a module is a static class, a namespace a
 * namespace. Which declaration a C# or Razor name means is C#'s lookup to
 * decide (./dotnet-lookup), over C#'s declarations and these together; no
 * name of another language is matched to an F# declaration here.
 */

import type { Node } from '../types';
import { isPathPrefix, joinPath, lastSegmentOf, parentPath, pathEndings, pathPrefixes } from './dotted-path';
import { grouped, groupedBy } from './grouped';
import { meetUnfinished, oncePer, oncePerName, oncePerNode, oncePerProject, settled } from './project-memo';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { csharpFriendAssemblies, releaseCsharpUnits } from './csharp-syntax';
import {
  csharpBasesOf, csharpConversionsOf, csharpMethodOf, csharpPartsOf, csharpModifiersOf, csharpTypeParametersOf, csharpValueTypeOf, type DeclaredBases,
} from './dotnet-lookup';
import { compileOrderOf, seesCsharpInternalsOf, seesInternalsOf, sightOfFsharp, vbRootNamespace } from './dotnet-projects';
import { accessorNames, basicType, declaresMember, fsharpTypeRules, isReadWhole, isTold, libraryMethodOf, namedPointer, libraryTypeOf, membersOfAny, OPTION, UNKNOWN, withoutOutside, withOwnAs, type Ancestors, type DeclaredTypes, type DotnetType, type FsharpTypeRules, type ImplicitConversion, type TypeLimit } from './dotnet-type';
import { activePatternCases, dotnetLibrary, implementsType, structTupleName, withTypesAbove, type LibraryEntity } from './dotnet-library';
import { attributeArguments, hasAttribute, isTypeExtension, isValueType, kindOfType, traitsDeclared } from './fsharp-type-kind';
import { basesGiven, type FsharpShape, type GivenBase, type GivenByParts, type ShapesDeclared, type TypePart } from './fsharp-given-bases';
import { anonymousRecord, asOne, asReceiver, caseOf, chosenType, CONVERSIONS, functionOf, holdFor, inferBody, inferHeads, isLeftToUses, leaveToUses, libraryName, openIn, type Requirement, libraryCase, type LibraryCase, libraryPath, nameKey, RECORD, type Meaning, libraryType, openedOn, WHOLE_PATH, type Entry, type Extended, type LibraryPath, type Opened, libraryTypeNamesItself, placeKey, resolved, unknownType, rewritten, isMeasured, type CustomOperation, type Declared, type DeclaredParameter, type Given, type CalledMethod, type MethodCall, type Inferred, type InferenceScope, type Named, type ParameterLimit, type ProjectType, type Type, type Variable } from './fsharp-inference';
import { declaredBy, type At, type Holder } from '../extraction/languages/fsharp-body';
import { preferCallSiteFile } from './name-matcher';
import { nodesAroundLine, nodesAroundLineIn } from './nodes-around';
import { chooseMethod, choiceOver, type Argument, type Choice, type MetAt, type Method, type Parameter, type Passing } from './overload-choice';
import { fsharpCallRules } from './overload-choice-fsharp';
import {
  readFileFacts,
  siteKeyOf,
  typeArgumentsOf,
  withoutTypeArguments,
  withTypeArguments,
  type DeclarationFacts,
  type FsharpParameter,
  type FsharpSite,
  type TypeVariable,
  type WrittenType,
  type PlacedSite,
  readLoneCases,
  customOperationOf,
  partsWritten,
} from '../extraction/languages/fsharp-store';
import { buildConditionsOver, conditionalsByLine, someBuildMeets, type BuildCondition } from '../extraction/languages/fsharp-branches';

/** Candidates that are bookkeeping rather than named symbols. */
const NON_SYMBOL_KINDS: ReadonlySet<string> = new Set(['file', 'namespace', 'import', 'export']);

/** What a type owns: reached through a value or a type name, never bare. */
const MEMBER_KINDS: ReadonlySet<string> = new Set(['method', 'property', 'field']);

/** A type's member, not a class's `let` binding (which the extractor records as a method or field marked `let`). */
function isTypeMember(node: Node): boolean {
  return MEMBER_KINDS.has(node.kind) && node.decorators?.[0] !== 'let';
}

/** Languages an F# name can be written against: its own and the other .NET ones. */
const SCOPED_LANGUAGES: ReadonlySet<string> = new Set(['fsharp', 'csharp', 'vbnet']);

/** The kinds of a type definition. */
const TYPE_DEFINITION_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'union', 'enum', 'type_alias']);

/** The kinds that are types and modules: what holds other declarations. */
const TYPE_KINDS: ReadonlySet<string> = new Set([...TYPE_DEFINITION_KINDS, 'module']);

/** Scopes whose own contents sit inside them: a reference written in one is relative to it. */
const OWN_SCOPE_KINDS: ReadonlySet<string> = new Set(['namespace', 'module', 'class', 'struct', 'interface', 'union', 'enum']);

/** Declarations directly in `namespace global` are visible from every file, and the namespace is always open. */
const GLOBAL_NAMESPACE = 'global';

/** Where a reference is written, and what its file brings into reach. */
export interface FsharpRefScope {
  /** The file the reference is written in, and where in it. */
  filePath?: string;
  line?: number;
  column?: number;
  /** The line of what the body it is in declares, where that is another: only a build that has that line has the reference. */
  bodyLine?: number;
  /** Whose code it is written in. */
  holder?: Holder | undefined;
  /** Dotted path of the scopes around the reference. */
  container: string;
  /** The paths among those that are types here: a module of the same path (`module Box` beside `type Box`) is not around the reference. */
  typesAround?: readonly string[];
  /** The namespace the reference's file declares it in. */
  namespace: string;
  /** Paths the file opens. */
  opens: readonly string[];
  /** Types the file opens with `open type`: their static members, nested types and union cases are in scope bare. */
  openTypes?: readonly string[];
  /** The full paths the opens name, read against what the project declares, with the line each is opened on. */
  openedPaths?: readonly { path: string; line: number }[];
  /** What each other name of a module stands for where the reference is: `Seq` for `S` after `module S = Seq`. */
  aliases?: ReadonlyMap<string, string>;
  /** Qualifiers the name is written with, aliases expanded: `Calc` in `Calc.helper`, `x` in `x.Add`. */
  qualifiers: readonly string[];
  /** How many type arguments the qualifier is written with: 2 for `V<string, int>.Success`. */
  qualifierTypeArguments: number;
}

/** Where a candidate is declared. */
export interface FsharpCandidateScope {
  /** Dotted path of the scopes and types around it. */
  container: string;
  /** `container` where a `module` declares it. */
  module?: string;
  /** Declared in a `module rec` or `namespace rec`, whose names are in scope from its top: the module's own among them. */
  recursive?: boolean;
  /** The path of the type that holds it, which tells `Log` from `Log<'a>` (`typePathOf`); its container when absent. */
  owner?: string;
  kind: string;
  /** Containers whose opening exposes it unqualified: its own, and what an `[<AutoOpen>]` chain adds. */
  holders: readonly string[];
  /** The `[<AutoOpen>]` modules among the scopes around it. */
  autoOpened: readonly string[];
  /** A class's `let` binding: in scope bare inside its type, where the type's members are not. */
  classLet?: boolean;
  /** A static member, which `open type` brings into scope bare. */
  isStatic?: boolean;
}

/**
 * The dotted path of the namespaces / modules / types around a node:
 * `Shop.Core::Calc::helper` → `Shop.Core.Calc`. Empty for a node declared at
 * the top of a script, outside any namespace or module.
 */
function fsharpContainerOf(qualifiedName: string): string {
  const segments = qualifiedName.split('::');
  return segments.slice(0, -1).join('.');
}

/** The module a file that declares no namespace or module puts its top level in, named after the file (`a.fsx` → `A`). */
function implicitModule(filePath: string): string {
  const stem = (filePath.split(/[\\/]/).pop() ?? '').replace(/\.[^.]*$/, '');
  return stem === '' ? '' : stem.charAt(0).toUpperCase() + stem.slice(1);
}

/** The container of an F# node, the implicit module of its file when it has none. */
function containerOfNode(node: Node, context: ResolutionContext): string {
  return joinPath(fileScopeOf(node.filePath, context).implicit, fsharpContainerOf(node.qualifiedName)) || implicitModule(node.filePath);
}

/**
 * A declaration's dotted path as F# writes it: a VB.NET project declares
 * everything inside its root namespace, and an F# file that names no
 * namespace or module declares everything inside its implicit one.
 */
function pathOfNode(node: Node, context: ResolutionContext): string {
  const path = node.qualifiedName.split('::').join('.');
  if (node.language === 'vbnet') return joinPath(vbRootNamespace(node.filePath, context), path);
  return node.language === 'fsharp' ? joinPath(fileScopeOf(node.filePath, context).implicit, path) : path;
}

/** The type parameters declaration `node` lists, as its own language reads it; null where the index does not say. */
function typeParametersListed(node: Node, context: ResolutionContext): readonly string[] | null {
  if (node.language === 'fsharp') return headOf(node, context).typeParameters?.names ?? null;
  return node.language === 'csharp' ? csharpTypeParametersOf(node, context) : null;
}

/** How many type parameters a type declares; null where the index does not say. */
export const typeParameterCountOf = (type: Node, context: ResolutionContext): number | null => typeParametersListed(type, context)?.length ?? null;

/** A type's path, told from its namesakes' by how many type parameters it has: `App.Log`, `` App.Log`1 ``. */
export const typePathOf = oncePerNode((type, context) => withTypeArguments(pathOfNode(type, context), typeParameterCountOf(type, context) ?? 0));

/** The type whose body `member` is written in, or null. */
function holdingType(member: Node, context: ResolutionContext): Node | null {
  const types = fileScopeOf(member.filePath, context).types.get(member.qualifiedName.slice(0, member.qualifiedName.lastIndexOf('::'))) ?? [];
  return types.find((t) => t.id !== member.id && containsPosition(t, member.startLine, member.startColumn)) ?? null;
}

/** The path of the type that holds `member`, as `typePathOf` writes it. */
function ownerPathOf(member: Node, context: ResolutionContext): string {
  const type = holdingType(member, context);
  return type ? typePathOf(type, context) : scopeOfCandidate(member, context).container;
}

/**
 * Of declarations that are types, or that a type holds, the ones a name
 * written with `count` type arguments means: those of the type declared with
 * as many. Written with none it means the type without type parameters where
 * there is one; else the arguments are left for F# to infer. `typeOf` gives
 * the type of each; one the index does not count stays.
 */
function ofTypeArguments(candidates: Node[], count: number, typeOf: (n: Node) => Node | null, context: ResolutionContext): Node[] {
  const counted = candidates.map((n) => {
    const type = typeOf(n);
    return { n, declared: type ? typeParameterCountOf(type, context) : null };
  });
  const fitting = counted.filter((c) => c.declared === null || c.declared === count).map((c) => c.n);
  return count === 0 && !counted.some((c) => c.declared === 0) ? candidates : fitting;
}

/** `A.B.C` → ['', 'A', 'A.B', 'A.B.C']: the scopes a name written in `A.B.C` can be relative to. */
const scopePrefixes = (container: string): string[] => ['', ...pathPrefixes(container)];

/**
 * The full paths a file's `open`s, in order, can name: each read relative to the
 * scopes around the reference, and to what the `open`s before it opened —
 * `open Shop` then `open Core` opens the module `Shop.Core` (F# refuses that
 * for a namespace, FS0893, so code that compiles names a module there).
 */
function openedPaths(
  prefixes: readonly string[],
  opens: readonly { name: string; line: number }[],
  declared?: ReadonlyMap<string, unknown>,
): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = [];
  // `namespace global` is around every file: `open Util` opens its module `Util`.
  const bases: string[] = [...prefixes, GLOBAL_NAMESPACE];
  for (const { name, line } of opens) {
    const reached = [...new Set(bases.map((base) => joinPath(base, name)))];
    // An `open` names one namespace or module: of the paths it could be, the ones the project
    // declares, else the path as written (a namespace outside the project, `open System.Text`).
    // Without the project's declarations at hand, every reading is kept, and none is built on.
    const opened = declared ? reached.filter((p) => declared.has(p)) : reached;
    // What the project declares under a path does not hide what the library has under the path as written.
    for (const path of new Set([...opened, name])) out.push({ path, line });
    if (declared) for (const path of opened) if (!bases.includes(path)) bases.push(path);
  }
  return out;
}

/**
 * The project's indexed F# files — by the language each was indexed as, so a
 * `codegraph.json` extension mapping counts — listed once per context: a
 * project without any pays nothing for F#.
 */
const fsharpFiles = oncePerProject((context): readonly string[] =>
  context.getFilePathsByLanguage?.('fsharp') ?? context.getNodesByKind('file').filter((n) => n.language === 'fsharp').map((n) => n.filePath));

/** Whether the project has F# code at all. */
export function hasFsharpFiles(context: ResolutionContext): boolean {
  return fsharpFiles(context).length > 0;
}

/** The F# declarations of the given kinds, read from the F# files alone. */
function fsharpNodesOfKinds(kinds: ReadonlySet<string>, context: ResolutionContext): Node[] {
  return fsharpFiles(context).flatMap((f) => context.getNodesInFile(f).filter((n) => n.language === 'fsharp' && kinds.has(n.kind)));
}

/** The namespaces and modules the project declares, by their paths, and the namespaces around them, which nothing need declare. */
const declaredScopes = oncePerProject((context): ReadonlyMap<string, readonly Node[]> => {
  const declared = [...context.getNodesByKind('namespace'), ...context.getNodesByKind('module')].filter((n) => SCOPED_LANGUAGES.has(n.language));
  const byPath = groupedBy(declared, (n) => pathOfNode(n, context));
  for (const path of [...byPath.keys()]) for (const around of pathPrefixes(path)) if (!byPath.has(around)) byPath.set(around, []);
  return byPath;
});

const RESOLVED_SCOPES = new WeakMap<object, { prefixes: string[]; opens: Set<string>; openTypes: Set<string> }>();

/**
 * The scopes around a reference and its opens, the latter also read relative to
 * those scopes (`open Core` in `namespace Shop`). They depend on where the
 * reference is, not on what it is written through: the scopes derived from one
 * (`{ ...scope, qualifiers }`) share its `openedPaths`, and the reading with it,
 * as do all places with the same around them (`openedPathsOf`).
 */
function resolvedScopes(ref: FsharpRefScope): { prefixes: string[]; opens: Set<string>; openTypes: Set<string> } {
  const key: object = ref.openedPaths ?? ref;
  const cached = RESOLVED_SCOPES.get(key);
  if (cached) return cached;
  const prefixes = scopePrefixes(ref.container);
  const opened = ref.openedPaths ?? openedPaths(prefixes, ref.opens.map((name) => ({ name, line: 0 })));
  const opens = new Set<string>(opened.map(({ path }) => path));
  // `open type T` names `T` as written, relative to the scopes around the reference and to what is opened.
  const openTypes = new Set<string>();
  for (const name of ref.openTypes ?? []) for (const base of [...prefixes, ...opens]) openTypes.add(joinPath(base, name));
  const resolved = { prefixes, opens, openTypes };
  RESOLVED_SCOPES.set(key, resolved);
  return resolved;
}

/**
 * Pure rule: can a name written as `ref` says mean a declaration placed as
 * `candidate` says? A type's own members are bare-visible inside it, in its file.
 */
export function isFsharpCandidateReachable(ref: FsharpRefScope, candidate: FsharpCandidateScope, sameFile = false): boolean {
  const c = candidate.container;
  if (c === '') return false;
  if (c === GLOBAL_NAMESPACE && ref.qualifiers.length === 0) return true;

  const { prefixes, opens, openTypes } = resolvedScopes(ref);
  const isMember = MEMBER_KINDS.has(candidate.kind);

  // What a qualifier can start from: the scopes around the reference, its opens, and
  // what an `[<AutoOpen>]` module opens in turn (`open Core` brings in `Core.Domain.AgentName`).
  const exposed = (path: string): boolean =>
    path === '' || path === GLOBAL_NAMESPACE || prefixes.includes(path) || opens.has(path) || (candidate.autoOpened.includes(path) && exposed(parentPath(path)));
  // A module is no name inside itself: F# enters it into the scope around it when it ends, unless that scope is recursive.
  // A type of the module's name shares its path: a name inside that type is not inside the module.
  const insideIt = candidate.module !== undefined && !candidate.recursive && sameFile &&
    isPathPrefix(candidate.module, ref.container) && !ref.typesAround?.includes(candidate.module);
  // Type arguments are written beside a type, no module: `V<string, int>.Success` is held by the `V` that takes as many.
  const holdsWritten = ref.qualifierTypeArguments === 0 || (candidate.module === undefined && typeArgumentsOf(candidate.owner ?? c) === ref.qualifierTypeArguments);
  if (ref.qualifiers.length > 0 && !insideIt && holdsWritten) {
    const through = (path: string, q: string): boolean => {
      if (path === q) return true;
      // `global.Shop.Prices` is the full path of what it names.
      if (isPathPrefix(GLOBAL_NAMESPACE, q)) return path === q.slice(GLOBAL_NAMESPACE.length + 1);
      return path.endsWith(`.${q}`) && exposed(path.slice(0, path.length - q.length - 1));
    };
    // A union case is written through its type (`Shape.Circle`) or through the module or
    // namespace its type is declared in (`Box.Circle`): its holders.
    const paths = candidate.kind === 'enum_member' ? [c, ...candidate.holders] : [c];
    // A method or a property that is not static is written on a value, never through its type.
    const onValueAlone = (candidate.kind === 'method' || candidate.kind === 'property') && candidate.isStatic !== true && candidate.classLet !== true;
    if (!onValueAlone && ref.qualifiers.some((q) => paths.some((path) => through(path, q)))) return true;
  }

  // What a type has is found by the type (`valuesNamed`), and a member of a value by the value's.
  if (ref.qualifiers.length > 0) return false;

  // Bare name: a member is never in scope — inside its own type too, where it is reached
  // through the self identifier (`this.M`) — but a class's `let` is, inside that type;
  // anything else only through an enclosing scope or an opened one.
  if (isMember) return (candidate.classLet === true && sameFile && isPathPrefix(c, ref.container) && (ref.typesAround === undefined || ref.typesAround.includes(c))) || (candidate.isStatic === true && openTypes.has(c));
  return openTypes.has(c) || candidate.holders.some((h) => h === GLOBAL_NAMESPACE || opens.has(h) || (isPathPrefix(h, ref.container) && !(h === candidate.module && ref.typesAround?.includes(h))));
}

/**
 * An F# declaration as .NET sees it, which is what another .NET language
 * writes: the namespace it is in; the module or type that holds it, where an
 * F# module is a static class; its metadata name — `<M>Module` for a module
 * beside a type of its name or one carrying
 * `[<CompilationRepresentation(ModuleSuffix)>]`, a `[<CompiledName>]`,
 * `New<Case>` for a union case with fields — without the type-parameter count
 * a generic type's metadata name ends in (``Wrapped`1``); and whether it is
 * static, as a module and everything it holds are.
 */
export interface DotnetDeclaration {
  /** The namespace it is declared in, `''` for the global one. */
  namespace: string;
  /** The module or type that holds it; null for one declared directly in a namespace. A file stands for the module its top level compiles into. */
  owner: Node | null;
  name: string;
  /** A type or a module, rather than a member of one. */
  isType: boolean;
  /** The type parameters .NET gives a type — a unit of measure is none; null for a member, and where the index does not say. */
  typeParameters: number | null;
  isStatic: boolean;
}

interface FileScope {
  /** Paths the file opens: `open X`. */
  opens: { node: Node; owner?: Node }[];
  /** Types the file opens: `open type X`. */
  openTypes: { node: Node; owner?: Node }[];
  /** Module abbreviations, with the lexical scope that owns them. */
  aliases: { node: Node; owner?: Node }[];
  /** Namespaces, modules and enums of the file by their qualified name. */
  scopes: Map<string, Node>;
  /** What the file declares, by its qualified name. */
  qualified: ReadonlyMap<string, readonly Node[]>;
  /** The types of the file, which can share a qualified name, by it. */
  types: Map<string, Node[]>;
  /** The same by dotted path: a file-level `module A.B.C` is one segment of the qualified name. */
  byPath: Map<string, Node>;
  /**
   * Qualified names of the file's types whose cases are written through them:
   * .NET-style enums and unions marked `[<RequireQualifiedAccess>]`. A module
   * of the type's name shares its qualified name, and its attributes are its own.
   */
  requireQualified: Set<string>;
  /** The implicit module that is around everything the file declares, `''` where the file names a namespace or module of its own. */
  implicit: string;
}

function containsPosition(node: Node, line: number, column: number): boolean {
  return (line > node.startLine || (line === node.startLine && column >= node.startColumn)) &&
    (line < node.endLine || (line === node.endLine && column <= node.endColumn));
}

/** An open or abbreviation applies only after its declaration, inside its owner. */
function importApplies(entry: { node: Node; owner?: Node }, ref: UnresolvedRef): boolean {
  return (ref.line > entry.node.endLine || (ref.line === entry.node.endLine && ref.column >= entry.node.endColumn)) &&
    (!entry.owner || containsPosition(entry.owner, ref.line, ref.column));
}

/**
 * Whether F# file `file`, which declares `nodesInFile`, names no namespace or
 * module at its top: it declares something outside every one, or a module after
 * another has ended. Only a script and the last file of a project may; in any
 * other the tree lost the name.
 */
function namesNoModule(file: string, nodesInFile: readonly Node[], context: ResolutionContext): boolean {
  if (nodesInFile.some((n) => n.kind === 'namespace')) return false;
  if (!/\.fsx$/i.test(file)) {
    const order = compileOrderOf(file, context);
    if (order && order.get(file) !== order.size - 1) return false;
  }
  const top = nodesInFile.filter((n) => n.language === 'fsharp' && DOTNET_KINDS.has(n.kind) && !n.qualifiedName.includes('::'));
  const modules = top.filter((n) => n.kind === 'module');
  return modules.length < top.length || modules.some((m) => modules.some((n) => n.startLine > m.endLine));
}

/** What a file says about names, read once per resolution context. */
const fileScopeOf = oncePerName((filePath, context): FileScope => {
  const nodes = context.getNodesInFile(filePath);
  const scope: FileScope = {
    opens: [], openTypes: [], aliases: [], scopes: new Map(), qualified: groupedBy(nodes, (n) => n.qualifiedName),
    types: groupedBy(nodes.filter((n) => TYPE_DEFINITION_KINDS.has(n.kind)), (n) => n.qualifiedName), byPath: new Map(), requireQualified: new Set(), implicit: '',
  };
  if (namesNoModule(filePath, nodes, context)) scope.implicit = implicitModule(filePath);
  const isContainer = (n: Node): boolean => n.kind === 'module' || n.kind === 'namespace';
  for (const n of nodes) {
    const qualifiedCases = n.kind === 'enum' || (n.kind === 'union' && hasAttribute(n, 'RequireQualifiedAccess'));
    if (qualifiedCases) scope.requireQualified.add(n.qualifiedName);
    if (n.kind === 'module' || n.kind === 'enum' || n.kind === 'namespace') {
      scope.scopes.set(n.qualifiedName, n);
      scope.byPath.set(joinPath(scope.implicit, n.qualifiedName.split('::').join('.')), n);
    }
    if (n.kind !== 'import') continue;
    // Import qualifiedName deliberately names its target, so recover the
    // lexical owner from source ranges rather than that qualifiedName.
    const owner = nodesAroundLineIn(nodes, n.startLine).filter((c) => isContainer(c) && containsPosition(c, n.startLine, n.startColumn))
      .sort((a, b) => b.startLine - a.startLine || b.startColumn - a.startColumn)[0];
    if (n.signature) scope.aliases.push({ node: n, owner });
    else if (n.decorators?.includes('type')) scope.openTypes.push({ node: n, owner });
    // `#load "a.fsx"` is an import node too, but names a file, not a scope.
    else if (!/[.]fsx?$/i.test(n.name)) scope.opens.push({ node: n, owner });
  }
  return scope;
});

const isAutoOpen = (module: Node | undefined): boolean => module?.kind === 'module' && hasAttribute(module, 'AutoOpen');

/**
 * The namespace a node's file declares it in. `namespace A.B` is `A.B`; a
 * top-level `module A.B` sits in namespace `A`, and a bare `module M` in none.
 */
function declaredNamespace(node: Node, context: ResolutionContext): string {
  const head = node.qualifiedName.split('::')[0] ?? '';
  const scope = fileScopeOf(node.filePath, context).scopes.get(head);
  const dot = scope ? scope.name.lastIndexOf('.') : -1;
  return !scope || scope.kind === 'enum' ? '' : scope.kind === 'namespace' ? scope.name : dot > 0 ? scope.name.slice(0, dot) : '';
}

/** A place by what decides what is open there: the scopes around it, and the `open`s before it. */
interface OpenedPlace {
  container: string;
  opens: readonly { name: string; line: number }[];
  openTypes: readonly string[];
}

/** The `openedPaths` of a place: one list for all places that are the same, which what is read of it is kept by. */
const openedPathsOf = oncePer(
  ({ container, opens, openTypes }: OpenedPlace) => JSON.stringify([container, openTypes, opens.map(({ name, line }) => [name, line])]),
  ({ container, opens }, context) => openedPaths(scopePrefixes(container), opens, declaredScopes(context)));

/** What a reference says about where it is written, read once for all of its candidates. */
const REF_SCOPES = new WeakMap<UnresolvedRef, FsharpRefScope>();

function scopeOfRef(ref: UnresolvedRef, context: ResolutionContext): FsharpRefScope {
  const cached = REF_SCOPES.get(ref);
  if (cached) return cached;
  const file = fileScopeOf(ref.filePath, context);
  const from = context.getNodeById?.(ref.fromNodeId) ?? context.getNodesInFile(ref.filePath).find((n) => n.id === ref.fromNodeId);
  // A scope is the one its own contents sit in; what is written at the top of a file sits in its implicit module.
  const container = !from || from.kind === 'file'
    ? implicitModule(ref.filePath)
    : OWN_SCOPE_KINDS.has(from.kind)
      ? pathOfNode(from, context)
      : containerOfNode(from, context);
  const opens = file.opens.filter((entry) => importApplies(entry, ref)).map(({ node }) => ({ name: node.name, line: node.endLine }));
  const openTypes = file.openTypes.filter((entry) => importApplies(entry, ref)).map(({ node }) => node.name);
  const aliases = new Map(file.aliases.filter((entry) => importApplies(entry, ref)).map(({ node }) => [node.name, node.signature!]));
  const scope: FsharpRefScope = {
    filePath: ref.filePath,
    line: ref.line,
    column: ref.column,
    holder: writtenOf(ref, context)?.place.holder,
    container,
    typesAround: from ? typesAround(from, file) : [],
    namespace: from && from.kind !== 'file' ? declaredNamespace(from, context) : '',
    opens: opens.map(({ name }) => name),
    openTypes,
    openedPaths: openedPathsOf({ container, opens, openTypes }, context),
    aliases,
    qualifiers: [],
    qualifierTypeArguments: 0,
  };
  REF_SCOPES.set(ref, scope);
  return scope;
}

/** The paths of the types of `file` that `node` is, or is declared in. */
function typesAround(node: Node, file: FileScope): string[] {
  const segments = node.qualifiedName.split('::');
  return segments
    .map((_, i) => segments.slice(0, i + 1))
    .filter((path) => file.types.get(path.join('::'))?.some((type) => type.id === node.id || containsPosition(type, node.startLine, node.startColumn)))
    .map((path) => joinPath(file.implicit, path.join('.')));
}

/** `path`, as it is written where `scope` is, with what its first name stands for where that is another name of a module. */
function withoutAlias(path: readonly string[], scope: FsharpRefScope): readonly string[] {
  const target = scope.aliases?.get(path[0] ?? '');
  return target === undefined ? path : [...target.split('.'), ...path.slice(1)];
}

/** `scope` for another name written there: one through `path`, which names a module or a type (see `withTypeArguments`); a bare one where it is empty. */
function atPath(scope: FsharpRefScope, path: string): FsharpRefScope {
  return { ...scope, qualifiers: path === '' ? [] : [withoutTypeArguments(withoutAlias(path.split('.'), scope).join('.'))], qualifierTypeArguments: typeArgumentsOf(path) };
}

/** The extensions in scope of the type outside the project that the path `type` names. */
function ownersExtending(type: string, scope: FsharpRefScope, context: ResolutionContext): string[] {
  const named = libraryEntityNamed(type, openedAt(scope, context));
  return membersOwners([], [named ? nameExtended(named.entity) : lastSegmentOf(type)], scope, context);
}

/** The paths of `types`, of what they inherit or implement, and of the extensions in scope of those and of the types outside the project written `outside`. */
function membersOwners(types: Node[], outside: readonly string[], scope: FsharpRefScope, context: ResolutionContext): string[] {
  const { nodes, identities, outsideNames, known } = ancestorsOf(types, context);
  const inLibrary = known.flatMap((base) => libraryEntityOf(base) ?? []);
  // `type System.String with member s.Shout() = …` adds members to a type, a project's or not,
  // and to every type that inherits it, where the extension is in scope.
  const extended = new Set([
    ...outside, ...nodes.map((type) => nameToExtend(type, context)), ...outsideNames, ...namesToExtend(inLibrary), 'Object',
  ]);
  const own = new Set(nodes.map((type) => type.id));
  return [...new Set([...identities, ...[...extended].flatMap((name) => visibleExtensions(name, scope, context, own))])];
}

/** The name an extension of the library's `entity` is written with: of a number with a unit of measure, the number's. */
function nameExtended(entity: LibraryEntity): string {
  const extended = entity.unmeasured?.is === 'named' ? entity.unmeasured.entity : entity;
  return withTypeArguments(extended.name, extended.typeParameters);
}

/** The names an extension of a type of the library that `entities` are, inherit or implement is written with. */
function namesToExtend(entities: readonly LibraryEntity[]): string[] {
  return [...new Set(entities.flatMap((entity) => [...withTypesAbove(entity)]))].map(nameExtended);
}

/** The name an extension of `type` is written with: of an abbreviation (`type Rows = seq<int>`), what it stands for. */
function nameToExtend(type: Node, context: ResolutionContext): string {
  const meant = type.kind === 'type_alias' ? declaredType([type], context) : null;
  return meant?.is === 'outside' || meant?.is === 'known' ? lastSegmentOf(meant.name) : withTypeArguments(type.name, typeParameterCountOf(type, context) ?? 0);
}

/** Declarations a path can stand for as a value: what they hold, or what a call of them returns, is their `returnType`. */
const VALUE_KINDS: ReadonlySet<string> = new Set(['function', 'method', 'property', 'field', 'variable', 'constant', 'enum_member']);

/** What a name is read as: a value, or what a pattern matches. */
type ReadAs = 'value' | 'pattern';

/** Whether `n` is what a name there can mean: in a pattern a case, a constant or an exception; as a value none of an active pattern's cases, but in the pattern's own definition, which returns it. */
function isReadAs(n: Node, as: ReadAs, scope: FsharpRefScope, context: ResolutionContext): boolean {
  if (as === 'pattern') return n.kind === 'enum_member' || n.kind === 'constant';
  const pattern = VALUE_KINDS.has(n.kind) ? activePatternOf(n, context) : null;
  return VALUE_KINDS.has(n.kind) && (pattern === null || (pattern.filePath === scope.filePath && containsPosition(pattern, scope.line ?? 0, scope.column ?? 0)));
}

/** The declarations a value written `name` alone can mean where `scope` is. */
function valuesInScope(name: string, scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const at = atPath(scope, '');
  const found = declarationsInReach(name, at, context).filter((n) => n.language === 'fsharp' && isReadAs(n, 'value', scope, context) && isNamed(n, at, context));
  return latestVisible(found, at, context, libraryAt([name], scope, context));
}

/**
 * The members named `name` a call on a value of one of `types` can reach: the nearest type's, with those the
 * extensions in scope add to it (`type T with …`), and with a method
 * each method of the name the value inherits that no nearer one hides or overrides (F# language
 * specification, "Name Resolution for Members").
 */
function membersCalled(name: string, types: readonly Node[], how: 'onValue' | 'onType' | 'either', scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const { members: all, depthOf, owners } = membersThroughBases(name, types, scope, context);
  const isMeant = (n: Node): boolean => how === 'either' || (n.isStatic === true) === (how === 'onType');
  const isMethod = (n: Node): boolean => n.kind === 'method';
  const members = all.filter(isMeant);
  const hiding = all.filter((n) => isMethod(n) && !isMeant(n));
  const nearest = Math.min(...members.map(depthOf));
  const near = members.filter((n) => depthOf(n) === nearest);
  if ((near.length === members.length && hiding.length === 0) || !near.every(isMethod)) return near;
  return methodsOf({ members: members.filter(isMethod), hiding, owners }, context).flatMap((alternatives) => alternatives.map((method) => method.node));
}

/** What a class implements is reached through the interface: of `members`, those a class declares as its own or inherits, where there is one. */
function ofTheClassItself(members: Node[], context: ResolutionContext): Node[] {
  const own = members.filter((n) => headOf(n, context).implementsInterface !== true);
  return own.length > 0 ? own : members;
}

/** The members named `name` of `types` and of what they inherit, with how far up each is declared and the types looked through, nearest first. */
function membersThroughBases(name: string, types: readonly Node[], scope: FsharpRefScope, context: ResolutionContext): { members: Node[]; depthOf: (n: Node) => number; owners: string[] } {
  const { nodes, identities } = ancestorsOf(types, context);
  const depths = new Map([...identities].map((owner, depth) => [owner, depth]));
  const own = new Set(nodes.map((type) => type.id));
  for (const type of nodes) {
    const depth = depths.get(typePathOf(type, context));
    if (depth === undefined) continue;
    for (const extension of visibleExtensions(nameToExtend(type, context), scope, context, own)) if (!depths.has(extension)) depths.set(extension, depth);
  }
  const depthOf = (n: Node): number => depths.get(ownerPathOf(n, context)) ?? Number.MAX_SAFE_INTEGER;
  const members = ofTheClassItself(declarationsThrough(name, [], [...depths.keys()], context).filter((n) => MEMBER_KINDS.has(n.kind) && isSeenFrom(n, scope, context)), context);
  return { members, depthOf, owners: [...depths].sort((a, b) => a[1] - b[1]).map(([owner]) => owner) };
}

/** The project types a value, function or member yields, read where it is declared; a union case yields its union. */
function resultTypes(value: Node, context: ResolutionContext): Node[] {
  if (value.kind === 'enum_member') {
    const union = holdingType(value, context);
    return union?.kind === 'union' ? [union] : [];
  }
  const type = typeOfValue(value, context);
  return type.is === 'declared' ? [...type.declarations] : [];
}

/** The scope a declaration is written in, as for a name written at its own position: what its file opens there. */
const scopeAtNode = oncePerNode((node, context) => scopeOfRef({
  fromNodeId: node.id,
  referenceName: '',
  referenceKind: 'references',
  line: node.startLine,
  column: node.startColumn,
  filePath: node.filePath,
  language: 'fsharp',
}, context));

/** Whether the `open` on a line of the file a name is read in is one to go by. */
type OpenCounts = (line: number) => boolean;

const EVERY_OPEN: OpenCounts = () => true;

/**
 * The line `path` was last opened on before the code `scope` is of, by an `open` that `counts`, read relative to
 * the scopes around it; -1 where it was not.
 */
function openedLineOf(path: string, scope: FsharpRefScope, counts: OpenCounts = EVERY_OPEN): number {
  return Math.max(-1, ...(scope.openedPaths ?? []).filter((o) => o.path === path && counts(o.line)).map((o) => o.line));
}

/**
 * Whether a node is a method called on a value of its first parameter's type: an F# static member marked
 * `[<Extension>]`, a C# static method whose first parameter is written `this`.
 */
export function isExtensionMethod(node: Node, context: ResolutionContext): boolean {
  if (node.kind !== 'method' || node.isStatic !== true) return false;
  if (node.language === 'csharp') return csharpMethodOf(node, context)?.extends === true;
  return node.language === 'fsharp' && hasAttribute(node, 'Extension');
}

/**
 * The paths of the type extensions a reference can see of the type named
 * `name`, written with its type arguments. An extension is of the type its
 * name means where it is written: one that means a project type is of no
 * other type of that name, so where `of` tells the project types asked for,
 * it is left out unless it extends one of them.
 */
function visibleExtensions(name: string, scope: FsharpRefScope, context: ResolutionContext, of?: ReadonlySet<string>): string[] {
  const simple = withoutTypeArguments(name);
  const local = atPath(scope, '');
  const extensions = (extensionsByName(context).get(simple) ?? [])
    .filter((n) => isNamed(n, local, context))
    .filter((n) => {
      if (!of) return true;
      const extended = extendedType(n, context);
      if (!extended) return true;
      const meant = declaredType([extended], context);
      return of.has(extended.id) || (meant.is === 'declared' && meant.declarations.some((d) => of.has(d.id)));
    });
  return ofTypeArguments(extensions, typeArgumentsOf(name), (n) => n, context).map((n) => typePathOf(n, context));
}

/** The project's F# type extensions by the simple name of the type they extend. */
const extensionsByName = oncePerProject((context) => groupedBy(fsharpNodesOfKinds(new Set(['class']), context).filter(isTypeExtension), (n) => lastSegmentOf(n.name)));

/** The types the project declares under `name`, whatever is in scope: a name thousands of values share is read through once. */
const typesNamed = oncePerName((name, context): Node[] =>
  context.getNodesByName(name).filter((n) => SCOPED_LANGUAGES.has(n.language) && TYPE_DEFINITION_KINDS.has(n.kind) && !isTypeExtension(n)));

/**
 * The project types a type path written at a reference (see `withTypeArguments`) can mean, by F#'s scope rules for
 * that reference; `holding` where the path is of an expression and that name follows it. None where F# reads the
 * path as a type or a module of the library.
 */
function reachableTypes(written: string, scope: FsharpRefScope, context: ResolutionContext, holding?: string): Node[] {
  const path = withoutTypeArguments(written);
  const name = lastSegmentOf(path);
  const qualifier = path.length > name.length ? path.slice(0, path.length - name.length - 1) : '';
  const local = atPath(scope, qualifier);
  const named = typesNamed(name, context).filter((n) => isNamed(n, local, context));
  const taking = typesWrittenWith(named, typeArgumentsOf(written), context);
  if (taking.length === 0) return taking;
  const sameName = libraryEntityNamed(written, openedAt(scope, context));
  const latest = latestVisible(taking, local, context, sameName);
  if (holding === undefined) return latest;
  const held = libraryAt([...written.split('.'), holding], scope, context);
  if (held?.through === 'modules') return [];
  if (!held && latest.length === taking.length) return latest;
  // Before a dot F# asks each type of the name, the latest first, for what follows, and reads the path through the first that has it.
  const holds = (type: Node): boolean => {
    const { byHolder, byOwner } = declarationsNamed(holding, context);
    // What a type holds: its cases, and the members of it, of what it inherits and of the extensions of either in scope.
    return (byHolder.get(pathOfNode(type, context)) ?? []).length > 0 || membersOwners([type], [], scope, context).some((owner) => (byOwner.get(owner) ?? []).length > 0);
  };
  if (latest.some(holds)) return latest;
  const holders = taking.filter(holds);
  if (held) return latestVisible(holders, local, context, { line: held.line });
  return holders.length > 0 ? latestVisible(holders, local, context) : latest;
}

/**
 * Whether a type's name alone is what an expression reads, ahead of a value
 * of that name that came into scope before it: a class or a struct is, a
 * struct record and a struct union among them, and another name of one. An
 * interface, a record and a union are read only where nothing else has the name.
 */
function namesItselfInExpressions(type: Node, context: ResolutionContext): boolean {
  const isStruct = hasAttribute(type, 'Struct');
  switch (type.kind) {
    case 'interface': return false;
    case 'union': return isStruct;
    case 'class': return isStruct || kindOfType(type) !== 'record';
    case 'type_alias': {
      const meant = resolved(projectTypeOf([type], null, context));
      if (meant.is === 'library') return libraryTypeNamesItself(meant.entity);
      return meant.is === 'project' && meant.declarations.some((d) => d.id !== type.id && namesItselfInExpressions(d, context));
    }
    default: return true;
  }
}

/**
 * The containers whose opening exposes an F# candidate unqualified: the one it
 * is declared in — for a union case, the one its type is declared in — and,
 * while that is an `[<AutoOpen>]` module, the one around it. A case of a
 * .NET-style `enum` or of a union marked `[<RequireQualifiedAccess>]` is
 * written through its type everywhere but in the type's own definition.
 */
function holdersOf(candidate: Node, file: FileScope, context: ResolutionContext): string[] {
  const segments = candidate.qualifiedName.split('::').slice(0, -1);
  if (candidate.kind === 'enum_member') {
    const owner = segments.join('::');
    if (file.requireQualified.has(owner)) return [joinPath(file.implicit, segments.join('.'))];
    segments.pop();
  }
  // An AutoOpen module opens into the scope around it.
  return openedInto(joinPath(file.implicit, segments.join('.')) || containerOfNode(candidate, context), file);
}

/** `path` and the scopes its contents are opened into: the one around it while it is an `[<AutoOpen>]` module, and so on outwards. */
function openedInto(path: string, file: FileScope): string[] {
  const holders = [path];
  while (path !== '' && isAutoOpen(file.byPath.get(path))) {
    path = parentPath(path);
    if (path !== '') holders.push(path);
  }
  return holders;
}

/** The `[<AutoOpen>]` modules among the scopes an F# candidate is declared in. */
function autoOpenedAround(candidate: Node, file: FileScope): string[] {
  const segments = candidate.qualifiedName.split('::').slice(0, -1);
  const found: string[] = [];
  for (let i = 1; i <= segments.length; i++) {
    if (isAutoOpen(file.scopes.get(segments.slice(0, i).join('::')))) found.push(joinPath(file.implicit, segments.slice(0, i).join('.')));
  }
  return found;
}

/** A metadata name without the type-parameter count a generic type's ends in: ``Wrapped`1`` is `Wrapped`. */
function withoutTypeParameterCount(metadataName: string): string {
  const tick = metadataName.lastIndexOf('`');
  if (tick <= 0 || tick === metadataName.length - 1) return metadataName;
  for (let i = tick + 1; i < metadataName.length; i++) {
    const c = metadataName.charCodeAt(i);
    if (c < 48 || c > 57) return metadataName;
  }
  return metadataName.slice(0, tick);
}

/** The name a `[<CompiledName>]` gives a declaration, as another language writes it. */
function compiledNameOf(node: Node): string | null {
  const [name] = attributeArguments(node, 'CompiledName') ?? [];
  return name === undefined ? null : withoutTypeParameterCount(name);
}

/** The kinds of F# declaration an assembly can show another. */
const DOTNET_KINDS: ReadonlySet<string> = new Set([
  'module', 'class', 'struct', 'interface', 'union', 'enum',
  'function', 'method', 'property', 'field', 'variable', 'constant', 'enum_member',
]);

/** The name .NET gives an F# declaration (see `DotnetDeclaration`). */
function dotnetNameOf(node: Node, context: ResolutionContext): string {
  const given = compiledNameOf(node) ?? unionCaseDotnetName(node, context);
  if (given !== null) return given;
  if (node.kind !== 'module') return node.name;
  // `module A.B.C` at the top of a file is module `C` of namespace `A.B`.
  const own = node.qualifiedName.includes('::') ? node.name : lastSegmentOf(node.name);
  return hasModuleSuffix(node, context) ? `${own}Module` : own;
}

/** Whether an F# file compiles its top level into a module named after the file. A script is no part of an assembly. */
function hasImplicitModule(file: string, context: ResolutionContext): boolean {
  return !/\.fsx$/i.test(file) && fileScopeOf(file, context).implicit !== '';
}

/**
 * F# declaration `node` as .NET sees it (see `DotnetDeclaration`); null for
 * what no other assembly can name: what F# erases (a type abbreviation) or
 * compiles under another type (a type extension), what is `private` or
 * `internal`, what a type has only as an interface's member (F# implements
 * every one explicitly), and the top of a script.
 */
export const fsharpDotnetDeclaration = oncePerNode(readDotnetDeclaration);

function readDotnetDeclaration(node: Node, context: ResolutionContext): DotnetDeclaration | null {
  if (node.language !== 'fsharp') return null;
  if (node.kind === 'file') {
    return hasImplicitModule(node.filePath, context)
      ? { namespace: '', owner: null, name: implicitModule(node.filePath), isType: true, typeParameters: 0, isStatic: true }
      : null;
  }
  if (!DOTNET_KINDS.has(node.kind) || isTypeExtension(node)) return null;
  if (isAssemblyInternal(node, context) || headOf(node, context).implementsInterface) return null;
  const segments = node.qualifiedName.split('::').slice(0, -1);
  const namespace: string[] = [];
  let owner: Node | null = null;
  if (segments.length === 0) {
    // Outside any namespace or module: in the module the file's top level compiles into.
    if (hasImplicitModule(node.filePath, context)) owner = context.getNodesInFile(node.filePath).find((n) => n.kind === 'file') ?? null;
    else if (node.kind === 'module') namespace.push(...node.name.split('.').slice(0, -1));
    if (!owner && node.kind !== 'module') return null;
  }
  const { types, qualified: declared } = fileScopeOf(node.filePath, context);
  let qualified = '';
  for (const segment of segments) {
    qualified = qualified === '' ? segment : `${qualified}::${segment}`;
    // A type and a module of one name share a qualified name: the one around the declaration is meant.
    const around = (declared.get(qualified) ?? []).filter((n) => n.id !== node.id && containsLine(n, node.startLine));
    const scope = around.find((n) => n.kind === 'namespace' || n.kind === 'module') ?? around[0];
    if (!scope) return null;
    if (scope.kind === 'namespace') {
      if (segment !== GLOBAL_NAMESPACE) namespace.push(...segment.split('.'));
    } else if (scope.kind === 'module') {
      // `module A.B.C` at the top of a file is module `C` of namespace `A.B`.
      if (owner === null) namespace.push(...segment.split('.').slice(0, -1));
      owner = scope;
    } else if (isTypeExtension(scope)) {
      // What an extension in the type's own file adds is the type's; what one elsewhere adds, no other language can name.
      const extended = types.get(qualified)?.find((n) => TYPE_DEFINITION_KINDS.has(n.kind) && !isTypeExtension(n));
      if (!extended) return null;
      owner = extended;
    } else {
      owner = scope;
    }
  }
  // What holds it must itself be nameable.
  if (owner && owner.kind !== 'file' && !fsharpDotnetDeclaration(owner, context)) return null;
  const isType = TYPE_KINDS.has(node.kind);
  return {
    namespace: namespace.join('.'),
    owner,
    name: dotnetNameOf(node, context),
    isType,
    typeParameters: !isType ? null : node.kind === 'module' ? 0 : (headOf(node, context).typeParameters?.compiled ?? null),
    isStatic: node.kind === 'module' || (!isType && (!MEMBER_KINDS.has(node.kind) || node.isStatic === true)),
  };
}

interface DotnetNames {
  /** Every name .NET gives an F# declaration, and every part of an F# namespace's path. */
  names: Set<string>;
  /** The declarations .NET names otherwise than F# does, by that name. */
  renamed: Map<string, Node[]>;
  /** The namespaces F# declares and those around them, by dotted path. */
  namespaces: Set<string>;
  /** The `namespace` declarations of each path. */
  namespaceNodes: Map<string, Node[]>;
  /** The files that declare something in each namespace of `namespaces`, or in one inside it. */
  namespaceFiles: Map<string, Set<string>>;
}

const dotnetNames = oncePerProject((context): DotnetNames => {
  const index: DotnetNames = { names: new Set(), renamed: new Map(), namespaces: new Set(), namespaceNodes: new Map(), namespaceFiles: new Map() };
  const addNamespace = (path: string, file: string): void => {
    for (const prefix of scopePrefixes(path)) {
      if (prefix === '') continue;
      index.namespaces.add(prefix);
      let files = index.namespaceFiles.get(prefix);
      if (!files) index.namespaceFiles.set(prefix, (files = new Set()));
      files.add(file);
    }
    for (const part of path.split('.')) if (part !== '') index.names.add(part);
  };
  for (const file of fsharpFiles(context)) {
    for (const n of context.getNodesInFile(file)) {
      if (n.kind === 'namespace') {
        if (n.name === GLOBAL_NAMESPACE) continue;
        addNamespace(n.name, file);
        index.namespaceNodes.set(n.name, [...(index.namespaceNodes.get(n.name) ?? []), n]);
        continue;
      }
      if (n.kind === 'module' && !n.qualifiedName.includes('::')) addNamespace(parentPath(n.name), file);
      const name = n.kind === 'file' ? (hasImplicitModule(file, context) ? implicitModule(file) : null) : DOTNET_KINDS.has(n.kind) ? dotnetNameOf(n, context) : null;
      if (name === null) continue;
      index.names.add(name);
      if (name !== n.name) index.renamed.set(name, [...(index.renamed.get(name) ?? []), n]);
    }
  }
  return index;
});

/** Whether `name` is one .NET gives some F# declaration, or a part of an F# namespace's path. */
export function isFsharpDotnetName(name: string, context: ResolutionContext): boolean {
  return dotnetNames(context).names.has(name);
}

/** The F# declarations another assembly names `name`. */
export function fsharpDeclarationsNamed(name: string, context: ResolutionContext): Node[] {
  const written = context.getNodesByName(name).filter((n) => n.language === 'fsharp');
  return [...written, ...(dotnetNames(context).renamed.get(name) ?? [])].filter((n) => fsharpDotnetDeclaration(n, context)?.name === name);
}

/** The same by the id of what holds each in .NET: a type, or the class a module compiles to. */
const fsharpMembersByOwner = oncePerName((name, context) => groupedBy(fsharpDeclarationsNamed(name, context), (n) => fsharpDotnetDeclaration(n, context)?.owner?.id));

/** The F# declarations another assembly names `name` in F# type or module `owner`. */
export function fsharpMembersNamed(name: string, owner: Node, context: ResolutionContext): readonly Node[] {
  return fsharpMembersByOwner(name, context).get(owner.id) ?? [];
}

/** The namespaces F# declares and those around them, by dotted path. */
export function fsharpNamespaces(context: ResolutionContext): ReadonlySet<string> {
  return dotnetNames(context).namespaces;
}

/** The F# files that declare something in namespace `path` or in one inside it. */
export function fsharpNamespaceFiles(path: string, context: ResolutionContext): ReadonlySet<string> {
  return dotnetNames(context).namespaceFiles.get(path) ?? new Set();
}

/** The F# declarations of namespace `path`, in the order of their files. */
export function fsharpNamespaceNodes(path: string, context: ResolutionContext): Node[] {
  return [...(dotnetNames(context).namespaceNodes.get(path) ?? [])].sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : a.startLine - b.startLine));
}

/** The project types a read or a call of F# declaration `value` gives, as F# reads its declared type where it is written. */
export function fsharpResultTypes(value: Node, context: ResolutionContext): Node[] {
  return resultTypes(value, context);
}

/**
 * A union case as .NET sees it: a case with fields is built by the union type's
 * static method `New<Case>` (`Shape.NewCircle(r)`), a case without one is the
 * static property of its own name (`Shape.Empty`). Null for anything else.
 */
function unionCaseDotnetName(candidate: Node, context: ResolutionContext): string | null {
  if (candidate.kind !== 'enum_member') return null;
  const owner = candidate.qualifiedName.slice(0, candidate.qualifiedName.lastIndexOf('::'));
  if (!fileScopeOf(candidate.filePath, context).types.get(owner)?.some((n) => n.kind === 'union')) return null;
  return candidate.signature ? `New${candidate.name}` : candidate.name;
}

/**
 * Whether .NET names F# module `module` `<M>Module`: it carries
 * `[<CompilationRepresentation(ModuleSuffix)>]`, or a type of the same name is
 * declared beside it, which since F# 4.1 adds the suffix on its own.
 */
function hasModuleSuffix(module: Node, context: ResolutionContext): boolean {
  return attributeArguments(module, 'CompilationRepresentation')?.some((a) => lastSegmentOf(a) === 'ModuleSuffix') === true ||
    fileScopeOf(module.filePath, context).types.get(module.qualifiedName)?.some((n) => TYPE_DEFINITION_KINDS.has(n.kind)) === true;
}

function containsLine(node: Node, line: number): boolean {
  return node.startLine <= line && (node.endLine ?? node.startLine) >= line;
}

/** A declaration with its place among those of its name, whose order is kept. */
interface Placed {
  node: Node;
  place: number;
}

/** The declarations of one name, by what an F# name can reach each through. */
interface NamedDeclarations {
  /** Those a bare name can mean, all but members written on a type or a value, by the path of each scope that holds one: its own, and the ones a union case is written in. */
  bareIn: Map<string, Placed[]>;
  /** By each ending of the path of what holds them: `helper` of `Shop.Calc.helper` under `Calc` and `Shop.Calc`. */
  byHolder: Map<string, Placed[]>;
  /** Members, and the cases of unions and enums, by the path of their type (`typePathOf`). */
  byOwner: Map<string, Placed[]>;
}

/** A `type A = B` (see `LoneCase`) with what F# reads it as where it is written. */
export interface LoneCaseReading {
  /** The declaration of `A`, as the index has it. */
  type: Node;
  /** The case `B`, as the extractor has it; more than one where an `#if` chooses between them. */
  cases: readonly Node[];
  /** Whether a type of the name is in scope there, which makes `A` another name of it and declares no case. */
  namesType: boolean;
}

/** Every `LoneCase` the project writes, read as F# reads it. */
export function loneCaseReadings(context: ResolutionContext): LoneCaseReading[] {
  return [...groupedBy(readLoneCases(context.getProjectRoot()), (lone) => lone.type)].flatMap(([id, written]) => {
    const cases = written.map((lone) => lone.case);
    const type = context.getNodesInFile(cases[0]!.filePath).find((n) => n.id === id);
    return type ? [{ type, cases, namesType: cases.some((one) => namesTypeInScope(one.name, type, context)) }] : [];
  });
}

/** Whether `name`, the `B` of `type A = B`, is a type where the declaration `type` of `A` is written. */
function namesTypeInScope(name: string, type: Node, context: ResolutionContext): boolean {
  const meant = writtenTypeAt({ kind: 'name', name }, scopeAtNode(type, context), false, context);
  return meant.is === 'declared' || meant.is === 'known';
}

/**
 * The declarations named `name`, told apart once: a method name such as `Run`
 * has one in every other type, and each use of it can only mean its own type's.
 */
const declarationsNamed = oncePerName((name, context): NamedDeclarations => {
  const bareIn: Array<[string, Placed]> = [];
  const byHolder: Array<[string, Placed]> = [];
  const byOwner: Array<[string, Placed]> = [];
  context.getNodesByName(name).forEach((node, place) => {
    if (!SCOPED_LANGUAGES.has(node.language) || NON_SYMBOL_KINDS.has(node.kind)) return;
    const scope = scopeOfCandidate(node, context);
    const isMember = MEMBER_KINDS.has(node.kind);
    if (!isMember || scope.classLet === true || scope.isStatic === true || scope.container === GLOBAL_NAMESPACE) {
      for (const path of new Set([scope.container, ...scope.holders])) bareIn.push([path, { node, place }]);
    }
    const holders = node.kind === 'enum_member' ? [scope.container, ...scope.holders] : [scope.container];
    for (const holder of new Set(holders.flatMap(pathEndings))) byHolder.push([holder, { node, place }]);
    if (isMember || node.kind === 'enum_member') byOwner.push([scope.owner ?? scope.container, { node, place }]);
  });
  return { bareIn: grouped(bareIn), byHolder: grouped(byHolder), byOwner: grouped(byOwner) };
});

/**
 * The declarations a bare `name` can mean where `scope` is: those in a scope
 * around it, in one it opens, or in none. Every other declaration of the name
 * is out of its reach, however many the project has.
 */
function declarationsInReach(name: string, scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const { bareIn } = declarationsNamed(name, context);
  return inPlace(pathsInReach(scope).flatMap((path) => bareIn.get(path) ?? []));
}

/** The paths of the scopes whose declarations a bare name can mean where `scope` is. */
function pathsInReach(scope: FsharpRefScope): string[] {
  const { prefixes, opens, openTypes } = resolvedScopes(scope);
  return [GLOBAL_NAMESPACE, ...prefixes, ...opens, ...openTypes];
}

/** The declarations of `found`, each once, in the order the project has them. */
const inPlace = (found: readonly Placed[]): Node[] =>
  [...new Map(found.map((placed) => [placed.node.id, placed])).values()].sort((a, b) => a.place - b.place).map((placed) => placed.node);

/**
 * The declarations named `name` that one of `qualifiers`, or a value of one of
 * the types `owners`, may reach: no other can be meant. A qualifier reaches
 * what is held by a path that ends as it is written; `global.Shop.Prices` is a
 * whole path.
 */
function declarationsThrough(name: string, qualifiers: readonly string[], owners: readonly string[], context: ResolutionContext): Node[] {
  const { byHolder, byOwner } = declarationsNamed(name, context);
  return inPlace([...writtenHolders(qualifiers).flatMap((path) => byHolder.get(path) ?? []), ...owners.flatMap((owner) => byOwner.get(owner) ?? [])]);
}

/** The endings a path has that one of `qualifiers` names: `global.Shop.Prices` is the whole path `Shop.Prices`. */
const writtenHolders = (qualifiers: readonly string[]): string[] =>
  qualifiers.flatMap((q) => (q.startsWith(`${GLOBAL_NAMESPACE}.`) ? [q, q.slice(GLOBAL_NAMESPACE.length + 1)] : [q]));

/**
 * Declarations of one scope of one file, in the order they stand in, which the same code sees but for where it is
 * written: of its own file it sees those down to one of them, of another's all or none. So the last that code sees
 * shadows the others for a name they share, in every build that has any of them.
 */
type Siblings = readonly Placed[];

/** `declared`, in the order the project has them, apart by what decides who sees each, and by what `apart` tells of it. */
function siblingsOf(declared: readonly Node[], context: ResolutionContext, apart: (node: Node) => boolean = () => false): Siblings[] {
  const seenBy = (node: Node): unknown[] => [
    node.filePath, scopeOfCandidate(node, context).container, node.visibility, buildConditionsOf(node, context),
    // One whose file is only perhaps seen gives way to a namesake (`isFileSeenFrom`).
    [...new Set(namesakesOf(node, context).map((n) => n.filePath))],
  ];
  return [...groupedBy(declared.map((node, place): Placed => ({ node, place })), ({ node }) => JSON.stringify([...seenBy(node), apart(node)])).values()];
}

/** How many of `siblings`, from the first, `scope` names. */
function namedOf(siblings: Siblings, scope: FsharpRefScope, context: ResolutionContext): number {
  const first = siblings[0]?.node;
  if (!first || !isNamed(first, scope, context)) return 0;
  if (first.filePath !== scope.filePath) return siblings.length;
  const at = { filePath: scope.filePath, line: scope.line ?? 0, column: scope.column ?? 0 };
  let [low, high] = [1, siblings.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isNotYetInScope(siblings[middle]!.node, at, context)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Where a candidate is declared. */
const scopeOfCandidate = oncePerNode((candidate, context): FsharpCandidateScope => {
  // A C# or VB.NET declaration is reached through its namespace like an F# one, the global one included.
  const foreign = candidate.language !== 'fsharp';
  const container = foreign ? parentPath(pathOfNode(candidate, context)) || GLOBAL_NAMESPACE : containerOfNode(candidate, context);
  const file = fileScopeOf(candidate.filePath, context);
  return {
    container,
    ...(holdingType(candidate, context) === null && file.byPath.get(container)?.kind === 'module' ? { module: container } : {}),
    recursive: !foreign && scopePrefixes(container).some((path) => file.byPath.get(path)?.decorators?.includes('rec') === true),
    get owner() { return ownerPathOf(candidate, context); },
    kind: candidate.kind,
    holders: foreign ? [container] : holdersOf(candidate, file, context),
    autoOpened: foreign ? [] : autoOpenedAround(candidate, file),
    classLet: !foreign && candidate.decorators?.[0] === 'let',
    isStatic: candidate.isStatic === true,
  };
});

/**
 * Whether F# compiles `candidate` so that no other assembly sees it: it, or a
 * module or type around it, is `private` or `internal` (F# emits `private` as
 * `internal`), or it is a class's `let`. A C# project is always
 * another assembly than the F# one.
 */
const isAssemblyInternal = oncePerNode((candidate, context): boolean => {
  const { isInternal, privateTo } = accessOf(candidate, context);
  return isInternal || privateTo.length > 0 || candidate.decorators?.[0] === 'let';
});

/** When a declaration entered the scope a name is read in. */
interface Entered {
  /** The line of the name's own file it became visible on, 0 for what is there from the top; -1 where it is not visible. */
  line: number;
  /** The declaration F# met when it did: the candidate itself, or the `[<AutoOpen>]` module that brought it. */
  with: Node;
}

/**
 * Of the declarations a name written in `scope` reaches, the ones F# takes: the
 * name binds to what became visible last before it. An `open` makes what it opens visible from
 * its line — so of two opened modules that both define `pick`, the one opened
 * later is meant — and a declaration of a scope around the reference from its
 * own line in that file, or from the top of any other file. Several equally late
 * stay: the caller does not guess between them. `library` is how what the library
 * has of the name came into scope: none stays where that is what the name means.
 */
function latestVisible(candidates: Node[], scope: FsharpRefScope, context: ResolutionContext, library: Entry | null = null): Node[] {
  const meant = new Set(visibleByBuild(candidates, scope, context, library).flat());
  return candidates.filter((n) => meant.has(n));
}

/**
 * The same, kept apart by the builds each answer is for: the first holds what the name means in the builds that
 * have the last to become visible, the next what it means in those that do not, and so on.
 */
function visibleByBuild(candidates: Node[], scope: FsharpRefScope, context: ResolutionContext, library: Entry | null = null): Node[][] {
  if (candidates.length === 0 || (candidates.length === 1 && !library)) return [candidates];
  // What an `#if` leaves out of a build shadows nothing in it: in a build without the last to become visible, the
  // name means the last of the others, and so on down. An `open` under an `#if` is left out the same way, and
  // with it what it alone brings in.
  const file = scope.filePath;
  const read = conditionsAround(scope, context);
  const onLine = (line: number): BuildCondition[] => (file === undefined || line <= 0 ? [] : buildConditionsAt(file, line, context));
  const meant = new Set<Node>();
  const byBuild: Node[][] = [];
  const absent: BuildCondition[][] = [];
  const inBuildsLeft: OpenCounts = (line) => someBuildMeets([...read, ...onLine(line)], absent);
  const isLeft = (n: Node): boolean => !meant.has(n) && someBuildMeets([...read, ...buildConditionsOf(n, context)], absent);
  let rival = library;
  for (let left = candidates; left.length > 0;) {
    const latest = lastBecomeVisible(left, scope, context, inBuildsLeft);
    if (rival && inBuildsLeft(rival.line) && isAheadOf(rival, latest, scope, context)) {
      absent.push(onLine(rival.line));
      rival = null;
      left = left.filter(isLeft);
      continue;
    }
    // No `open` of the builds left brings any of them in.
    if (absent.length > 0 && latest.every(({ line }) => line < 0) && lastBecomeVisible(left, scope, context, EVERY_OPEN).some(({ line }) => line >= 0)) break;
    for (const { node, line } of latest) {
      meant.add(node);
      absent.push([...buildConditionsOf(node, context), ...onLine(line)]);
    }
    byBuild.push(latest.map(({ node }) => node));
    left = left.filter(isLeft);
  }
  return byBuild;
}

/** Whether F# meets what the library has of a name before `latest`, what the project has: it reads a path through modules before types, and else by what came into scope last. */
function isAheadOf(library: Entry, latest: readonly Visible[], scope: FsharpRefScope, context: ResolutionContext): boolean {
  const [qualifier] = scope.qualifiers;
  const isThroughType = ({ node }: Visible): boolean => {
    const holder = holdingType(node, context);
    return holder !== null && holder.kind !== 'module' && holder.name === lastSegmentOf(qualifier!);
  };
  const through = qualifier !== undefined && latest.every(isThroughType) ? 'types' : 'modules';
  if (qualifier !== undefined && library.through !== undefined && through !== library.through) return library.through === 'modules';
  return latest.every(({ line }) => line >= 0 && line < library.line);
}

/** Whether `node` is a member the project adds to a type it does not declare. */
function isAddedToLibrary(node: Node, context: ResolutionContext): boolean {
  const holder = holdingType(node, context);
  return holder !== null && isTypeExtension(holder) && extendedType(holder, context) === null;
}

const conditionalsOf = oncePerName((filePath, context) => conditionalsByLine(factsOf(filePath, context).conditionals));

/** What a build is to meet to have line `line` of `filePath`. */
const buildConditionsAt = (filePath: string, line: number, context: ResolutionContext): BuildCondition[] =>
  buildConditionsOver(conditionalsOf(filePath, context), { from: line, to: line });

/** What a build is to meet to have the code where `scope` is. */
const conditionsAround = ({ filePath, line, bodyLine }: FsharpRefScope, context: ResolutionContext): BuildCondition[] =>
  (filePath === undefined ? [] : [line, bodyLine].flatMap((at) => (at === undefined ? [] : buildConditionsAt(filePath, at, context))));

/** What a build is to meet to have the declaration `node`. */
const buildConditionsOf = (node: Node, context: ResolutionContext): BuildCondition[] =>
  (node.language === 'fsharp' ? buildConditionsOver(conditionalsOf(node.filePath, context), { from: node.startLine, to: node.endLine }) : []);

/** Whether some build has both the declaration `candidate` and the code where `scope` is. */
function haveBuildTogether(candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  const declared = buildConditionsOf(candidate, context);
  if (declared.length === 0) return true;
  const read = conditionsAround(scope, context);
  return read.length === 0 || someBuildMeets([...read, ...declared]);
}

/**
 * Where the declaration `node`, which a name reaches through any of
 * `holders`, became visible to code where `scope` is. Through the first of
 * them it enters a scope itself; through each further one, with the
 * `[<AutoOpen>]` module that is the holder before it.
 */
function enteredThrough(node: Node, holders: readonly string[], scope: FsharpRefScope, context: ResolutionContext, counts: OpenCounts = EVERY_OPEN): Entered {
  const file = fileScopeOf(node.filePath, context);
  const sameFile = node.filePath === scope.filePath;
  const visibleFrom = (path: string, declaredAt: number): number => {
    if (path === '' || path === GLOBAL_NAMESPACE) return 0;
    const around = isPathPrefix(path, scope.container) ? (sameFile ? declaredAt : 0) : -1;
    return Math.max(openedLineOf(path, scope, counts), around);
  };
  let entered: Entered = { line: -1, with: node };
  holders.forEach((holder, i) => {
    const brought = i === 0 ? node : file.byPath.get(holders[i - 1]!) ?? node;
    const line = visibleFrom(holder, brought.startLine);
    if (line > entered.line) entered = { line, with: brought };
  });
  return entered;
}

/** A declaration with the line of the file a name is read in that it became visible on. */
interface Visible {
  node: Node;
  line: number;
}

/** Of `candidates`, the ones that became visible last where `scope` is, going by the `open`s that `counts` takes. */
function lastBecomeVisible(candidates: Node[], scope: FsharpRefScope, context: ResolutionContext, counts: OpenCounts): Visible[] {
  const [qualifier] = scope.qualifiers;
  // F# asks the modules a qualifier names before the types of that name: a type's member is meant where no module has the name.
  const inModules = qualifier === undefined ? [] : candidates.filter((n) => !isTypeMember(n));
  const asked = inModules.length > 0 ? inModules : candidates;
  const entries = asked.map((n): Entered => {
    const target = scopeOfCandidate(n, context);
    if (qualifier === undefined) return enteredThrough(n, target.holders, scope, context, counts);
    // `Calc.helper`: the module or type the qualifier names is what became visible.
    if (target.container === qualifier) return { line: 0, with: n };
    if (!target.container.endsWith(`.${qualifier}`)) return { line: -1, with: n };
    const file = fileScopeOf(n.filePath, context);
    const named = holdingType(n, context) ?? file.byPath.get(target.container) ?? n;
    return enteredThrough(named, openedInto(target.container.slice(0, target.container.length - qualifier.length - 1), file), scope, context, counts);
  });
  const latest = Math.max(...entries.map((e) => e.line));
  const visible = asked.map((node, i) => ({ node, entered: entries[i]! })).filter(({ entered }) => entered.line === latest);
  // A type's members of one name are overloads, which the arguments choose between; what C# declares has no order.
  const shown = (of: typeof visible): Visible[] => of.map(({ node, entered }) => ({ node, line: entered.line }));
  if (visible.length < 2 || visible.some(({ node }) => isTypeMember(node) || node.language !== 'fsharp')) return shown(visible);
  // What entered on one line — with one `open`, or with the scope around the name — F# met in the order it
  // compiles the files, and in a file from the top: the last one met shadows the others.
  const [first] = visible;
  const oneFile = visible.every(({ node }) => node.filePath === first!.node.filePath);
  const order = oneFile || scope.filePath === undefined ? null : compileOrderOf(scope.filePath, context);
  const met = visible.map(({ node, entered }) => [oneFile ? 0 : order?.get(node.filePath), entered.with.startLine, node.startLine] as const);
  if (met.some(([place]) => place === undefined)) return shown(visible);
  const later = (a: readonly (number | undefined)[], b: readonly (number | undefined)[]): number => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
  const last = visible[met.indexOf(met.reduce((a, b) => (later(b, a) > 0 ? b : a)))]!;
  // One path declared in several files is one declaration in each build, which has one of the files.
  const path = pathOfNode(last.entered.with, context);
  return shown(visible.filter(({ node, entered }, i) => later(met[i]!, met[visible.indexOf(last)]!) === 0 || (node.filePath !== last.node.filePath && pathOfNode(entered.with, context) === path)));
}

/** Whether no build has both `a` and `b`: the two branches of one `#if`, or what one `#if` asks and another refuses. */
function areAlternatives(a: Node, b: Node, context: ResolutionContext): boolean {
  const [one, other] = [buildConditionsOf(a, context), buildConditionsOf(b, context)];
  return one.length > 0 && other.length > 0 && !someBuildMeets([...one, ...other]);
}

/** A base as a type names it: `isClass` for what it inherits, not one of the interfaces it implements. */
interface BasePath {
  path: string;
  isClass: boolean;
  /** The type as the declaration writes it, where that is read: `Table<Row>`. */
  written?: WrittenType;
}

/** The paths each type of F# file `file` names its bases with, by the type's id: a base stands in the innermost type around it. */
const basePathsIn = oncePerName((file, context): ReadonlyMap<string, BasePath[]> => {
  const paths = new Map<string, BasePath[]>();
  for (const { type, path, inherits, written } of factsOf(file, context).bases) {
    const isInterface = context.getNodeById?.(type)?.kind === 'interface';
    paths.set(type, [...(paths.get(type) ?? []), { path, isClass: inherits && !isInterface, ...(written ? { written } : {}) }]);
  }
  return paths;
});

/** The declarations of what a value of each type of F# file `file` holds, by the type's id: fields, and the cases that hold some. */
const partsIn = oncePerName((file, context) => groupedBy(context.getNodesInFile(file), (node) => {
  if ((node.kind !== 'field' && node.kind !== 'enum_member') || node.isStatic === true) return null;
  const type = holdingType(node, context);
  // The field of a case is read from the case.
  return type?.kind === 'union' && node.kind === 'field' ? null : type?.id;
}));

/** What F# type `type` is, as far as what F# gives it rests on it. */
const shapeOf = oncePerNode((type, context): FsharpShape | null => {
  if (type.language !== 'fsharp') return null;
  const is = kindOfType(type);
  const isStruct = isValueType(type) === 'yes' && is !== 'enum';
  return { is, isStruct, hasAttribute: (name) => hasAttribute(type, name), parts: () => partsHeldBy(type, context), typeParameters: typeParametersOf(type, context) };
});

/** What the type parameters `names` of a type stand for in its own declaration: themselves. */
const ownTypes = (names: readonly string[]): StandsFor => new Map(names.map((name): [string, DotnetType] => [name, { is: 'own', name, limit: null }]));

/** What a value of type `type` holds: an exception what it takes, a struct what it is built of too. */
const partsHeldBy = oncePerNode((type, context): readonly TypePart[] => {
  const shape = shapeOf(type, context);
  if (!shape) return [];
  const { is, typeParameters } = shape;
  const own = ownTypes(typeParameters);
  const conditions = buildConditionsOf(type, context).length;
  const partOf = (at: Node, written: WrittenType | undefined): TypePart =>
    ({ type: writtenTypeAt(written, scopeAtNode(at, context), false, context, own), always: buildConditionsOf(at, context).length <= conditions });
  const taken = (at: Node): TypePart[] => (headOf(at, context).parameters ?? []).map((p) => partOf(at, p.type));
  const held = partsIn(type.filePath, context).get(type.id) ?? [];
  return [
    ...(is === 'exception' || is === 'struct' ? taken(type) : []),
    ...held.filter((part) => part.kind === 'enum_member').flatMap(taken),
    ...(is === 'exception' ? [] : held.filter((part) => part.kind === 'field').map((part) => partOf(part, headOf(part, context).result))),
  ];
});

const givenByParts = oncePerProject((context): GivenByParts => {
  const declared: ShapesDeclared = {
    library: dotnetLibrary(),
    shapeOf: (asked) => shapeOf(asked, context),
    namesComparable: (asked) => {
      const { known, whole, knownWhole } = ancestorsOfType(asked, context);
      const isNamed = known.some((base) => {
        const entity = libraryEntityOf(base);
        return entity ? implementsType(entity, 'System.IComparable') : false;
      });
      return isNamed ? 'yes' : whole && knownWhole ? 'no' : 'unknown';
    },
  };
  const rules = (context.fsharpRules ?? []).flatMap((rule) => rule.givenByParts?.(declared) ?? []);
  return (asked, type) => {
    const told = rules.map((given) => given(asked, type)).find((held) => held !== 'unknown');
    return told ?? 'unknown';
  };
});

/** The library's declaration of the type `type` names; null where it is not the library's. */
const libraryEntityOf = (type: DotnetType): LibraryEntity | null => (type.is === 'known' ? dotnetLibrary().entity(type.name) : null);

/** The bases F# gives `type` beside those its declaration names (`basePathsIn`), each with the library's declaration of it. */
function givenBasesOf(type: Node, context: ResolutionContext): Array<GivenBase & { entity: LibraryEntity }> {
  const shape = shapeOf(type, context);
  return (shape ? basesGiven(type, shape, givenByParts(context)) : []).flatMap((base) => {
    const entity = dotnetLibrary().entity(base.name);
    return entity ? [{ ...base, entity }] : [];
  });
}

/** The bases `declaration` of a type names, read where it is written; another name of a type has what that type holds, as if it named it for its base. */
const basesNamedIn = oncePerNode((declaration, context): DeclaredBases => {
  if (declaration.language === 'csharp') return csharpBasesOf(declaration, context);
  if (declaration.language !== 'fsharp') {
    const bases = (context.getSupertypeNodes?.(declaration.id) ?? []).map((base) => ({ declarations: [base], type: declaredType([base], context), name: base.name, isClass: false, mayBeDeclared: true }));
    return { typeParameters: [], bases, whole: false };
  }
  const typeParameters = typeParametersOf(declaration, context);
  const another = abbreviation(declaration, context);
  if (another) {
    const type = dotnetTypeFrom(another, ({ name }) => ({ is: 'own', name, limit: null }));
    const declarations = type.is === 'declared' ? type.declarations : [];
    const name = type.is === 'known' || type.is === 'outside' ? lastSegmentOf(withoutTypeArguments(type.name)) : null;
    return {
      typeParameters, whole: name !== null || declarations.length > 0,
      bases: name !== null || declarations.length > 0 ? [{ declarations, type, name: name ?? declarations[0]!.name, isClass: true, mayBeDeclared: false }] : [],
    };
  }
  const scope = scopeAtNode(declaration, context);
  const own = ownTypes(typeParameters);
  return {
    typeParameters,
    bases: (basePathsIn(declaration.filePath, context).get(declaration.id) ?? []).map(({ path, isClass, written }) => {
      const declarations = reachableTypes(path, scope, context);
      const type = writtenTypeAt(written ?? { kind: 'name', name: path }, scope, false, context, own);
      const name = lastSegmentOf(withoutTypeArguments(path));
      // One no lookup finds is another assembly's, unless the project has a type of that name.
      const mayBeDeclared = declarations.length === 0 && type.is !== 'known' && context.getNodesByName(name).some((n) => TYPE_DEFINITION_KINDS.has(n.kind));
      return { declarations, type, name, isClass, mayBeDeclared };
    }),
    whole: true,
  };
});

/** The bases the declarations of `type` name: of a partial C# type, every part's. */
function basesOf(type: Node, context: ResolutionContext): Pick<DeclaredBases, 'bases' | 'whole'> {
  if (type.language !== 'csharp') return basesNamedIn(type, context);
  const parts = csharpPartsOf(type, context).map((part) => basesNamedIn(part, context));
  return { bases: parts.flatMap((part) => part.bases), whole: parts.every((part) => part.whole) };
}

/** What an expression that builds an exception gives. */
const EXN: DotnetType = { is: 'known', name: 'System.Exception', arguments: [] };

type DeclaredType = DotnetType & { is: 'declared' };

/** The `op_Implicit` members of the project, by the path of the type that declares each. */
const implicitConversions = oncePerProject((context) => groupedBy(context.getNodesByName('op_Implicit'), (member) => ownerPathOf(member, context)));

/**
 * The conversions an F# type's own `op_Implicit` members make, its type parameters standing for what `on` is
 * written with; null where one does not tell what it takes or gives.
 */
function ownConversions(type: Node, on: DeclaredType, context: ResolutionContext): ImplicitConversion[] | null {
  const members = implicitConversions(context).get(typePathOf(type, context)) ?? [];
  if (members.length === 0) return [];
  const names = typeParametersOf(type, context);
  if (names.length > 0 && on.arguments?.length !== names.length) return null;
  const given = new Map(names.map((name, i) => [name, on.arguments![i]!]));
  const isRead = names.length > 0 ? isTold : isReadWhole;
  const made: ImplicitConversion[] = [];
  for (const member of members) {
    const [taken, ...others] = parametersGiven(declaredMethod(member, context), given, context) ?? [];
    const to = typeGiven(member, given, context);
    if (!taken || others.length > 0 || !isRead(taken.type) || !isRead(to)) return null;
    made.push({ from: taken.type, to });
  }
  return made;
}

/** The conversions `on` and what it inherits declare; null where one of them does not tell. */
function conversionsOf(on: DeclaredType, context: ResolutionContext): ImplicitConversion[] | null {
  const { nodes, whole, known, membersWhole } = ancestorsOfType(on.declarations[0], context);
  if (!whole || !membersWhole || known.some((base) => declaredByLibrary('op_Implicit', base))) return null;
  const made: ImplicitConversion[] = [];
  for (const node of nodes) {
    if (['delegate', 'alias'].includes(kindOfType(node))) return null;
    const own = node.language === 'fsharp'
      ? ownConversions(node, on.declarations.some((d) => d.id === node.id) ? on : { is: 'declared', declarations: [node], arguments: null }, context)
      : node.language === 'csharp' ? csharpConversionsOf(node, context) : null;
    if (!own || (node.language === 'csharp' && !own.every(({ from, to }) => isReadWhole(from) && isReadWhole(to)))) return null;
    made.push(...own);
  }
  return made;
}

/** The same of a type whose type arguments are none, or not read. */
const conversionsOfAny = oncePerNode((type, context) => conversionsOf({ is: 'declared', declarations: [type], arguments: null }, context));

/** F#'s conversions between types, over what the project declares. */
const typesDeclared = oncePerProject((context): DeclaredTypes => ({
  identity: (type) => typePathOf(type, context),
  isGeneric: (type) => {
    for (let t: Node | null = type; t; t = holdingType(t, context)) if (t.kind !== 'module' && (typeParameterCountOf(t, context) ?? 1) > 0) return true;
    return false;
  },
  ancestors: (type) => ancestorsOfType(type, context),
  traits: traitsDeclared,
  hasMember: (type, name) => {
    const names = accessorNames(name);
    const { nodes, whole, known, possible, knownWhole, membersWhole } = ancestorsOfType(type, context);
    const owners = new Set(nodes.map((node) => node.id));
    const isOwn = (member: Node): boolean => {
      const owner = typeWithMember(member, context);
      return owner !== null && owners.has(owner.id);
    };
    if (names.some((n) => context.getNodesByName(n).some(isOwn))) return 'yes';
    // A union and an enum have members F# makes for them; a class, a record and an interface, what they declare and inherit.
    const declaresAll = nodes.every((node) => node.language === 'fsharp' && (node.kind === 'class' || node.kind === 'struct' || node.kind === 'interface'));
    if (!whole || !declaresAll || !knownWhole || !membersWhole) return 'unknown';
    const isAmongOf = (types: readonly DotnetType[]): boolean => types.some((t) => names.some((n) => declaredByLibrary(n, t)));
    return names.some((n) => membersOfAny(n, dotnetLibrary()).length > 0) || isAmongOf(known) ? 'yes' : isAmongOf(possible) ? 'unknown' : 'no';
  },
  // What a generic type converts is of the type arguments it is written with.
  conversions: (on) => (on.arguments === null || on.arguments.length === 0 ? conversionsOfAny(on.declarations[0], context) : conversionsOf(on, context)),
}));

export const typeRulesOf = oncePerProject((context): FsharpTypeRules => fsharpTypeRules(typesDeclared(context), dotnetLibrary()));

/** Whether `type`, one of the library, or a type it inherits or implements, declares a member named `name`. */
function declaredByLibrary(name: string, type: DotnetType): boolean {
  const entity = libraryEntityOf(type);
  return entity !== null && declaresMember(entity, name, dotnetLibrary());
}

/** `types` and everything they inherit or implement, each type before its ancestors. */
export function ancestorsOf(types: readonly Node[], context: ResolutionContext): Ancestors & { nodes: readonly Node[] } {
  const identities = new Set<string>();
  const nodes = new Map<string, Node>();
  const known: DotnetType[] = [];
  const possible: DotnetType[] = [];
  const outsideNames = new Set<string>();
  let [whole, knownWhole, membersWhole] = [true, true, true];
  // One type can have several declarations, each with bases of its own: the branches of an `#if`.
  const pending = [...types];
  for (const type of pending) {
    if (nodes.has(type.id)) continue;
    nodes.set(type.id, type);
    identities.add(typePathOf(type, context));
    const named = basesOf(type, context);
    if (!named.whole) [whole, knownWhole, membersWhole] = [false, false, false];
    for (const base of named.bases) {
      pending.push(...base.declarations);
      if (base.declarations.length > 0) continue;
      outsideNames.add(base.name);
      whole &&= !base.mayBeDeclared;
      if (base.type.is === 'known') known.push(withOwnAs(base.type, () => UNKNOWN));
      else {
        knownWhole = false;
        membersWhole &&= !base.isClass && type.kind !== 'interface';
      }
    }
    if (type.language !== 'fsharp') continue;
    for (const { name, ofItself, certain } of givenBasesOf(type, context)) {
      (certain ? known : possible).push({ is: 'known', name, arguments: ofItself ? [{ is: 'declared', declarations: [type], arguments: null }] : [] });
    }
  }
  return { nodes: [...nodes.values()], identities, known, possible, outsideNames: [...outsideNames], whole, knownWhole, membersWhole };
}

export const ancestorsOfType = oncePerNode((type, context) => ancestorsOf([type], context));

/**
 * The types among `candidates` that are written with `count` type arguments. `gram cm` is written as `cm` of
 * `gram` is: a unit of measure, which takes no type, is the one meant where no type of the name takes any.
 */
function typesWrittenWith(candidates: Node[], count: number, context: ResolutionContext): Node[] {
  const taking = ofTypeArguments(candidates, count, (n) => n, context);
  return taking.length === 0 && count > 0 ? candidates.filter((n) => declareUnit([n])) : taking;
}

/** Whether each of `declarations` declares a unit of measure: `[<Measure>] type m`. */
function declareUnit(declarations: readonly Node[]): boolean {
  return declarations.length > 0 && declarations.every((type) => hasAttribute(type, 'Measure'));
}

/**
 * The type an annotation writes where `scope` is. A type variable is what
 * `given` says it stands for; any other is the method's own to choose where
 * `chosen` says so.
 */
function writtenTypeAt(type: WrittenType | undefined, scope: FsharpRefScope, chosen: boolean, context: ResolutionContext, given?: StandsFor): DotnetType {
  const variable = (name: string, limit?: () => ParameterLimit): Type => ({ is: 'parameter', name, declared: false, limit: limit?.() ?? null });
  // `#T` is the method's own to choose, whatever type the method is declared in; a variable is as any other.
  const unnamed = (atLeast: readonly Type[]): Type => ({ is: 'parameter', name: '', declared: false, limit: { atLeast, has: [], kinds: [], whole: true } });
  return dotnetTypeFrom(inferenceTypeWritten(type, scope, variable, context, unknownType, unnamed), ({ name, limit }) => given?.get(name) ?? (name !== '' && !chosen ? UNKNOWN : {
    is: 'chosen',
    ...(name === '' ? {} : { name }),
    ...(limit ? { limit: { ...limit, atLeast: limit.atLeast.map((least) => dotnetTypeFrom(least, (p) => given?.get(p.name) ?? (chosen ? { is: 'chosen', name: p.name } : UNKNOWN))) } } : {}),
  }));
}

/** How many argument groups value or member `value` is declared to take. */
function argumentGroupsOf(value: Node, context: ResolutionContext): number {
  if (value.language === 'fsharp') return headOf(value, context).argumentGroups ?? 0;
  return value.kind === 'method' ? 1 : 0;
}

/** How many declarations are being read, each through the one before it. */
let readThrough = 0;
/** As long a row of them as is read on the stack. */
const MAX_READ_THROUGH = 32;

/** A declaration that is too far along a row of them to read from where the row was entered: `far` reads it, and keeps what it read. */
class ReadFromFarEnd {
  constructor(readonly far: () => void) {}
}

/**
 * What `read` gives, where it reads a declaration that may itself be read
 * through others — a value's type through the value it is computed from. A
 * row of thousands, entered at its near end, is not read down the stack: past
 * a depth the far declaration is read first, from the top, and the row is
 * entered again with that one known. `read` keeps what it reads where
 * `isKept` finds it, and nothing it left unfinished.
 */
function readThroughOthers(isKept: () => boolean, read: () => void): void {
  const run = (): void => {
    if (isKept()) return;
    readThrough++;
    try {
      read();
    } finally {
      readThrough--;
    }
  };
  if (readThrough >= MAX_READ_THROUGH) throw new ReadFromFarEnd(run);
  if (readThrough > 0) return run();
  const pending = [run];
  while (pending.length > 0) {
    try {
      pending[pending.length - 1]!();
      pending.pop();
    } catch (error) {
      if (!(error instanceof ReadFromFarEnd)) throw error;
      pending.push(error.far);
    }
  }
}

/** The type of what a read of value or member `value`, or a call of it, gives, read where it is declared. */
export const typeOfValue = oncePerNode((value, context): DotnetType => {
  if (value.kind === 'enum_member') {
    const holder = holdingType(value, context);
    return holder ? declaredType([holder], context) : UNKNOWN;
  }
  if (value.language === 'csharp') {
    // Which type a type parameter is, only a use says.
    const stated = csharpValueTypeOf(value, context);
    return stated.is === 'chosen' ? UNKNOWN : withOwnAs(stated, () => UNKNOWN);
  }
  if (value.language !== 'fsharp') return UNKNOWN;
  const written = headOf(value, context).result;
  // A value of `#T` or of `'S when 'S :> T` is of some type within `T`: which, its body says.
  const stated = written?.kind === 'limited' ? UNKNOWN : writtenTypeAt(written, scopeAtNode(value, context), false, context);
  if (stated.is !== 'unknown') return stated;
  // What the declaration does not state, F# infers from its body.
  const inferred = inferredDeclaration(value, context);
  if (!inferred) return stated;
  let type = resolved(inferred);
  // A function's type is of what it takes too: a call gives what is left once each group is applied.
  for (let groups = argumentGroupsOf(value, context); groups > 0; groups--) {
    if (type.is !== 'function') return stated;
    type = resolved(type.to);
  }
  return dotnetTypeFrom(type);
});

/** What the type parameters of a type stand for, by name, on one value of it. */
type StandsFor = ReadonlyMap<string, DotnetType>;

/** `typeOfValue` of F# member `member` on a value whose type has `given` for its type parameters: `Held: 'T` of `Box<'T>` is a `Tag` on a `Box<Tag>`. */
function typeGiven(member: Node, given: StandsFor, context: ResolutionContext): DotnetType {
  const stated = given.size > 0 ? headOf(member, context).result : undefined;
  return stated ? writtenTypeAt(stated, scopeAtNode(member, context), false, context, given) : typeOfValue(member, context);
}

/** A method as its declaration states it, in either language. */
export interface DeclaredMethod {
  node: Node;
  /** Null where the declaration cannot be read. */
  parameters: readonly Parameter<DotnetType>[] | null;
  typeParameters: number;
  /** Whether those are every one it has: false where F# may infer some the declaration does not write. */
  typeParametersCounted: boolean;
  overrides: boolean;
  /** Reached through the interface it implements alone. */
  implementsInterface: boolean;
}

/** What the declaration of method `node` states, read where it is written. */
export const declaredMethod = oncePerNode((node, context): DeclaredMethod => {
  const written = writtenMethod(node, context);
  return written.overrides ? namedAsOverridden(written, context) : written;
}, (node, context) => writtenMethod(node, context));

/** The name a call gives the parameter `p`. */
const calledName = (p: FsharpParameter): string | undefined => (p.namedBy === undefined ? p.name : (p.namedBy ?? undefined));

/**
 * `method`, which overrides another, with its parameters under the names of the one it overrides: a call names
 * them by those, whatever the override calls them (the compiler: "the required signature is abstract …"). As it
 * is where the project declares no one method it can override.
 */
function namedAsOverridden(method: DeclaredMethod, context: ResolutionContext): DeclaredMethod {
  const home = holdingType(method.node, context);
  if (!home || method.parameters === null) return method;
  const [own, ...inherited] = ancestorsOfType(home, context).identities;
  if (own === undefined) return method;
  const overridden = declarationsThrough(method.node.name, [], [own, ...inherited], context)
    .filter((n) => n.kind === 'method' && n.id !== method.node.id && (ownerPathOf(n, context) !== own || n.isAbstract === true))
    .map((n) => declaredMethod(n, context));
  const same = overridden.filter((m) => sameSignature(method, m, context) === true);
  const [slot, ...others] = same.length > 0 ? same : overridden.filter((m) => sameSignature(method, m, context) !== false);
  const names = slot?.parameters?.map((p) => p.name);
  if (!names || others.some((m) => m.parameters?.some((p, i) => p.name !== names[i]) !== false)) return method;
  return {
    ...method,
    parameters: method.parameters.map((p, i) => {
      const { name: _written, ...rest } = p;
      return names[i] === undefined ? rest : { ...rest, name: names[i] };
    }),
  };
}

/** How F# passes a parameter of type `byref<T>`, `outref<T>` or `inref<T>`. */
const REFERENCE_TYPES: ReadonlyMap<string, Passing> = new Map([['byref', 'ref'], ['outref', 'out'], ['inref', 'in']]);

const referenceOf = (p: FsharpParameter): Passing | undefined => (p.type?.kind === 'name' ? REFERENCE_TYPES.get(withoutTypeArguments(p.type.name)) : undefined);

/**
 * The parameter `p` as its declaration, written where `scope` is, writes it. A type variable is what `given`
 * says it stands for; any other is the method's own to choose where `chosen` says so.
 */
function parameterWritten(p: FsharpParameter, scope: FsharpRefScope, chosen: boolean, context: ResolutionContext, given?: StandsFor): Parameter<DotnetType> {
  const reference = referenceOf(p);
  const written = reference && p.type?.kind === 'name' ? p.type.arguments?.[0] : p.type;
  return withType({
    ...(calledName(p) !== undefined ? { name: calledName(p) } : {}),
    type: UNKNOWN,
    ...(p.asOption ? { declaredAs: UNKNOWN } : {}),
    ...(p.quoted ? { quoted: true as const } : {}),
    passing: reference === undefined ? 'value' : p.out ? 'out' : reference,
    optional: p.optional,
    ...(p.paramArray ? { elementType: UNKNOWN } : {}),
  }, writtenTypeAt(written, scope, chosen, context, given));
}

/** `parameter` as one of type `type`: one passed as an option is declared as an option of it, one that takes the rest takes each item of it, and one that takes code is passed what the code gives. */
function withType(parameter: Parameter<DotnetType>, type: DotnetType): Parameter<DotnetType> {
  if (parameter.quoted) return { ...parameter, type: (type.is === 'known' ? type.arguments[0] : undefined) ?? UNKNOWN, declaredAs: type };
  return {
    ...parameter,
    type,
    ...(parameter.declaredAs ? { declaredAs: { is: 'known', name: OPTION, arguments: [type] } as const } : {}),
    ...(parameter.elementType ? { elementType: type.is === 'array' ? type.of : UNKNOWN } : {}),
  };
}

/**
 * What `method` takes where it is called on a value of type `on`: a parameter written with a type parameter of
 * the method's type is of what `on` is written with for it (`Put(x: 'T)` of `Box<'T>` takes an `int` on a
 * `Box<int>`). As the declaration alone says where `on` is not read or is not of the method's type.
 */
function parametersOn(method: DeclaredMethod, on: Type | null, context: ResolutionContext): readonly Parameter<DotnetType>[] | null {
  const { node, parameters } = method;
  const value = on ? resolved(on) : null;
  if (!parameters || value?.is !== 'project') return parametersInferred(method, context);
  const holder = holdingType(node, context);
  const inType = node.language === 'csharp' ? csharpMethodOf(node, context)?.inType : null;
  const names = inType ? inType.typeParameters : typeParametersOf(holder, context);
  const declaring = holder && names.length > 0 ? seenAs(value, holder, context) : null;
  if (!declaring) return parametersInferred(method, context);
  const given = new Map(names.flatMap((name, i): Array<[string, DotnetType]> => (declaring.arguments[i] ? [[name, dotnetTypeFrom(declaring.arguments[i]!, ownParameter)]] : [])));
  if (inType) return inType.types.length === parameters.length ? parameters.map((p, i) => withType(p, withOwnAs(inType.types[i]!, (name) => given.get(name) ?? UNKNOWN))) : parameters;
  return parametersGiven(method, given, context);
}

/** What F# method `method` takes on a value whose type has `given` for its type parameters. */
function parametersGiven(method: DeclaredMethod, given: StandsFor, context: ResolutionContext): readonly Parameter<DotnetType>[] | null {
  if (!method.parameters || given.size === 0) return parametersInferred(method, context);
  const scope = scopeAtNode(method.node, context);
  const written = headOf(method.node, context).parameters ?? [];
  const parameters = method.parameters.map((p, i) => (written[i]?.type ? withType(p, parameterWritten(written[i]!, scope, false, context, given).type) : p));
  return parametersInferred({ ...method, parameters }, context, given);
}

/** `declaredMethod`, an override's parameters under the names it calls them itself. */
function writtenMethod(node: Node, context: ResolutionContext): DeclaredMethod {
  if (node.language === 'csharp') {
    const read = csharpMethodOf(node, context);
    if (read) return { node, ...read, typeParametersCounted: true };
  }
  const { parameters, typeParameters, implementsInterface } = headOf(node, context);
  const listed = typeParameters?.names.length;
  if (!parameters) return { node, parameters: null, typeParameters: listed ?? 0, typeParametersCounted: listed !== undefined, overrides: false, implementsInterface: false };
  const scope = scopeAtNode(node, context);
  // A variable of a generic type's member can be the type's: only one of a type without any is surely the method's.
  const holder = holdingType(node, context);
  const chosen = holder !== null && typeParameterCountOf(holder, context) === 0;
  const read = parameters.map((p) => parameterWritten(p, scope, chosen, context));
  const inferred = parameters.some((p) => p.type && hasVariable(p.type, !chosen)) ? 1 : 0;
  // A method that lists no type parameter has none where nothing it takes or gives is left for F# to infer.
  const hasNone = (): boolean => chosen && read.every((p) => isReadWhole(p.type)) && isReadWhole(typeOfValue(node, context));
  return {
    node,
    parameters: read,
    typeParameters: listed ?? inferred,
    typeParametersCounted: listed !== undefined || (inferred === 0 && hasNone()),
    overrides: node.decorators?.some((d) => d === 'override' || d === 'default') === true,
    implementsInterface: implementsInterface === true,
  };
}

/**
 * What `method` takes, with what the declaration does not write of a parameter's type as F# infers it from
 * the method's body, on a value whose type has `standsFor` for its type parameters, where that is told.
 */
function parametersInferred(method: DeclaredMethod, context: ResolutionContext, standsFor?: StandsFor): readonly Parameter<DotnetType>[] | null {
  const { node, parameters } = method;
  if (!parameters || node.language !== 'fsharp' || parameters.every((p) => isTold(p.type)) || argumentGroupsOf(node, context) !== 1) return parameters;
  const inferred = inferredDeclaration(node, context);
  const declared = inferred ? resolved(inferred) : null;
  if (declared?.is !== 'function') return parameters;
  const from = resolved(declared.from);
  const taken = parameters.length === 1 ? [from] : from.is === 'tuple' ? from.items : [];
  if (taken.length !== parameters.length) return parameters;
  // A type parameter its type does not list is the method's own, which a call chooses.
  const holder = holdingType(node, context);
  const ofType = typeParametersOf(holder, context);
  const generic = holder !== null && (typeParameterCountOf(holder, context) ?? 0) > ofType.length;
  const chosen = (parameter: Type & { is: 'parameter' }): DotnetType | null =>
    standsFor?.get(parameter.name) ?? (generic || ofType.includes(parameter.name) ? null : { is: 'chosen', name: parameter.name });
  // One the body leaves open has no name: it is told from the others by which variable it is.
  const unnamed = new Map<Variable, string>();
  const nameOf = (variable: Variable): string => {
    let name = unnamed.get(variable);
    if (name === undefined) unnamed.set(variable, (name = `#${unnamed.size}`));
    return name;
  };
  return parameters.map((p, i) => {
    if (isTold(p.type)) return p;
    // A type the body leaves open is the method's own type parameter too.
    // One the body asks to be at least some type is that type, once the body is read whole.
    // One a member is required of, or that a body still to be read may settle, is no type parameter read whole: what it is stays not told.
    const ofOpen = (limit: TypeLimit | null, variable: Variable): DotnetType | null =>
      (variable.requires?.length || !isLeftToUses(variable) ? null : limit === null ? { is: 'chosen', name: nameOf(variable) } : limit.atLeast.length > 0 ? null : { is: 'chosen', name: nameOf(variable), limit });
    return withType(p, dotnetTypeFrom(taken[i]!, chosen, ofOpen));
  });
}

/** Whether F# infers a type parameter of its own for `method`, which its declaration does not list: one its body leaves open in what it takes or gives. */
const infersTypeParameter = oncePer((method: DeclaredMethod) => method.node.id, ({ node, typeParametersCounted }, context): boolean => {
  const inferred = typeParametersCounted ? null : inferredDeclaration(node, context);
  if (!inferred) return false;
  const holder = holdingType(node, context);
  const ofType = typeParametersOf(holder, context);
  const own = (name: string): DotnetType | null => (ofType.includes(name) ? null : { is: 'chosen', name });
  return typeRulesOf(context).holdsTypeParameter(dotnetTypeFrom(inferred, (parameter) => own(parameter.name), (_limit, variable) => (isLeftToUses(variable) ? { is: 'chosen', name: `#${variable.id}` } : null)));
});

/** Whether `type` writes a type variable; `unnamed`, one that has no name (`#T`), which is the method's own whatever type declares it. */
function hasVariable(type: WrittenType, unnamed = false): boolean {
  if (type.kind === 'variable') return !unnamed;
  if (type.kind === 'limited') return !unnamed || type.variable === undefined;
  return partsWritten(type).some((part) => hasVariable(part, unnamed));
}

/** What tells a method from the others of its name in one type. */
type Signature = Pick<Method<unknown, DotnetType>, 'parameters' | 'typeParameters' | 'typeParametersCounted'>;

/** Whether two methods take the same: true and false where the declarations show it, null where they do not. */
export function sameSignature(a: Signature, b: Signature, context: ResolutionContext): boolean | null {
  if (a.parameters === null || b.parameters === null) return null;
  if (a.parameters.length !== b.parameters.length) return false;
  // Two methods that take the same and differ in how many type parameters they have are two methods.
  let same: boolean | null = a.typeParameters === b.typeParameters ? true : a.typeParametersCounted && b.typeParametersCounted ? false : null;
  if (same === false) return false;
  for (let i = 0; i < a.parameters.length; i++) {
    const [p, q] = [a.parameters[i]!, b.parameters[i]!];
    if ((p.passing === 'value') !== (q.passing === 'value')) return false;
    const compared = typeRulesOf(context).isSame(p.declaredAs ?? p.type, q.declaredAs ?? q.type);
    if (compared === false) return false;
    if (compared === null) same = null;
  }
  return same;
}

/** Whether two declarations in one type are of one method: they take the same, or may and no build has both. Conversions differ in what they give as well. */
function isOneMethod(a: DeclaredMethod, b: DeclaredMethod, context: ResolutionContext): boolean {
  const taken = sameSignature(a, b, context);
  const byResult = taken === true && CONVERSIONS.has(a.node.name);
  const same = byResult && typeRulesOf(context).isSame(typeOfValue(a.node, context), typeOfValue(b.node, context)) !== true ? null : taken;
  return same === null ? areAlternatives(a.node, b.node, context) : same && a.typeParameters === b.typeParameters;
}

/** The methods of one name a call can mean, and whether there may be more, of a type the project does not declare. */
interface MethodGroup {
  /** Each with the declarations of it: the branches of an `#if`. */
  methods: DeclaredMethod[][];
  open: boolean;
}

/** The type `extension` (`type T with …`) adds members to, where the project declares it. */
const extendedType = oncePerNode((extension, context): Node | null => reachableTypes(extension.name, scopeAtNode(extension, context), context)[0] ?? null);

/** `type`, or for an extension the type it adds members to, where the project declares that. */
const typeExtended = (type: Node, context: ResolutionContext): Node => (isTypeExtension(type) ? extendedType(type, context) : null) ?? type;

/** The type `member` is a member of: the one around it, or the one an extension in whatever module adds it to. */
function typeWithMember(member: Node, context: ResolutionContext): Node | null {
  const holder = holdingType(member, context);
  return holder && typeExtended(holder, context);
}

/**
 * The type `member` is compiled into: the one around it, or the one an
 * extension adds it to in the file and the module that declare that type,
 * which makes it the type's own.
 */
export function homeOf(member: Node, context: ResolutionContext): Node | null {
  const holder = holdingType(member, context);
  if (!holder || !isTypeExtension(holder)) return holder;
  return extendedInPlace(holder, context) ?? holder;
}

/** The type `extension` adds to, where it is written in the file and the module that declare that type: its members are the type's own. */
function extendedInPlace(extension: Node, context: ResolutionContext): Node | null {
  const extended = extendedType(extension, context);
  return extended && extended.filePath === extension.filePath && containerOfNode(extended, context) === containerOfNode(extension, context) ? extended : null;
}

/** The path of the type `member` is a member of, as `typePathOf` writes it. */
export function homePathOf(member: Node, context: ResolutionContext): string {
  const home = homeOf(member, context);
  return home ? typePathOf(home, context) : ownerPathOf(member, context);
}

/** Methods of one name to choose among. */
interface Namesakes {
  members: readonly Node[];
  /** Those of the name the call cannot mean: a static one on a value, and the other way round. */
  hiding: readonly Node[];
  /** The types looked through, nearest first. */
  owners: readonly string[];
}

/**
 * The methods among `members` that are there to be called on a type: those no
 * nearer type hides or overrides, and none that is an interface's alone.
 * One the call cannot mean hides what takes the same below it all the same.
 */
export const methodsOf = oncePer(({ members, hiding, owners }: Namesakes) => [...owners, '', ...members.map((n) => n.id).sort(), '', ...hiding.map((n) => n.id).sort()].join('\n'), ({ members, hiding, owners }, context): DeclaredMethod[][] => {
  const paths = new Map([...members, ...hiding].map((n) => [n.id, homePathOf(n, context)]));
  const pathOf = (m: DeclaredMethod): string => paths.get(m.node.id)!;
  const all = members.map((n) => declaredMethod(n, context)).sort((a, b) => owners.indexOf(pathOf(a)) - owners.indexOf(pathOf(b)));
  const isInterfaces = (m: DeclaredMethod): boolean => holdingType(m.node, context)?.kind === 'interface';
  const ofClass = all.filter((m) => !m.implementsInterface && !(isInterfaces(m) && !isInterfaces(all[0]!)));
  const declared = ofClass.length > 0 ? ofClass : all;

  const methods: DeclaredMethod[][] = [];
  for (const method of declared) {
    const twin = methods.find((m) => (pathOf(m[0]!) === pathOf(method) || areAlternatives(m[0]!.node, method.node, context)) && isOneMethod(m[0]!, method, context));
    if (twin) twin.push(method);
    else methods.push([method]);
  }

  // The methods left that a type `nearer`'s inherits has.
  const below = (nearer: DeclaredMethod): DeclaredMethod[][] => {
    const home = homeOf(nearer.node, context);
    if (!home || isTypeExtension(home)) return [];
    const inherited = ancestorsOfType(home, context).identities;
    return methods.filter((m) => !hidden.has(m) && pathOf(m[0]!) !== pathOf(nearer) && inherited.has(pathOf(m[0]!)));
  };
  // From the farthest type to the nearest: what an override takes the place of is one of the methods left by those it overrides.
  const hidden = new Set<DeclaredMethod[]>();
  for (const [nearer] of [...methods].reverse()) {
    const possible = below(nearer!).filter((m) => sameSignature(nearer!, m[0]!, context) !== false);
    const same = possible.filter((m) => sameSignature(nearer!, m[0]!, context) === true);
    for (const m of same) hidden.add(m);
    // An override takes the place of one method: the only one it can be.
    if (nearer!.overrides && same.length === 0 && possible.length === 1) hidden.add(possible[0]!);
  }
  for (const nearer of hiding.map((n) => declaredMethod(n, context))) {
    for (const m of below(nearer)) if (sameSignature(nearer, m[0]!, context) === true) hidden.add(m);
  }
  return methods.filter((m) => !hidden.has(m));
});

/** Whether what `method` returns may have a property `name`, which `M(name = value)` then sets. */
function mayReturnSettable(method: DeclaredMethod, name: string, context: ResolutionContext): boolean {
  const returned = typeOfValue(method.node, context);
  if (returned.is !== 'declared') return returned.is === 'unknown' || returned.is === 'chosen';
  const { identities, whole } = ancestorsOf(returned.declarations, context);
  return !whole || context.getNodesByName(name).some((n) => MEMBER_KINDS.has(n.kind) && identities.has(ownerPathOf(n, context)));
}

/** The methods `members`, all of one name, are to a call that no value or type written before it tells apart. */
const groupOf = (members: readonly Node[], context: ResolutionContext): MethodGroup =>
  ({ methods: methodsOf({ members, hiding: [], owners: [...new Set(members.map((n) => ownerPathOf(n, context)))] }, context), open: mayHaveOthers(members, context) });

/** What a call means: one of `of` methods, those the project declares of them by their declarations. */
export interface Meant {
  methods: ReadonlyArray<readonly Node[]>;
  of: number;
}

/** What the declarations of one method state of it, one for each branch of an `#if`; `on` is the type of the value it is called on, where that is read. */
export function statedMethod(declarations: readonly DeclaredMethod[], on: Type | null, context: ResolutionContext): Omit<Method<Node, DotnetType>, 'extension'> {
  const method = declarations[0]!;
  return {
    declarations: declarations.map((d) => d.node),
    parameters: parametersOn(method, on, context),
    typeParameters: method.typeParameters === 0 && infersTypeParameter(method, context) ? 1 : method.typeParameters,
    typeParametersCounted: method.typeParametersCounted,
  };
}

/**
 * One method of the project as a call written where `scope` is chooses
 * between it and others: `declarations` are its declarations, one for each
 * branch of an `#if`; `onValue` where it is an extension method the call
 * writes on a value; `on` is the type of the value it is called on, where
 * that is read.
 */
function choosable(declarations: readonly DeclaredMethod[], onValue: boolean, on: Type | null, scope: FsharpRefScope, context: ResolutionContext): Method<Node, DotnetType> {
  const method = declarations[0]!;
  const home = homeOf(method.node, context);
  const order = scope.filePath === undefined ? null : compileOrderOf(scope.filePath, context);
  const opened = (holder: Node): { openedAt: number; metAt: MetAt } => {
    const { holders, container } = scopeOfCandidate(holder, context);
    const line = fileScopeOf(holder.filePath, context).byPath.get(container)?.startLine ?? 0;
    return { openedAt: enteredThrough(holder, holders, scope, context).line, metAt: { file: holder.filePath, place: order?.get(holder.filePath) ?? null, line } };
  };
  const stated = {
    ...statedMethod(declarations, on, context),
    mayReturnSettable: (name: string) => mayReturnSettable(method, name, context),
  };
  // An extension method called on a value: the value is its first parameter, the call passes the others.
  if (home && onValue) {
    const [self, ...passed] = stated.parameters ?? [];
    return { ...stated, parameters: stated.parameters === null ? null : passed, extension: { ...opened(home), receiver: self?.type ?? UNKNOWN } };
  }
  return {
    ...stated,
    extension: home && isTypeExtension(home)
      ? { ...opened(home), receiver: method.node.isStatic === true ? null : writtenTypeAt({ kind: 'name', name: home.name }, scopeAtNode(home, context), false, context) }
      : null,
  };
}

/**
 * What a call means by what `chooseMethod` said of `all`; `open` where the type may have more methods of the
 * name than those. They count for one more, where one of them may take the arguments better.
 */
export function meantBy(choice: Choice<Node>, all: ReadonlyArray<Pick<Method<Node, DotnetType>, 'declarations'>>, open: boolean): Meant {
  const oneOf = (left: ReadonlyArray<readonly Node[]>, others: number): Meant => ({ methods: left.filter((m) => m.length > 0).map((m) => [...m]), of: left.length + others });
  const outside = open ? 1 : 0;
  switch (choice.is) {
    case 'one': return oneOf([choice.declarations], choice.converts && choice.declarations.length > 0 ? outside : 0);
    case 'undecided': return oneOf(choice.methods, outside);
    // Code that compiles calls one of a type's methods: where every one is ruled out, what ruled it out was misread.
    case 'none': return oneOf(open ? [] : all.map((m) => m.declarations), 0);
  }
}

/** Stands for any method of a type that is not known. */
export const ANY_METHOD: Method<Node, DotnetType> = { declarations: [], parameters: null, typeParameters: 0, typeParametersCounted: false, extension: null, introducedBy: 'beyond' };

/**
 * What F# means by `call`, which was found to mean `choice` where it was read: those of `group`, the methods the name
 * can mean there, that are among the methods called. Each comes with every declaration of it, the branches of an `#if`
 * together. Null where none of them is.
 */
function callMeans({ call, choice }: { call: MethodCall; choice: Choice<CalledMethod> }, group: MethodGroup, scope: FsharpRefScope, context: ResolutionContext): Meant | null {
  const ofLibrary: readonly Node[] = [];
  const nodes = group.methods.map((declarations) => declarations.map((d) => d.node));
  const reached = new Map<CalledMethod, readonly Node[]>();
  for (const method of call.methods) {
    const called = 'member' in method ? ofLibrary : nodes.find((declarations) => declarations.some((n) => n.id === method.declaration));
    // Two declarations of one method are one of what the call may mean.
    if (called && (called === ofLibrary || ![...reached.values()].includes(called))) reached.set(method, called);
  }
  if (reached.size === 0) return null;
  // What did not tell the methods apart there may do so now that the bodies around it are read.
  const left = (choice.is === 'undecided' ? choice.methods.flat() : [...reached.keys()]).filter((method) => reached.has(method));
  const chosen = choice.is === 'one' && choice.declarations.every((method) => reached.has(method)) ? choice : chooseCall({ ...call, methods: left }, scope, context);
  const isLibrarys = [...reached.values()].includes(ofLibrary);
  return meantBy(choiceOver(chosen, ([method]) => reached.get(method!)!), left.map((method) => ({ declarations: reached.get(method)! })), group.open && !isLibrarys);
}

/** Which of its methods F# means by `call`, written where `scope` is. */
function chooseCall(call: MethodCall, scope: FsharpRefScope, context: ResolutionContext): Choice<CalledMethod> {
  if (call.unpreferred) return { is: 'undecided', methods: call.methods.map((method) => [method]) };
  const methods = call.methods.map((method): Method<CalledMethod, DotnetType> => {
    const { narrows, settled } = method;
    if ('member' in method) {
      const read = libraryMethodOf<CalledMethod>(method, method.member, method.of.map((of) => dotnetTypeFrom(of, ownParameter)), method.onValue);
      const extension = read.extension && method.extendsFrom ? { ...read.extension, openedAt: openedOn(dotnetLibrary(), openedAt(scope, context), method.extendsFrom) ?? WHOLE_PATH.line } : read.extension;
      return { ...read, extension, narrows, settled };
    }
    const node = context.getNodeById?.(method.declaration);
    return { ...(node ? choosable([declaredMethod(node, context)], method.extended, method.on, scope, context) : ANY_METHOD), declarations: [method], narrows, settled };
  });
  // Each method here fits the call as inference read it: a type the code left open is the one such a method takes, with the members required of it.
  const read = (given: Given | null): Pick<Argument<DotnetType>, 'type' | 'leftOpen'> => ({
    type: given ? dotnetTypeFrom(given.type, ownParameter, (limit) => ({ is: 'open', limit })) : UNKNOWN,
    ...(given?.leftOpen ? { leftOpen: true as const } : {}),
  });
  return chooseMethod(methods, { arguments: call.arguments.map(({ given, ...written }) => ({ ...written, ...read(given) })), typeArguments: 0 }, fsharpCallRules(typeRulesOf(context), context.fsharpRules ?? []));
}

/** The type parameters F# declaration `node` lists, by name. */
function typeParametersOf(node: Node | null | undefined, context: ResolutionContext): readonly string[] {
  return (node && typeParametersListed(node, context)) ?? [];
}

/** What the extractor kept in `fsharp.db` about `file`. */
const factsOf = oncePerName((file, context) => readFileFacts(context.getProjectRoot(), file));

/** Whose code each name of `file` is that may mean a declaration, by its place. */
const holdersByPlace = oncePerName((file, context) =>
  new Map([...factsOf(file, context).sites].map(([key, { place }]) => [key.split(':', 2).join(':'), place.holder])));

const NOTHING_SAID: DeclarationFacts = {};

/** What the head of F# declaration `node` says beside its name; nothing for a declaration of another language. */
function headOf(node: Node, context: ResolutionContext): DeclarationFacts {
  return (node.language === 'fsharp' ? factsOf(node.filePath, context).declarations.get(node.id) : undefined) ?? NOTHING_SAID;
}

/** What the extractor kept in `fsharp.db` about where the F# reference `ref` is written; null for one it kept nothing about. */
const writtenOf = (ref: UnresolvedRef, context: ResolutionContext): PlacedSite | null =>
  (ref.language === 'fsharp' ? factsOf(ref.filePath, context).sites.get(siteKeyOf(ref.line, ref.column, ref.referenceKind, ref.referenceName)) ?? null : null);

/** Reference kinds that name a type: only a type can be what they mean. */
const TYPE_REFERENCE_KINDS: ReadonlySet<string> = new Set(['extends', 'implements', 'type_of', 'returns']);

/** Whether `ref` is an F# name, which F#'s own lookup (`matchFsharpReference`) resolves, and nothing else: all but the file a `#load` names. */
export function isFsharpName(ref: UnresolvedRef, context: ResolutionContext): boolean {
  return ref.language === 'fsharp' && (ref.referenceKind !== 'imports' || writtenOf(ref, context) !== null);
}

/**
 * The declaration an F# name means. What a name of a body means is what inference found where it read the body
 * (`meantInBody`): each such name is looked up there, once. A type's name, and one that no body that was read
 * writes, is looked up here by the path it is written with. Null unless one declaration is meant, but for a
 * method, where the call's arguments do not settle which of its overloads it reaches: every one left is then
 * linked and marked (`resolvedTo`).
 */
export function matchFsharpReference(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const written = writtenOf(ref, context);
  if (!written) return null;
  // No C# tree read for an earlier reference is in use now.
  releaseCsharpUnits(context);
  const position = TYPE_REFERENCE_KINDS.has(ref.referenceKind) ? 'type' : written.position;
  const scope = scopeOfRef(ref, context);
  switch (position) {
    case 'scope': return matchFsharpScope(ref, written, context);
    case 'type': return resolvedTo(meantOf(typesWritten(written.path, written.typeArguments ?? 0, scope, context), written.path, scope, context), ref);
    case 'typeQualifier': {
      // The type that holds the type the whole path names: a module or a namespace there is no symbol.
      const holders = new Set(typesWritten(written.path, 0, scope, context).flatMap((named) => {
        const holder = holdingType(named, context);
        return holder ? [typePathOf(holder, context)] : [];
      }));
      const path = written.path.slice(0, -1);
      const through = reachableTypes(path.join('.'), scope, context, written.path[path.length]!);
      return resolvedTo(meantOf(through.filter((type) => holders.has(typePathOf(type, context))), path, scope, context), ref);
    }
    case 'attribute': {
      const [first] = attributePaths(written.path).map((path) => typesWritten(path, written.typeArguments ?? 0, scope, context)).filter((types) => types.length > 0);
      return resolvedTo(meantOf(first ?? [], written.path, scope, context), ref);
    }
    case 'call': case 'value': case 'pattern': case 'qualifier': case 'label': case 'record': case 'builder':
      return resolvedToEach(meantInBody(ref, written, scope, context) ?? meantByName(written, scope, context), ref);
  }
}

/** The paths of the class an attribute written `path` can be of: F# looks for one called the name with `Attribute` after it, then for one of the name itself. */
const attributePaths = (path: readonly string[]): string[][] => [`${path[path.length - 1]!}Attribute`, path[path.length - 1]!].map((name) => [...path.slice(0, -1), name]);

const typesWritten = (path: readonly string[], count: number, scope: FsharpRefScope, context: ResolutionContext): Node[] =>
  reachableTypes(withTypeArguments(path.join('.'), count), scope, context);

/** What a name no body that was read writes means where `scope` is, by its path alone. */
function meantByName(written: FsharpSite, scope: FsharpRefScope, context: ResolutionContext): Meant[] {
  const { path, position, labels } = written;
  if (position === 'record' || position === 'label') {
    const types = recordTypes(written, scope, context);
    const meant = position === 'record' ? types : types.flatMap((type) => fieldsOf(type, context).filter((field) => field.name === path[path.length - 1]));
    return labels ? [{ methods: meant.map((n) => [n]), of: meant.length }] : [];
  }
  if (position === 'builder' || written.toldByBody) return [];
  const named = (position === 'pattern' ? matchedNamed(path, scope, context) : projectNamed(path, [], scope, context));
  const upTo = pathUpToName(written);
  return [meantBody({ declarations: named?.means[upTo.length - 1] ?? [] }, upTo, scope, context)];
}

/** What the body the name `ref` is written in says it means, and the calls it makes there without naming them; null where no body that was read writes it. */
function meantInBody(ref: UnresolvedRef, written: PlacedSite, scope: FsharpRefScope, context: ResolutionContext): Meant[] | null {
  const at: At = [ref.line, ref.column];
  const upTo = pathUpToName(written);
  const name = written.position === 'record' ? RECORD : upTo[upTo.length - 1]!;
  // The accessors of a property are two bodies that start at one place.
  const { bodyAt, alsoIn = [] } = written.place;
  const inferred = (bodyAt ? [bodyAt, ...alsoIn] : []).flatMap((start) => bodiesByStart(ref.filePath, context).get(placeKey(start)) ?? [])
    .flatMap((index) => inferredBody(ref.filePath, index, context) ?? []);
  const meanings = inferred.flatMap((read) => {
    const named = written.position === 'builder' ? undefined : read.meanings.get(nameKey(at, name));
    return [...(named ? [named] : []), ...(read.unnamed.get(placeKey(at)) ?? [])];
  });
  return meanings.length === 0 ? null : meanings.map((meaning) => meantBody(meaning, upTo, scope, context));
}

/** The path the name at `written` ends: of `A.B.c`, `A.B` where what is written there is the qualifier. */
const pathUpToName = ({ path, position }: FsharpSite): readonly string[] => (position === 'qualifier' ? path.slice(0, -1) : path);

/** The declarations `meaning`, of a name written `path` and read where `scope` is, comes to. */
function meantBody({ declarations, called, isUndecided, mayBeAnother }: Meaning, path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Meant {
  // What an `#if` around the name leaves out of its build, or a function value around it may not use, is not meant.
  const nodes = [...new Set(declarations)].flatMap((id) => context.getNodeById?.(id) ?? []).filter((n) => isSeenFrom(n, scope, context));
  if (nodes.length === 0) return { methods: [], of: 0 };
  if (nodes.every((n) => n.kind === 'method' || (n.kind === 'property' && argumentGroupsOf(n, context) > 0))) {
    const group = groupOf(nodes, context);
    const meant = called ? callMeans(called, group, scope, context) : null;
    if (meant) return mayBeAnother ? { methods: meant.methods, of: meant.methods.length + 1 } : meant;
    if (isUndecided) return { methods: group.methods.map((declared) => declared.map((d) => d.node)), of: group.methods.length + (mayBeAnother ? 1 : 0) };
    // Code that compiles calls one of a type's methods: where none is found to take the call, it is one of those the project does not declare, or what ruled it out was misread.
    const isAnother = called?.call.methods.length === 0 && group.open;
    if (isAnother) return { methods: [], of: 0 };
    return { methods: group.methods.map((declared) => declared.map((d) => d.node)), of: group.methods.length + (group.open && group.methods.length > 1 ? 1 : 0) };
  }
  if (isUndecided) return { methods: nodes.map((n) => [n]), of: nodes.length };
  return meantOf(nodes, path, scope, context);
}

/** What a name written `path` means that means `nodes`, which stand beside each other in the builds it is read in. */
function meantOf(nodes: Node[], path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Meant {
  if (nodes.length === 0) return { methods: [], of: 0 };
  // What is written after a value is a member of its type, which no path names.
  const through = atPath(scope, path.slice(0, -1).join('.'));
  const inEach = visibleByBuild(nodes, nodes.some((n) => isReached(n, through, context)) ? through : scope, context).map((inOne) => declaredAs(inOne, context));
  return { methods: inEach.flatMap((meant) => meant.methods), of: Math.max(...inEach.map((meant) => meant.of)) };
}

/** The project's methods marked `[<CustomOperation("where")>]`, by the name a computation expression calls each by. */
const customOperations = oncePerProject((context) =>
  groupedBy(context.getNodesByKind('method'), (method) => (method.language === 'fsharp' ? customOperationOf(method.name, method.decorators ?? []) : null)));

/** The declarations of one path among `nearest`, the nearest first: none unless they are all of one path. */
export function declaredAs(nearest: readonly Node[], context: ResolutionContext): Meant {
  const [first] = nearest;
  if (!first) return { methods: [], of: 0 };
  const path = pathOfNode(first, context);
  if (nearest.some((n) => pathOfNode(n, context) !== path)) return { methods: [], of: 0 };
  // One path declared in several files is one declaration in each build; C# writes the parts of one type in several.
  const files = first.language === 'fsharp' ? [...new Set(nearest.map((n) => n.filePath))] : [first.filePath];
  const declared = files.map((file) => {
    // Of several in one file, the first, and each one some build has without those before it.
    const kept: Node[] = [];
    for (const n of nearest) {
      if (n.filePath !== file) continue;
      if (kept.length === 0 || someBuildMeets(buildConditionsOf(n, context), kept.map((before) => buildConditionsOf(before, context)))) kept.push(n);
    }
    return kept;
  });
  return { methods: declared, of: declared.length };
}

/** The namespace or module an `open` names, or `module Json = Thoth.Json`: of the declarations the file sees, its own, else the first. */
function matchFsharpScope(ref: UnresolvedRef, written: FsharpSite, context: ResolutionContext): ResolvedRef | null {
  const scope = scopeOfRef(ref, context);
  const declared = declaredScopes(context);
  const around = [...scopePrefixes(scope.container), ...(scope.openedPaths ?? []).map(({ path }) => path)];
  const named = openedPaths(around, [{ name: written.path.join('.'), line: ref.line }], declared)
    .flatMap(({ path }) => declared.get(path) ?? []).filter((n) => isSeenFrom(n, scope, context));
  const [meant] = preferCallSiteFile([...named.filter((n) => n.language === 'fsharp'), ...named.filter((n) => n.language !== 'fsharp')], ref.filePath);
  return meant ? { original: ref, targetNodeId: meant.id, confidence: 0.95, resolvedBy: 'import' } : null;
}

/** The extension methods named `name`, wherever they are declared: asked at each call of a method of that name, so read once. */
const extensionMethodsNamed = oncePerName((name, context) => context.getNodesByName(name).filter((n) => isExtensionMethod(n, context)));

/** The active pattern (`let (|Even|Odd|) n = …`) that `node` is a case of; null for any other declaration, a union's case among them. */
function activePatternOf(node: Node, context: ResolutionContext): Node | null {
  if (node.kind !== 'enum_member' || node.language !== 'fsharp') return null;
  const segments = node.qualifiedName.split('::');
  const owner = segments.slice(0, -1).join('::');
  return context.getNodesByName(segments[segments.length - 2] ?? '').find((n) => n.kind === 'function' && activePatternCases(n.name) !== null && n.filePath === node.filePath && n.qualifiedName === owner) ?? null;
}

/** A link to each declaration of what a name can mean; where that is one of several, each says so. */
export function resolvedTo(meant: Meant, ref: UnresolvedRef): ResolvedRef | null {
  return resolvedToEach([meant], ref);
}

/** A link to each declaration of what is meant by each of `all`, which one place names together: one of several says so, unless it is what another of them means for certain. */
function resolvedToEach(all: readonly Meant[], ref: UnresolvedRef): ResolvedRef | null {
  const among = new Map<string, number>();
  for (const { methods, of } of all) for (const { id } of methods.flat()) among.set(id, Math.min(of, among.get(id) ?? of));
  const [first, ...rest] = [...among].map(([targetNodeId, of]) => ({ targetNodeId, ...(of > 1 ? { metadata: { oneOf: of } } : {}) }));
  if (!first) return null;
  return { original: ref, confidence: 0.9, resolvedBy: 'exact-match', ...first, ...(rest.length > 0 ? { alsoTargets: rest } : {}) };
}

/**
 * Whether the type `methods` are of may have others of their name that the project does not declare: a type it
 * only extends, or one with a base of another assembly, has those FSharp.Core and .NET declare for it, and any
 * where what it is, or inherits, is of neither.
 */
function mayHaveOthers(methods: readonly Node[], context: ResolutionContext): boolean {
  const [first] = methods;
  if (!first) return true;
  const types: Node[] = [];
  const extended: LibraryEntity[] = [];
  for (const method of methods) {
    const holder = holdingType(method, context);
    if (!holder) return true;
    if (!isTypeExtension(holder)) {
      types.push(holder);
      continue;
    }
    const scope = scopeAtNode(holder, context);
    const declared = reachableTypes(holder.name, scope, context);
    const entity = declared.length > 0 ? null : libraryEntityNamed(holder.name, openedAt(scope, context));
    if (declared.length === 0 && !entity) return true;
    types.push(...declared);
    if (entity) extended.push(entity.entity);
  }
  const above = ancestorsOf(types, context);
  return !above.whole || !above.membersWhole || above.known.some((base) => declaredByLibrary(first.name, base)) ||
    extended.some((entity) => declaresMember(entity, first.name, dotnetLibrary()));
}

/**
 * Which name of the label `label` is the field of the record type `type`: before it the label names that type or
 * where it is, and after it the fields of what the field holds (`{ order with Order.Customer.Name = n }`).
 */
function fieldAt(label: readonly string[], type: Node, scope: FsharpRefScope, context: ResolutionContext): number {
  for (let i = label.length - 1; i > 0; i--) if (typesThrough(label.slice(0, i + 1), scope, context).some((of) => of.id === type.id)) return i;
  return 0;
}

/**
 * The record types the labels of `written` can mean, one declaration of each:
 * one type where F#'s rule settles it, and where the type of a copied value is
 * what decides and the source does not state it, every type with those labels.
 */
function recordTypes(written: FsharpSite, scope: FsharpRefScope, context: ResolutionContext): Node[] {
  if (!written.labels || written.labels.length === 0) return [];
  return recordTypesOf({ written, listed: written.labels, scope }, context);
}

/** The same; the labels of one record are one list, which each of them holds. */
const recordTypesOf = oncePer((record: { written: FsharpSite; listed: string[][]; scope: FsharpRefScope }) => record.listed, ({ written, listed, scope }, context): Node[] => {
  // What is copied decides, and inference did not tell it: each type with the labels may be it.
  const isCopy = written.copy === true;
  // F# reads each label by itself, and builds the first type the first label can mean that every other can mean too.
  const read = listed.map((label) => ({ name: label[0]!, through: typesOfWhole(label, scope, context) }));
  const alone = read.filter(({ through }) => through.length === 0).map(({ name }) => name);
  const [first, ...others] = read.map(({ through }) => through).filter((through) => through.length > 0);
  const local = atPath(scope, '');
  const labelled = first
    ? first.filter((type) => others.every((of) => of.some((other) => other.id === type.id)) &&
      (alone.length === 0 || (isLabelledBy(type, alone, context) && isNamed(type, local, context))))
    : recordsLabelled(alone, isCopy ? 'each' : 'latest', local, context);
  // Of several, one whose fields are the labels written and no more comes before the others.
  const exact = labelled.filter((type) => fieldsOf(type, context).length === listed.length);
  const types = exact.length > 0 && !isCopy ? exact : labelled;
  const built = isCopy ? types : latestVisible(types, scope, context);
  const paths = new Map(built.map((t) => [t.qualifiedName, t]));
  return isCopy || paths.size === 1 ? [...paths.values()] : [];
});

/** The fields each type of `file` declares, by the type's id. */
const fieldsIn = oncePerName((file, context) => groupedBy(context.getNodesInFile(file).filter((n) => n.kind === 'field'), (field) => holdingType(field, context)?.id));

const fieldsOf = (type: Node, context: ResolutionContext): readonly Node[] => fieldsIn(type.filePath, context).get(type.id) ?? [];

const fieldNamesOf = oncePerNode((type, context): ReadonlySet<string> => new Set(fieldsOf(type, context).map((field) => field.name)));

/** The F# types that declare a field named `name`. */
const typesWithField = oncePerName((name, context): readonly Node[] =>
  [...new Set(context.getNodesByName(name).flatMap((n) => (n.language === 'fsharp' && n.kind === 'field' ? holdingType(n, context) ?? [] : [])))]);

/** The same, by each ending of the path of what holds them. */
const typesWithFieldIn = oncePerName((name, context) =>
  grouped(siblingsOf(typesWithField(name, context), context).flatMap((siblings) =>
    pathEndings(scopeOfCandidate(siblings[0]!.node, context).container).map((path) => [path, siblings] as const))));

/**
 * Whether labels written alone can mean the fields `names` of `type`: a field a class declares is no label, and a
 * record marked `[<RequireQualifiedAccess>]` gives its labels only by its name.
 */
function isLabelledBy(type: Node, names: readonly string[], context: ResolutionContext): boolean {
  if (kindOfType(type) !== 'record' || hasAttribute(type, 'RequireQualifiedAccess')) return false;
  const own = fieldNamesOf(type, context);
  return names.every((name) => own.has(name));
}

/** The records labels `names`, written together and alone, can mean, by the path of each scope that holds some; those with no other field apart. */
const recordsWithLabels = oncePer((names: readonly string[]) => JSON.stringify([...names].sort()), (names, context): ReadonlyMap<string, Siblings[]> => {
  const [fewest = []] = names.map((name) => typesWithField(name, context)).sort((a, b) => a.length - b.length);
  const siblings = siblingsOf(fewest.filter((type) => isLabelledBy(type, names, context)), context, (type) => fieldsOf(type, context).length === names.length);
  return grouped(siblings.flatMap((of) => {
    const { container, holders } = scopeOfCandidate(of[0]!.node, context);
    return [...new Set([container, ...holders])].map((path) => [path, of] as const);
  }));
});

/** The records in scope that labels `names`, written together and alone, can mean: each, or of those one scope of a file declares the latest. */
function recordsLabelled(names: readonly string[], which: 'each' | 'latest', scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const byScope = recordsWithLabels(names, context);
  return inPlace([...new Set(pathsInReach(scope).flatMap((path) => byScope.get(path) ?? []))].flatMap((siblings) => {
    const named = namedOf(siblings, scope, context);
    return siblings.slice(which === 'each' ? 0 : Math.max(0, named - 1), named);
  }));
}

/**
 * The types a label written through a path can mean where `scope` is: through a module (`Dom.Name`), the first
 * type the module declares with a field of the name, of whatever kind; through a type (`Customer.Name`), that type.
 */
function typesThrough(label: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const name = label[label.length - 1]!;
  const qualifier = label.slice(0, -1).join('.');
  const through = atPath(scope, qualifier);
  const held = typesWithFieldIn(name, context);
  const inModule = [...new Set(writtenHolders(through.qualifiers).flatMap((path) => held.get(path) ?? []))]
    .flatMap((siblings) => siblings.slice(0, 1).map(({ node }) => node)).filter((t) => isNamed(t, through, context));
  if (inModule.length > 0) {
    // Of several modules the path can name, the one that became visible last.
    const modules = new Set(latestVisible(inModule, through, context).map((t) => scopeOfCandidate(t, context).container));
    const declared = inModule.filter((t) => modules.has(scopeOfCandidate(t, context).container));
    const order = scope.filePath === undefined ? null : compileOrderOf(scope.filePath, context);
    const at = (t: Node): number => order?.get(t.filePath) ?? 0;
    const firstOf = declared.reduce((first, t) => (at(t) < at(first) || (at(t) === at(first) && t.startLine < first.startLine) ? t : first));
    // What one branch of an `#if` declares stands beside what the other does.
    return typesNamed(firstOf.name, context).filter((t) => t.id === firstOf.id || (t.qualifiedName === firstOf.qualifiedName && areAlternatives(t, firstOf, context) && fieldNamesOf(t, context).has(name) &&
      modules.has(scopeOfCandidate(t, context).container) && isNamed(t, through, context)));
  }
  return reachableTypes(qualifier, scope, context).filter((t) => fieldNamesOf(t, context).has(name));
}

/** The same of a label that may go on into what its field holds (`Order.Customer.Name`). None where its first name is the field: in a label alone, and in `Customer.Name` where `Customer` is no type or module with a `Name`. */
function typesOfWhole(label: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  for (let names = label.length; names > 1; names--) {
    const types = typesThrough(label.slice(0, names), scope, context);
    if (types.length > 0) return types;
  }
  return [];
}

/** Who sees a declaration, by what is written on it and on the modules and types around it. */
interface Access {
  /** The scopes whose code alone sees it. */
  privateTo: { path: string; namespace: boolean }[];
  /** Whether its assembly alone sees it. */
  isInternal: boolean;
  /** The declaration and the types around it, whose access is combined into its own. */
  around: readonly Node[];
}

const accessOf = oncePerNode((candidate, context): Access => {
  const nodes = nodesAroundLine(context, candidate.filePath, candidate.startLine);
  // One part of a C# `partial` type says who sees it, for all of them.
  const isOpenInAnotherPart = (n: Node): boolean => n.language === 'csharp' && TYPE_KINDS.has(n.kind) &&
    context.getNodesByQualifiedName(n.qualifiedName).some((part) => part.language === 'csharp' && part.kind === n.kind && part.visibility !== 'private' && part.visibility !== 'internal');
  const around = [candidate, ...nodes.filter((n) => n.id !== candidate.id && TYPE_KINDS.has(n.kind) && containsPosition(n, candidate.startLine, candidate.startColumn))]
    .filter((n) => !isOpenInAnotherPart(n));
  const privateTo = around
    // A class's `let` is the classLet rule's (isFsharpCandidateReachable).
    .filter((n) => n.visibility === 'private' && n.decorators?.[0] !== 'let')
    .map((n) => {
      const path = containerOfNode(n, context);
      return { path, namespace: n.language === 'fsharp' && fileScopeOf(n.filePath, context).byPath.get(path)?.kind === 'namespace' };
    });
  return { privateTo, isInternal: around.some((n) => n.visibility === 'internal'), around };
});

/**
 * Whether F#'s `private` and `internal` let code in `refContainer` (a dotted
 * path) of `file` reach `candidate`. An `internal` declaration is seen in its
 * own project and in those it names in an `InternalsVisibleTo`. A `private`
 * declaration is its enclosing scope's: code inside that module or type (one
 * file, as neither spans files) or that namespace (in any file of it) sees it. The contents of a `private` module or type are
 * private to where it is, as F# combines their access with it.
 */
function isAccessible(candidate: Node, file: string, refContainer: string, context: ResolutionContext): boolean {
  const access = accessOf(candidate, context);
  return access.privateTo.every(({ path, namespace }) => isPathPrefix(path, refContainer) && (namespace || candidate.filePath === file)) &&
    (!access.isInternal || seesInternalsOf(candidate.filePath, file, context));
}

/**
 * Whether C# shows `candidate` to the F# code where `scope` is, which is in another assembly: what is `internal`,
 * to an assembly it names its friend; what is `protected`, to the types that inherit the one it is declared in;
 * `protected internal` to either, `private protected` to what is both, `private` to none. So for each type around it.
 */
function isCsharpShownTo(candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  const file = scope.filePath;
  if (file === undefined) return true;
  let friend: boolean | undefined;
  const isFriend = (): boolean => (friend ??= seesCsharpInternalsOf(candidate.filePath, file, csharpFriendAssemblies, context));
  return accessOf(candidate, context).around.every((n) => {
    if (n.visibility !== 'private' && n.visibility !== 'internal' && n.visibility !== 'protected') return true;
    const isHeir = (): boolean => isInHeirOf(n, scope, context);
    // The first modifier is the one the declaration is known by; the other of a pair is read where it is written.
    const written = (word: string): boolean => csharpModifiersOf(n, context)?.includes(word) === true;
    switch (n.visibility) {
      case 'private': return isHeir() && written('protected') && isFriend();
      case 'internal': return isFriend() || (isHeir() && written('protected'));
      case 'protected': return isHeir() ? !written('private') || isFriend() : written('internal') && isFriend();
    }
  });
}

/**
 * Whether the code where `scope` is belongs to a type that is, or inherits, the type `declaration` is declared
 * in: the nearest type or object expression around it, and none where the code is a function value in there.
 */
function isInHeirOf(declaration: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  const declaring = holdingType(declaration, context);
  const { holder } = scope;
  if (!declaring || holder?.type === undefined || holder.inClosure) return false;
  const family = context.getNodeById?.(holder.type);
  if (!family) return false;
  const own = isTypeExtension(family) ? extendedInPlace(family, context) : family;
  return own !== null && ancestorsOfType(own, context).identities.has(typePathOf(declaring, context));
}

/** Kinds a `let` binds: in its own body only when written `let rec`. */
const LET_BOUND_KINDS: ReadonlySet<string> = new Set(['function', 'variable', 'constant']);

/** A position in a file. */
interface Place {
  filePath: string;
  line: number;
  column: number;
}

/**
 * Whether `candidate`, declared in `ref`'s own file, is not in scope yet where
 * `ref` is written: a file is read top to bottom, so a name means what is
 * declared above it, and a `let` without `rec` does not see itself in its own
 * body (the name there is an earlier one). Except inside a `module rec` or
 * `namespace rec`, among the bindings of one `let rec … and …` or the types of
 * one `type … and …`, and among a type's members, which see each other
 * wherever they are written: a member is in scope where the type, or the
 * extension, it is written in is.
 */
function isNotYetInScope(candidate: Node, ref: Place, context: ResolutionContext): boolean {
  if (isTypeMember(candidate)) {
    const holder = holdingType(candidate, context);
    return holder !== null && isNotYetInScope(holder, ref, context);
  }
  // A case of an active pattern is in scope where the pattern is, and in the pattern's own definition, which returns it.
  const pattern = candidate.kind === 'enum_member' ? activePatternOf(candidate, context) : null;
  if (pattern) return !containsPosition(pattern, ref.line, ref.column) && isNotYetInScope(pattern, ref, context);
  const below = candidate.startLine > ref.line || (candidate.startLine === ref.line && candidate.startColumn > ref.column);
  const letBound = LET_BOUND_KINDS.has(candidate.kind) || candidate.decorators?.[0] === 'let';
  const ownBody = !below && letBound && containsPosition(candidate, ref.line, ref.column);
  if (!below && !ownBody) return false;
  const nodes = nodesAroundLine(context, candidate.filePath, candidate.startLine);
  const recursive = (n: Node): boolean => (n.kind === 'module' || n.kind === 'namespace') && n.decorators?.includes('rec') === true;
  if (nodes.some((n) => recursive(n) && containsPosition(n, candidate.startLine, candidate.startColumn) && containsPosition(n, ref.line, ref.column))) {
    return false;
  }
  if (ownBody && candidate.decorators?.includes('rec')) return false;
  // A case is in scope from where its union is.
  const joined = candidate.kind === 'enum_member' ? (holdingType(candidate, context) ?? candidate) : candidate;
  const groupStart = recursiveGroupStart(joined, context);
  return groupStart === null || ref.line < groupStart;
}

/**
 * The first line of the `let rec … and …` or `type … and …` group `candidate`
 * joins with `and`, or null when it joins none: its members are all in scope
 * from the group's first line. The group is the declarations of its scope the
 * extractor marked `and`, back to the one that opens it, and a `let` group is
 * recursive only when that one is written `let rec`.
 */
function recursiveGroupStart(candidate: Node, context: ResolutionContext): number | null {
  if (!candidate.decorators?.includes('and')) return null;
  return groupStartsIn(candidate.filePath, context).get(candidate.id) ?? null;
}

/** By the id of each declaration of a file joined with `and`: the first line of its group, where the group is recursive. */
const groupStartsIn = oncePerName((file, context): ReadonlyMap<string, number> => {
  const declarations = context.getNodesInFile(file)
    .filter((n) => LET_BOUND_KINDS.has(n.kind) || n.decorators?.[0] === 'let' || (TYPE_DEFINITION_KINDS.has(n.kind)))
    .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
  const starts = new Map<string, number>();
  const heads = new Map<string, Node>();
  for (const n of declarations) {
    const container = fsharpContainerOf(n.qualifiedName);
    if (!n.decorators?.includes('and')) {
      heads.set(container, n);
      continue;
    }
    const head = heads.get(container);
    if (head && (TYPE_KINDS.has(head.kind) || head.decorators?.includes('rec'))) starts.set(n.id, head.startLine);
  }
  return starts;
});

/** Whether `candidate`'s file comes after `file` in the F# project that compiles both, so `file` cannot see it. */
function isCompiledLater(candidate: Node, file: string, context: ResolutionContext): boolean {
  const order = compileOrderOf(file, context);
  const at = order?.get(file);
  const candidateAt = order?.get(candidate.filePath);
  return at !== undefined && candidateAt !== undefined && candidateAt > at;
}

/**
 * Whether F# file `file` sees the file of `candidate`. One it only may see is
 * not seen past a declaration of the same path in a file it does see: two
 * projects with a `module Data` each mean their own.
 */
function isFileSeenFrom(candidate: Node, file: string, context: ResolutionContext): boolean {
  const sight = sightOfFsharp(candidate.filePath, file, context);
  if (sight !== 'possible') return sight === 'known';
  return !namesakesOf(candidate, context).some((n) => n.filePath !== candidate.filePath && n.filePath !== file && sightOfFsharp(n.filePath, file, context) === 'known');
}

/** The F# declarations named `name`, by the container of each. */
const declaredByContainer = oncePerName((name, context) =>
  groupedBy(context.getNodesByName(name).filter((n) => n.language === 'fsharp'), (n) => scopeOfCandidate(n, context).container));

/** The F# declarations of the name and the container of `node`, itself among them. */
function namesakesOf(node: Node, context: ResolutionContext): readonly Node[] {
  return declaredByContainer(node.name, context).get(scopeOfCandidate(node, context).container) ?? [];
}

/**
 * Whether `candidate` exists for code where `scope` is, whatever name would
 * reach it. A file sees only what the files compiled before it declare, of its
 * own only what stands above, nothing private to a scope it is not in, and
 * nothing an `#if` leaves out of every build that has the code. What another
 * .NET language declares is in an assembly of its own.
 */
function isSeenFrom(candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  if (scope.filePath === undefined) return true;
  if (candidate.language === 'csharp') return isCsharpShownTo(candidate, scope, context);
  if (candidate.language !== 'fsharp') return true;
  const at = { filePath: scope.filePath, line: scope.line ?? 0, column: scope.column ?? 0 };
  return haveBuildTogether(candidate, scope, context) && (candidate.filePath === at.filePath
    ? !isNotYetInScope(candidate, at, context)
    : isFileSeenFrom(candidate, at.filePath, context) && !isCompiledLater(candidate, at.filePath, context)) &&
    isAccessible(candidate, at.filePath, scope.container, context);
}

/** Whether what is written as `scope` says is a name of `candidate`, wherever it is seen from. */
const isReached = (candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean =>
  isFsharpCandidateReachable(scope, scopeOfCandidate(candidate, context), candidate.filePath === scope.filePath);

/** Whether what is written as `scope` says is a name of `candidate` that is seen from there. */
const isNamed = (candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean => isSeenFrom(candidate, scope, context) && isReached(candidate, scope, context);

// ---------------------------------------------------------------------------
// Types F# infers (`fsharp-inference`), read against the project's declarations
// ---------------------------------------------------------------------------

/** What inference has read of a file's bodies, by the body's index: null while it is being read, and for one that is nested too deep to read. */
const bodiesRead = oncePerName((): Array<Inferred | null | undefined> => []);

/** Where a body declares a name. */
interface DeclaringBody {
  line: number;
  key: string;
  body: number;
}

/** What is open in `container` after the opens of `openedPaths`, the latest opened first, then the scopes around it, then what F# opens in every file. */
function openedIn(container: string, openedPaths: readonly Opened[]): readonly Opened[] {
  const everywhere = dotnetLibrary().opened;
  return [
    ...[...openedPaths].reverse(),
    ...pathPrefixes(container).reverse().map((path) => ({ path, line: 0 })),
    ...everywhere.map((path, i) => ({ path, line: i - everywhere.length })).reverse(),
  ];
}

/** What is open at a place, and what each path read there was found to name in the library, in an expression and as a case: null for most names of a project. */
const libraryReadAt = oncePer(
  (scope: FsharpRefScope) => scope.openedPaths ?? scope,
  ({ openedPaths = [], container }) => ({
    opened: openedIn(container, openedPaths),
    paths: new Map<string, LibraryPath | null>(),
    cases: new Map<string, LibraryCase | null>(),
  }));

const openedAt = (scope: FsharpRefScope, context: ResolutionContext): readonly Opened[] => libraryReadAt(scope, context).opened;

/** What the library has that the head of `path` names where `scope` is. */
function libraryPathAt(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): LibraryPath | null {
  const { opened, paths } = libraryReadAt(scope, context);
  const key = path.join('\n');
  let found = paths.get(key);
  if (found === undefined) paths.set(key, (found = libraryPath(dotnetLibrary(), opened, path.map(libraryName))));
  return found;
}

/** The case of the library that a pattern written `path` names where `scope` is. */
function libraryCaseAt(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): LibraryCase | null {
  const { opened, cases } = libraryReadAt(scope, context);
  const key = path.join('\n');
  const known = cases.get(key);
  if (known !== undefined) return known;
  const found = libraryCase(dotnetLibrary(), opened, path);
  cases.set(key, found);
  return found;
}

/** What `path` names in the library where `scope` is, with how many of its names. */
function libraryThrough(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): LibraryPath | null {
  const whole = path.length > 1 ? withoutAlias(path, scope) : path;
  const found = libraryPathAt(whole, scope, context);
  // A path that ends within what the first name stands for names no more than that module.
  const taken = found ? found.taken - (whole.length - path.length) : 0;
  return found && taken > 0 ? { ...found, taken } : null;
}

/** What the library has that an expression written `path` names where `scope` is, the whole of it. */
function libraryAt(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): LibraryPath | null {
  const found = libraryThrough(path, scope, context);
  if (found?.taken !== path.length) return null;
  // A type whose name alone is no expression is one only where nothing else has the name.
  return found.is === 'types' && !found.entities.some(libraryTypeNamesItself) ? null : found;
}

/** The type of FSharp.Core or .NET that `name`, written with its number of type arguments, names where `opened` are open, and the line that brought it into scope. */
function libraryEntityNamed(name: string, opened: readonly Opened[]): { entity: LibraryEntity; line: number } | null {
  const library = dotnetLibrary();
  const typePath = withoutTypeArguments(name);
  const arity = typeArgumentsOf(name);
  const dot = typePath.lastIndexOf('.');
  for (const { path: root, line } of [...opened, WHOLE_PATH]) {
    const entity = library.named(dot < 0 ? root : joinPath(root, typePath.slice(0, dot)), typePath.slice(dot + 1)).find((e) => e.kind !== 'module' && e.typeParameters === arity);
    if (entity) return { entity, line };
  }
  return null;
}

/**
 * A type of the resolver's own as inference reads it: what it does not tell is not known. `ofOwn` says what a type
 * parameter of the declaration it is written in stands for, by its name.
 */
function inferenceTypeFrom(type: DotnetType, context: ResolutionContext, ofOwn: (name: string) => Type = unknownType): Type {
  const read = (t: DotnetType): Type => inferenceTypeFrom(t, context, ofOwn);
  switch (type.is) {
    case 'known': {
      const entity = dotnetLibrary().entity(type.name);
      return entity ? libraryType(entity, type.arguments.map(read)) : unknownType();
    }
    case 'declared':
      return { is: 'project', path: typePathOf(type.declarations[0], context), declarations: type.declarations, arguments: type.arguments?.map(read) ?? [] };
    case 'outside': {
      const args = type.arguments.map(read);
      const [, container = '', ...opens] = type.opened.split('\n');
      const named = libraryEntityNamed(type.name, openedIn(container, opens.map((path, i) => ({ path, line: i + 1 }))));
      return named ? libraryType(named.entity, args) : { is: 'other', key: `${type.name}\n${type.opened}`, arguments: args };
    }
    case 'made': return { ...type, arguments: type.arguments.map(read) };
    case 'array': return { is: 'array', of: read(type.of) };
    case 'function': return functionOf(read(type.from), read(type.to));
    case 'tuple': return { is: 'tuple', items: type.items.map(read) };
    case 'own': return ofOwn(type.name);
    case 'pointer': {
      const { name, arguments: args } = namedPointer(type.of);
      return inferenceTypeFrom({ is: 'known', name, arguments: args }, context, ofOwn);
    }
    case 'chosen': return type.name === undefined ? unknownType() : ofOwn(type.name);
    case 'named': case 'open': case 'unknown': return unknownType();
  }
}

/**
 * What a call gives the C# method `member`, each type parameter as `variable` says: the type of its one
 * parameter, a tuple for more, a unit for none. A parameter that takes a reference, or gives a value back, is
 * not told, and nothing is where the declaration cannot be read.
 */
function csharpArgumentsOf(member: Node, variable: (name: string) => Type, context: ResolutionContext): Type {
  const method = member.kind === 'method' ? csharpMethodOf(member, context) : null;
  if (!method) return unknownType();
  return asOne(method.inType.types.map((type, i) => (method.parameters[i]?.passing === 'value' ? inferenceTypeFrom(withoutOutside(type), context, variable) : unknownType())));
}

/**
 * A type inference read, as the resolver's own states types: only what those can state. `ofParameter` says what a
 * type parameter the source names is where the type is read, null where that is not told. `ofOpen` says what a type
 * the code has yet to settle is there, given what the code has asked of it so far; null for what it is at least.
 */
function dotnetTypeFrom(
  type: Type,
  ofParameter: (parameter: Type & { is: 'parameter' }) => DotnetType | null = () => null,
  ofOpen: (limit: TypeLimit | null, variable: Variable) => DotnetType | null = () => null,
): DotnetType {
  const read = (t: Type): DotnetType => dotnetTypeFrom(t, ofParameter, ofOpen);
  const written = resolved(type);
  // Nothing the compiler may know of it is unread: it is whatever its next use makes it, within what its uses so far asked.
  if (written.is === 'variable' && !written.of.partial) {
    const { atLeast, kinds } = written.of;
    const open = ofOpen(atLeast.length + kinds.length === 0 ? null : { atLeast: atLeast.map(read), has: [], kinds, whole: true }, written.of);
    if (open) return open;
  }
  const told = written.is === 'parameter' ? ofParameter(written) : null;
  if (told) return told;
  const known = asReceiver(type);
  switch (known.is) {
    case 'library': {
      const [unit] = known.arguments;
      if (!known.entity.unmeasured || !unit) return libraryTypeOf(known.entity, known.arguments.map(read)) ?? UNKNOWN;
      const told = read(unit);
      if (told.is !== 'unknown') return libraryTypeOf(known.entity, [told]) ?? UNKNOWN;
      // A type yet to be settled in the unit makes it any unit. A unit not told at all may be none, and the number then another type.
      const settles = unsettledIn(unit);
      const open = settles && ofOpen(null, settles);
      return (open && libraryTypeOf(known.entity, [open])) ?? UNKNOWN;
    }
    case 'project': {
      const [first, ...rest] = known.declarations;
      return first ? { is: 'declared', declarations: [first, ...rest], arguments: known.arguments.map(read) } : UNKNOWN;
    }
    case 'array': return { is: 'array', of: read(known.of) };
    case 'function': return { is: 'function', from: read(known.from), to: read(known.to) };
    case 'tuple': return { is: 'tuple', items: known.items.map(read) };
    case 'other': {
      const at = known.key.indexOf('\n');
      return at < 0 ? UNKNOWN : { is: 'outside', name: known.key.slice(0, at), opened: known.key.slice(at + 1), arguments: known.arguments.map(read) };
    }
    case 'made': {
      const told = known.how.asTold(known);
      return told ? { is: 'made', how: told.how, key: told.key, arguments: told.arguments.map(read) } : UNKNOWN;
    }
    case 'variable': case 'parameter': return UNKNOWN;
  }
}

/** A type yet to be settled that `type` is made of: whatever it is settled as makes the type; null where there is none, or part of it is not read. */
function unsettledIn(type: Type): Variable | null {
  const known = resolved(type);
  if (known.is === 'variable') return known.of.partial ? null : known.of;
  for (const part of known.is === 'made' ? known.arguments : []) {
    const open = unsettledIn(part);
    if (open) return open;
  }
  return null;
}

/**
 * A type parameter where the code that has a value of it is written: one the declaration around it lists is a
 * type of its own, and one it only names is some type within what the declaration says of it.
 */
function ownParameter(parameter: Type & { is: 'parameter' }): DotnetType | null {
  const said = parameter.limit;
  const limit = said && { atLeast: said.atLeast.map((least) => dotnetTypeFrom(least, ownParameter)), has: said.has, kinds: said.kinds, whole: said.whole };
  if (parameter.declared) return { is: 'own', name: parameter.name, limit };
  return { is: 'named', name: parameter.name, limit: limit ?? { atLeast: [], has: [], kinds: [], whole: false } };
}

/** The project type `declarations` declare, each of its type parameters whatever a use makes it. */
function projectTypeOf(declarations: readonly Node[], args: readonly Type[] | null, context: ResolutionContext): Type {
  const [first, ...rest] = declarations;
  if (!first || !rest.every((t) => typePathOf(t, context) === typePathOf(first, context))) return unknownType();
  const meant = abbreviated(first, args, context);
  if (meant) return meant;
  const count = typeParameterCountOf(first, context) ?? 0;
  return { is: 'project', path: typePathOf(first, context), declarations, arguments: Array.from({ length: count }, (_, i) => args?.[i] ?? chosenType()) };
}

/** What `on` is written with for each of the type parameters `names` its declaration lists. */
const argumentsOf = (on: ProjectType | null, names: readonly string[]) => (name: string): Type => on?.arguments[names.indexOf(name)] ?? unknownType();

/**
 * What F# type `type` is another name of (`type Id = int`), with the type parameters it lists by their names;
 * null for a type of its own.
 */
const abbreviation = oncePerNode((type, context): Type | null => {
  const isAlias = type.kind === 'type_alias';
  if (type.language !== 'fsharp') return isAlias ? unknownType() : null;
  const stated = headOf(type, context).result;
  // `type A = B` is a union of one case `B` where no type is called so, or `B` is its own name.
  if (!isAlias && (stated?.kind !== 'name' || stated.name === type.name)) return null;
  const meant = inferenceTypeWritten(stated, scopeAtNode(type, context), (name) => ({ is: 'parameter', name, declared: false, limit: null }), context);
  return !isAlias && dotnetTypeFrom(meant).is === 'outside' ? unknownType() : meant;
}, () => unknownType());

/** What project type `type` is another name of, written with `args`; null for a type of its own. */
function abbreviated(type: Node, args: readonly Type[] | null, context: ResolutionContext): Type | null {
  const meant = abbreviation(type, context);
  if (!meant) return null;
  const names = typeParametersOf(type, context);
  return withParameters(meant, (name) => args?.[names.indexOf(name)] ?? chosenType());
}

/** The type `declarations` declare, as the resolver's own states types. */
function declaredType(declarations: readonly Node[], context: ResolutionContext): DotnetType {
  return dotnetTypeFrom(projectTypeOf(declarations, null, context));
}

/**
 * The type an annotation writes where `scope` is, with what `variable` says a type variable is, and `inferred`
 * what each `_` it leaves to the code around it is: nothing the declaration itself tells, unless a body is read.
 */
function inferenceTypeWritten(
  type: WrittenType | undefined,
  scope: FsharpRefScope,
  variable: (name: string, limit?: () => ParameterLimit) => Type,
  context: ResolutionContext,
  inferred: () => Type = unknownType,
  limited: (atLeast: readonly Type[]) => Type = unknownType,
): Type {
  if (!type) return unknownType();
  const read = (t: WrittenType): Type => inferenceTypeWritten(t, scope, variable, context, inferred, limited);
  /** `type`, which the core reads as `known`: a number with a unit of measure is of a type nothing is known of, unless a rule tells the unit. */
  const told = (known: Type, parts: readonly Type[], alone: () => Type = unknownType): Type => {
    for (const rule of context.fsharpRules ?? []) {
      const meant = rule.typeWritten?.(type, { read: known, parts, alone });
      if (meant) return meant;
    }
    return isMeasured(known) ? unknownType() : known;
  };
  switch (type.kind) {
    case 'limited':
      if (type.variable !== undefined) return variable(type.variable, () => ({ atLeast: type.atLeast.map(read), has: type.has, kinds: type.kinds, whole: type.whole }));
      return type.atLeast.length > 0 ? limited(type.atLeast.map(read)) : unknownType();
    case 'unread': return unknownType();
    case 'inferred': return inferred();
    case 'variable': return variable(type.name);
    case 'array': return { is: 'array', of: read(type.of) };
    case 'tuple': {
      const items = type.items.map(read);
      if (type.struct) {
        const entity = dotnetLibrary().entity(structTupleName(items.length));
        return entity ? libraryType(entity, items) : unknownType();
      }
      return told({ is: 'tuple', items }, items);
    }
    case 'measure': return told(unknownType(), type.units.map((unit) => read(unit.unit)));
    case 'function': return functionOf(read(type.from), read(type.to));
    case 'record': return anonymousRecord(type.fields.map((field) => ({ name: field.name, type: read(field.type) })), type.struct === true);
    case 'name': {
      // One unit has many names, so a type written with a unit no rule read is another only where more than the unit differs.
      const argument = (written: WrittenType): Type => { const known = read(written); return isOfUnits(known) ? unknownType() : known; };
      const args = Array.from({ length: typeArgumentsOf(type.name) }, (_, i) => (type.arguments?.[i] ? argument(type.arguments[i]!) : unknownType()));
      return told(typeNamedAt(type.name, args, scope, context), args, () => read({ kind: 'name', name: withoutTypeArguments(type.name) }));
    }
  }
}

/** Whether `type` is a unit of measure as it was declared, or as a product of units is written: `m`, `kg * m`. */
function isOfUnits(type: Type): boolean {
  switch (type.is) {
    case 'project': return declareUnit(type.declarations);
    case 'library': return type.entity.kind === 'measure';
    case 'tuple': return type.items.some(isOfUnits);
    default: return false;
  }
}

/** The type `name`, written with its number of type arguments, is with `args` where `scope` is. */
function typeNamedAt(name: string, args: readonly Type[], scope: FsharpRefScope, context: ResolutionContext): Type {
  const project = reachableTypes(name, scope, context);
  if (project.length > 0) return projectTypeOf(project, args, context);
  const library = libraryEntityNamed(name, openedAt(scope, context));
  if (library) return libraryType(library.entity, args);
  const isDeclared = context.getNodesByName(lastSegmentOf(withoutTypeArguments(name))).some((n) => TYPE_DEFINITION_KINDS.has(n.kind));
  // One name written in two places is one type where what is open there is the same.
  return isDeclared ? unknownType() : { is: 'other', key: [name, 'F#', scope.namespace, ...scope.opens].join('\n'), arguments: args };
}

/** Each type variable `type` names, as it is written the first time: limited, or free. */
function typeVariablesIn(type: WrittenType, found: Map<string, TypeVariable>): void {
  const name = type.kind === 'variable' ? type.name : type.kind === 'limited' ? type.variable : undefined;
  if (name !== undefined && (type.kind === 'variable' || type.kind === 'limited') && !found.has(name)) found.set(name, type);
  for (const part of partsWritten(type)) typeVariablesIn(part, found);
}

/** `type` with each type parameter it names replaced by what `variable` says it is, and each that is open by what `open` says. */
function withParameters(type: Type, variable: (name: string, limit?: () => ParameterLimit) => Type, open?: (variable: Variable) => Type): Type {
  return rewritten(type, (leaf) => {
    if (leaf.is === 'variable') return open && !leaf.of.partial ? open(leaf.of) : leaf;
    const { name, limit } = leaf;
    return variable(name, limit ? () => limit : undefined);
  });
}

/** The indexes of the bodies of `file`, by the place each starts at. */
const bodiesByStart = oncePerName((file, context) => {
  const bodies = factsOf(file, context).bodies;
  return groupedBy(bodies.map((_, index) => index), (index) => placeKey(bodies[index]!.start));
});

/** What the bodies of `file` declare, by name, in the order of the lines. */
const bodyDeclarations = oncePerName((file, context): Map<string, DeclaringBody[]> => {
  const declaring = factsOf(file, context).bodies.flatMap(({ body }, index): Array<DeclaringBody & { name: string }> => {
    return declaredBy(body).map(({ name, at }) => ({ name, line: at[0], key: placeKey(at), body: index }));
  });
  return groupedBy(declaring.sort((a, b) => a.line - b.line), ({ name }) => name);
});

/** The first of `declaring`, in the order of their lines, on a line of `node`. */
function declaredWithin(node: Node, declaring: readonly DeclaringBody[]): DeclaringBody | undefined {
  let [from, to] = [0, declaring.length];
  while (from < to) {
    const middle = (from + to) >> 1;
    if (declaring[middle]!.line < node.startLine) from = middle + 1;
    else to = middle;
  }
  const first = declaring[from];
  return first && first.line <= node.endLine ? first : undefined;
}

/** The type inference gives F# declaration `node` from its body, a function's and a method's with what they take; null where it has none, or is being read. */
function inferredDeclaration(node: Node, context: ResolutionContext): Type | null {
  return inferredWithRequired(node, context)?.type ?? null;
}

/** Where a body declares F# declaration `node`. */
const declaringBody = (node: Node, context: ResolutionContext): DeclaringBody | undefined =>
  (node.language === 'fsharp' ? declaredWithin(node, bodyDeclarations(node.filePath, context).get(node.name) ?? []) : undefined);

/** The same, with the members the declaration leaves each use to find in the types of `type`. */
function inferredWithRequired(node: Node, context: ResolutionContext): { type: Type; pending: readonly Requirement[] } | null {
  const declaring = declaringBody(node, context);
  const inferred = declaring ? inferredBody(node.filePath, declaring.body, context) : null;
  const type = declaring && inferred ? inferred.declared.get(declaring.key) : undefined;
  if (!type || !inferred) return null;
  // What it leaves open, bodies it is inferred with may still tell.
  if ([...openIn([type])].some((variable) => !isLeftToUses(variable))) meetUnfinished();
  return { type, pending: inferred.pending };
}

/** A declaration's type as one use of it reads it, with what it requires of the types in it. */
interface Stated { type: Type; requires: readonly Requirement[] }

/** What inference read of a declaration, with each type parameter it names, or leaves without a name, replaced by what `variable` says it is. */
function statedBy(inferred: { type: Type; pending: readonly Requirement[] }, variable: (name: string | Variable, limit?: () => ParameterLimit) => Type): Stated {
  const read = (type: Type): Type => withParameters(type, variable, variable);
  return {
    type: read(inferred.type),
    requires: inferred.pending.map(({ of, name, isStatic, takes, gives, untold }) => ({ of: of.map(read), name, isStatic, takes: takes.map(read), gives: read(gives), settled: false, ...(untold ? { untold } : {}) })),
  };
}

/** What inference reads from body `index` of `file`; null until it is read, for the bodies inferred with it. */
function inferredBody(file: string, index: number, context: ResolutionContext): Inferred | null {
  const read = bodiesRead(file, context);
  const group = typesInferredTogether(file, context).ofBody[index];
  const isKept = (): boolean => (group ? group.toRead.size === 0 : read[index] !== undefined);
  if (!isKept() && !group?.isBeingRead) {
    settled(() => readThroughOthers(isKept, () => (group ? readTogether(file, group, context) : readBody(file, index, undefined, context))));
  }
  const inferred = read[index] ?? null;
  if (!inferred) meetUnfinished();
  return inferred;
}

/**
 * Read the bodies of `group` as F# does: one after another, in the order they are written. What one uses of another that
 * is not read yet is of the type its head says, and what that leaves open they tell between them. A type left open is
 * a use's to choose once no body still to be read has it.
 */
function readTogether(file: string, group: InferredTogether, context: ResolutionContext): void {
  group.isBeingRead = true;
  try {
    for (const index of group.toRead) {
      readBody(file, index, group, context);
      group.toRead.delete(index);
      leaveToUses(index, openIn(group.ahead.get(index)?.values() ?? []));
      group.ahead.delete(index);
    }
    leaveToUses(Infinity, openIn(group.parameters));
  } finally {
    group.isBeingRead = false;
  }
}

function readBody(file: string, index: number, group: InferredTogether | undefined, context: ResolutionContext): void {
  const read = bodiesRead(file, context);
  const { body } = factsOf(file, context).bodies[index]!;
  // What a body that is not read tells of itself, and of the parameters its type's bodies share, is not known.
  const leaveUntold = (): void => {
    for (const variable of openIn([...(group?.ahead.get(index)?.values() ?? []), ...(group?.parameters ?? [])])) variable.partial = true;
  };
  read[index] = null;
  try {
    read[index] = inferBody(body, inferenceScopeOf(file, index, group, context));
    if (body.root === 'unread') leaveUntold();
  } catch (error) {
    if (!(error instanceof RangeError)) {
      read[index] = undefined;
      throw error;
    }
    // One nested too deep for the stack.
    leaveUntold();
  }
}

/** The type F# declaration `node` has for the bodies inferred with its own, while that is still to be read; null for any other. */
function typeAhead(node: Node, context: ResolutionContext): Type | null {
  const declaring = declaringBody(node, context);
  const group = declaring && typesInferredTogether(node.filePath, context).ofBody[declaring.body];
  if (!declaring || !group?.toRead.has(declaring.body)) return null;
  const ahead = group.ahead.get(declaring.body) ?? inferHeads(factsOf(node.filePath, context).bodies[declaring.body]!.body, inferenceScopeOf(node.filePath, declaring.body, group, context));
  group.ahead.set(declaring.body, ahead);
  // It is one type for all of them.
  holdFor(declaring.body, openIn(ahead.values()));
  meetUnfinished();
  return ahead.get(declaring.key) ?? null;
}

/**
 * The bodies of one file that F# infers together, each of which may use any
 * other: a type's own and those of the types joined to it by `and`, or all
 * of one recursive module or namespace. Where the constructor of such a type
 * takes a parameter that writes no type, F# infers it from every one of
 * them, so they have one variable for it between them.
 */
interface InferredTogether {
  /** The variables of such parameters. */
  parameters: Type[];
  /** The indexes of the bodies still to be read, in the file's order. */
  toRead: Set<number>;
  isBeingRead: boolean;
  /** By the index of a body still to be read that others have used: the type of each declaration it makes, by where its name is written. */
  ahead: Map<number, ReadonlyMap<string, Type>>;
  /** How many variables they have made. */
  made: number;
}

interface TypesInferredTogether {
  /** Each type whose constructor has such a parameter, by its id: the variable of each, by the parameter's name, and what it is inferred with. */
  ofType: Map<string, { variables: Map<string, Type>; group: InferredTogether }>;
  /** Those a body is inferred with, by its index; undefined for one that uses only what is written before it. */
  ofBody: Array<InferredTogether | undefined>;
}

const typesInferredTogether = oncePerName((file, context): TypesInferredTogether => {
  const ofType: TypesInferredTogether['ofType'] = new Map();
  const groups = new Map<string, InferredTogether>();
  const groupNamed = (named: string): InferredTogether => {
    const group = groups.get(named) ?? { parameters: [], toRead: new Set(), isBeingRead: false, ahead: new Map(), made: 0 };
    groups.set(named, group);
    return group;
  };
  const facts = factsOf(file, context);
  for (const [id, { parameters = [] }] of facts.declarations) {
    const unwritten = parameters.flatMap((p) => (p.type === undefined && p.name !== undefined ? [p.name] : []));
    if (unwritten.length === 0) continue;
    const type = context.getNodeById?.(id);
    if (!type || !TYPE_KINDS.has(type.kind)) continue;
    const named = groupInferredWith({ declaration: id, type: id }, file, context);
    if (named === null) continue;
    const variables = new Map(unwritten.map((name): [string, Type & { is: 'variable' }] => [name, { is: 'variable', of: { id: -1, bound: null, partial: false, level: -Infinity, atLeast: [], kinds: [] } }]));
    const group = groupNamed(named);
    group.parameters.push(...variables.values());
    ofType.set(id, { variables, group });
  }
  const ofBody = facts.bodies.map(({ holder }, index) => {
    const named = groupInferredWith(holder, file, context);
    const group = named === null ? undefined : groupNamed(named);
    group?.toRead.add(index);
    return group;
  });
  return { ofType, ofBody };
});

/**
 * The group of declarations F# infers together that the code of `holder`, in `file`, is in: those of the outermost
 * recursive module or namespace around it, else the types joined by `and` to its own; null outside both.
 */
function groupInferredWith(holder: Pick<Holder, 'declaration' | 'type'>, file: string, context: ResolutionContext): string | null {
  const [declaration, type] = [holder.declaration, holder.type].map((id) => (id === undefined ? undefined : context.getNodeById?.(id)));
  const { byPath } = fileScopeOf(file, context);
  const around = declaration && declaration.kind !== 'file' ? scopePrefixes(scopeAtNode(declaration, context).container) : [];
  const [recursive] = around.flatMap((path) => byPath.get(path) ?? []).filter((n) => (n.kind === 'module' || n.kind === 'namespace') && n.decorators?.includes('rec') === true);
  if (recursive) return `rec ${recursive.id}`;
  return type ? `and ${file}:${recursiveGroupStart(type, context) ?? type.startLine}` : null;
}

/**
 * The types `declaration`, one of those that declare `of`, names as its bases: each written with what `of` makes
 * of the type parameters the declaration writes it with (`inherit Table<'Item>()` read on a `Rows<Row>`).
 */
function baseTypesOf(declaration: Node, of: ProjectType, context: ResolutionContext): Type[] {
  return [...namedBaseTypesOf(declaration, of, context), ...givenBaseTypesOf(declaration, of, true, context)];
}

/** The types F# gives `declaration` for bases beside those it names: those it surely does, or those it may. */
function givenBaseTypesOf(declaration: Node, of: ProjectType, certain: boolean, context: ResolutionContext): Type[] {
  return givenBasesOf(declaration, context).filter((base) => base.certain === certain).map((base) => libraryType(base.entity, base.ofItself ? [of] : []));
}

function namedBaseTypesOf(declaration: Node, of: ProjectType, context: ResolutionContext): Type[] {
  const { typeParameters, bases } = basesNamedIn(declaration, context);
  const ofOwn = argumentsOf(of, typeParameters);
  // A base neither the project nor the library declares is a type all the same: one that is not read.
  return bases.map((base) => inferenceTypeFrom(withoutOutside(base.type), context, ofOwn));
}

/**
 * `on` as the type `holder` declares: itself, or what it inherits that as, written with what `on` makes of it
 * (a `Rows` that inherits `Table<Row>`, as the `Table<'Item>` that declares `Items`). Null where it is neither.
 */
function seenAs(on: ProjectType, holder: Node, context: ResolutionContext, seen: Set<string> = new Set()): ProjectType | null {
  // What only adds members to a type (`type T with …`) is of that type.
  const own = on.declarations.flatMap((d) => [d, typeExtended(d, context)]);
  const declaring = typeExtended(holder, context);
  if (own.some((d) => d.id === holder.id || d.id === declaring.id)) return on;
  if (seen.has(on.path)) return null;
  seen.add(on.path);
  for (const declaration of own) {
    for (const base of baseTypesOf(declaration, on, context)) {
      const known = resolved(base);
      const found = known.is === 'project' ? seenAs(known, holder, context, seen) : null;
      if (found) return found;
    }
  }
  return null;
}

/** The constructors of F# type `of`, each as a function from what it takes to the type: its own, and those it writes with `new`. */
function constructorsOf(of: ProjectType, context: ResolutionContext): Declared[] {
  return of.declarations.flatMap((type): Declared[] => {
    if (type.language !== 'fsharp') return [];
    const shared = typesInferredTogether(type.filePath, context).ofType.get(type.id);
    // What the type's bodies tell of its parameters is read before a constructor is given to anything outside them.
    if (shared?.group.isBeingRead) meetUnfinished();
    const [first] = shared?.group.toRead ?? [];
    if (first !== undefined) inferredBody(type.filePath, first, context);
    const variable = argumentsOf(of, typeParametersOf(type, context));
    const constructor = (declaration: Node, parameters: readonly FsharpParameter[], unwritten: ReadonlyMap<string, Type> | undefined): Declared => {
      const scope = scopeAtNode(declaration, context);
      const taken = (): Type => {
        return asOne(parameters.map((p) => (p.type ? parameterTypeRead(p, scope, variable, context) : ((p.name !== undefined ? unwritten?.get(p.name) : undefined) ?? unknownType()))));
      };
      return { declaration: declaration.id, type: functionOf(taken(), of), requires: [], parameters: parameters.map(asDeclaredParameter) };
    };
    const own = headOf(type, context).parameters;
    const written = (declarationsNamed('new', context).byOwner.get(typePathOf(type, context)) ?? []).map((placed) => placed.node).filter((n) => n.kind === 'method');
    return [
      ...(own ? [constructor(type, own, shared?.variables)] : []),
      ...written.flatMap((n) => {
        // What its body makes of the parameters it writes no type for is theirs.
        const inferred = inferredDeclaration(n, context);
        const made = inferred ? resolved(inferred) : null;
        const parameters = headOf(n, context).parameters;
        if (made?.is === 'function') return [{ declaration: n.id, type: functionOf(withParameters(made.from, variable), of), requires: [], ...(parameters ? { parameters: parameters.map(asDeclaredParameter) } : {}) }];
        return parameters ? [constructor(n, parameters, undefined)] : [];
      }),
    ];
  });
}

/** The type the members in `holder` are written in, with `args`: in `type T with …` it is `T`, the project's or the library's. */
function typeWrittenIn(holder: Node, args: readonly Type[], scope: FsharpRefScope, context: ResolutionContext): Type {
  const extended = typeExtended(holder, context);
  const library = isTypeExtension(extended) ? libraryEntityNamed(withTypeArguments(extended.name, args.length), openedAt(scope, context)) : null;
  return library ? libraryType(library.entity, args) : projectTypeOf([extended], args, context);
}

/** Of the library's types `on`, the one `holder` adds members to, with what that is written with for each of `names`, the type parameters `holder` lists; null where it is none of them. */
function extendedBy(on: Extended, holder: Node, names: readonly string[], context: ResolutionContext): { arguments: ReadonlyArray<Type | undefined> } | null {
  const written = resolved(typeWrittenIn(holder, names.map((name) => ({ is: 'parameter', name, declared: true, limit: null })), scopeAtNode(holder, context), context));
  const known = written.is === 'library' ? on.extended.find((type) => type.entity === written.entity) : undefined;
  if (written.is !== 'library' || !known) return null;
  const places = written.arguments.map((arg) => { const stands = resolved(arg); return stands.is === 'parameter' ? stands.name : null; });
  return { arguments: names.map((name) => known.arguments[places.indexOf(name)]) };
}

/** The project as body `index` of `file` sees it, which F# infers together with those of `group`. */
function inferenceScopeOf(file: string, index: number, group: InferredTogether | undefined, context: ResolutionContext): InferenceScope {
  const { body, start: [line, column], holder: writtenIn } = factsOf(file, context).bodies[index]!;
  const declaration = context.getNodeById?.(writtenIn.declaration);
  const owner = declaration && declaration.kind !== 'file' ? declaration : undefined;
  const scope: FsharpRefScope = { ...scopeOfRef({ fromNodeId: owner?.id ?? '', referenceName: '', referenceKind: 'references', line, column, filePath: file, language: 'fsharp' }, context), holder: writtenIn };
  const holder = owner && isTypeMember(owner) ? holdingType(owner, context) : null;
  const ownNames = typeParametersOf(holder, context);
  // A type parameter the declaration lists is limited as its head says, which the types of its parameters carry.
  const listed = typeParametersOf(owner, context);
  const inHead = new Map<string, TypeVariable>();
  for (const variable of (owner && headOf(owner, context).typeVariables) ?? []) typeVariablesIn(variable, inHead);
  for (const taken of (owner && headOf(owner, context).parameters) ?? []) if (taken.type) typeVariablesIn(taken.type, inHead);
  // One the type around the declaration lists is limited as that type's head says.
  const inHolder = new Map<string, TypeVariable>();
  for (const variable of (holder && headOf(holder, context).typeVariables) ?? []) typeVariablesIn(variable, inHolder);
  const limits = new Map<string, ParameterLimit | null>();
  const limitOf = (name: string, head: TypeVariable | undefined): ParameterLimit | null => {
    if (!limits.has(name)) {
      // One limited by itself (`'T :> IComparable<'T>`) is read once.
      limits.set(name, null);
      const read = (t: WrittenType): Type => inferenceTypeWritten(t, scope, parameter, context);
      if (head?.kind === 'limited') limits.set(name, { atLeast: head.atLeast.map(read), has: head.has, kinds: head.kinds, whole: head.whole });
      else if (head) limits.set(name, { atLeast: [], has: [], kinds: [], whole: true });
    }
    return limits.get(name) ?? null;
  };
  const variableNamed = (ofBody: ((name: string, limit: ParameterLimit | null) => Type) | null) => (name: string, written?: () => ParameterLimit): Type => {
    if (listed.includes(name)) return { is: 'parameter', name, declared: true, limit: limitOf(name, inHead.get(name)) };
    if (ownNames.includes(name)) return { is: 'parameter', name, declared: true, limit: limitOf(name, inHolder.get(name)) };
    const head = inHead.get(name);
    if (!head && ofBody) return ofBody(name, written ? written() : null);
    // One the declaration only names is limited by what its head says of it, where that says anything.
    return { is: 'parameter', name, declared: false, limit: head?.kind === 'limited' ? limitOf(name, head) : written ? written() : null };
  };
  const parameter = variableNamed(null);
  // The attributes ahead of what the body declares may be under an `#if` of their own.
  const bodyLine = declaredBy(body)[0]?.at[0] ?? line;
  /** The scope of a name that stands at `place`: what `#if` leaves out there, and whose code it is, need not be as where the body starts. */
  const where = (place: At | undefined): FsharpRefScope => (place ? { ...scope, line: place[0], column: place[1], bodyLine, holder: holdersByPlace(file, context).get(placeKey(place)) ?? writtenIn } : scope);
  let made = 0;
  const outer = writtenIn.type === undefined ? undefined : typesInferredTogether(file, context).ofType.get(writtenIn.type)?.variables;
  return {
    rules: context.fsharpRules ?? [],
    library: dotnetLibrary(),
    opened: openedAt(scope, context),
    written: (type, inferred, limited, ofBody) => inferenceTypeWritten(type, scope, variableNamed(ofBody), context, inferred, limited),
    inLibrary: (path) => libraryThrough(path, scope, context),
    attribute: (path, given) => attributePaths(path).map((name) => typeNamedAt(withTypeArguments(name.join('.'), given.length), given, scope, context)).find(({ is }) => is === 'project' || is === 'library') ?? unknownType(),
    caseInLibrary: (path) => libraryCaseAt(path.length > 1 ? withoutAlias(path, scope) : path, scope, context),
    named: (path, at, given) => projectNamed(path, given, where(at), context),
    matched: (path, at) => matchedNamed(path, where(at), context),
    members: (on, name, at, given) => {
      const scope = where(at);
      // What an interface declares is read on a value taken as that interface, not on one of a type that implements it;
      // a type that is an interface in one branch of an `#if` may be one.
      const asInterface = 'extended' in on || on.declarations.some((d) => d.kind === 'interface');
      const members = 'extended' in on
        ? declarationsThrough(name, [], on.extended.flatMap(({ entity }) => visibleExtensions(nameExtended(entity), scope, context)), context).filter((n) => VALUE_KINDS.has(n.kind) && n.isStatic !== true && isSeenFrom(n, scope, context))
        : membersCalled(name, on.declarations, 'onValue', scope, context).filter((member) => asInterface || holdingType(member, context)?.kind !== 'interface');
      return writtenWith(given, members, context)
        .map((member) => ({ ...declaredValue(member, memberValueType(member, on, given, context), context), ...('extended' in on ? {} : { on }) }));
    },
    ofEveryValue: (declared, name) => {
      const own = declared.flatMap(({ declaration }) => { const node = context.getNodeById?.(declaration); return node ? [declaredMethod(node, context)] : []; });
      const object = basicType('System.Object');
      const takesObjects = (m: DeclaredMethod, count: number): boolean => m.parameters === null ||
        (m.parameters.length === count && (m.overrides || m.parameters.every((p) => typeRulesOf(context).isSame(p.type, object) !== false)));
      return membersOfAny(name, dotnetLibrary()).filter((method) => !method.isStatic && !own.some((m) => takesObjects(m, method.groups[0]?.length ?? 0)));
    },
    statics: (on, name) => membersCalled(name, on.declarations, 'onType', scope, context)
      .map((member) => ({ ...declaredValue(member, memberValueType(member, on, undefined, context), context), on })),
    operations: (on, name) => {
      const marked = new Set((customOperations(context).get(name) ?? []).map((n) => n.id));
      const called = marked.size === 0 ? [] : [...new Set(customOperations(context).get(name)!.map((n) => n.name))].flatMap((method) => membersCalled(method, on.declarations, 'onValue', scope, context));
      return called.filter((n) => marked.has(n.id)).map((n): CustomOperation => ({
        method: { ...declaredValue(n, memberValueType(n, on, undefined, context), context), on },
        usesBind: attributeArguments(n, 'CustomOperation')?.includes('MaintainsVariableSpaceUsingBind') === true,
        projected: (headOf(n, context).parameters ?? []).slice(1).map((p) => p.projected === true),
      }));
    },
    isMarked: (declaration, attribute) => {
      const node = context.getNodeById?.(declaration);
      return node ? hasAttribute(node, attribute) : false;
    },
    bases: (of) => of.declarations.flatMap((declaration) => baseTypesOf(declaration, of, context)),
    possibleBases: (of) => of.declarations.flatMap((declaration) => givenBaseTypesOf(declaration, of, false, context)),
    converts: (on) => on.declarations.some((d) => d.language === 'csharp' && csharpConversionsOf(d, context)?.length !== 0) ||
      membersThroughBases('op_Implicit', on.declarations, scope, context).members.length > 0,
    caseField: (path, name) => {
      const cases = casesNamed(path, scope, context);
      const index = cases.length === 1 ? (headOf(cases[0]!, context).parameters ?? []).findIndex((p) => p.name === name) : -1;
      if (index < 0) return null;
      const field = context.getNodesByName(name).find((n) => n.kind === 'field' && n.filePath === cases[0]!.filePath && n.qualifiedName === `${cases[0]!.qualifiedName}::${name}`);
      return { index, declaration: field?.id ?? null };
    },
    fieldAt: (label, record) => {
      const index = Math.max(0, ...record.declarations.map((type) => fieldAt(label, type, scope, context)));
      // Where the path before the field is one the type is declared in, a module has the type's name.
      const ofType = record.declarations.filter((type) => index > 0 && !isNamed(type, atPath(scope, label.slice(0, index).join('.')), context));
      return { index, ofType: ofType.map((type) => type.id) };
    },
    records: (labels, isCopy) => recordTypes({ path: [], position: 'record', labels: labels.map((l) => [...l]), ...(isCopy ? { copy: true as const } : {}) }, scope, context)
      .flatMap((type) => { const built = projectTypeOf([type], null, context); return built.is === 'project' ? [built] : []; }),
    extends: (name) => context.getNodesByName(name).some((n) => {
      if (n.kind !== 'method' && n.kind !== 'property') return false;
      const type = holdingType(n, context);
      return n.isStatic === true || (type !== null && isTypeExtension(type));
    }),
    choose: (call) => chooseCall(call, scope, context),
    extensionMethods: (name) => extensionMethodsNamed(name, context)
      .filter((n) => isSeenFrom(n, scope, context) && isExtensionInScope(n, scope, context))
      .map((n) => ({
        declaration: n.id,
        ...(({ type, requires }: Stated) => ({ declared: type, requires }))(memberValueType(n, null, undefined, context)),
        ...parametersToldOf(n, context),
      })),
    activePattern: (path) => {
      const cases = casesNamed(path, scope, context);
      const [pattern, ...others] = [...new Set(cases.flatMap((n) => activePatternOf(n, context) ?? []))];
      const listed = pattern && others.length === 0 && cases.every((n) => activePatternOf(n, context) !== null) ? activePatternCases(pattern.name) : null;
      const groups = pattern ? argumentGroupsOf(pattern, context) : 0;
      if (!pattern || !listed || groups < 1) return null;
      const index = listed.cases.indexOf(path[path.length - 1]!);
      return index < 0 ? null : { type: valueTypeOf(pattern, null, undefined, context).type, arguments: groups - 1, index, cases: listed.cases.length, partial: listed.partial };
    },
    constructors: (of) => constructorsOf(of, context),
    outer: (name) => outer?.get(name) ?? null,
    begun: (at, type) => {
      if (!group) return null;
      const ahead = group.ahead.get(index);
      const before = ahead?.get(placeKey(at)) ?? null;
      // What the body uses of its own declaration is of the type the body is read with.
      group.ahead.set(index, new Map([...(ahead ?? []), [placeKey(at), type]]));
      return before;
    },
    numbered: group ? () => group.made++ : () => made++,
    self: holder ? typeWrittenIn(holder, ownNames.map((name) => parameter(name)), scope, context) : null,
    startsProgram: owner !== undefined && hasAttribute(owner, 'EntryPoint'),
  };
}

/** Whether extension method `method` is in scope where `scope` is: the type that declares it can be named there bare. */
function isExtensionInScope(method: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  const holder = holdingType(method, context);
  return holder !== null && isReached(holder, atPath(scope, ''), context);
}

/** The cases, literals and exceptions of the project that a pattern written `path` names where `scope` is. */
function casesNamed(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const [name, prefix] = [path[path.length - 1]!, path.slice(0, -1).join('.')];
  const isCase = (n: Node): boolean => n.kind === 'enum_member' || n.kind === 'constant' || kindOfType(n) === 'exception';
  if (prefix !== '') {
    const cases = valuesNamed(name, prefix, 'pattern', scope, context);
    return cases.length > 0 ? cases : reachableTypes(path.join('.'), scope, context).filter((type) => kindOfType(type) === 'exception');
  }
  const at = atPath(scope, '');
  const found = declarationsInReach(name, at, context).filter((n) => n.language === 'fsharp' && isCase(n) && isNamed(n, at, context));
  return latestVisible(found, at, context, libraryCaseAt(path, scope, context));
}

/**
 * The declarations `prefix.name` (bare where `prefix` is empty) names as a value where `scope` is: through a module,
 * and where that has none of the name, through a type, which has its cases and the static members of it and of what
 * it inherits.
 */
function valuesNamed(name: string, prefix: string, as: ReadAs, scope: FsharpRefScope, context: ResolutionContext): Node[] {
  if (prefix === '') return valuesInScope(name, scope, context);
  const local = atPath(scope, prefix);
  const types = reachableTypes(prefix, scope, context, name);
  const found = declarationsThrough(name, local.qualifiers, [], context).filter((n) => isReadAs(n, as, scope, context) && isNamed(n, local, context));
  const isOfType = (n: Node): boolean => isSeenFrom(n, scope, context) && (n.kind === 'enum_member' || (MEMBER_KINDS.has(n.kind) && n.isStatic === true));
  const library = libraryAt([...prefix.split('.'), name], scope, context);
  const held = latestVisible(found.filter((n) => !isTypeMember(n)), local, context, library);
  if (held.length > 0) return held;
  if (types.length > 0) {
    // A case through another name of its type too: `Figure.Circle` after `type Figure = Shape`.
    const cases = declarationsThrough(name, [], membersOwners(types, [], scope, context), context).filter((n) => n.kind === 'enum_member');
    return (cases.length > 0 ? cases : membersCalled(name, types, 'either', scope, context)).filter(isOfType);
  }
  if (library?.through === 'modules') return [];
  // What a type outside the project is extended with, in whatever module, are members of the one type: none hides another.
  return declarationsThrough(name, [], ownersExtending(prefix, scope, context), context).filter((n) => isReadAs(n, as, scope, context) && isOfType(n));
}

/** Of several `values`, those that can have as many type parameters as `given` writes type arguments. */
function writtenWith(given: readonly Type[] | undefined, values: Node[], context: ResolutionContext): Node[] {
  if (given === undefined || values.length < 2) return values;
  const taking = values.filter((value) => {
    if (value.language !== 'fsharp') return true;
    const { typeParameters, typeParametersCounted } = declaredMethod(value, context);
    return !typeParametersCounted || typeParameters === given.length;
  });
  return taking.length > 0 ? taking : values;
}

/**
 * What each of the first `taken` names of a path means, whose last means `last` and is written through `through`:
 * the types that hold a type are what it is written through in turn. One that holds what follows in a module is none.
 */
function meansAlong(last: readonly Node[], through: readonly Node[], taken: number, context: ResolutionContext): string[][] {
  const means: string[][] = [last.map((n) => n.id)];
  const isOf = (type: Node): boolean => last.some((n) => {
    const home = typeWithMember(n, context);
    return home !== null && home.kind !== 'module' && ancestorsOfType(type, context).identities.has(typePathOf(home, context));
  });
  for (let types = through.filter(isOf); means.length < taken; types = types.flatMap((type) => holdingType(type, context) ?? []).filter((n) => n.kind !== 'module')) means.unshift(types.map((n) => n.id));
  return means;
}

/** What the head of `path` names in the project where `scope` is (see `InferenceScope.named`). */
function projectNamed(path: readonly string[], typeArguments: ReadonlyArray<readonly Type[]>, scope: FsharpRefScope, context: ResolutionContext): Named | null {
  const given = (i: number): readonly Type[] | undefined => (typeArguments[i]?.length ? typeArguments[i] : undefined);
  /** The path of a type the first `count` names are, with how many type arguments its last is written with. */
  const typePath = (count: number): string => withTypeArguments(path.slice(0, count).join('.'), count === path.length ? given(count - 1)?.length ?? 0 : 0);
  const library = libraryThrough(path, scope, context);
  for (let taken = path.length; taken >= 1; taken--) {
    const written = taken > 1 ? reachableTypes(typePath(taken - 1), scope, context, path[taken - 1]) : [];
    const along = (last: readonly Node[]): string[][] => meansAlong(last, written, taken, context);
    const values = writtenWith(given(taken - 1), valuesNamed(withoutTypeArguments(path[taken - 1]!), path.slice(0, taken - 1).join('.'), 'value', scope, context), context);
    // A bare name is a class or a struct that came into scope after a value of the name.
    const shadowing = taken === 1 && values.length > 0
      ? reachableTypes(typePath(1), scope, context, path[1]).filter((type) => namesItselfInExpressions(type, context))
      : [];
    const typeIsLater = shadowing.length > 0 && latestVisible([...values, ...shadowing], atPath(scope, ''), context).every((n) => shadowing.includes(n));
    // Before a dot a case gives way to a module or a type of its name that holds what follows: `List.map` beside a case `List`.
    const isCase = values.length > 0 && values.every((value) => value.kind === 'enum_member');
    if (isCase && library && library.taken > taken) return null;
    if (values.length > 0 && !typeIsLater) {
      // The type a member or a case is written through, with the arguments written beside it.
      const through = values.some((value) => holdingType(value, context)) && written.length > 0 ? projectTypeOf(written, given(taken - 2) ?? null, context) : null;
      const on = through?.is === 'project' ? through : null;
      const read = values.map((value) => valueTypeOf(value, on, given(taken - 1), context));
      const adds = values.every((value) => value.kind === 'method' && isAddedToLibrary(value, context));
      return {
        declared: read.map((value, i) => declaredValue(values[i]!, value, context)), taken, generic: read.length > 1 || read[0]!.generic, means: along(values), ...(adds ? { adds } : {}),
      };
    }
    // A type that surely has nothing of the name that follows is not what the path is read through: a module of its name no source declares is.
    const types = reachableTypes(typePath(taken), scope, context, path[taken]).filter((type) => path[taken] === undefined || typesDeclared(context).hasMember(type, path[taken]!) !== 'no');
    if (types.length > 0 && types.every((type) => kindOfType(type) === 'exception')) {
      const built = types.map((type) => declaredValue(type, { type: exceptionBuilt(type, context), requires: [] }, context));
      return { declared: built, taken, generic: true, means: along(types) };
    }
    // A type applied builds a value of it.
    if (types.length > 0) return { declared: [{ declaration: types[0]!.id, type: projectTypeOf(types, given(taken - 1) ?? null, context), requires: [] }], taken, generic: true, builds: true, means: along(types) };
  }
  return null;
}

/** What `path` names in a pattern where `scope` is: a case, an exception or a constant (see `InferenceScope.matched`). */
function matchedNamed(path: readonly string[], scope: FsharpRefScope, context: ResolutionContext): Named | null {
  const cases = casesNamed(path, scope, context);
  if (cases.length === 0) return null;
  const through = path.length > 1 ? reachableTypes(path.slice(0, -1).join('.'), scope, context, path[path.length - 1]) : [];
  const declared = cases.map((named) => declaredValue(named, kindOfType(named) === 'exception' ? { type: exceptionBuilt(named, context), requires: [] } : valueTypeOf(named, null, undefined, context), context));
  return { declared, taken: path.length, generic: true, means: meansAlong(cases, through, path.length, context) };
}

/** What the name of an exception is in an expression and in a pattern: as a case of `exn` is, a function of what it holds, or a value. */
function exceptionBuilt(type: Node, context: ResolutionContext): Type {
  const fields = (headOf(type, context).parameters ?? []).map((p) => inferenceTypeWritten(p.type, scopeAtNode(type, context), unknownType, context));
  return caseOf(fields, inferenceTypeFrom(EXN, context));
}

/** The type of the value declaration `value` is, written through type `on` where one is told, before anything is applied to it, and whether its unbound types are its own type parameters. */
function valueTypeOf(value: Node, on: ProjectType | null, given: readonly Type[] | undefined, context: ResolutionContext): Stated & { generic: boolean } {
  if (value.kind === 'enum_member') {
    const holder = holdingType(value, context);
    const pattern = holder ? null : activePatternOf(value, context);
    const listed = pattern ? activePatternCases(pattern.name) : null;
    if (listed && !listed.partial && listed.cases.length > 1) {
      // In the pattern's own definition a case builds the choice the pattern gives: `Even n` of `(|Even|Odd|)`.
      const choice = dotnetLibrary().entity(`Microsoft.FSharp.Core.FSharpChoice\`${listed.cases.length}`);
      const of = listed.cases.map(() => chosenType());
      const index = listed.cases.indexOf(value.name);
      return choice && index >= 0 ? { type: functionOf(of[index]!, libraryType(choice, of)), requires: [], generic: true } : { type: unknownType(), requires: [], generic: false };
    }
    if (!holder) return { type: unknownType(), requires: [], generic: false };
    const union = on?.path === typePathOf(holder, context) ? on : projectTypeOf([holder], null, context);
    if (holder.kind !== 'union' || union.is !== 'project') return { type: union, requires: [], generic: true };
    const variable = argumentsOf(union, typeParametersOf(holder, context));
    const fields = (headOf(value, context).parameters ?? []).map((p) => inferenceTypeWritten(p.type, scopeAtNode(value, context), variable, context));
    return { type: caseOf(fields, union), requires: [], generic: true };
  }
  const inferred = inferredWithRequired(value, context);
  // A value a module binds is of one type; a function's and a member's own type parameters are each use's to choose.
  if (inferred && !isTypeMember(value)) return { ...statedBy(inferred, typeVariablesOf(value, null, given, context)), generic: argumentGroupsOf(value, context) > 0 };
  return { ...memberValueType(value, on, given, context), generic: true };
}

/**
 * What each type variable a declaration's type names is at one use of the
 * declaration: one of its type's own is what `on`, the value it is read on,
 * is written with; one it lists itself is what the use writes for it
 * (`pick<Tag> xs`); any other, and those where neither is given, is the use's to choose. Of one that lists
 * none, a use writes them in the order its type names them, which is the order they are asked for here.
 */
function typeVariablesOf(declaration: Node, on: ProjectType | Extended | null, given: readonly Type[] | undefined, context: ResolutionContext): (name: string | Variable, limit?: () => ParameterLimit) => Type {
  const holder = holdingType(declaration, context);
  const [listed, ofType] = [typeParametersOf(declaration, context), typeParametersOf(holder, context)];
  const declaring = !on || !holder || ofType.length === 0 ? null : 'extended' in on ? extendedBy(on, holder, ofType, context) : seenAs(on, holder, context);
  const ofHolder = declaring ? ofType : [];
  const chosen = new Map<string | Variable, Type>();
  return (name, limit) => {
    const isNamed = typeof name === 'string';
    const held = isNamed ? declaring?.arguments[ofHolder.indexOf(name)] : undefined;
    if (held) return held;
    let type = chosen.get(name);
    if (!type) {
      // One limited by itself (`'T :> IComparable<'T>`) is read once: it is chosen before its limit is.
      const made = isNamed ? chosenType() : { is: 'variable' as const, of: name };
      chosen.set(name, (type = given?.[listed.length === 0 ? chosen.size : isNamed ? listed.indexOf(name) : -1] ?? made));
      if (type === made && limit) made.of.kinds.push(...limit().kinds);
    }
    return type;
  };
}

const asDeclaredParameter = (p: FsharpParameter): DeclaredParameter => ({ name: calledName(p) ?? null, optional: p.optional, asOption: p.asOption === true, takesRest: p.paramArray, byReference: referenceOf(p) !== undefined, out: p.out === true, quoted: p.quoted === true });

/** What a call may do with each parameter of `member`, where it is a type's member that takes them as one group. */
function parametersToldOf(member: Node, context: ResolutionContext): { parameters?: DeclaredParameter[] } {
  if (member.language === 'csharp') {
    const read = member.kind === 'method' ? csharpMethodOf(member, context) : null;
    if (!read) return {};
    return { parameters: read.parameters.map((p) => ({ name: p.name === undefined || p.name === '' ? null : p.name, optional: p.optional, asOption: false, takesRest: p.elementType !== undefined, byReference: p.passing !== 'value', out: p.passing === 'out', quoted: false })) };
  }
  const parameters = isTypeMember(member) && argumentGroupsOf(member, context) === 1 ? headOf(member, context).parameters : undefined;
  if (!parameters) return {};
  // A method is called by the names its declaration is called by: an override's are those of what it overrides.
  const called = member.kind === 'method' ? declaredMethod(member, context).parameters : null;
  const names = called?.length === parameters.length ? called.map((p) => p.name ?? null) : null;
  return { parameters: parameters.map((p, i) => (names ? { ...asDeclaredParameter(p), name: names[i]! } : asDeclaredParameter(p))) };
}

const declaredValue = (node: Node, { type, requires }: Stated, context: ResolutionContext): Declared =>
  ({ declaration: node.id, type, requires, ...parametersToldOf(node, context), ...(node.kind === 'method' ? { isMethod: true as const } : {}) });

/** The type a call gives parameter `p`: one the method gives back to the call is not read. */
function parameterTypeRead(p: FsharpParameter, scope: FsharpRefScope, variable: (name: string) => Type, context: ResolutionContext): Type {
  return p.out ? unknownType() : inferenceTypeWritten(p.type, scope, variable, context);
}

/**
 * The type of member or value `member` before anything is applied to it — a
 * method as a function of its arguments — read on a value of type `on`
 * where one is given: the type's own parameters are what `on` is written with.
 */
function memberValueType(member: Node, on: ProjectType | Extended | null, given: readonly Type[] | undefined, context: ResolutionContext): Stated {
  const variable = typeVariablesOf(member, on, given, context);
  const groups = argumentGroupsOf(member, context);
  const applied = (from: Type, result: Type): Stated => {
    let type = result;
    for (let i = groups; i > 0; i--) type = functionOf(i === 1 ? from : unknownType(), type);
    return { type, requires: [] };
  };
  if (member.language === 'csharp') return applied(csharpArgumentsOf(member, variable, context), inferenceTypeFrom(csharpValueTypeOf(member, context), context, variable));
  if (member.language !== 'fsharp') return applied(unknownType(), inferenceTypeFrom(typeOfValue(member, context), context));
  const scope = scopeAtNode(member, context);
  const inferred = inferredWithRequired(member, context);
  if (inferred) return statedBy(inferred, variable);
  const ahead = typeAhead(member, context);
  if (ahead) return statedBy({ type: ahead, pending: [] }, variable);
  // One whose body is not read: what its declaration states, what it takes before what it gives.
  const parameters = headOf(member, context).parameters?.map((p) => parameterTypeRead(p, scope, variable, context));
  const stated = headOf(member, context).result;
  const result = stated ? inferenceTypeWritten(stated, scope, variable, context) : inferenceTypeFrom(typeOfValue(member, context), context);
  return applied(groups === 1 && parameters ? asOne(parameters) : unknownType(), result);
}

