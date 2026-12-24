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

import * as fs from 'fs';
import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { fsharpNames } from '../extraction/fsharp-lexer';
import { csharpFriendAssemblies, releaseCsharpUnits } from './csharp-syntax';
import {
  csharpBasesOf, csharpMethodOf, csharpTypeConverts, csharpTypeParameterCount, csharpValueTypeOf, csharpYieldedType, type DeclaredBases,
} from './dotnet-lookup';
import { fsharpProjectFiles, seesCsharpInternalsOf, seesInternalsOf, sightOfFsharp, vbRootNamespace } from './dotnet-projects';
import { basicType, FSHARP_BASIC_TYPES, FSHARP_CORE_TYPES, fsharpTypeRules, knownTypeNamed, OBJECT_METHODS, OPTION, UNKNOWN, type DotnetType, type FsharpTypeRules } from './dotnet-type';
import { fsprojCompileItems } from './msbuild';
import { chooseMethod, type Method, type Parameter, type Passing } from './overload-choice';
import {
  pathOfStated,
  readFileFacts,
  siteKeyOf,
  typeArgumentsOf,
  withoutTypeArguments,
  withTypeArguments,
  type FsharpParameter,
  type FsharpPosition,
  type FsharpSite,
  type StatedType,
  type WrittenType,
} from '../extraction/languages/fsharp-store';

/** Reference kinds that name a declaration (an `open` names a namespace, which is not a symbol). */
const SYMBOL_REFERENCE_KINDS: ReadonlySet<string> = new Set([
  'calls',
  'references',
  'extends',
  'implements',
  'instantiates',
  'type_of',
  'returns',
  'overrides',
  'decorates',
]);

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

/** The kinds that are types and modules: what holds other declarations. */
const TYPE_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'union', 'enum', 'type_alias', 'module']);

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
  /** Qualifiers the name is written with, aliases expanded: `Calc` in `Calc.helper`, `x` in `x.Add`. */
  qualifiers: readonly string[];
  /** The name is written on a local value (`r.Save`, `(f x).Add`), not through a module or type. */
  onValue?: boolean;
  /** The name is written through a path whose head the project does not declare: `System.Threading.Tasks.Task.Run`. */
  externalQualifier: boolean;
  /**
   * When the name is a member written on a value (`r.Add`, `this.Step`,
   * `Settings.Current.Save`): the paths (`typePathOf`) of the value's type and of
   * the types it inherits or implements, as F# types it — a self identifier, a
   * parameter's annotation, a `let` or `use` bound to a constructor or
   * annotated. Null when that type is not known: then no member is meant.
   */
  receivers?: readonly string[] | null;
}

/** Where a candidate is declared. */
export interface FsharpCandidateScope {
  name: string;
  /** Dotted path of the scopes and types around it. */
  container: string;
  /** `container` where a `module` declares it. */
  module?: string;
  /** The path of the type that holds it, which tells `Log` from `Log<'a>` (`typePathOf`); its container when absent. */
  owner?: string;
  /** The namespace its file declares it in. */
  namespace: string;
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

const TYPE_PARAMETER_COUNTS = new WeakMap<ResolutionContext, Map<string, number | null>>();

/** How many type parameters a type declares, as its own language reads it; null where the index does not say. */
function typeParameterCountOf(type: Node, context: ResolutionContext): number | null {
  if (type.language === 'fsharp') return factsOf(type.filePath, context).declaredTypeParameters.get(type.id) ?? null;
  if (type.language !== 'csharp') return null;
  let counts = TYPE_PARAMETER_COUNTS.get(context);
  if (!counts) TYPE_PARAMETER_COUNTS.set(context, (counts = new Map()));
  let count = counts.get(type.id);
  if (count === undefined) counts.set(type.id, (count = csharpTypeParameterCount(type, context)));
  return count;
}

/** A type's path, told from its namesakes' by how many type parameters it has: `App.Log`, `` App.Log`1 ``. */
function typePathOf(type: Node, context: ResolutionContext): string {
  let perContext = TYPE_PATHS.get(context);
  if (!perContext) TYPE_PATHS.set(context, (perContext = new Map()));
  let path = perContext.get(type.id);
  if (path === undefined) perContext.set(type.id, (path = withTypeArguments(pathOfNode(type, context), typeParameterCountOf(type, context) ?? 0)));
  return path;
}

const TYPE_PATHS = new WeakMap<ResolutionContext, Map<string, string>>();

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

function isPathPrefix(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`);
}

/** `A.B.C` → ['', 'A', 'A.B', 'A.B.C']: the scopes a name written in `A.B.C` can be relative to. */
function scopePrefixes(container: string): string[] {
  const parts = container === '' ? [] : container.split('.');
  return ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('.'))];
}

function parentPath(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? '' : path.slice(0, dot);
}

function joinPath(prefix: string, rest: string): string {
  return prefix === '' ? rest : rest === '' ? prefix : `${prefix}.${rest}`;
}

/**
 * The full paths a file's `open`s, in order, can name: each read relative to the
 * scopes around the reference, and to what the `open`s before it opened —
 * `open Shop` then `open Core` opens the module `Shop.Core` (F# refuses that
 * for a namespace, FS0893, so code that compiles names a module there).
 */
function openedPaths(
  prefixes: readonly string[],
  opens: readonly { name: string; line: number }[],
  declared?: ReadonlySet<string>,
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
    for (const path of opened.length > 0 ? opened : [name]) out.push({ path, line });
    if (declared) for (const path of opened) if (!bases.includes(path)) bases.push(path);
  }
  return out;
}

const FSHARP_FILES = new WeakMap<ResolutionContext, string[]>();

/**
 * The project's indexed F# files — by the language each was indexed as, so a
 * `codegraph.json` extension mapping counts — listed once per context: a
 * project without any pays nothing for F#.
 */
function fsharpFiles(context: ResolutionContext): string[] {
  let files = FSHARP_FILES.get(context);
  if (!files) FSHARP_FILES.set(context, (files = indexedFsharpFiles(context)));
  return files;
}

function indexedFsharpFiles(context: ResolutionContext): string[] {
  return context.getFilePathsOfLanguage?.('fsharp') ?? context.getNodesByKind('file').filter((n) => n.language === 'fsharp').map((n) => n.filePath);
}

/** Whether the project has F# code at all. */
export function hasFsharpFiles(context: ResolutionContext): boolean {
  return fsharpFiles(context).length > 0;
}

/** The F# declarations of the given kinds, read from the F# files alone. */
function fsharpNodesOfKinds(kinds: ReadonlySet<string>, context: ResolutionContext): Node[] {
  return fsharpFiles(context).flatMap((f) => context.getNodesInFile(f).filter((n) => n.language === 'fsharp' && kinds.has(n.kind)));
}

const DECLARED_SCOPES = new WeakMap<ResolutionContext, Set<string>>();

/** The dotted paths of every namespace and module the project declares, and of the namespaces around them. */
function declaredScopes(context: ResolutionContext): Set<string> {
  let paths = DECLARED_SCOPES.get(context);
  if (paths) return paths;
  paths = new Set();
  for (const kind of ['namespace', 'module'] as const) {
    for (const n of context.getNodesByKind(kind)) {
      if (!SCOPED_LANGUAGES.has(n.language)) continue;
      const full = pathOfNode(n, context);
      for (const prefix of scopePrefixes(full)) if (prefix !== '') paths.add(prefix);
    }
  }
  DECLARED_SCOPES.set(context, paths);
  return paths;
}

const RESOLVED_SCOPES = new WeakMap<object, { prefixes: string[]; opens: Set<string>; openTypes: Set<string> }>();

/**
 * The scopes around a reference and its opens, the latter also read relative to
 * those scopes (`open Core` in `namespace Shop`). They depend on where the
 * reference is, not on what it is written through: the scopes derived from one
 * (`{ ...scope, qualifiers }`) share its `openedPaths`, and the reading with it.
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
  // A qualifier the tree shows to be a local value names no module or type.
  const viaContainer = ref.onValue ? [] : ref.qualifiers;
  if (viaContainer.length > 0) {
    const through = (path: string, q: string): boolean => {
      if (path === q) return true;
      // `global.Shop.Prices` is the full path of what it names.
      if (isPathPrefix(GLOBAL_NAMESPACE, q)) return path === q.slice(GLOBAL_NAMESPACE.length + 1);
      return path.endsWith(`.${q}`) && exposed(path.slice(0, path.length - q.length - 1));
    };
    // A union case is written through its type (`Shape.Circle`) or through the module or
    // namespace its type is declared in (`Box.Circle`): its holders.
    const paths = candidate.kind === 'enum_member' ? [c, ...candidate.holders] : [c];
    if (viaContainer.some((q) => paths.some((path) => through(path, q)))) return true;
  }
  if (ref.externalQualifier) return false;

  // A member on a value (`r.Add`, a module's `repo.Save`), or on a chain of properties from a name
  // (`Settings.Current.Save`), is a member of the value's type, as F# types the value: its type, or one that type inherits.
  if (ref.qualifiers.length > 0) return isMember && ref.receivers?.includes(candidate.owner ?? c) === true;

  // Bare name: a member is never in scope — inside its own type too, where it is reached
  // through the self identifier (`this.M`) — but a class's `let` is, inside that type;
  // anything else only through an enclosing scope or an opened one.
  if (isMember) return (candidate.classLet === true && sameFile && isPathPrefix(c, ref.container)) || (candidate.isStatic === true && openTypes.has(c));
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

const FILE_SCOPES = new WeakMap<ResolutionContext, Map<string, FileScope>>();

/** What a file says about names, read once per resolution context. */
function fileScopeOf(filePath: string, context: ResolutionContext): FileScope {
  let perFile = FILE_SCOPES.get(context);
  if (!perFile) FILE_SCOPES.set(context, (perFile = new Map()));
  const cached = perFile.get(filePath);
  if (cached) return cached;
  const scope: FileScope = { opens: [], openTypes: [], aliases: [], scopes: new Map(), types: new Map(), byPath: new Map(), requireQualified: new Set(), implicit: '' };
  const nodes = context.getNodesInFile(filePath);
  if (namesNoModule(filePath, nodes, context)) scope.implicit = implicitModule(filePath);
  const containers = nodes.filter((n) => n.kind === 'module' || n.kind === 'namespace');
  for (const n of nodes) {
    const qualifiedCases = n.kind === 'enum' || (n.kind === 'union' && n.decorators?.some((d) => isAttribute(attributeOf(d).name, 'RequireQualifiedAccess')));
    if (qualifiedCases) scope.requireQualified.add(n.qualifiedName);
    if (TYPE_KINDS.has(n.kind) && n.kind !== 'module') scope.types.set(n.qualifiedName, [...(scope.types.get(n.qualifiedName) ?? []), n]);
    if (n.kind === 'module' || n.kind === 'enum' || n.kind === 'namespace') {
      scope.scopes.set(n.qualifiedName, n);
      scope.byPath.set(joinPath(scope.implicit, n.qualifiedName.split('::').join('.')), n);
    }
    if (n.kind !== 'import') continue;
    // Import qualifiedName deliberately names its target, so recover the
    // lexical owner from source ranges rather than that qualifiedName.
    const owner = containers.filter((c) => containsPosition(c, n.startLine, n.startColumn))
      .sort((a, b) => b.startLine - a.startLine || b.startColumn - a.startColumn)[0];
    if (n.signature) scope.aliases.push({ node: n, owner });
    else if (n.decorators?.includes('type')) scope.openTypes.push({ node: n, owner });
    // `#load "a.fsx"` is an import node too, but names a file, not a scope.
    else if (!/[.]fsx?$/i.test(n.name)) scope.opens.push({ node: n, owner });
  }
  perFile.set(filePath, scope);
  return scope;
}

const isAutoOpen = (module: Node | undefined): boolean => module?.kind === 'module' && module.decorators?.some((d) => isAttribute(attributeOf(d).name, 'AutoOpen')) === true;

/**
 * The segments of a written name path: `Calc.helper` → ['Calc', 'helper']. A
 * dot inside ``a.b`` or an operator's parentheses (`(+.)`) belongs to the name.
 */
function pathSegments(written: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < written.length; i++) {
    if (written.startsWith('``', i)) {
      quoted = !quoted;
      i++;
    } else if (!quoted) {
      if (written[i] === '(') depth++;
      else if (written[i] === ')') depth--;
      else if (written[i] === '.' && depth === 0) {
        segments.push(written.slice(start, i));
        start = i + 1;
      }
    }
  }
  segments.push(written.slice(start));
  return segments;
}

/**
 * The qualifier a reference is written with — what its name, as the extractor
 * records it, carries before its last segment — its head a module alias
 * expanded to what it names (`module F = Other.Lib.Fn`): `Calc` of
 * `Calc.helper`, `r` of `r.Save`, `_` of a member on an expression (`_.Add`).
 * None for a bare name, an operator or a record expression.
 */
function writtenQualifiers(ref: UnresolvedRef, aliases: ReadonlyMap<string, string>, context: ResolutionContext): string[] {
  const written = writtenOf(ref, context);
  if (!written || written.position === 'record') return [];
  const segments = written.path;
  if (segments.length < 2) return [];
  const [head = '', ...rest] = segments.slice(0, -1);
  const target = aliases.get(head);
  return [target ? [target, ...rest].join('.') : [head, ...rest].join('.')];
}

const DECLARED_NAMESPACES = new WeakMap<ResolutionContext, Map<string, string>>();

/**
 * The namespace a node's file declares it in. `namespace A.B` is `A.B`; a
 * top-level `module A.B` sits in namespace `A`, and a bare `module M` in none.
 */
function declaredNamespace(node: Node, context: ResolutionContext): string {
  const head = node.qualifiedName.split('::')[0] ?? '';
  let perContext = DECLARED_NAMESPACES.get(context);
  if (!perContext) DECLARED_NAMESPACES.set(context, (perContext = new Map()));
  const key = `${node.filePath}|${head}`;
  const cached = perContext.get(key);
  if (cached !== undefined) return cached;
  const scope = fileScopeOf(node.filePath, context).scopes.get(head);
  const dot = scope ? scope.name.lastIndexOf('.') : -1;
  const namespace = !scope || scope.kind === 'enum' ? '' : scope.kind === 'namespace' ? scope.name : dot > 0 ? scope.name.slice(0, dot) : '';
  perContext.set(key, namespace);
  return namespace;
}

/** A dotted path written on no local value that no project declaration ends in: `System.Threading.Tasks.Task`, though `Settings.Current` may be. */
function isExternalPath(qualifier: string, onValue: boolean, context: ResolutionContext): boolean {
  if (!qualifier.includes('.') || onValue) return false;
  const last = qualifier.slice(qualifier.lastIndexOf('.') + 1);
  return !context.getNodesByName(last).some((n) => {
    const path = pathOfNode(n, context);
    return path === qualifier || path.endsWith(`.${qualifier}`) || `${GLOBAL_NAMESPACE}.${path}` === qualifier;
  });
}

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
  const opens = file.opens.filter((entry) => importApplies(entry, ref));
  const aliases = new Map(file.aliases.filter((entry) => importApplies(entry, ref)).map(({ node }) => [node.name, node.signature!]));
  const qualifiers = writtenQualifiers(ref, aliases, context);
  const written = writtenOf(ref, context);
  const onValue = written?.onValue === true;
  const scope: FsharpRefScope = {
    filePath: ref.filePath,
    line: ref.line,
    column: ref.column,
    container,
    typesAround: from ? typesAround(from, file) : [],
    namespace: from && from.kind !== 'file' ? declaredNamespace(from, context) : '',
    opens: opens.map(({ node }) => node.name),
    openTypes: file.openTypes.filter((entry) => importApplies(entry, ref)).map(({ node }) => node.name),
    openedPaths: openedPaths(scopePrefixes(container), opens.map(({ node }) => ({ name: node.name, line: node.endLine })), declaredScopes(context)),
    qualifiers,
    onValue,
    externalQualifier: qualifiers.length > 0 && qualifiers.every((q) => isExternalPath(q, onValue, context)),
  };
  REF_SCOPES.set(ref, scope);
  // What a member written on the qualifier belongs to is read only when a member is among the candidates.
  if (qualifiers.length > 0) {
    let receivers: string[] | null | undefined;
    Object.defineProperty(scope, 'receivers', {
      get: () => {
        // While it is being read, a copy of this scope reads none.
        if (receivers === undefined) {
          receivers = null;
          receivers = receiversOf(written, qualifiers[0]!, scope, context);
        }
        return receivers;
      },
      enumerable: true,
    });
  }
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

/** `scope` for another name written there: one through `qualifiers`, which name a module or a type. */
function atPath(scope: FsharpRefScope, qualifiers: readonly string[]): FsharpRefScope {
  return { ...scope, qualifiers, onValue: false, externalQualifier: false, receivers: null };
}

/** How far a value's type is followed through what other declarations return. */
const MAX_TYPE_DEPTH = 6;

/**
 * The types a member written on a value can belong to (`r.Save`, `this.Step`,
 * `Settings.Current.Save`), nearest first: the value's own type, then what it
 * inherits, then the type extensions in scope. The value's type is the one the
 * extractor read from its binding (the reference's `receiver`: `Repo` for
 * `r: Repo`), else, for a path to a module value, what that value's declaration
 * says it holds; a path that names a type is none. Null when F# would know it
 * and the source does not say.
 */
function receiversOf(written: FsharpSite | null, qualifier: string, scope: FsharpRefScope, context: ResolutionContext): string[] | null {
  // A local value's type is what its binding states; a path from a name is evaluated as F# would.
  // A path that names a type is no value: what is written through it is the type's static member.
  const onValue = written?.onValue === true;
  if (!onValue && reachableTypes(qualifier, scope, context).length > 0) return null;
  const owner = onValue ? written?.receiverType : qualifier;
  if (owner === undefined) return null;
  const types = typesOfPath(owner, scope, context, 0);
  const { nodes, outsideNames } = ancestorsOf(types, context);
  // `type System.String with member s.Shout() = …` adds members to a type, a project's or not,
  // and to every type that inherits it, where the extension is in scope.
  const extended = [
    ...(types.length === 0 ? [lastSegmentOf(owner)] : []),
    ...nodes.map((type) => nameToExtend(type, context)),
    ...outsideNames, 'Object',
  ];
  const paths = new Set([...typeAndAncestors(types, context), ...extended.flatMap((name) => visibleExtensions(name, scope, context))]);
  return paths.size > 0 ? [...paths] : null;
}

/** The name an extension of `type` is written with: of an abbreviation (`type Rows = seq<int>`), what it stands for. */
function nameToExtend(type: Node, context: ResolutionContext): string {
  const meant = type.kind === 'type_alias' ? abbreviatedBy(type, context) : null;
  return meant?.is === 'outside' || meant?.is === 'known' ? lastSegmentOf(meant.name) : withTypeArguments(type.name, typeParameterCountOf(type, context) ?? 0);
}

/** The paths (`typePathOf`) of `types` and of what they inherit or implement, each type before its ancestors. */
function typeAndAncestors(types: readonly Node[], context: ResolutionContext): string[] {
  // One type can have several declarations, each with bases of its own: the branches of an `#if`.
  const seen = new Set<string>();
  const paths = new Set<string>();
  let level = [...types];
  for (let depth = 0; level.length > 0 && depth <= 8; depth++) {
    const next: Node[] = [];
    for (const type of level) {
      if (seen.has(type.id)) continue;
      seen.add(type.id);
      paths.add(typePathOf(type, context));
      next.push(...basesOf(type, context).types);
    }
    level = next;
  }
  return [...paths];
}

/** Declarations a path can stand for as a value: what they hold, or what a call of them returns, is their `returnType`. */
const VALUE_KINDS: ReadonlySet<string> = new Set(['function', 'method', 'property', 'field', 'variable', 'constant', 'enum_member']);

/**
 * The project types `path` evaluates to where `scope` is: the type it names,
 * else the result type of the value, function or member it names — a union
 * case's union — each read by F#'s scope rules where that declaration is
 * written. `Repo` → the type `Repo`; `Repo.Load` → what `Repo`'s `Load`
 * returns; `Settings.Current` → what the module value `Current` holds.
 */
function typesOfPath(path: string, scope: FsharpRefScope, context: ResolutionContext, depth: number): Node[] {
  if (depth > MAX_TYPE_DEPTH || path === '') return [];
  const asType = reachableTypes(path, scope, context);
  if (asType.length > 0) return asType.flatMap((type) => {
    const meant = abbreviatedBy(type, context);
    return meant?.is === 'declared' ? meant.declarations : [type];
  });
  const segments = pathSegments(path);
  const last = segments.pop()!;
  return valuesAt(last, segments.join('.'), scope, context, depth).flatMap((value) => resultTypes(value, context, depth + 1));
}

/** The declarations named `name` that `prefix.name` (bare when `prefix` is empty) can mean as a value where `scope` is. */
function valuesAt(name: string, prefix: string, scope: FsharpRefScope, context: ResolutionContext, depth: number): Node[] {
  const seen = (n: Node): boolean => VALUE_KINDS.has(n.kind) && isSeenFrom(n, scope, context);
  const at = (qualifiers: string[]): FsharpRefScope => atPath(scope, qualifiers);
  const reach = (qualifiers: string[]) => (n: Node): boolean =>
    isFsharpCandidateReachable(at(qualifiers), scopeOfCandidate(n, context), n.filePath === scope.filePath);
  if (prefix === '') return latestVisible(declarationsNamed(name, context).bare.filter((n) => n.language === 'fsharp' && seen(n) && reach([])(n)), at([]), context);
  // Through a module or a type: `Settings.Current`, `Repo.Default`.
  const path = withoutTypeArguments(prefix);
  const through = declarationsThrough(name, [path], [], context).filter((n) => seen(n) && reach([path])(n));
  if (through.length > 0) {
    const held = ofTypeArguments(through, typeArgumentsOf(prefix), (n) => holdingType(n, context), context);
    return latestVisible(held, at([path]), context);
  }
  // On a value: a member of what the prefix evaluates to, the nearest type's first.
  const owners = typeAndAncestors(typesOfPath(prefix, scope, context, depth + 1), context);
  const depthOf = (n: Node): number => owners.indexOf(ownerPathOf(n, context));
  const members = declarationsThrough(name, [], owners, context).filter(seen);
  const nearest = Math.min(...members.map(depthOf));
  return members.filter((n) => depthOf(n) === nearest);
}

/** The project types a value, function or member yields, read where it is declared; a union case yields its union. */
function resultTypes(value: Node, context: ResolutionContext, depth: number): Node[] {
  if (value.kind === 'enum_member') {
    const union = holdingType(value, context);
    return union?.kind === 'union' ? [union] : [];
  }
  if (value.language === 'csharp') {
    const yielded = csharpYieldedType(value, context);
    return yielded ? [yielded] : [];
  }
  const stated = factsOf(value.filePath, context).resultTypes.get(value.id);
  const path = (stated && pathOfStated(stated)) ?? value.returnType;
  return path ? typesOfPath(path, scopeAtNode(value, context), context, depth) : [];
}

const NODE_SCOPES = new WeakMap<ResolutionContext, Map<string, FsharpRefScope>>();

/** The scope a declaration is written in, as for a name written at its own position: what its file opens there. */
function scopeAtNode(node: Node, context: ResolutionContext): FsharpRefScope {
  let perContext = NODE_SCOPES.get(context);
  if (!perContext) NODE_SCOPES.set(context, (perContext = new Map()));
  const cached = perContext.get(node.id);
  if (cached) return cached;
  const scope = scopeOfRef({
    fromNodeId: node.id,
    referenceName: '',
    referenceKind: 'references',
    line: node.startLine,
    column: node.startColumn,
    filePath: node.filePath,
    language: 'fsharp',
  }, context);
  perContext.set(node.id, scope);
  return scope;
}

/** F#'s names for .NET types: an annotation `(s: string)` is a `System.String`. */
const FSHARP_TYPE_ABBREVIATIONS: Readonly<Record<string, string>> = {
  string: 'String', int: 'Int32', int32: 'Int32', int64: 'Int64', int16: 'Int16', uint32: 'UInt32', uint64: 'UInt64',
  float: 'Double', double: 'Double', float32: 'Single', single: 'Single', decimal: 'Decimal', bool: 'Boolean',
  char: 'Char', byte: 'Byte', sbyte: 'SByte', obj: 'Object', bigint: 'BigInteger', unit: 'Unit',
};

/** The line `path` was last opened on before the code `scope` is of, read relative to the scopes around it; -1 where it was not. */
function openedLineOf(path: string, scope: FsharpRefScope): number {
  return Math.max(-1, ...(scope.openedPaths ?? []).filter((o) => o.path === path).map((o) => o.line));
}

/** Whether a node is an F# type extension (`type T with …`), which declares no type of its own. */
function isTypeExtension(node: Node): boolean {
  return node.language === 'fsharp' && node.decorators?.includes('extension') === true;
}

/** The paths of the type extensions a reference can see of the type named `name`, written with its type arguments. */
function visibleExtensions(name: string, scope: FsharpRefScope, context: ResolutionContext): string[] {
  const simple = withoutTypeArguments(name);
  const abbreviated = FSHARP_TYPE_ABBREVIATIONS[simple];
  const local = atPath(scope, []);
  const extensions = (extensionsByName(context).get(abbreviated ?? simple) ?? [])
    .filter((n) => isSeenFrom(n, scope, context) && isFsharpCandidateReachable(local, { ...scopeOfCandidate(n, context), kind: 'module' }));
  // What `float<m>` is written with is a unit of measure, which a .NET primitive has no parameter for.
  const written = abbreviated === undefined ? typeArgumentsOf(name) : 0;
  return ofTypeArguments(extensions, written, (n) => n, context).map((n) => typePathOf(n, context));
}

const EXTENSIONS = new WeakMap<ResolutionContext, Map<string, Node[]>>();

/** The project's F# type extensions by the simple name of the type they extend, read once per context. */
function extensionsByName(context: ResolutionContext): Map<string, Node[]> {
  let byName = EXTENSIONS.get(context);
  if (byName) return byName;
  byName = new Map();
  for (const n of fsharpNodesOfKinds(new Set(['class']), context)) {
    if (!isTypeExtension(n)) continue;
    const extended = lastSegmentOf(n.name);
    byName.set(extended, [...(byName.get(extended) ?? []), n]);
  }
  EXTENSIONS.set(context, byName);
  return byName;
}

/** The project types a type path written at a reference (see `withTypeArguments`) can mean, by F#'s scope rules for that reference. */
function reachableTypes(written: string, scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const path = withoutTypeArguments(written);
  const name = lastSegmentOf(path);
  const qualifier = path.length > name.length ? path.slice(0, path.length - name.length - 1) : '';
  const local = atPath(scope, qualifier === '' ? [] : [qualifier]);
  const named = context.getNodesByName(name).filter((n) =>
    SCOPED_LANGUAGES.has(n.language) && TYPE_KINDS.has(n.kind) && n.kind !== 'module' && !isTypeExtension(n) &&
    isSeenFrom(n, scope, context) && isFsharpCandidateReachable(local, scopeOfCandidate(n, context)));
  return latestVisible(ofTypeArguments(named, typeArgumentsOf(written), (n) => n, context), local, context);
}

function lastSegmentOf(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1);
}

/**
 * The containers whose opening exposes an F# candidate unqualified: the one it
 * is declared in — for a union case, the one its type is declared in, and
 * none for a case of a .NET-style `enum` or of a union marked
 * `[<RequireQualifiedAccess>]`, which are always written through their type —
 * and, while that is an `[<AutoOpen>]` module, the one around it.
 */
function holdersOf(candidate: Node, file: FileScope, context: ResolutionContext): string[] {
  const segments = candidate.qualifiedName.split('::').slice(0, -1);
  if (candidate.kind === 'enum_member') {
    const owner = segments.join('::');
    if (file.requireQualified.has(owner)) return [];
    segments.pop();
  }
  // An AutoOpen module opens into the scope around it.
  let path = joinPath(file.implicit, segments.join('.')) || containerOfNode(candidate, context);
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

/** The kinds of an F# type definition. */
const TYPE_DEFINITION_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'union', 'enum', 'type_alias']);

/** An F# decorator as the extractor records an attribute: its name, and its arguments (`CompiledName(["Apply"])`). */
function attributeOf(decorator: string): { name: string; args: string[] } {
  const open = decorator.indexOf('(');
  return open < 0 ? { name: decorator, args: [] } : { name: decorator.slice(0, open), args: JSON.parse(decorator.slice(open + 1, -1)) as string[] };
}

/** Whether attribute `name` is `attribute`, written with or without its `Attribute` suffix. */
function isAttribute(name: string, attribute: string): boolean {
  const simple = lastSegmentOf(name);
  return simple === attribute || simple === `${attribute}Attribute`;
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
  for (const d of node.decorators ?? []) {
    const { name, args } = attributeOf(d);
    if (isAttribute(name, 'CompiledName') && args.length > 0) return withoutTypeParameterCount(args[0]!);
  }
  return null;
}

/** The kinds of F# declaration an assembly can show another. */
const DOTNET_KINDS: ReadonlySet<string> = new Set([
  'module', 'class', 'struct', 'interface', 'union', 'enum',
  'function', 'method', 'property', 'field', 'variable', 'constant', 'enum_member',
]);

/** The name .NET gives an F# declaration (see `DotnetDeclaration`). */
function dotnetNameOf(node: Node, nodesInFile: readonly Node[]): string {
  const given = compiledNameOf(node) ?? unionCaseDotnetName(node, nodesInFile);
  if (given !== null) return given;
  if (node.kind !== 'module') return node.name;
  // `module A.B.C` at the top of a file is module `C` of namespace `A.B`.
  const own = node.qualifiedName.includes('::') ? node.name : lastSegmentOf(node.name);
  return hasModuleSuffix(node, nodesInFile) ? `${own}Module` : own;
}

/**
 * Whether an F# file compiles its top level into a module named after the
 * file: it declares something outside any namespace or module. A script is no
 * part of an assembly.
 */
function hasImplicitModule(filePath: string, nodesInFile: readonly Node[]): boolean {
  return !/\.fsx$/i.test(filePath) && nodesInFile.some((n) => DOTNET_KINDS.has(n.kind) && n.kind !== 'module' && !n.qualifiedName.includes('::'));
}

const DOTNET_DECLARATIONS = new WeakMap<ResolutionContext, Map<string, DotnetDeclaration | null>>();

/**
 * F# declaration `node` as .NET sees it (see `DotnetDeclaration`); null for
 * what no other assembly can name: what F# erases (a type abbreviation) or
 * compiles under another type (a type extension), what a signature file leaves
 * out, what is `private` or `internal`, and the top of a script.
 */
export function fsharpDotnetDeclaration(node: Node, context: ResolutionContext): DotnetDeclaration | null {
  let perContext = DOTNET_DECLARATIONS.get(context);
  if (!perContext) DOTNET_DECLARATIONS.set(context, (perContext = new Map()));
  const cached = perContext.get(node.id);
  if (cached !== undefined) return cached;
  const declaration = readDotnetDeclaration(node, context);
  perContext.set(node.id, declaration);
  return declaration;
}

function readDotnetDeclaration(node: Node, context: ResolutionContext): DotnetDeclaration | null {
  if (node.language !== 'fsharp') return null;
  const nodes = context.getNodesInFile(node.filePath);
  if (node.kind === 'file') {
    return hasImplicitModule(node.filePath, nodes)
      ? { namespace: '', owner: null, name: implicitModule(node.filePath), isType: true, typeParameters: 0, isStatic: true }
      : null;
  }
  if (!DOTNET_KINDS.has(node.kind) || isTypeExtension(node)) return null;
  if (isHiddenBySignature(node, context) || isAssemblyInternal(node, context)) return null;
  const segments = node.qualifiedName.split('::').slice(0, -1);
  const namespace: string[] = [];
  let owner: Node | null = null;
  if (segments.length === 0) {
    if (node.kind === 'module') namespace.push(...node.name.split('.').slice(0, -1));
    else {
      // Outside any namespace or module: in the module the file's top level compiles into.
      owner = hasImplicitModule(node.filePath, nodes) ? (nodes.find((n) => n.kind === 'file') ?? null) : null;
      if (!owner) return null;
    }
  }
  let qualified = '';
  for (const segment of segments) {
    qualified = qualified === '' ? segment : `${qualified}::${segment}`;
    // A type and a module of one name share a qualified name: the one around the declaration is meant.
    const around = nodes.filter((n) => n.qualifiedName === qualified && n.id !== node.id && containsLine(n, node.startLine));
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
      const extended = nodes.find((n) => n.qualifiedName === qualified && TYPE_DEFINITION_KINDS.has(n.kind) && !isTypeExtension(n));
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
    name: dotnetNameOf(node, nodes),
    isType,
    typeParameters: !isType ? null : node.kind === 'module' ? 0 : (factsOf(node.filePath, context).typeParameters.get(node.id) ?? null),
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

const DOTNET_NAMES = new WeakMap<ResolutionContext, DotnetNames>();

function dotnetNames(context: ResolutionContext): DotnetNames {
  let index = DOTNET_NAMES.get(context);
  if (index) return index;
  index = { names: new Set(), renamed: new Map(), namespaces: new Set(), namespaceNodes: new Map(), namespaceFiles: new Map() };
  const addNamespace = (path: string, file: string): void => {
    for (const prefix of scopePrefixes(path)) {
      if (prefix === '') continue;
      index!.namespaces.add(prefix);
      let files = index!.namespaceFiles.get(prefix);
      if (!files) index!.namespaceFiles.set(prefix, (files = new Set()));
      files.add(file);
    }
    for (const part of path.split('.')) if (part !== '') index!.names.add(part);
  };
  for (const file of fsharpFiles(context)) {
    const nodes = context.getNodesInFile(file).filter((n) => n.language === 'fsharp');
    const implicit = hasImplicitModule(file, nodes);
    for (const n of nodes) {
      if (n.kind === 'namespace') {
        if (n.name === GLOBAL_NAMESPACE) continue;
        addNamespace(n.name, file);
        index.namespaceNodes.set(n.name, [...(index.namespaceNodes.get(n.name) ?? []), n]);
        continue;
      }
      if (n.kind === 'module' && !n.qualifiedName.includes('::')) addNamespace(parentPath(n.name), file);
      const name = n.kind === 'file' ? (implicit ? implicitModule(file) : null) : DOTNET_KINDS.has(n.kind) ? dotnetNameOf(n, nodes) : null;
      if (name === null) continue;
      index.names.add(name);
      if (name !== n.name) index.renamed.set(name, [...(index.renamed.get(name) ?? []), n]);
    }
  }
  DOTNET_NAMES.set(context, index);
  return index;
}

/** Whether `name` is one .NET gives some F# declaration, or a part of an F# namespace's path. */
export function isFsharpDotnetName(name: string, context: ResolutionContext): boolean {
  return dotnetNames(context).names.has(name);
}

/** The F# declarations another assembly names `name`. */
export function fsharpDeclarationsNamed(name: string, context: ResolutionContext): Node[] {
  const written = context.getNodesByName(name).filter((n) => n.language === 'fsharp');
  return [...written, ...(dotnetNames(context).renamed.get(name) ?? [])].filter((n) => fsharpDotnetDeclaration(n, context)?.name === name);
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
  return resultTypes(value, context, 0);
}

/**
 * A union case as .NET sees it: a case with fields is built by the union type's
 * static method `New<Case>` (`Shape.NewCircle(r)`), a case without one is the
 * static property of its own name (`Shape.Empty`). Null for anything else.
 */
function unionCaseDotnetName(candidate: Node, nodesInFile: readonly Node[]): string | null {
  if (candidate.kind !== 'enum_member') return null;
  const owner = candidate.qualifiedName.slice(0, candidate.qualifiedName.lastIndexOf('::'));
  if (!nodesInFile.some((n) => n.qualifiedName === owner && n.kind === 'union')) return null;
  return candidate.signature ? `New${candidate.name}` : candidate.name;
}

/**
 * Whether .NET names F# module `module` `<M>Module`: it carries
 * `[<CompilationRepresentation(ModuleSuffix)>]`, or a type of the same name is
 * declared beside it, which since F# 4.1 adds the suffix on its own.
 */
function hasModuleSuffix(module: Node, nodesInFile: readonly Node[]): boolean {
  return module.decorators?.some((d) => {
    const { name, args } = attributeOf(d);
    return isAttribute(name, 'CompilationRepresentation') && args.some((a) => lastSegmentOf(a) === 'ModuleSuffix');
  }) === true ||
    nodesInFile.some((n) => n.qualifiedName === module.qualifiedName && TYPE_DEFINITION_KINDS.has(n.kind));
}

function containsLine(node: Node, line: number): boolean {
  return node.startLine <= line && (node.endLine ?? node.startLine) >= line;
}

const CANDIDATE_SCOPES = new WeakMap<ResolutionContext, Map<string, FsharpCandidateScope>>();

/** A declaration with its place among those of its name, whose order is kept. */
interface Placed {
  node: Node;
  place: number;
}

/** The declarations of one name, by what an F# name can reach each through. */
interface NamedDeclarations {
  /** Those a bare name can mean: all but members written on a type or a value. */
  bare: Node[];
  /** By the last name of the path of what holds them: `helper` of `Calc.helper` under `Calc`. */
  byHolder: Map<string, Placed[]>;
  /** Members by the path of their type (`typePathOf`). */
  byOwner: Map<string, Placed[]>;
}

const NAMED_DECLARATIONS = new WeakMap<ResolutionContext, Map<string, NamedDeclarations>>();

const lastName = (path: string): string => path.slice(path.lastIndexOf('.') + 1);

/**
 * The declarations named `name`, told apart once: a method name such as `Run`
 * has one in every other type, and each use of it can only mean its own type's.
 */
function declarationsNamed(name: string, context: ResolutionContext): NamedDeclarations {
  let perContext = NAMED_DECLARATIONS.get(context);
  if (!perContext) NAMED_DECLARATIONS.set(context, (perContext = new Map()));
  let named = perContext.get(name);
  if (named) return named;
  named = { bare: [], byHolder: new Map(), byOwner: new Map() };
  const add = (to: Map<string, Placed[]>, key: string, placed: Placed): void => {
    const list = to.get(key);
    if (list) list.push(placed);
    else to.set(key, [placed]);
  };
  context.getNodesByName(name).forEach((node, place) => {
    if (!SCOPED_LANGUAGES.has(node.language) || NON_SYMBOL_KINDS.has(node.kind)) return;
    const scope = scopeOfCandidate(node, context);
    const isMember = MEMBER_KINDS.has(node.kind);
    if (!isMember || scope.classLet === true || scope.isStatic === true || scope.container === GLOBAL_NAMESPACE) named!.bare.push(node);
    const holders = node.kind === 'enum_member' ? [scope.container, ...scope.holders] : [scope.container];
    for (const holder of new Set(holders.map(lastName))) add(named!.byHolder, holder, { node, place });
    if (isMember) add(named!.byOwner, scope.owner ?? scope.container, { node, place });
  });
  perContext.set(name, named);
  return named;
}

/** The declarations named `name` that one of `qualifiers`, or a value of one of the types `owners`, may reach: no other can be meant. */
function declarationsThrough(name: string, qualifiers: readonly string[], owners: readonly string[], context: ResolutionContext): Node[] {
  const { byHolder, byOwner } = declarationsNamed(name, context);
  const found = new Map<string, Placed>();
  for (const qualifier of qualifiers) for (const placed of byHolder.get(lastName(qualifier)) ?? []) found.set(placed.node.id, placed);
  for (const owner of owners) for (const placed of byOwner.get(owner) ?? []) found.set(placed.node.id, placed);
  return [...found.values()].sort((a, b) => a.place - b.place).map((p) => p.node);
}

/** Forget what was read from files and candidates; called when the resolver drops its caches after a sync. */
export function clearFsharpScopeCaches(context: ResolutionContext): void {
  DOTNET_DECLARATIONS.delete(context);
  EXTENSIONS.delete(context);
  COMPILE_ORDERS.delete(context);
  SIGNATURES.delete(context);
  DECLARED_SCOPES.delete(context);
  DOTNET_NAMES.delete(context);
  ASSEMBLY_INTERNAL.delete(context);
  TYPE_PARAMETER_COUNTS.delete(context);
  NODE_SCOPES.delete(context);
  ACCESSES.delete(context);
  FSHARP_FILES.delete(context);
  FILE_SCOPES.delete(context);
  DECLARED_NAMESPACES.delete(context);
  CANDIDATE_SCOPES.delete(context);
  FACTS.delete(context);
  NAMED_DECLARATIONS.delete(context);
  TYPE_PATHS.delete(context);
  DECLARED_BASES.delete(context);
  BASE_PATHS.delete(context);
  DECLARED_METHODS.delete(context);
  TYPE_RULES.delete(context);
  VALUE_TYPES.delete(context);
  ABBREVIATIONS.delete(context);
  METHOD_GROUPS.delete(context);
  NAMESAKES.delete(context);
}

/** Where a candidate is declared, read once per candidate. */
function scopeOfCandidate(candidate: Node, context: ResolutionContext): FsharpCandidateScope {
  let perContext = CANDIDATE_SCOPES.get(context);
  if (!perContext) CANDIDATE_SCOPES.set(context, (perContext = new Map()));
  const cached = perContext.get(candidate.id);
  if (cached) return cached;
  // A C# or VB.NET declaration is reached through its namespace like an F# one, the global one included.
  const foreign = candidate.language !== 'fsharp';
  const container = foreign ? parentPath(pathOfNode(candidate, context)) || GLOBAL_NAMESPACE : containerOfNode(candidate, context);
  const file = fileScopeOf(candidate.filePath, context);
  const scope: FsharpCandidateScope = {
    name: candidate.name,
    container,
    ...(holdingType(candidate, context) === null && file.byPath.get(container)?.kind === 'module' ? { module: container } : {}),
    get owner() { return ownerPathOf(candidate, context); },
    namespace: declaredNamespace(candidate, context),
    kind: candidate.kind,
    holders: foreign ? [container] : holdersOf(candidate, file, context),
    autoOpened: foreign ? [] : autoOpenedAround(candidate, file),
    classLet: !foreign && candidate.decorators?.[0] === 'let',
    isStatic: candidate.isStatic === true,
  };
  perContext.set(candidate.id, scope);
  return scope;
}

/**
 * Whether F# compiles `candidate` so that no other assembly sees it: it, or a
 * module or type around it, is `private` or `internal` (F# emits `private` as
 * `internal`), or it is a class's `let`. A C# project is always
 * another assembly than the F# one.
 */
function isAssemblyInternal(candidate: Node, context: ResolutionContext): boolean {
  let perContext = ASSEMBLY_INTERNAL.get(context);
  if (!perContext) ASSEMBLY_INTERNAL.set(context, (perContext = new Map()));
  const cached = perContext.get(candidate.id);
  if (cached !== undefined) return cached;
  const closed = (n: Node): boolean => n.visibility === 'private' || n.visibility === 'internal';
  const internal = closed(candidate) || candidate.decorators?.[0] === 'let' ||
    context.getNodesInFile(candidate.filePath).some((n) =>
      n.id !== candidate.id && closed(n) && TYPE_KINDS.has(n.kind) && containsPosition(n, candidate.startLine, candidate.startColumn));
  perContext.set(candidate.id, internal);
  return internal;
}

const ASSEMBLY_INTERNAL = new WeakMap<ResolutionContext, Map<string, boolean>>();

/**
 * Of the declarations a name written in `scope` reaches, the ones F# takes: the
 * name binds to what became visible last before it. An `open` makes what it opens visible from
 * its line — so of two opened modules that both define `pick`, the one opened
 * later is meant — and a declaration of a scope around the reference from its
 * own line in that file, or from the top of any other file. Several equally late
 * stay: the caller does not guess between them.
 */
function latestVisible(candidates: Node[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  if (candidates.length < 2) return candidates;
  const latest = lastBecomeVisible(candidates, scope, context);
  // What one branch of an `#if` declares shadows nothing the other does: a name means either, by the build.
  const paths = new Set(latest.map((n) => pathOfNode(n, context)));
  return candidates.filter((n) => latest.includes(n) || (paths.has(pathOfNode(n, context)) && latest.some((m) => areAlternatives(n, m, context))));
}

function lastBecomeVisible(candidates: Node[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const visibleFrom = (path: string, declaredAt: number, sameFile: boolean): number => {
    if (path === '' || path === GLOBAL_NAMESPACE) return 0;
    const opened = openedLineOf(path, scope);
    const around = isPathPrefix(path, scope.container) ? (sameFile ? declaredAt : 0) : -1;
    return Math.max(opened, around);
  };
  const qualifier = scope.onValue ? undefined : scope.qualifiers[0];
  const lines = candidates.map((n) => {
    const target = scopeOfCandidate(n, context);
    const sameFile = n.filePath === scope.filePath;
    if (qualifier === undefined) return Math.max(...target.holders.map((h) => visibleFrom(h, n.startLine, sameFile)), -1);
    // `Calc.helper`: the module or type the qualifier names is what became visible.
    if (target.container === qualifier) return 0;
    const head = target.container.slice(0, target.container.length - qualifier.length - 1);
    const holder = holdingType(n, context) ?? fileScopeOf(n.filePath, context).byPath.get(target.container) ?? n;
    return target.container.endsWith(`.${qualifier}`) ? visibleFrom(head, holder.startLine, sameFile) : -1;
  });
  const latest = Math.max(...lines);
  const visible = candidates.filter((_, i) => lines[i] === latest);
  // Declared side by side, as one module or namespace's in one F# file: the later declaration shadows the
  // earlier. Not a type's members: two of one name are overloads, which the arguments choose between.
  const holder = (n: Node): string => `${n.filePath}|${scopeOfCandidate(n, context).holders[0] ?? ''}`;
  if (visible.length > 1 && !visible.some((n) => isTypeMember(n) || n.language !== 'fsharp') && visible.every((n) => holder(n) === holder(visible[0]!))) {
    const last = Math.max(...visible.map((n) => n.startLine));
    return visible.filter((n) => n.startLine === last);
  }
  return qualifier === undefined && visible.length > 1 && !visible.some(isTypeMember) ? lastCompiled(visible, scope, context) : visible;
}

/**
 * Of declarations in several files that one `open`, or the namespace around
 * the reference, makes visible: those of the file the project compiles last,
 * which shadow the others'. All of them where no order is known, or one path is
 * declared in several files, of which a build has one.
 */
function lastCompiled(visible: Node[], scope: FsharpRefScope, context: ResolutionContext): Node[] {
  const order = scope.filePath === undefined ? null : compileOrderOf(scope.filePath, context);
  const places = visible.map((n) => order?.get(n.filePath));
  if (places.some((place) => place === undefined)) return visible;
  const last = visible[places.indexOf(Math.max(...(places as number[])))]!;
  const container = scopeOfCandidate(last, context).container;
  return visible.filter((n) => scopeOfCandidate(n, context).container === container);
}

/** Whether no build has both `a` and `b`: they are written in the two branches of one `#if`. */
function areAlternatives(a: Node, b: Node, context: ResolutionContext): boolean {
  if (a.filePath !== b.filePath || a.language !== 'fsharp') return false;
  return factsOf(a.filePath, context).conditionals.some(({ start, otherwise, end }) => {
    const [first, second] = a.startLine < b.startLine ? [a, b] : [b, a];
    return start < first.startLine && first.startLine < otherwise && otherwise < second.startLine && second.startLine < end;
  });
}

const DECLARED_BASES = new WeakMap<ResolutionContext, Map<string, DeclaredBases>>();
const BASE_PATHS = new WeakMap<ResolutionContext, Map<string, ReadonlyMap<string, BasePath[]>>>();

/** A base as a type names it: `isClass` for what it inherits, not one of the interfaces it implements. */
interface BasePath {
  path: string;
  isClass: boolean;
}

/** The paths each type of F# file `file` names its bases with, by the type's id: a base stands in the innermost type around it. */
function basePathsIn(file: string, context: ResolutionContext): ReadonlyMap<string, BasePath[]> {
  let perContext = BASE_PATHS.get(context);
  if (!perContext) BASE_PATHS.set(context, (perContext = new Map()));
  const cached = perContext.get(file);
  if (cached) return cached;
  const before = (a: { line: number; column: number }, b: { line: number; column: number }): number => a.line - b.line || a.column - b.column;
  const types = context.getNodesInFile(file).filter((n) => TYPE_KINDS.has(n.kind))
    .map((node) => ({ node, line: node.startLine, column: node.startColumn })).sort(before);
  const paths = new Map<string, BasePath[]>();
  const around: Node[] = [];
  let next = 0;
  for (const base of [...factsOf(file, context).bases].sort(before)) {
    for (; next < types.length && before(types[next]!, base) <= 0; next++) {
      while (around.length > 0 && !containsPosition(around[around.length - 1]!, types[next]!.line, types[next]!.column)) around.pop();
      around.push(types[next]!.node);
    }
    while (around.length > 0 && !containsPosition(around[around.length - 1]!, base.line, base.column)) around.pop();
    const type = around[around.length - 1];
    if (type) paths.set(type.id, [...(paths.get(type.id) ?? []), { path: base.path, isClass: base.inherits && type.kind !== 'interface' }]);
  }
  perContext.set(file, paths);
  return paths;
}

/** What the declaration of type `type` names as its bases, read where it is written. */
function basesOf(type: Node, context: ResolutionContext): DeclaredBases {
  if (type.language === 'csharp') return csharpBasesOf(type, context);
  if (type.language !== 'fsharp') return { types: context.getSupertypeNodes?.(type.id) ?? [], whole: false, outside: true, outsideNames: [], inheritsOutside: true, mayConvert: true };
  let perContext = DECLARED_BASES.get(context);
  if (!perContext) DECLARED_BASES.set(context, (perContext = new Map()));
  let bases = perContext.get(type.id);
  if (!bases) {
    const scope = scopeAtNode(type, context);
    const found = (basePathsIn(type.filePath, context).get(type.id) ?? []).map((base) => ({ ...base, types: reachableTypes(base.path, scope, context) }));
    const outside = found.filter((b) => b.types.length === 0);
    bases = {
      types: found.flatMap((b) => b.types),
      // One no lookup finds is another assembly's, unless the project has a type of that name.
      whole: found.every((b) => b.types.length > 0 || !context.getNodesByName(lastSegmentOf(withoutTypeArguments(b.path))).some((n) => TYPE_KINDS.has(n.kind) && n.kind !== 'module')),
      outside: outside.length > 0,
      outsideNames: outside.map((b) => lastSegmentOf(b.path)),
      inheritsOutside: outside.some((b) => b.isClass || type.kind === 'interface'),
      mayConvert: outside.some((b) => b.isClass && namedType(b.path, null, scope, context)?.is !== 'known'),
    };
    perContext.set(type.id, bases);
  }
  return bases;
}

const TYPE_RULES = new WeakMap<ResolutionContext, FsharpTypeRules>();

/** F#'s conversions between types, over what the project declares. */
function typeRulesOf(context: ResolutionContext): FsharpTypeRules {
  let rules = TYPE_RULES.get(context);
  if (rules) return rules;
  const ancestors = new Map<string, Ancestors>();
  const conversions = new Map<string, boolean>();
  const converting = new Set(context.getNodesByName('op_Implicit').map((n) => ownerPathOf(n, context)));
  rules = fsharpTypeRules({
    identity: (type) => typePathOf(type, context),
    isGeneric: (type) => {
      for (let t: Node | null = type; t; t = holdingType(t, context)) if (t.kind !== 'module' && (typeParameterCountOf(t, context) ?? 1) > 0) return true;
      return false;
    },
    ancestors: (type) => {
      let found = ancestors.get(type.id);
      if (!found) ancestors.set(type.id, (found = ancestorsOf([type], context)));
      return found;
    },
    convertsOtherwise: (type) => {
      let known = conversions.get(type.id);
      if (known === undefined) {
        const { nodes, whole, mayConvert } = ancestorsOf([type], context);
        const own = (t: Node): boolean => t.decorators?.includes('delegate') === true ||
          (t.language === 'csharp' ? csharpTypeConverts(t, context) : t.language !== 'fsharp' || t.kind === 'type_alias' || converting.has(typePathOf(t, context)));
        conversions.set(type.id, (known = !whole || mayConvert || nodes.some(own)));
      }
      return known;
    },
  });
  TYPE_RULES.set(context, rules);
  return rules;
}

/** What a type is besides itself. */
interface Ancestors extends Omit<DeclaredBases, 'types'> {
  nodes: readonly Node[];
  /** Their paths (`typePathOf`). */
  identities: ReadonlySet<string>;
}

/** `types` and everything they inherit or implement. */
function ancestorsOf(types: readonly Node[], context: ResolutionContext): Ancestors {
  const identities = new Set<string>();
  const nodes: Node[] = [];
  const pending = [...types];
  const seen = new Set<string>();
  const outsideNames = new Set<string>();
  let whole = true;
  let outside = false;
  let inheritsOutside = false;
  let mayConvert = false;
  while (pending.length > 0) {
    const type = pending.pop()!;
    if (seen.has(type.id)) continue;
    seen.add(type.id);
    identities.add(typePathOf(type, context));
    nodes.push(type);
    const bases = basesOf(type, context);
    whole &&= bases.whole;
    outside ||= bases.outside;
    inheritsOutside ||= bases.inheritsOutside;
    mayConvert ||= bases.mayConvert;
    for (const name of bases.outsideNames) outsideNames.add(name);
    pending.push(...bases.types);
  }
  return { nodes, identities, whole, outside, outsideNames: [...outsideNames], inheritsOutside, mayConvert };
}

/** The one type `types` all are; unknown when there is none, or more than one. */
function commonType(types: readonly DotnetType[], context: ResolutionContext): DotnetType {
  const [first, ...rest] = types;
  return first && rest.every((t) => typeRulesOf(context).isSame(first, t) === true) ? first : UNKNOWN;
}

/** The type `declarations` declare, when it is one, with `args` for its type arguments: null where they are not read. */
function declaredType(declarations: readonly Node[], args: readonly DotnetType[] | null, context: ResolutionContext): DotnetType {
  const [first, ...rest] = declarations;
  if (!first || !rest.every((t) => typePathOf(t, context) === typePathOf(first, context))) return UNKNOWN;
  return abbreviatedBy(first, context) ?? { is: 'declared', declarations: [first, ...rest], arguments: args };
}

const ABBREVIATIONS = new WeakMap<ResolutionContext, Map<string, DotnetType | null>>();

/** What F# type `type` is another name of (`type Id = int`); null for a type of its own. */
function abbreviatedBy(type: Node, context: ResolutionContext): DotnetType | null {
  if (type.language !== 'fsharp') return type.kind === 'type_alias' ? UNKNOWN : null;
  let perContext = ABBREVIATIONS.get(context);
  if (!perContext) ABBREVIATIONS.set(context, (perContext = new Map()));
  let meant = perContext.get(type.id);
  if (meant === undefined) {
    // One that is read through itself is not told.
    perContext.set(type.id, UNKNOWN);
    perContext.set(type.id, (meant = readAbbreviation(type, context)));
  }
  return meant;
}

function readAbbreviation(type: Node, context: ResolutionContext): DotnetType | null {
  const stated = factsOf(type.filePath, context).resultTypes.get(type.id);
  if (type.kind === 'type_alias') return stated ? typeStated(stated, scopeAtNode(type, context), context) : UNKNOWN;
  // `type A = B` is a union of one case `B` where no type is called so, or `B` is its own name.
  const name = stated && pathOfStated(stated);
  if (name === undefined || name === type.name) return null;
  const meant = typeStated(stated!, scopeAtNode(type, context), context);
  return meant.is === 'outside' ? UNKNOWN : meant;
}

/** The type a type path names where `scope` is, with type arguments `args` (null: not read); null when it names none known. */
function namedType(path: string, args: readonly DotnetType[] | null, scope: FsharpRefScope, context: ResolutionContext): DotnetType | null {
  const project = reachableTypes(path, scope, context);
  if (project.length > 0) return declaredType(project, args, context);
  const known = scope.opens.map((open) => knownTypeNamed(joinPath(open, path))).find((t) => t !== null) ?? knownTypeNamed(path)
    ?? (Object.hasOwn(FSHARP_CORE_TYPES, path) ? FSHARP_CORE_TYPES[path]! : null);
  if (known) return { is: 'known', name: known, arguments: args ?? Array.from({ length: typeArgumentsOf(path) }, () => UNKNOWN) };
  // `float<m>` is a `float`: a unit of measure makes no other .NET type.
  const name = withoutTypeArguments(path);
  return Object.hasOwn(FSHARP_BASIC_TYPES, name) ? basicType(FSHARP_BASIC_TYPES[name]!) : null;
}

/** The type an annotation writes where `scope` is; a type variable is the method's own to choose where `chosen` says so. */
function writtenTypeAt(type: WrittenType | undefined, scope: FsharpRefScope, chosen: boolean, context: ResolutionContext): DotnetType {
  if (!type) return UNKNOWN;
  const read = (t: WrittenType): DotnetType => writtenTypeAt(t, scope, chosen, context);
  switch (type.kind) {
    case 'variable': return chosen ? { is: 'chosen' } : UNKNOWN;
    case 'unread': return UNKNOWN;
    case 'array': return { is: 'array', of: read(type.of) };
    case 'tuple': return { is: 'tuple', items: type.items.map(read) };
    case 'function': return { is: 'function', from: read(type.from), to: read(type.to) };
    case 'name': {
      const args = type.arguments?.map(read) ?? (typeArgumentsOf(type.name) === 0 ? [] : null);
      const named = namedType(type.name, args, scope, context);
      if (named || args === null) return named ?? UNKNOWN;
      const isDeclared = context.getNodesByName(lastSegmentOf(withoutTypeArguments(type.name))).some((n) => TYPE_KINDS.has(n.kind) && n.kind !== 'module');
      // One name written in two places is one type where what is open there is the same.
      return isDeclared ? UNKNOWN : { is: 'outside', name: type.name, opened: ['F#', scope.namespace, ...scope.opens].join('\n'), arguments: args };
    }
  }
}

/** What applying `count` more argument groups to a value of type `type` gives. */
function appliedTo(type: DotnetType, count: number): DotnetType {
  return count === 0 ? type : type.is === 'function' ? appliedTo(type.to, count - 1) : UNKNOWN;
}

const SOME_FUNCTION: DotnetType = { is: 'function', from: UNKNOWN, to: UNKNOWN };

/** How many argument groups value or member `value` is declared to take. */
function argumentGroupsOf(value: Node, context: ResolutionContext): number {
  if (value.kind === 'enum_member') return (parametersOf(value, context)?.length ?? 0) > 0 ? 1 : 0;
  if (value.language === 'fsharp') return factsOf(value.filePath, context).argumentGroups.get(value.id) ?? 0;
  return value.kind === 'method' ? 1 : 0;
}

/**
 * The type of what `path`, applied to `applied` argument groups, evaluates to
 * where `scope` is: the type it names, constructed, else what the values and
 * members it can mean give, when they agree.
 */
function typeAtPath(path: string, applied: number, scope: FsharpRefScope, context: ResolutionContext): DotnetType {
  if (path === '') return UNKNOWN;
  const constructed = namedType(path, null, scope, context);
  const named = constructed && (applied === 0 ? SOME_FUNCTION : appliedTo(constructed, applied - 1));
  if (named && constructed.is === 'declared') return named;
  const segments = pathSegments(path);
  const last = segments.pop()!;
  const given = valuesAt(withoutTypeArguments(last), segments.join('.'), scope, context, 0).map((value): DotnetType => {
    const groups = argumentGroupsOf(value, context);
    return applied < groups ? SOME_FUNCTION : appliedTo(typeOfValue(value, context), applied - groups);
  });
  // `string x` calls the project's own `string` where it declares one.
  return commonType(named ? [named, ...given] : given, context);
}

const VALUE_TYPES = new WeakMap<ResolutionContext, Map<string, DotnetType>>();

/** The type of what a read of value or member `value`, or a call of it, gives, read where it is declared. */
function typeOfValue(value: Node, context: ResolutionContext): DotnetType {
  let perContext = VALUE_TYPES.get(context);
  if (!perContext) VALUE_TYPES.set(context, (perContext = new Map()));
  let type = perContext.get(value.id);
  if (!type) {
    // One whose type is read through itself states none.
    perContext.set(value.id, UNKNOWN);
    perContext.set(value.id, (type = readTypeOfValue(value, context)));
  }
  return type;
}

function readTypeOfValue(value: Node, context: ResolutionContext): DotnetType {
  if (value.kind === 'enum_member') {
    const holder = holdingType(value, context);
    return holder ? declaredType([holder], null, context) : UNKNOWN;
  }
  if (value.language === 'csharp') return csharpValueTypeOf(value, context);
  if (value.language !== 'fsharp') return UNKNOWN;
  return typeStated(factsOf(value.filePath, context).resultTypes.get(value.id), scopeAtNode(value, context), context);
}

/** The type the extractor read from the tree where `scope` is, as the project's declarations state it. */
function typeStated(type: StatedType | undefined, scope: FsharpRefScope, context: ResolutionContext): DotnetType {
  if (!type) return UNKNOWN;
  switch (type.kind) {
    case 'written':
      return writtenTypeAt(type.type, scope, false, context);
    case 'path':
      return typeAtPath(type.path, type.applied, scope, context);
    case 'signed': {
      // A type of the project, or of another assembly, has an operator of its own, which can give any type.
      const operand = typeStated(type.of, scope, context);
      return operand.is === 'known' ? operand : UNKNOWN;
    }
    case 'field': {
      // A name a union case's pattern binds holds that case's field.
      const dot = type.casePath.lastIndexOf('.');
      const qualifier = dot < 0 ? '' : type.casePath.slice(0, dot);
      const cases = context.getNodesByName(type.casePath.slice(dot + 1)).filter((n) => n.kind === 'enum_member' &&
        isFsharpCandidateReachable(atPath(scope, qualifier === '' ? [] : [qualifier]), scopeOfCandidate(n, context)));
      return commonType(cases.map((c) => {
        const fields = parametersOf(c, context);
        const only = type.of > 1 && fields?.length === 1 ? fields[0]!.type : undefined;
        // `X (a, b)` of `X of (int * string)` takes the case's one field apart.
        const taken = only ? (only.kind === 'tuple' ? only.items[type.index] : undefined) : fields?.[type.index]?.type;
        return writtenTypeAt(taken, scopeAtNode(c, context), false, context);
      }), context);
    }
  }
}

/** A method as its declaration states it, in either language. */
interface DeclaredMethod {
  node: Node;
  /** Null where the declaration cannot be read. */
  parameters: readonly Parameter<DotnetType>[] | null;
  typeParameters: number;
  overrides: boolean;
  /** Reached through the interface it implements alone. */
  implementsInterface: boolean;
}

const DECLARED_METHODS = new WeakMap<ResolutionContext, Map<string, DeclaredMethod>>();

/** What the declaration of method `node` states, read where it is written. */
function declaredMethod(node: Node, context: ResolutionContext): DeclaredMethod {
  let perContext = DECLARED_METHODS.get(context);
  if (!perContext) DECLARED_METHODS.set(context, (perContext = new Map()));
  let method = perContext.get(node.id);
  if (!method) perContext.set(node.id, (method = readDeclaredMethod(node, context)));
  return method;
}

/** How F# passes a parameter of type `byref<T>`, `outref<T>` or `inref<T>`. */
const REFERENCE_TYPES: ReadonlyMap<string, Passing> = new Map([['byref', 'ref'], ['outref', 'out'], ['inref', 'in']]);

function readDeclaredMethod(node: Node, context: ResolutionContext): DeclaredMethod {
  if (node.language === 'csharp') {
    const read = csharpMethodOf(node, context);
    if (read) return { node, ...read };
  }
  const parameters = parametersOf(node, context);
  if (!parameters) return { node, parameters: null, typeParameters: 0, overrides: false, implementsInterface: false };
  const facts = factsOf(node.filePath, context);
  const scope = scopeAtNode(node, context);
  // A variable of a generic type's member can be the type's: only one of a type without any is surely the method's.
  const holder = holdingType(node, context);
  const chosen = holder !== null && typeParameterCountOf(holder, context) === 0;
  return {
    node,
    parameters: parameters.map((p) => {
      const reference = p.type?.kind === 'name' ? REFERENCE_TYPES.get(withoutTypeArguments(p.type.name)) : undefined;
      const written = reference && p.type?.kind === 'name' ? p.type.arguments?.[0] : p.type;
      const type = writtenTypeAt(written, scope, chosen, context);
      return {
        ...(p.name !== undefined ? { name: p.name } : {}),
        type,
        ...(p.asOption ? { declaredAs: { is: 'known', name: OPTION, arguments: [type] } as const } : {}),
        passing: reference === undefined ? 'value' : p.out ? 'out' : reference,
        optional: p.optional,
        ...(p.paramArray ? { elementType: type.is === 'array' ? type.of : UNKNOWN } : {}),
      };
    }),
    typeParameters: chosen && parameters.some((p) => p.type && hasVariable(p.type)) ? 1 : 0,
    overrides: node.decorators?.some((d) => d === 'override' || d === 'default') === true,
    implementsInterface: facts.interfaceMembers.has(node.id),
  };
}

/** Whether `type` writes a type variable. */
function hasVariable(type: WrittenType): boolean {
  switch (type.kind) {
    case 'variable': return true;
    case 'unread': return false;
    case 'name': return type.arguments?.some(hasVariable) === true;
    case 'array': return hasVariable(type.of);
    case 'tuple': return type.items.some(hasVariable);
    case 'function': return hasVariable(type.from) || hasVariable(type.to);
  }
}

/** Whether two methods take the same: true and false where the declarations show it, null where they do not. */
function sameSignature(a: DeclaredMethod, b: DeclaredMethod, context: ResolutionContext): boolean | null {
  if (a.parameters === null || b.parameters === null) return null;
  if (a.parameters.length !== b.parameters.length) return false;
  let same: boolean | null = true;
  for (let i = 0; i < a.parameters.length; i++) {
    const [p, q] = [a.parameters[i]!, b.parameters[i]!];
    if ((p.passing === 'value') !== (q.passing === 'value')) return false;
    const compared = typeRulesOf(context).isSame(p.declaredAs ?? p.type, q.declaredAs ?? q.type);
    if (compared === false) return false;
    if (compared === null) same = null;
  }
  return same;
}

/** Whether two declarations in one type are of one method: they take the same, or may and no build has both. */
function isOneMethod(a: DeclaredMethod, b: DeclaredMethod, context: ResolutionContext): boolean {
  const same = sameSignature(a, b, context);
  return same === null ? areAlternatives(a.node, b.node, context) : same && a.typeParameters === b.typeParameters;
}

/** The methods of one name a call can mean, and whether there may be more, of a type the project does not declare. */
interface MethodGroup {
  /** Each with the declarations of it: the branches of an `#if`. */
  methods: DeclaredMethod[][];
  open: boolean;
}

/** The type `extension` (`type T with …`) adds members to, where the project declares it. */
function extendedType(extension: Node, context: ResolutionContext): Node | null {
  return reachableTypes(extension.name, scopeAtNode(extension, context), context)[0] ?? null;
}

/**
 * The type `member` is a member of: the one around it, or the one an
 * extension adds it to in the file and the module that declare that type,
 * which makes it the type's own.
 */
function homeOf(member: Node, context: ResolutionContext): Node | null {
  const holder = holdingType(member, context);
  if (!holder || !isTypeExtension(holder)) return holder;
  const extended = extendedType(holder, context);
  return extended && extended.filePath === holder.filePath && containerOfNode(extended, context) === containerOfNode(holder, context) ? extended : holder;
}

const METHOD_GROUPS = new WeakMap<ResolutionContext, Map<string, DeclaredMethod[][]>>();

/** `methodsOf`, read once for each set of members and types looked through. */
function methodGroup(members: readonly Node[], owners: readonly string[], open: boolean, context: ResolutionContext): MethodGroup {
  let perContext = METHOD_GROUPS.get(context);
  if (!perContext) METHOD_GROUPS.set(context, (perContext = new Map()));
  const key = [...owners, '', ...members.map((n) => n.id).sort()].join('\n');
  let methods = perContext.get(key);
  if (!methods) perContext.set(key, (methods = methodsOf(members, owners, context)));
  return { methods, open };
}

/**
 * The methods among `members` that are there to be called on a type: those no
 * nearer type hides or overrides, and none that is an interface's alone.
 * `owners` are the types looked through, nearest first.
 */
function methodsOf(members: readonly Node[], owners: readonly string[], context: ResolutionContext): DeclaredMethod[][] {
  const homePath = (n: Node): string => {
    const home = homeOf(n, context);
    return home ? typePathOf(home, context) : ownerPathOf(n, context);
  };
  const paths = new Map(members.map((n) => [n.id, homePath(n)]));
  const pathOf = (m: DeclaredMethod): string => paths.get(m.node.id)!;
  const all = members.map((n) => declaredMethod(n, context)).sort((a, b) => owners.indexOf(pathOf(a)) - owners.indexOf(pathOf(b)));
  // What a class implements is called through the interface: the class itself has the members it declares and inherits.
  const isInterfaces = (m: DeclaredMethod): boolean => holdingType(m.node, context)?.kind === 'interface';
  const ofClass = all.filter((m) => !m.implementsInterface && !(isInterfaces(m) && !isInterfaces(all[0]!)));
  const declared = ofClass.length > 0 ? ofClass : all;

  const methods: DeclaredMethod[][] = [];
  for (const method of declared) {
    const twin = methods.find((m) => (pathOf(m[0]!) === pathOf(method) || areAlternatives(m[0]!.node, method.node, context)) && isOneMethod(m[0]!, method, context));
    if (twin) twin.push(method);
    else methods.push([method]);
  }

  // From the farthest type to the nearest: what an override takes the place of is one of the methods left by those it overrides.
  const hidden = new Set<DeclaredMethod[]>();
  for (const [nearer] of [...methods].reverse()) {
    const home = homeOf(nearer!.node, context);
    if (!home || isTypeExtension(home)) continue;
    const inherited = ancestorsOf([home], context).identities;
    const below = methods.filter((m) => !hidden.has(m) && pathOf(m[0]!) !== pathOf(nearer!) && inherited.has(pathOf(m[0]!)));
    const same = below.filter((m) => sameSignature(nearer!, m[0]!, context) === true);
    const possible = below.filter((m) => sameSignature(nearer!, m[0]!, context) !== false);
    for (const m of same) hidden.add(m);
    // An override takes the place of one method: the only one it can be.
    if (nearer!.overrides && same.length === 0 && possible.length === 1) hidden.add(possible[0]!);
  }
  return methods.filter((m) => !hidden.has(m));
}

/** Whether what `method` returns may have a property `name`, which `M(name = value)` then sets. */
function mayReturnSettable(method: DeclaredMethod, name: string, context: ResolutionContext): boolean {
  const returned = typeOfValue(method.node, context);
  if (returned.is !== 'declared') return returned.is === 'unknown' || returned.is === 'chosen';
  const { identities, whole } = ancestorsOf(returned.declarations, context);
  return !whole || context.getNodesByName(name).some((n) => MEMBER_KINDS.has(n.kind) && identities.has(ownerPathOf(n, context)));
}

/** The methods of System.Object a call of `group` can mean: those no method of the group overrides or takes the same as. */
function objectMethods(group: MethodGroup, onValue: boolean, context: ResolutionContext): Method<Node, DotnetType>[] {
  const object = basicType('System.Object');
  const takesObjects = (m: DeclaredMethod, count: number): boolean => m.parameters === null ||
    (m.parameters.length === count && (m.overrides || m.parameters.every((p) => typeRulesOf(context).isSame(p.type, object) !== false)));
  const name = group.methods[0]?.[0]?.node.name ?? '';
  return (OBJECT_METHODS.get(name) ?? [])
    .filter((own) => own.isStatic !== onValue && !group.methods.some(([m]) => takesObjects(m!, own.takes)))
    .map((own) => ({
      declarations: [],
      parameters: Array.from({ length: own.takes }, () => ({ type: object, passing: 'value' as const, optional: false })),
      typeParameters: 0,
      extension: null,
    }));
}

/** What a call means: one of `of` methods, those the project declares of them by their declarations. */
interface Meant {
  methods: ReadonlyArray<readonly Node[]>;
  of: number;
}

/** Which methods of `group` the call `ref` means; none where it means one the project does not declare. */
function methodsMeant(group: MethodGroup, ref: UnresolvedRef, context: ResolutionContext): Meant {
  const scope = scopeOfRef(ref, context);
  const written = writtenOf(ref, context)?.args;
  let args = written?.map((a) => ({ ...(a.named !== undefined ? { name: a.named } : {}), byAddress: a.byAddress === true, type: typeStated(a.type, scope, context) })) ?? null;
  const declared = group.methods.map((declarations): Method<Node, DotnetType> => {
    const [method] = declarations;
    const home = homeOf(method!.node, context);
    return {
      declarations: declarations.map((d) => d.node),
      parameters: method!.parameters,
      typeParameters: method!.typeParameters,
      extension: home && isTypeExtension(home)
        ? { openedAt: openedLineOf(scopeOfCandidate(home, context).container, scope), of: namedType(home.name, null, scopeAtNode(home, context), context) ?? UNKNOWN }
        : null,
      mayReturnSettable: (name) => mayReturnSettable(method!, name, context),
    };
  });
  const methods = [...declared, ...objectMethods(group, scope.receivers != null, context)];
  // The one method there is takes what is passed as one value where it has one parameter: `M(a, b)` a tuple, `M()` a unit.
  const [only, ...others] = methods.length === 1 ? (methods[0]!.parameters ?? []) : [];
  const mustBeGiven = only !== undefined && others.length === 0 && !only.optional && only.passing !== 'out' && only.elementType === undefined;
  if (args && mustBeGiven && args.length !== 1 && args.every((a) => a.name === undefined)) {
    args = [{ byAddress: false, type: args.length === 0 ? basicType('Microsoft.FSharp.Core.Unit') : { is: 'tuple', items: args.map((a) => a.type) } }];
  }
  const choice = chooseMethod(methods, args, typeRulesOf(context));
  const oneOf = (left: ReadonlyArray<readonly Node[]>, others: number): Meant => ({ methods: left.filter((m) => m.length > 0).map((m) => [...m]), of: left.length + others });
  // Those the project does not declare count for one more, where one of them may take the arguments better.
  const outside = group.open ? 1 : 0;
  switch (choice.is) {
    case 'one': return oneOf([choice.declarations], choice.converts && choice.declarations.length > 0 ? outside : 0);
    case 'undecided': return oneOf(choice.methods, outside);
    // Code that compiles calls one of a type's methods: where every one is ruled out, what ruled it out was misread.
    case 'none': return oneOf(group.open ? [] : methods.map((m) => m.declarations), 0);
  }
}

const FACTS = new WeakMap<ResolutionContext, Map<string, ReturnType<typeof readFileFacts>>>();

/** What the extractor kept in `fsharp.db` about `file`, read once per file. */
function factsOf(file: string, context: ResolutionContext): ReturnType<typeof readFileFacts> {
  let perContext = FACTS.get(context);
  if (!perContext) FACTS.set(context, (perContext = new Map()));
  let facts = perContext.get(file);
  if (!facts) perContext.set(file, (facts = readFileFacts(context.getProjectRoot(), file)));
  return facts;
}

/** What the extractor kept in `fsharp.db` about where the F# reference `ref` is written; null for one it kept nothing about. */
function writtenOf(ref: UnresolvedRef, context: ResolutionContext): FsharpSite | null {
  if (ref.language !== 'fsharp') return null;
  return factsOf(ref.filePath, context).sites.get(siteKeyOf(ref.line, ref.column, ref.referenceKind, ref.referenceName)) ?? null;
}

/** The parameters the F# declaration `node` has, as the extractor kept them; undefined for one it kept none for. */
function parametersOf(node: Node, context: ResolutionContext): FsharpParameter[] | undefined {
  if (node.language !== 'fsharp') return undefined;
  return factsOf(node.filePath, context).parameters.get(node.id);
}

/** Reference kinds that name a type: only a type can be what they mean. */
const TYPE_REFERENCE_KINDS: ReadonlySet<string> = new Set(['extends', 'implements', 'type_of', 'returns']);

/** Whether `ref` is an F# name of a declaration, which F#'s own lookup (`matchFsharpReference`) resolves, and nothing else. */
export function isFsharpSymbolReference(ref: UnresolvedRef): boolean {
  return ref.language === 'fsharp' && SYMBOL_REFERENCE_KINDS.has(ref.referenceKind);
}

/**
 * The declaration an F# name means, by F#'s lookup: the declarations of its
 * name that its scope can reach (`isFsharpCandidateInScope`), the one that
 * became visible last (`latestVisible`), and of a member written on a
 * value, the one of the value's own type before those of the types it
 * inherits. What it can be at all is where the tree places it: a type where a
 * type is written; a case or a literal in a pattern; elsewhere a value, which
 * no module or union type is. Null unless one declaration is meant — but for a
 * method, where the call's arguments do not settle which of its overloads it
 * reaches, every one left is linked and marked (`resolvedTo`).
 */
export function matchFsharpReference(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const written = writtenOf(ref, context);
  if (!written) return null;
  // No C# tree read for an earlier reference is in use now.
  releaseCsharpUnits(context);
  if (written.position === 'record') return matchFsharpRecordConstruction(ref, context);
  if (written.labelOf && labelsParameter(written.path[written.path.length - 1]!, written.labelOf, ref, context)) return null;
  const position: FsharpPosition = TYPE_REFERENCE_KINDS.has(ref.referenceKind) ? 'type' : written.position;
  const meant = (n: Node): boolean => {
    if (n.kind === 'module') return false;
    switch (position) {
      case 'type': return TYPE_KINDS.has(n.kind);
      case 'pattern': return n.kind === 'enum_member' || n.kind === 'constant';
      case 'call':
      case 'value': return n.kind !== 'union';
    }
  };
  const { qualifiers, receivers } = scopeOfRef(ref, context);
  const name = written.path[written.path.length - 1]!;
  const named = qualifiers.length === 0 ? declarationsNamed(name, context).bare : declarationsThrough(name, qualifiers, receivers ?? [], context);
  const reached = named.filter((n) => meant(n) && isFsharpCandidateInScope(n, ref, context));
  // `Log<int>(1)` and `Log()` name two types; in `Log.Make 1` the type is written with no arguments.
  const types = ofTypeArguments(reached.filter((n) => TYPE_KINDS.has(n.kind)), written.typeArguments ?? 0, (n) => n, context);
  const others = reached.filter((n) => !TYPE_KINDS.has(n.kind));
  const reachable = [...types, ...(receivers ? others : ofTypeArguments(others, 0, (n) => holdingType(n, context), context))];
  // A member on a value is looked up in the value's type, then in what that type inherits.
  const depth = (n: Node): number => (receivers && MEMBER_KINDS.has(n.kind) ? receivers.indexOf(ownerPathOf(n, context)) : -1);
  const members = reachable.filter((n) => depth(n) >= 0).sort((a, b) => depth(a) - depth(b));
  const nearest = members.length > 0 ? members.filter((n) => depth(n) === depth(members[0]!)) : latestVisible(reachable, scopeOfRef(ref, context), context);
  const [first] = nearest;
  if (!first) return null;
  const isMethod = (n: Node): boolean => n.kind === 'method' && isTypeMember(n);
  const owner = ownerPathOf(first, context);
  if (nearest.every((n) => isMethod(n) && ownerPathOf(n, context) === owner)) {
    const methods = members.length > 0 ? members.filter(isMethod) : nearest;
    const group = methodGroup(methods, members.length > 0 ? receivers! : [owner], mayHaveOthers(methods, context), context);
    return resolvedTo(methodsMeant(group, ref, context), ref);
  }
  const path = pathOfNode(first, context);
  if (nearest.some((n) => pathOfNode(n, context) !== path)) return null;
  // One path declared in several files is one declaration in each build; C# writes the parts of one type in several.
  const files = first.language === 'fsharp' ? [...new Set(nearest.map((n) => n.filePath))] : [first.filePath];
  const declared = files.map((file) => {
    const [head, ...others] = nearest.filter((n) => n.filePath === file);
    return [head!, ...others.filter((n) => areAlternatives(n, head!, context))];
  });
  return resolvedTo({ methods: declared, of: declared.length }, ref);
}

/** A link to each declaration of what a name can mean; where that is one of several, each says so. */
function resolvedTo({ methods, of }: Meant, ref: UnresolvedRef): ResolvedRef | null {
  const [first, ...rest] = methods.flat();
  if (!first) return null;
  const metadata = of > 1 ? { metadata: { oneOf: of } } : {};
  return {
    original: ref,
    targetNodeId: first.id,
    confidence: 0.9,
    resolvedBy: 'exact-match',
    ...metadata,
    ...(rest.length > 0 ? { alsoTargets: rest.map((n) => ({ targetNodeId: n.id, ...metadata })) } : {}),
  };
}

/** Whether the type `methods` are of may have others the project does not declare: a type it only extends, or one with such a base. */
function mayHaveOthers(methods: readonly Node[], context: ResolutionContext): boolean {
  const types = methods.flatMap((n) => {
    const holder = holdingType(n, context);
    if (!holder) return [];
    return isTypeExtension(holder) ? reachableTypes(holder.name, scopeAtNode(holder, context), context) : [holder];
  });
  if (types.length === 0) return true;
  const { inheritsOutside, whole } = ancestorsOf(types, context);
  return inheritsOutside || !whole;
}

/**
 * Whether `name` in `M(name = value)` is the label of a named argument rather
 * than a value compared: as F# decides, when the call reaches a method or a
 * constructor with a parameter of that name, or builds a type with a member of
 * it to set. A function's arguments are never named. Also true when the call
 * reaches nothing the project declares: then what the name is cannot be told.
 */
function labelsParameter(name: string, call: { line: number; column: number; name: string }, ref: UnresolvedRef, context: ResolutionContext): boolean {
  const callRef: UnresolvedRef = { ...ref, line: call.line, column: call.column, referenceKind: 'calls', referenceName: call.name };
  if (!writtenOf(callRef, context)) return true;
  const resolved = matchFsharpReference(callRef, context);
  const target = resolved ? (context.getNodeById?.(resolved.targetNodeId) ?? null) : null;
  if (!resolved || !target) return true;
  if (target.kind === 'function') return false;
  if (target.kind === 'method') {
    const targets = [target, ...(resolved.alsoTargets ?? []).flatMap((t) => context.getNodeById?.(t.targetNodeId) ?? [])];
    return targets.some((n) => declaredMethod(n, context).parameters?.some((p) => p.name === name) === true);
  }
  if (parametersOf(target, context)?.some((p) => p.name === name)) return true;
  if (!TYPE_KINDS.has(target.kind)) return false;
  const built = typePathOf(target, context);
  const members = context.getNodesByName(name).filter((n) => ownerPathOf(n, context) === built);
  const constructors = context.getNodesByName('new').filter((n) => ownerPathOf(n, context) === built);
  return members.length > 0 || constructors.some((c) => parametersOf(c, context)?.some((p) => p.name === name) === true);
}

/**
 * The record type an F# record expression builds, as F# infers it from the
 * labels: a record type in scope with those fields — the one that became
 * visible last when several have them — and for `{ Dom.Customer.Name = … }`
 * the type its first label is written through. `{ c with … }` copies `c`, so
 * it builds `c`'s type. Null unless exactly one type is meant.
 */
export function matchFsharpRecordConstruction(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const written = writtenOf(ref, context);
  if (ref.referenceKind !== 'instantiates' || written?.position !== 'record' || !written.labels) return null;
  const scope = scopeOfRef(ref, context);
  const first = written.labels[0]!;
  const labels = written.labels.map((l) => l[l.length - 1]!);
  let types: Node[];
  if (written.copy) {
    // What is copied has the type its binding states, or that a module value holds.
    if (written.copy.type === undefined) return null;
    types = typesOfPath(written.copy.type, scope, context, 0).filter((n) => TYPE_KINDS.has(n.kind) && n.kind !== 'module');
  } else if (first.length > 1) {
    types = reachableTypes(first.slice(0, -1).join('.'), scope, context);
  } else {
    // The types with a field of the first label, among those the reference can name.
    const owners = new Set(context.getNodesByName(labels[0]!)
      .filter((n) => n.language === 'fsharp' && n.kind === 'field')
      .map((n) => n.qualifiedName.slice(0, n.qualifiedName.lastIndexOf('::'))));
    types = [...owners].flatMap((qn) => context.getNodesByQualifiedName(qn))
      .filter((t) => t.language === 'fsharp' && TYPE_KINDS.has(t.kind) && t.kind !== 'module' &&
        isFsharpCandidateReachable(atPath(scope, []), scopeOfCandidate(t, context)));
  }
  const hasField = (type: Node, label: string): boolean =>
    context.getNodesByName(label).some((f) => f.kind === 'field' && holdingType(f, context)?.id === type.id);
  const built = latestVisible(types.filter((t) => labels.every((label) => hasField(t, label))), scope, context);
  if (built.length === 0 || built.some((t) => t.qualifiedName !== built[0]!.qualifiedName)) return null;
  return { original: ref, targetNodeId: built[0]!.id, confidence: 0.9, resolvedBy: 'exact-match' };
}

const COMPILE_ORDERS = new WeakMap<ResolutionContext, Map<string, Map<string, number>[]>>();

/**
 * The compilation order of the F# project that compiles `file`: the nearest
 * folder at or above it holding `.fsproj` files, and of those the one whose
 * items list the file (`fsprojCompileItems`), by project-relative path. F#
 * sees in a file only what the files before it in that order declare. Null
 * when the nearest project files list it nowhere.
 */
function compileOrderOf(file: string, context: ResolutionContext): Map<string, number> | null {
  let byDir = COMPILE_ORDERS.get(context);
  if (!byDir) COMPILE_ORDERS.set(context, (byDir = new Map()));
  const root = context.getProjectRoot();
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const key = dir === '.' ? '' : dir;
    let orders = byDir.get(key);
    if (orders === undefined) {
      orders = projectOrdersIn(root, key);
      byDir.set(key, orders);
    }
    if (orders.length > 0) return orders.find((order) => order.has(file)) ?? null;
    if (key === '') return null;
  }
}

/** The compile order of each `.fsproj` in folder `dir`, by project-relative path. */
function projectOrdersIn(root: string, dir: string): Map<string, number>[] {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(path.join(root, dir));
  } catch {
    entries = [];
  }
  return entries.filter((e) => /\.fsproj$/i.test(e)).sort().map((project) => {
    let text = '';
    try {
      text = fs.readFileSync(path.join(root, dir, project), 'utf8');
    } catch {
      text = '';
    }
    const order = new Map<string, number>();
    for (const item of fsprojCompileItems(text)) {
      const listed = path.posix.normalize(path.posix.join(dir, item));
      if (!order.has(listed)) order.set(listed, order.size);
    }
    return order;
  });
}

/** Who sees a declaration, by what is written on it and on the modules and types around it. */
interface Access {
  /** The scopes whose code alone sees it. */
  privateTo: { path: string; namespace: boolean }[];
  /** Whether its assembly alone sees it. */
  isInternal: boolean;
}

const ACCESSES = new WeakMap<ResolutionContext, Map<string, Access>>();

function accessOf(candidate: Node, context: ResolutionContext): Access {
  let perContext = ACCESSES.get(context);
  if (!perContext) ACCESSES.set(context, (perContext = new Map()));
  let access = perContext.get(candidate.id);
  if (!access) {
    const nodes = context.getNodesInFile(candidate.filePath);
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
    perContext.set(candidate.id, (access = { privateTo, isInternal: around.some((n) => n.visibility === 'internal') }));
  }
  return access;
}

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

/** Whether C# shows `candidate` to F# file `file`, which is in another assembly: neither it nor a type around it is `private`, or `internal` to an assembly that does not show it. */
function isCsharpShownTo(candidate: Node, file: string, context: ResolutionContext): boolean {
  const { privateTo, isInternal } = accessOf(candidate, context);
  return privateTo.length === 0 && (!isInternal || seesCsharpInternalsOf(candidate.filePath, file, csharpFriendAssemblies, context));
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
 * wherever they are written.
 */
function isNotYetInScope(candidate: Node, ref: Place, context: ResolutionContext): boolean {
  if (isTypeMember(candidate)) return false;
  const below = candidate.startLine > ref.line || (candidate.startLine === ref.line && candidate.startColumn > ref.column);
  const letBound = LET_BOUND_KINDS.has(candidate.kind) || candidate.decorators?.[0] === 'let';
  const ownBody = !below && letBound && containsPosition(candidate, ref.line, ref.column);
  if (!below && !ownBody) return false;
  const nodes = context.getNodesInFile(candidate.filePath);
  const recursive = (n: Node): boolean => (n.kind === 'module' || n.kind === 'namespace') && n.decorators?.includes('rec') === true;
  if (nodes.some((n) => recursive(n) && containsPosition(n, candidate.startLine, candidate.startColumn) && containsPosition(n, ref.line, ref.column))) {
    return false;
  }
  if (ownBody && candidate.decorators?.includes('rec')) return false;
  const groupStart = recursiveGroupStart(candidate, context);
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
  const container = containerOfNode(candidate, context);
  const declaration = (n: Node): boolean =>
    LET_BOUND_KINDS.has(n.kind) || n.decorators?.[0] === 'let' || (TYPE_KINDS.has(n.kind) && n.kind !== 'module');
  const earlier = context.getNodesInFile(candidate.filePath)
    .filter((n) => declaration(n) && containerOfNode(n, context) === container &&
      (n.startLine < candidate.startLine || (n.startLine === candidate.startLine && n.startColumn < candidate.startColumn)))
    .sort((a, b) => b.startLine - a.startLine || b.startColumn - a.startColumn);
  const head = earlier.find((n) => !n.decorators?.includes('and'));
  if (!head) return null;
  return TYPE_KINDS.has(head.kind) || head.decorators?.includes('rec') ? head.startLine : null;
}

/**
 * The names an F# signature file mentions, sorted, comments left out: what
 * decides which of its `.fs` file's declarations other files see
 * (`isHiddenBySignature`). A comment or a reordering changes none of them.
 */
export function signatureNames(text: string): string[] {
  return [...new Set(fsharpNames(text))].sort();
}

/**
 * The files outside the index that decide what F# names see, project-relative:
 * the `.fsproj` files (the compile order, and which projects see which),
 * and each `.fs` file's `.fsi` signature where there is one. A signature that
 * appears is listed from then on and one that goes stays in the snapshot it
 * was in, so both read as a change. A sync re-resolves F# — and the C# that
 * names it — when what one of them says changes.
 */
export function fsharpConfigFiles(context: ResolutionContext): string[] {
  const root = context.getProjectRoot();
  const out = new Set<string>();
  // Listed afresh, not from the memo: a sync asks after files came or went.
  const files = indexedFsharpFiles(context);
  for (const file of files) if (/\.fs$/i.test(file) && fs.existsSync(path.join(root, `${file}i`))) out.add(`${file}i`);
  if (files.length > 0) for (const project of fsharpProjectFiles(root)) out.add(project);
  return [...out];
}

/** Whether `candidate`'s file comes after `file` in the F# project that compiles both, so `file` cannot see it. */
function isCompiledLater(candidate: Node, file: string, context: ResolutionContext): boolean {
  const order = compileOrderOf(file, context);
  const at = order?.get(file);
  const candidateAt = order?.get(candidate.filePath);
  return at !== undefined && candidateAt !== undefined && candidateAt > at;
}

const SIGNATURES = new WeakMap<ResolutionContext, Map<string, Set<string> | null>>();

/**
 * Whether a signature file hides `candidate` from other files: beside `X.fs`,
 * an `X.fsi` declares what the file shows, and what it leaves out is private to
 * the file. The signature is read as text (the grammar cannot parse one), so a
 * name its code mentions anywhere counts as declared; one only in a comment does not.
 */
function isHiddenBySignature(candidate: Node, context: ResolutionContext): boolean {
  if (!/\.fs$/i.test(candidate.filePath)) return false;
  let byFile = SIGNATURES.get(context);
  if (!byFile) SIGNATURES.set(context, (byFile = new Map()));
  const signaturePath = `${candidate.filePath}i`;
  let names = byFile.get(signaturePath);
  if (names === undefined) {
    try {
      names = new Set(signatureNames(fs.readFileSync(path.join(context.getProjectRoot(), signaturePath), 'utf8')));
    } catch {
      names = null;
    }
    byFile.set(signaturePath, names);
  }
  // A declaration's name as the lexer spells it: ``a b`` without its backticks, `( +++ )` without spaces.
  return names !== null && !names.has(candidate.name.replace(/^``([\s\S]*)``$/, '$1').replace(/^\((.*)\)$/, (_, op: string) => `(${op.replace(/\s+/g, '')})`));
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

const NAMESAKES = new WeakMap<ResolutionContext, Map<string, Map<string, Node[]>>>();

/** The F# declarations of the name and the container of `node`, itself among them. */
function namesakesOf(node: Node, context: ResolutionContext): readonly Node[] {
  let perContext = NAMESAKES.get(context);
  if (!perContext) NAMESAKES.set(context, (perContext = new Map()));
  let byContainer = perContext.get(node.name);
  if (!byContainer) {
    perContext.set(node.name, (byContainer = new Map()));
    for (const n of context.getNodesByName(node.name)) {
      if (n.language !== 'fsharp') continue;
      const { container } = scopeOfCandidate(n, context);
      const declared = byContainer.get(container);
      if (declared) declared.push(n);
      else byContainer.set(container, [n]);
    }
  }
  return byContainer.get(scopeOfCandidate(node, context).container) ?? [];
}

/**
 * Whether `candidate` exists for code where `scope` is, whatever name would
 * reach it. A file sees only what the files compiled before it declare, of a
 * file with a signature only what the signature declares, of its own only what
 * stands above, and nothing private to a scope it is not in. What another .NET
 * language declares is in an assembly of its own.
 */
function isSeenFrom(candidate: Node, scope: FsharpRefScope, context: ResolutionContext): boolean {
  if (scope.filePath === undefined) return true;
  if (candidate.language === 'csharp') return isCsharpShownTo(candidate, scope.filePath, context);
  if (candidate.language !== 'fsharp') return true;
  const at = { filePath: scope.filePath, line: scope.line ?? 0, column: scope.column ?? 0 };
  return (candidate.filePath === at.filePath
    ? !isNotYetInScope(candidate, at, context)
    : isFileSeenFrom(candidate, at.filePath, context) && !isCompiledLater(candidate, at.filePath, context) && !isHiddenBySignature(candidate, context)) &&
    isAccessible(candidate, at.filePath, scope.container, context);
}

/**
 * Is `candidate` something `ref` can mean? For an F# name, by F#'s scope
 * rules. A name of another language never means an F# declaration by its name
 * alone — what a C# or Razor name means in F# is C#'s lookup to say
 * (./dotnet-lookup) — but a file is a file to any language.
 */
export function isFsharpCandidateInScope(candidate: Node, ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.language !== 'fsharp') return candidate.language !== 'fsharp' || candidate.kind === 'file';
  if (!SYMBOL_REFERENCE_KINDS.has(ref.referenceKind) || NON_SYMBOL_KINDS.has(candidate.kind)) return candidate.language !== 'razor';
  // F# names what a .NET assembly declares, and no declaration of another language; a Razor component is not something it names.
  if (!SCOPED_LANGUAGES.has(candidate.language)) return false;
  // A call invokes something; a module is a scope — in any file, so a `module Order` beside `type Order` is not its constructor.
  if (ref.referenceKind === 'calls' && candidate.kind === 'module') return false;
  // `type System.String with …` adds members; it declares no type a name could mean.
  if (isTypeExtension(candidate)) return false;
  const refScope = scopeOfRef(ref, context);
  return isSeenFrom(candidate, refScope, context) &&
    isFsharpCandidateReachable(refScope, scopeOfCandidate(candidate, context), candidate.filePath === ref.filePath);
}
