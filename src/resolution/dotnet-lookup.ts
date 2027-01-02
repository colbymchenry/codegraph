/**
 * What a type name written in C# or Razor names among the project's .NET
 * declarations, by C#'s own lookup, and what C# declarations state with such
 * names: what a method takes, what a type inherits.
 *
 * The name is read from the syntax tree (./csharp-syntax), as it is written:
 * `System.Drawing.Color` is a path from a namespace, `Shape<int>` a type
 * taking one type argument. It is looked up as the C# compiler does:
 *
 * - a simple name is a type parameter, a nested type of a type around it or
 *   of one that type inherits, then — for each namespace around the code,
 *   innermost first, ending at the global one — a type of that namespace, a
 *   namespace inside it, an alias of that namespace declaration, or a type
 *   one of its `using`s imports;
 * - `A.B` is `B` looked up in what `A` means: a type or namespace of a
 *   namespace, a nested type of a type.
 *
 * The declarations looked through are the project's own, C#'s and F#'s
 * together — F#'s as .NET sees them (`fsharpDotnetDeclaration`), and only
 * those of the F# projects the code's project references (./dotnet-projects)
 * — so a C# declaration nearer the code is what the name means, as it is to
 * the compiler, and a path the project declares no part of (`System.Drawing`)
 * names nothing in it.
 */

import type { Language, Node } from '../types';
import type { ResolutionContext } from './types';
import {
  childOf,
  childrenOf,
  clearCsharpUnits,
  csharpUnitOf,
  descendantsOf,
  enclosing,
  fieldOf,
  finalNameOf,
  hasToken,
  isFieldOfParent,
  isRazorFile,
  loadCsharpGrammar,
  namedChildrenOf,
  once,
  oncePerSyntax,
  perTree,
  simpleNameOf,
  type CsharpUnit,
  type SimpleName,
  type SyntaxNode,
} from './csharp-syntax';
import { DOTNET_NAMING_LANGUAGES, withTypeArguments, type TypeKind } from '../extraction/languages/fsharp-store';
import { dotnetLibrary } from './dotnet-library';
import { basicType, CSHARP_BASIC_TYPES, knownTypeNamed, nullableOf, UNKNOWN, VOID, withOwnAs, type DotnetType, type ImplicitConversion } from './dotnet-type';
import { joinPath, parentPath, pathPrefixes } from './dotted-path';
import { folderOf } from './msbuild';
import { nodesNamed } from './nodes-around';
import type { Parameter, Passing } from './overload-choice';
import { clearProjectMemos, oncePer, oncePerName, oncePerNode, oncePerProject } from './project-memo';
import { dotnetProjectOf, isFsharpFileVisibleFrom } from './dotnet-projects';
import {
  fsharpDeclarationsNamed,
  fsharpDotnetDeclaration,
  fsharpMembersNamed,
  fsharpNamespaceFiles,
  fsharpNamespaces,
  isFsharpDotnetName,
} from './fsharp-scope';
import { grouped, groupedBy } from './grouped';

/** How a member is reached: through its type's name (a nested type, a static member), through a value (an instance member), or from inside the type (either). */
type Through = 'name' | 'value' | 'inside';

const isReached = (isStatic: boolean, through: Through): boolean => through === 'inside' || isStatic === (through === 'name');

/** A name looked up among the members of a type. */
export interface MemberName extends SimpleName {
  through: Through;
  typesOnly: boolean;
}

/** The languages whose names are looked up as C# looks them up. */
export const CSHARP_LANGUAGES: ReadonlySet<string> = new Set(DOTNET_NAMING_LANGUAGES);

/** C# declarations that are types. */
export const CSHARP_TYPE_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'enum', 'component']);

/** Whether `node` is a type C# code declares. */
export const isCsharpType = (node: Node): boolean => node.language === 'csharp' && CSHARP_TYPE_KINDS.has(node.kind);

/** Syntax that declares a C# type. */
export const TYPE_DECLARATIONS: ReadonlySet<string> = new Set([
  'class_declaration', 'struct_declaration', 'interface_declaration', 'record_declaration', 'enum_declaration',
]);
export const isTypeDeclaration = (node: SyntaxNode): boolean => TYPE_DECLARATIONS.has(node.type);

/** The type parameters the type that declares `declaration` lists. */
function typeParametersAround(declaration: SyntaxNode): readonly string[] {
  const holder = enclosing(declaration, isTypeDeclaration);
  return holder ? typeParameterNames(holder) : [];
}

/**
 * What a piece of C# syntax names among the project's declarations. `Value` is
 * what a lookup that reads expressions too says of one. Null, wherever one is
 * expected, is "nothing the project declares": a type or a member of a library.
 */
export type Meaning<Value = never> =
  | { is: 'namespace'; path: string }
  /** A type named as such: its nested types and static members are reached through it. */
  | { is: 'type'; type: Node }
  | Value;

/** How many expressions a lookup reads, each for the one before it: more than code nests, and fewer than the stack holds. */
const MAX_NESTED = 200;

function dottedPath(qualifiedName: string): string {
  return qualifiedName.split('::').join('.');
}

/** Whether a type written with `written` type arguments (null: not written, as a Razor tag) can be one declaring `declared` (null: not known). */
function arityFits(declared: number | null, written: number | null): boolean {
  return declared === null || written === null || declared === written;
}

/** Syntax that writes a type as a name. */
const NAME_SYNTAX: ReadonlySet<string> = new Set(['identifier', 'generic_name', 'qualified_name', 'alias_qualified_name']);

/** The type arguments a name-like node writes with its last name: `int` of `System.Collections.Generic.List<int>`. */
function typeArgumentsWritten(node: SyntaxNode): SyntaxNode[] {
  if (node.type === 'qualified_name' || node.type === 'alias_qualified_name') {
    const name = fieldOf(node, 'name');
    return name ? typeArgumentsWritten(name) : [];
  }
  return node.type === 'generic_name' ? namedChildrenOf(childOf(node, 'type_argument_list')) : [];
}

/** The types the base list of `declaration` writes, in order. */
function basesWritten(declaration: SyntaxNode): SyntaxNode[] {
  return namedChildrenOf(childOf(declaration, 'base_list')).flatMap((entry) => {
    const type = entry.type === 'primary_constructor_base_type' ? fieldOf(entry, 'type') : entry.type === 'argument_list' ? null : entry;
    return type ? [type] : [];
  });
}

/** The type a C# declaration writes: what a method returns, what a property, a parameter or a variable is of. */
export function typeWritten(declaration: SyntaxNode): SyntaxNode | null {
  switch (declaration.type) {
    case 'method_declaration': return fieldOf(declaration, 'returns');
    case 'variable_declarator': return declaration.parent && fieldOf(declaration.parent, 'type');
    default: return fieldOf(declaration, 'type');
  }
}

/** The dotted path a name-like node writes, without type arguments. */
function pathWritten(node: SyntaxNode): string {
  if (node.type !== 'qualified_name' && node.type !== 'alias_qualified_name') return simpleNameOf(node)?.name ?? node.text;
  // `global::System` is `System`, looked up from the global namespace.
  if (fieldOf(node, 'alias')?.text === 'global') return pathWritten(fieldOf(node, 'name') ?? node);
  // The names of a qualified name are its children in order; the last is its `name`.
  return namedChildrenOf(node).map(pathWritten).join('.');
}

/** Whether `node` is the product `a * b` written as an argument, which the grammar reads as the declaration of a `b` of type `a*`: only `out` declares one there. */
export function isProduct(node: SyntaxNode): boolean {
  return node.type === 'declaration_expression' && fieldOf(node, 'type')?.type === 'pointer_type' && !(node.parent !== null && hasToken(node.parent, 'out'));
}

/** Whether a node stands where C# reads a type rather than an expression. */
export function isTypePosition(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent || (parent.type === 'pointer_type' && parent.parent !== null && isProduct(parent.parent))) return false;
  if (isFieldOfParent(node, 'type') || isFieldOfParent(node, 'returns')) return true;
  switch (parent.type) {
    case 'type_argument_list':
    case 'base_list':
    case 'qualified_name':
    case 'alias_qualified_name':
    case 'using_directive':
    case 'nullable_type':
    case 'array_type':
    case 'type_parameter_constraint':
    case 'type_pattern':
    case 'attribute':
      return true;
    case 'as_expression':
    case 'is_expression':
      return isFieldOfParent(node, 'right');
    default:
      return false;
  }
}

/** A `using` directive as written. */
interface UsingDirective {
  node: SyntaxNode;
  /** The name it introduces: `Proto` of `using Proto = Grpc.Proto;`. */
  alias: string | null;
  isStatic: boolean;
  target: SyntaxNode;
}

/** The names a declaration's type parameter list gives. */
export const typeParameterNames = oncePerSyntax((declaration): readonly string[] =>
  namedChildrenOf(childOf(declaration, 'type_parameter_list')).map((p) => fieldOf(p, 'name')?.text ?? p.text));

export function readUsing(node: SyntaxNode): UsingDirective | null {
  const alias = fieldOf(node, 'name');
  const target = namedChildrenOf(node).filter((c) => c.id !== alias?.id).pop();
  return target ? { node, alias: alias?.text ?? null, isStatic: hasToken(node, 'static'), target } : null;
}

/** A namespace around a name, with the `using` directives that apply to names looked up at it. */
export interface NamespaceLevel {
  path: string;
  usings: readonly UsingDirective[];
}

/** The namespace declaration `node` is in, which holds all that is written after it where it is written for the file; the file outside any. */
function namespaceAround(node: SyntaxNode): SyntaxNode {
  const block = enclosing(node, (n) => n.type === 'namespace_declaration');
  if (block) return block;
  const file = node.tree.rootNode;
  const ofFile = fileScopedIn(file);
  return ofFile && ofFile.startIndex < node.startIndex ? ofFile : file;
}

const fileScopedIn = oncePerSyntax((file) => childOf(file, 'file_scoped_namespace_declaration') ?? null);

/** The namespaces the code of `scope`, a namespace declaration or the file, is in: innermost first, the global one last, each with the `using`s of its declaration. */
const levelsIn = oncePerSyntax((scope): readonly NamespaceLevel[] => {
  const holders = scope.type === 'file_scoped_namespace_declaration' ? [scope.tree.rootNode, scope] : [fieldOf(scope, 'body') ?? scope];
  const usings = holders.flatMap(namedChildrenOf)
    .filter((n) => n.type === 'using_directive' && namespaceAround(n).id === scope.id)
    .flatMap((n) => readUsing(n) ?? []);
  if (!scope.parent) return [{ path: '', usings }];
  const around = levelsIn(namespaceAround(scope));
  const paths = pathPrefixes((fieldOf(scope, 'name')?.text ?? '').replace(/\s+/g, '')).reverse();
  return [...paths.map((path, i) => ({ path: joinPath(around[0]!.path, path), usings: i === 0 ? usings : [] })), ...around];
});

interface WrittenMember {
  node: SyntaxNode;
  isStatic: boolean;
}

/** What the syntax of one type declaration declares, by name. */
interface WrittenMembers {
  /** Its members and nested types, in order: a field is its own declarator. */
  members: ReadonlyMap<string, readonly WrittenMember[]>;
  /** The parameters of its primary constructor, in scope through its body. */
  parameters: ReadonlyMap<string, SyntaxNode>;
}

/** What type declaration `declaration` declares. */
const writtenMembersOf = oncePerSyntax((declaration): WrittenMembers => {
  const members = grouped(namedChildrenOf(fieldOf(declaration, 'body')).flatMap((member): Array<[string, WrittenMember]> => {
    // An enum's members and a `const` are static without saying so.
    const isStatic = member.type === 'enum_member_declaration' || hasModifier(member, 'static') || hasModifier(member, 'const');
    const isField = member.type === 'field_declaration' || member.type === 'event_field_declaration';
    const nodes = isField ? childrenOf(childOf(member, 'variable_declaration'), 'variable_declarator') : [member];
    return nodes.flatMap((node): Array<[string, WrittenMember]> => {
      const name = fieldOf(node, 'name')?.text;
      return name === undefined ? [] : [[name, { node, isStatic }]];
    });
  }));
  const parameters = new Map<string, SyntaxNode>();
  for (const parameter of namedChildrenOf(childOf(declaration, 'parameter_list'))) {
    const name = fieldOf(parameter, 'name')?.text;
    if (name !== undefined && !parameters.has(name)) parameters.set(name, parameter);
  }
  return { members, parameters };
});

/** What `using`s bring into the code they apply to. */
interface Opened {
  aliases: ReadonlyMap<string, Meaning | null>;
  namespaces: readonly string[];
  /** The types whose static members a `using static` brings. */
  statics: readonly Node[];
}

/** What `usings` bring, each with what it names. */
function openedBy<Value extends { is: 'value' | 'member' }>(usings: ReadonlyArray<{ alias: string | null; isStatic: boolean; meaning: Meaning<Value> | null }>): Opened {
  const [aliases, namespaces, statics] = [new Map<string, Meaning | null>(), [] as string[], [] as Node[]];
  for (const { alias, isStatic, meaning } of usings) {
    const named = meaning?.is === 'namespace' || meaning?.is === 'type' ? meaning : null;
    if (alias !== null) aliases.set(alias, named);
    else if (isStatic && named?.is === 'type') statics.push(named.type);
    else if (!isStatic && named?.is === 'namespace') namespaces.push(named.path);
  }
  return { aliases, namespaces, statics };
}

/** What the `using`s of each level bring. */
const openedIn = perTree(() => new Map<NamespaceLevel, Opened>());

/** The types a declaration's base list names; none while they are being read, for a base list that names its own type through itself. */
const baseTypesIn = perTree(() => new Map<number, readonly Node[]>());

/** A method as its C# declaration states it. */
export interface CsharpMethod {
  /** A type parameter of the type that declares it is not known here. */
  parameters: Array<Parameter<DotnetType>>;
  /** The types of those as the type that declares it reads them: a type parameter of its own by its name, one of `typeParameters`. */
  inType: { typeParameters: readonly string[]; types: readonly DotnetType[] };
  typeParameters: number;
  overrides: boolean;
  /** Written `void IQueue.Push(int x)`: reached through the interface alone. */
  implementsInterface: boolean;
  /** Its first parameter is written `this`: it is called on a value of that parameter's type. */
  extends: boolean;
}

/** A type that a declaration names as a base. */
export interface DeclaredBase {
  /** Those of the project it can be; none where the lookup finds none. */
  declarations: readonly Node[];
  /** As it is written: a type parameter of the type that names it is that type's own, by its name. */
  type: DotnetType;
  /** Its name, without a namespace. */
  name: string;
  /** A class names it as its base class; every other base is an interface. */
  isClass: boolean;
  /** Whether the project may declare it though the lookup does not find it. */
  mayBeDeclared: boolean;
}

/** The bases one declaration of a type names. */
export interface DeclaredBases {
  /** The type parameters the declaration lists. */
  typeParameters: readonly string[];
  bases: readonly DeclaredBase[];
  /** False where the declaration, or what stands for it, may name more. */
  whole: boolean;
}

/** What each type parameter named where a type is written is read as: a method's own is the call's to choose, within what limits it. */
type TypeParametersRead = ReadonlyMap<string, DotnetType>;

const NO_TYPE_PARAMETERS: TypeParametersRead = new Map();
/** The type parameters a method lists, each read as one a call chooses. */
const readAsChosen = (names: readonly string[]): TypeParametersRead => new Map(names.map((name): [string, DotnetType] => [name, { is: 'chosen', name }]));
/** The type parameters a type lists, each read as that type's own. */
const readAsOwn = (names: readonly string[]): TypeParametersRead => new Map(names.map((name): [string, DotnetType] => [name, { is: 'own', name, limit: null }]));

/** Whether a declaration is written with modifier `word`. */
export function hasModifier(declaration: SyntaxNode, word: string): boolean {
  return modifiersOf(declaration).includes(word);
}

const modifiersOf = (declaration: SyntaxNode | null): string[] => childrenOf(declaration, 'modifier').map((c) => c.text);

/** The namespaces C# code declares, and those around them, by dotted path. */
const csharpNamespaces = oncePerProject((context) => new Set([...csharpNamespaceNodes(context).keys()].flatMap(pathPrefixes)));

/** The C# declarations of each namespace, by dotted path: `namespace A.B` is none of `A`. */
export const csharpNamespaceNodes = oncePerProject((context) =>
  groupedBy(context.getNodesByKind('namespace').filter((n) => n.language === 'csharp'), (n) => dottedPath(n.qualifiedName)));

/** What names a type of a namespace in the code of one project. */
interface TypeInNamespace extends SimpleName {
  namespace: string;
  /** A file of the project: what one sees, all of them see. */
  from: string;
}

/** The project's types declared directly in a namespace that code sees. */
const typesInNamespace = oncePer(
  ({ namespace, name, typeArguments, from }: TypeInNamespace, context) => [namespace, name, typeArguments, dotnetProjectOf(folderOf(from), context).file ?? ''].join('\0'),
  (type, context) => new TypeLookup(context).typesIn(type),
);

/** What the `global using`s of a file's project, and its `<Using>` items, bring into the file: each is looked up with none of them in scope. */
export const projectUsingsOf = oncePer(
  (file: string, context) => dotnetProjectOf(folderOf(file), context).dir ?? `:${folderOf(file)}`,
  (file, context) => new TypeLookup(context).projectUsings(file),
  () => openedBy([]),
);

/** The names the `using` directives of a file, and of its project, introduce for something else: `Proto` of `using Proto = Grpc.Proto;`. */
export const aliasesIn = oncePerName((file, context) => new TypeLookup(context).aliasesIn(file));

/** Forget what was read from C# files and projects; called when the resolver drops its caches. */
export function clearDotnetLookupCaches(context: ResolutionContext): void {
  clearProjectMemos(context);
  clearCsharpUnits(context);
}

/**
 * Loads what looking a C# or Razor name up in F# needs before resolution
 * starts, which is synchronous: the C# grammar, in a project that has F#
 * beside C# or Razor.
 */
export async function prepareDotnetLookup(context: ResolutionContext): Promise<void> {
  const has = (language: Language): boolean => (context.getFilePathsByLanguage?.(language).length ?? 0) > 0;
  if (has('fsharp') && DOTNET_NAMING_LANGUAGES.some(has)) await loadCsharpGrammar();
}

/**
 * The lookup of names of types. A name that may be a value's is looked up on
 * the same way; what such a value or member is, a lookup of expressions says
 * (`Value`), and this one tells nothing of it.
 */
export class TypeLookup<Value extends { is: 'value' | 'member' } = never> {
  /** The expressions being read, by the id of their node, each for the one before it. */
  private readonly reading = new Set<number>();

  constructor(protected readonly context: ResolutionContext) {}

  // ---------------------------------------------------------------- declarations

  /** Whether code in file `from` sees a namespace `path`: one C# declares, or one an F# file it sees declares something in. */
  protected hasNamespace(path: string, from: string): boolean {
    if (path === '' || csharpNamespaces(this.context).has(path)) return true;
    if (!fsharpNamespaces(this.context).has(path)) return false;
    for (const file of fsharpNamespaceFiles(path, this.context)) if (isFsharpFileVisibleFrom(file, from, this.context)) return true;
    return false;
  }

  /** The namespace type `type` of C# or Razor is directly in; null for one inside another type. */
  protected namespaceOf(type: Node): string | null {
    if (type.language === 'razor') {
      const found = this.csharpDeclarationOf(type);
      return found ? this.levelsAt(found.declaration)[0]!.path : '';
    }
    const path = parentPath(dottedPath(type.qualifiedName));
    return path === '' || csharpNamespaces(this.context).has(path) ? path : null;
  }

  /** The declaration syntax of C# node `node` in its file's tree. */
  protected csharpDeclarationOf(node: Node): { declaration: SyntaxNode; unit: CsharpUnit } | null {
    const unit = csharpUnitOf(node.filePath, this.context);
    if (!unit) return null;
    if (node.language === 'razor') {
      const declaration = this.razorClassOf(unit);
      return declaration ? { declaration, unit } : null;
    }
    const start = unit.root.descendantForPosition({ row: node.startLine - 1, column: node.startColumn });
    for (let n: SyntaxNode | null = start; n; n = n.parent) {
      if (n.startPosition.row !== node.startLine - 1) break;
      const name = fieldOf(n, 'name');
      if (name?.text === node.name && n.type !== 'member_access_expression' && n.type !== 'qualified_name') return { declaration: n, unit };
    }
    return null;
  }

  /** The class a Razor file compiles to, in its unit. */
  protected razorClassOf(unit: CsharpUnit): SyntaxNode | null {
    const holder = childOf(unit.root, 'namespace_declaration');
    return childOf((holder && fieldOf(holder, 'body')) ?? unit.root, 'class_declaration') ?? null;
  }

  /** The type parameters C# declaration `node` lists; null where it cannot be read. */
  csharpTypeParameters(node: Node): readonly string[] | null {
    const found = this.csharpDeclarationOf(node);
    return found ? typeParameterNames(found.declaration) : null;
  }

  /** Whether type `type` of the project can be the one `written` names: of as many type parameters. */
  private takesArguments(type: Node, written: SimpleName): boolean {
    return arityFits(type.language === 'fsharp' ? fsharpDotnetDeclaration(type, this.context)!.typeParameters : this.csharpTypeParameters(type)?.length ?? null, written.typeArguments);
  }

  typesIn({ namespace, from, ...written }: TypeInNamespace): Meaning<Value>[] {
    const csharp = this.context.getNodesByName(written.name).filter((n) => (isCsharpType(n) || (n.language === 'razor' && n.kind === 'component')) && this.namespaceOf(n) === namespace);
    const fsharp = fsharpDeclarationsNamed(written.name, this.context).filter((n) => {
      const declaration = fsharpDotnetDeclaration(n, this.context)!;
      return declaration.isType && declaration.owner === null && declaration.namespace === namespace && isFsharpFileVisibleFrom(n.filePath, from, this.context);
    });
    return [...csharp, ...fsharp].filter((n) => this.takesArguments(n, written)).map((type) => ({ is: 'type', type }));
  }

  /** The declarations sharing a type's qualified name: the parts of a partial C# type. */
  partsOf(type: Node): Node[] {
    if (type.language !== 'csharp') return [type];
    const parts = this.context.getNodesByQualifiedName(type.qualifiedName).filter(isCsharpType);
    return parts.some((p) => p.id === type.id) ? parts : [type, ...parts];
  }

  protected supertypesOf(type: Node): Node[] {
    return this.partsOf(type).flatMap((part) => this.context.getSupertypeNodes?.(part.id) ?? []);
  }

  protected typeOf(meaning: Meaning<Value> | null): Node | null {
    return meaning?.is === 'type' ? meaning.type : null;
  }

  /** The project type `type`, written with `args`. */
  protected declaredType(type: Node, args: readonly DotnetType[] | null): DotnetType {
    return { is: 'declared', declarations: [type, ...this.partsOf(type).filter((p) => p.id !== type.id)], arguments: args };
  }

  /** The type C# type syntax `type` states; `chosen` says what the type parameters named where it is written are read as. */
  protected statedType(type: SyntaxNode | null, unit: CsharpUnit, chosen: TypeParametersRead = NO_TYPE_PARAMETERS): DotnetType {
    if (!type) return UNKNOWN;
    switch (type.type) {
      case 'predefined_type': {
        const name = CSHARP_BASIC_TYPES[type.text];
        return name ? basicType(name) : UNKNOWN;
      }
      case 'array_type': {
        const rank = fieldOf(type, 'rank');
        return rank && !hasToken(rank, ',') ? { is: 'array', of: this.statedType(fieldOf(type, 'type'), unit, chosen) } : UNKNOWN;
      }
      case 'pointer_type': {
        const to = fieldOf(type, 'type');
        return { is: 'pointer', of: to?.text === 'void' ? VOID : this.statedType(to, unit, chosen) };
      }
      case 'nullable_type': {
        // `Repo?` is a `Repo`; `int?` is a type of its own, a `Nullable` of the value type.
        const inner = this.statedType(fieldOf(type, 'type'), unit, chosen);
        const kindOf = (kinds: readonly string[]): boolean => (inner.is === 'known' && kinds.includes(dotnetLibrary().entity(inner.name)?.kind ?? '')) ||
          (inner.is === 'declared' && inner.declarations.every((d) => kinds.includes(d.kind)));
        if (inner.is === 'array' || kindOf(['class', 'interface', 'delegate', 'record', 'union', 'exception', 'component'])) return inner;
        return kindOf(['struct', 'enum']) ? nullableOf(inner) : UNKNOWN;
      }
      case 'identifier': {
        const stands = chosen.get(type.text);
        if (stands) return stands;
      }
    }
    const named = this.typeOf(this.meaningOf(type, unit));
    const args = typeArgumentsWritten(type).map((a) => this.statedType(a, unit, chosen));
    if (named) return this.declaredType(named, this.isInGeneric(type, named) ? null : args);
    if (!NAME_SYNTAX.has(type.type) || this.isTypeParameter(type) || this.mayBeDeclared(type, unit.file)) return UNKNOWN;
    const levels = this.levelsAt(type);
    const name = withTypeArguments(pathWritten(type), args.length);
    const opened = [...levels.map((l) => l.path), ...levels.flatMap((l) => l.usings.filter((u) => u.alias === null && !u.isStatic).map((u) => pathWritten(u.target)))];
    const library = dotnetLibrary();
    const known = [name, ...opened.map((path) => joinPath(path, name))].map((full) => knownTypeNamed(library, full)).find((n) => n !== null);
    if (known) return { is: 'known', name: known, arguments: args };
    // One name written in two places is one type where what is open there is the same.
    const project = dotnetProjectOf(folderOf(unit.file), this.context);
    return { is: 'outside', name, opened: [`C# ${project.dir ?? ''}`, ...opened].join('\n'), arguments: args };
  }

  /** Whether `type`, which names `named`, leaves type arguments of a type around it unsaid here: `Outer<int>.Inner`, or `Inner` in `Outer<T>`. */
  protected isInGeneric(type: SyntaxNode, named: Node): boolean {
    if (type.type !== 'identifier' && type.type !== 'generic_name' && (fieldOf(type, 'qualifier')?.text.includes('<') ?? false)) return true;
    const found = named.language === 'csharp' ? this.csharpDeclarationOf(named) : null;
    return found !== null && enclosing(found.declaration, (n) => isTypeDeclaration(n) && typeParameterNames(n).length > 0) !== null;
  }

  /** Whether `type` is a type parameter of a declaration around it. */
  protected isTypeParameter(type: SyntaxNode): boolean {
    return type.type === 'identifier' && enclosing(type, (n) => typeParameterNames(n).includes(type.text)) !== null;
  }

  /**
   * The type parameters `declaration` lists, each with what its `where` clause limits it to: the types it is at
   * least, and `struct` or `class`. A clause that asks anything else (`new()`, `notnull`, `unmanaged`) leaves
   * the limit not whole.
   */
  protected typeParameterLimits(declaration: SyntaxNode, unit: CsharpUnit, around: TypeParametersRead): TypeParametersRead {
    const names = typeParameterNames(declaration);
    // A limit can name the type parameters themselves: `where T : IComparable<T>`.
    const unlimited: TypeParametersRead = new Map([...around, ...readAsChosen(names)]);
    const limits = new Map(unlimited);
    for (const clause of childrenOf(declaration, 'type_parameter_constraints_clause')) {
      const [target, ...constraints] = namedChildrenOf(clause);
      if (!target || !names.includes(target.text)) continue;
      const atLeast: DotnetType[] = [];
      const kinds: TypeKind[] = [];
      let whole = true;
      for (const constraint of constraints) {
        const type = fieldOf(constraint, 'type');
        if (type) atLeast.push(this.statedType(type, unit, unlimited));
        else if (constraint.text === 'struct') kinds.push('struct');
        else if (constraint.text === 'class') kinds.push('reference');
        else whole = false;
      }
      limits.set(target.text, { is: 'chosen', name: target.text, limit: { atLeast, has: [], kinds, whole } });
    }
    return limits;
  }

  /** What the C# method `member` takes; null where its declaration cannot be read. */
  csharpMethod(member: Node): CsharpMethod | null {
    const found = this.csharpDeclarationOf(member);
    const list = found ? fieldOf(found.declaration, 'parameters') : null;
    if (!found || !list || list.hasError) return null;
    const { declaration, unit } = found;
    const ofType = typeParametersAround(declaration);
    const parameters = this.parametersRead(list, unit, this.typeParameterLimits(declaration, unit, readAsOwn(ofType)));
    return {
      parameters: parameters.map((p) => ({ ...p, type: withOwnAs(p.type, () => UNKNOWN), ...(p.elementType ? { elementType: withOwnAs(p.elementType, () => UNKNOWN) } : {}) })),
      inType: { typeParameters: ofType, types: parameters.map((p) => p.type) },
      typeParameters: typeParameterNames(declaration).length,
      overrides: hasModifier(declaration, 'override'),
      implementsInterface: childOf(declaration, 'explicit_interface_specifier') !== undefined,
      extends: namedChildrenOf(list).some((c, i) => i === 0 && c.type === 'parameter' && hasModifier(c, 'this')),
    };
  }

  /** The modifiers the C# declaration `node` is written with (`protected`, `internal`, `static`); null where it cannot be read. */
  csharpModifiers(node: Node): readonly string[] | null {
    const found = this.csharpDeclarationOf(node);
    if (!found) return null;
    // A field's are written on the declaration of all the fields of its line.
    return modifiersOf(found.declaration.type === 'variable_declarator' ? found.declaration.parent?.parent ?? null : found.declaration);
  }

  /** The bases the C# declaration `declaration` of a type names. */
  csharpBases(declaration: Node): DeclaredBases {
    const found = this.csharpDeclarationOf(declaration);
    if (!found) return { typeParameters: [], bases: [], whole: false };
    const typeParameters = typeParameterNames(found.declaration);
    const own = readAsOwn(typeParameters);
    return {
      typeParameters,
      bases: basesWritten(found.declaration).map((written, i): DeclaredBase => {
        const base = this.typeOf(this.meaningOf(written, found.unit));
        return {
          declarations: base ? [base] : [], type: this.statedType(written, found.unit, own), name: finalNameOf(written) ?? '',
          // A class names its base class first.
          isClass: i === 0 && declaration.kind === 'class', mayBeDeclared: !base && this.mayBeDeclared(written, declaration.filePath),
        };
      }),
      whole: true,
    };
  }

  /** The parameters the list `list` writes. */
  protected parametersRead(list: SyntaxNode, unit: CsharpUnit, chosen: TypeParametersRead): CsharpMethod['parameters'] {
    const parameters = childrenOf(list, 'parameter').map((p): CsharpMethod['parameters'][number] => {
      const type = fieldOf(p, 'type');
      const passing = (['ref', 'out', 'in'] as const).find((word) => hasModifier(p, word));
      return {
        name: fieldOf(p, 'name')?.text ?? '',
        type: this.statedType(type, unit, chosen),
        passing: passing ?? (hasModifier(p, 'readonly') ? 'in' : 'value') satisfies Passing,
        optional: hasToken(p, '='),
      };
    });
    // The grammar writes `params T[] rest` straight into the list, without a node of its own.
    if (hasToken(list, 'params')) {
      const type = this.statedType(fieldOf(list, 'type'), unit, chosen);
      parameters.push({
        name: fieldOf(list, 'name')?.text ?? '',
        type,
        passing: 'value',
        optional: false,
        elementType: type.is === 'array' ? type.of : UNKNOWN,
      });
    }
    return parameters;
  }

  /**
   * The type of what a read or a call of C# declaration `member` gives, as the type that declares it reads it: a
   * type parameter of that type, and one the call chooses, each by its name.
   */
  csharpValueType(member: Node): DotnetType {
    const found = this.csharpDeclarationOf(member);
    if (!found) return UNKNOWN;
    const { declaration, unit } = found;
    return this.statedType(typeWritten(declaration), unit, new Map([...readAsOwn(typeParametersAround(declaration)), ...readAsChosen(typeParameterNames(declaration))]));
  }

  /** Whether the project may declare the type `written` names, which its lookup did not find: it has a type of that name, or the file an alias. */
  protected mayBeDeclared(written: SyntaxNode, file: string): boolean {
    const name = finalNameOf(written);
    if (name === null || aliasesIn(file, this.context).has(name)) return true;
    return this.context.getNodesByName(name).some((n) => CSHARP_TYPE_KINDS.has(n.kind) || n.kind === 'type_alias') || isFsharpDotnetName(name, this.context);
  }

  /** The implicit conversions C# type `type` declares, each from what it takes to what it gives; null where a declaration of the type cannot be read. */
  csharpConversions(type: Node): ImplicitConversion[] | null {
    const made: ImplicitConversion[] = [];
    for (const part of this.partsOf(type)) {
      const found = this.csharpDeclarationOf(part);
      if (!found) return null;
      for (const operator of childrenOf(fieldOf(found.declaration, 'body'), 'conversion_operator_declaration')) {
        if (!hasToken(operator, 'implicit')) continue;
        const [taken, ...more] = childrenOf(fieldOf(operator, 'parameters'), 'parameter');
        if (!taken || more.length > 0) return null;
        made.push({
          from: this.statedType(fieldOf(taken, 'type'), found.unit),
          to: this.statedType(fieldOf(operator, 'type'), found.unit),
        });
      }
    }
    return made;
  }

  /**
   * The member or nested type `wanted` names of `type`, then of what it
   * inherits.
   */
  protected memberOfType(type: Node, wanted: MemberName, seen = new Set<string>()): Meaning<Value> | null {
    if (seen.has(type.id)) return null;
    seen.add(type.id);
    if (type.language === 'razor') {
      const declared = this.csharpDeclarationOf(type);
      const own = declared ? this.memberInSyntax(declared.declaration, declared.unit, wanted) : undefined;
      if (own !== undefined) return own;
    }
    const found = (type.language === 'razor' ? [] : this.membersNamed(type, wanted.name)).flatMap(({ node, isType, isStatic }): Meaning<Value>[] => {
      if (isType) return wanted.through !== 'value' && this.takesArguments(node, wanted) ? [{ is: 'type', type: node }] : [];
      const member = !wanted.typesOnly && isReached(isStatic, wanted.through) ? this.memberDeclared(node, type, wanted.through === 'value') : null;
      return member ? [member] : [];
    });
    if (found.length > 0) {
      const own = this.pick(found);
      return own && this.withInherited(own, type, (parent) => this.memberOfType(parent, wanted, seen));
    }
    // What a class implements is a member of the interface alone, unless the class declares it.
    return this.firstWith(this.supertypesOf(type).filter((parent) => type.kind === 'interface' || parent.kind !== 'interface'), wanted, seen);
  }

  /** What the first of `types` that has a member or nested type `wanted` names, or inherits one, has of it. */
  private firstWith(types: readonly Node[], wanted: MemberName, seen: Set<string>): Meaning<Value> | null {
    for (const type of types) {
      const found = this.memberOfType(type, wanted, seen);
      if (found) return found;
    }
    return null;
  }

  /** The members and nested types the index has of the name `name` in type `type` of F# or C#. */
  private membersNamed(type: Node, name: string): Array<{ node: Node; isType: boolean; isStatic: boolean }> {
    if (type.language === 'fsharp') {
      return fsharpMembersNamed(name, type, this.context).map((node) => {
        const { isType, isStatic } = fsharpDotnetDeclaration(node, this.context)!;
        return { node, isType, isStatic };
      });
    }
    return this.partsOf(type).flatMap((part) => this.context.getNodesByQualifiedName(`${part.qualifiedName}::${name}`))
      .filter((n) => n.language === 'csharp' && n.name === name)
      .map((node) => ({ node, isType: isCsharpType(node), isStatic: node.isStatic === true || node.kind === 'enum_member' || node.kind === 'constant' }));
  }

  // ---------------------------------------------------------------- scopes

  /** The namespaces around `at`, innermost first, the global one last, each with the `using`s of its declaration. */
  protected levelsAt(at: SyntaxNode): readonly NamespaceLevel[] {
    return levelsIn(namespaceAround(at));
  }

  /** What is opened to code of `unit` at `level`, a namespace around it: by its `using`s, and at the global one by those of the project. */
  protected openedAt(level: NamespaceLevel, unit: CsharpUnit): readonly Opened[] {
    return [this.openedByUsings(level, unit), ...(level.path === '' ? [projectUsingsOf(unit.file, this.context)] : [])];
  }

  /** What the `using`s of `level` alone open; for the namespace of a library, its path as it is written. */
  private openedByUsings(level: NamespaceLevel, unit: CsharpUnit): Opened {
    return once(openedIn(unit.root), level, () => openedBy(level.usings.map((using) => {
      const opensNamespace = using.alias === null && !using.isStatic;
      return { ...using, meaning: this.meaningOf(using.target, unit) ?? (opensNamespace ? { is: 'namespace' as const, path: pathWritten(using.target) } : null) };
    })));
  }

  projectUsings(file: string): Opened {
    const project = dotnetProjectOf(folderOf(file), this.context);
    // A project's own files, or every file of a repository that has no project file.
    const prefix = project.dir ? `${project.dir}/` : '';
    const directives = this.context.getAllFiles().filter((f) => f.endsWith('.cs') && f.startsWith(prefix) && (this.context.fileContains?.(f, 'global using') ?? true)).flatMap((f) => {
      const unit = csharpUnitOf(f, this.context);
      return unit ? levelsIn(unit.root)[0]!.usings.filter(({ node }) => hasToken(node, 'global')).map((using) => ({ ...using, meaning: this.meaningOf(using.target, unit) })) : [];
    });
    // An item names a namespace or a type by its full path.
    const items = project.usings.map((item) => ({ ...item, meaning: this.meaningOfPath(item.path.split('.'), file) }));
    return openedBy([...directives, ...items]);
  }

  aliasesIn(file: string): ReadonlySet<string> {
    const unit = csharpUnitOf(file, this.context);
    const written = unit ? descendantsOf(unit.root, 'using_directive').flatMap((directive) => readUsing(directive)?.alias ?? []) : [];
    return new Set([...projectUsingsOf(file, this.context).aliases.keys(), ...written]);
  }

  /** What a full path from the global namespace names to code in file `from`: `Shop.Domain.Pricing`. */
  protected meaningOfPath(parts: string[], from: string): Meaning<Value> | null {
    let meaning: Meaning<Value> | null = { is: 'namespace', path: '' };
    for (const part of parts) {
      if (!meaning) return null;
      meaning = this.memberOf(meaning, { name: part, typeArguments: 0 }, true, from);
    }
    return meaning;
  }

  /** The index's node for a type a tree declares. */
  protected graphTypeOf(declaration: SyntaxNode, unit: CsharpUnit): Node | null {
    if (isRazorFile(unit.file)) return this.context.getNodesInFile(unit.file).find((n) => n.kind === 'component') ?? null;
    const name = fieldOf(declaration, 'name')?.text;
    const line = declaration.startPosition.row + 1;
    return nodesNamed(this.context, unit.file, name).find((n) => isCsharpType(n) && n.name === name && n.startLine === line) ?? null;
  }

  /** The types a declaration's base list names. */
  private baseTypesOf(declaration: SyntaxNode, unit: CsharpUnit): readonly Node[] {
    const memo = baseTypesIn(declaration);
    const known = memo.get(declaration.id);
    if (known) return known;
    memo.set(declaration.id, []);
    const types = basesWritten(declaration).flatMap((type) => this.typeOf(this.meaningOf(type, unit)) ?? []);
    memo.set(declaration.id, types);
    return types;
  }

  /**
   * The member or nested type `wanted` names that a type declaration's own
   * syntax holds; undefined when it holds none of that name.
   */
  private memberInSyntax(declaration: SyntaxNode, unit: CsharpUnit, wanted: MemberName): Meaning<Value> | null | undefined {
    const { name, through, typesOnly } = wanted;
    const written = writtenMembersOf(declaration);
    for (const { node, isStatic } of written.members.get(name) ?? []) {
      if (isTypeDeclaration(node)) {
        if (through === 'value' || !arityFits(typeParameterNames(node).length, wanted.typeArguments)) continue;
        const type = this.graphTypeOf(node, unit);
        return type ? { is: 'type', type } : null;
      }
      if (!typesOnly && isReached(isStatic, through)) return this.memberWritten(node, declaration, unit, through === 'value');
    }
    const parameter = typesOnly || through === 'name' ? undefined : written.parameters.get(name);
    return parameter ? this.memberWritten(parameter, declaration, unit, through === 'value') : undefined;
  }

  /**
   * The member or nested type `wanted` names of the type declared by
   * `declaration`, as code inside it sees it: its own, a part's in another
   * file, or one it inherits. Undefined when there is none.
   */
  protected memberOfEnclosing(declaration: SyntaxNode, unit: CsharpUnit, wanted: MemberName): Meaning<Value> | null | undefined {
    const own = this.memberInSyntax(declaration, unit, wanted);
    if (own !== undefined) return own;
    const type = this.graphTypeOf(declaration, unit);
    const seen = new Set<string>();
    // Its other parts and what the index says they inherit.
    return this.firstWith(type?.language === 'csharp' ? [type] : [], wanted, seen) ?? this.memberInherited(declaration, unit, wanted, seen) ?? undefined;
  }

  /** The member or nested type `wanted` names that the type declared by `declaration` inherits. */
  protected memberInherited(declaration: SyntaxNode, unit: CsharpUnit, wanted: MemberName, seen = new Set<string>()): Meaning<Value> | null {
    const type = this.graphTypeOf(declaration, unit);
    return this.firstWith([...this.baseTypesOf(declaration, unit), ...(type ? this.supertypesOf(type) : [])], wanted, seen);
  }

  // ---------------------------------------------------------------- lookup

  /** What a simple name written at `at` means (see the file's head). */
  protected simpleName(written: SimpleName, at: SyntaxNode, unit: CsharpUnit): Meaning<Value> | null {
    const { name, typeArguments } = written;
    const typesOnly = isTypePosition(at);
    let below = at;
    for (let scope = at.parent; scope; below = scope, scope = scope.parent) {
      if (typeArguments === 0 && typeParameterNames(scope).includes(name)) return null;
      if (!typesOnly && typeArguments === 0) {
        const local = this.localNamed(name, scope, below, at, unit);
        if (local) return local;
      }
      // Inside a base list the type's own members are not in scope yet.
      if (isTypeDeclaration(scope) && below.type !== 'base_list') {
        const member = this.memberOfEnclosing(scope, unit, { ...written, through: 'inside', typesOnly });
        if (member !== undefined) return member;
      }
    }

    // The directive a name is written in sees none of the `using`s beside it, nor the project's.
    const directive = enclosing(at, (n) => n.type === 'using_directive');
    const typesOf = (namespace: string): Meaning<Value>[] => typesInNamespace({ ...written, namespace, from: unit.file }, this.context);
    for (const level of this.levelsAt(at)) {
      const types = this.pick(typesOf(level.path));
      if (types) return types;
      const path = joinPath(level.path, name);
      if (!typeArguments && this.hasNamespace(path, unit.file)) return { is: 'namespace', path };
      if (directive && level.usings.some((u) => u.node.id === directive.id)) continue;
      const opened = directive ? [this.openedByUsings(level, unit)] : this.openedAt(level, unit);
      const aliasing = typeArguments ? undefined : opened.find((o) => o.aliases.has(name));
      if (aliasing) return aliasing.aliases.get(name) ?? null;
      const found = opened.flatMap((o) => [
        ...o.namespaces.flatMap(typesOf),
        ...o.statics.flatMap((type) => this.memberOfType(type, { ...written, through: 'name', typesOnly }) ?? []),
      ]);
      if (found.length > 0) return this.pick(found);
    }
    return null;
  }

  /** What `written` means after a dot on something of meaning `left`, in file `from`. */
  protected memberOf(left: Meaning<Value>, written: SimpleName, typesOnly: boolean, from: string): Meaning<Value> | null {
    switch (left.is) {
      case 'namespace': {
        const type = this.pick(typesInNamespace({ ...written, namespace: left.path, from }, this.context));
        if (type) return type;
        const path = joinPath(left.path, written.name);
        return !written.typeArguments && this.hasNamespace(path, from) ? { is: 'namespace', path } : null;
      }
      case 'type':
        return this.memberOfType(left.type, { ...written, through: 'name', typesOnly });
      default:
        return typesOnly ? null : this.memberOfValue(left, written.name);
    }
  }

  /** What the syntax at `node` denotes. */
  meaningOf(node: SyntaxNode, unit: CsharpUnit): Meaning<Value> | null {
    // One read for itself tells nothing: `var a = b; var b = a;`.
    if (this.reading.has(node.id) || this.reading.size >= MAX_NESTED) return null;
    this.reading.add(node.id);
    try {
      return this.readMeaning(node, unit);
    } finally {
      this.reading.delete(node.id);
    }
  }

  private readMeaning(node: SyntaxNode, unit: CsharpUnit): Meaning<Value> | null {
    switch (node.type) {
      case 'identifier':
      case 'generic_name': {
        const written = simpleNameOf(node);
        if (!written) return null;
        return this.simpleName(unit.typeArgumentsUnwritten(node) ? { ...written, typeArguments: null } : written, node, unit);
      }
      case 'qualified_name':
      case 'alias_qualified_name': {
        const [left, name] = [fieldOf(node, node.type === 'qualified_name' ? 'qualifier' : 'alias'), fieldOf(node, 'name')];
        const written = name ? simpleNameOf(name) : null;
        if (!left || !written) return null;
        // `global::A` starts at the global namespace; any other alias is one the file declares, or an extern one.
        const before: Meaning<Value> | null = node.type === 'qualified_name' ? this.meaningOf(left, unit) : left.text === 'global' ? { is: 'namespace', path: '' } : this.aliasMeaning(left, unit);
        return before && this.memberOf(before, written, true, unit.file);
      }
      case 'nullable_type':
      case 'ref_type':
      case 'scoped_type': {
        const inner = fieldOf(node, 'type') ?? namedChildrenOf(node)[0] ?? null;
        return inner ? this.meaningOf(inner, unit) : null;
      }
      default:
        return this.expressionMeaning(node, unit);
    }
  }

  /** What the alias before `::` stands for. */
  private aliasMeaning(alias: SyntaxNode, unit: CsharpUnit): Meaning<Value> | null {
    // Read by itself: the directive that gives it may stand beside the one it is written in.
    const using = this.levelsAt(alias).flatMap((level) => level.usings).find((u) => u.alias === alias.text);
    return using ? this.meaningOf(using.target, unit) : projectUsingsOf(unit.file, this.context).aliases.get(alias.text) ?? null;
  }

  // ---------------------------------------------------------------- values

  /** What syntax that writes neither a type's name nor a namespace's denotes. */
  protected expressionMeaning(_node: SyntaxNode, _unit: CsharpUnit): Meaning<Value> | null {
    return null;
  }

  /** What the local `name` is to code at `at`, bound in `scope` outside its child `below`; undefined where none is. */
  protected localNamed(_name: string, _scope: SyntaxNode, _below: SyntaxNode, _at: SyntaxNode, _unit: CsharpUnit): Value | undefined {
    return undefined;
  }

  /** What the member `member` of the index is, declared by `owner`. */
  protected memberDeclared(_member: Node, _owner: Node, _onValue: boolean): Value | null {
    return null;
  }

  /** What the member or the parameter `node` is, written in the declaration `declaration` of a type. */
  protected memberWritten(_node: SyntaxNode, _declaration: SyntaxNode, _unit: CsharpUnit, _onValue: boolean): Value | null {
    return null;
  }

  /** What `name` means after a dot on `value`. */
  protected memberOfValue(_value: Value, _name: string): Meaning<Value> | null {
    return null;
  }

  /** `own`, what type `type` has of a name, with what stands beside it in the types it inherits, each read by `memberOf`. */
  protected withInherited(own: Meaning<Value>, _type: Node, _memberOf: (parent: Node) => Meaning<Value> | null): Meaning<Value> {
    return own;
  }

  /**
   * Of the declarations one lookup step finds, the one the name means. Two
   * that differ are an ambiguity no compiling code has: one of them is in an
   * assembly the code's project does not reference, which no project file
   * says (code no project compiles, an F# file no project lists), and a C#
   * declaration is the one a C# name is taken to mean.
   */
  protected pick(found: ReadonlyArray<Meaning<Value>>): Meaning<Value> | null {
    const types = found.flatMap((m) => this.typeOf(m) ?? []);
    const type = types.find((t) => t.language !== 'fsharp') ?? (new Set(types.map((t) => t.qualifiedName)).size === 1 ? types[0] : undefined);
    return type ? { is: 'type', type } : null;
  }
}

/** What the C# method `member` takes, by C#'s lookup where it is declared; null where its declaration cannot be read. */
export const csharpMethodOf = oncePerNode((member, context): CsharpMethod | null => new TypeLookup(context).csharpMethod(member));

/** The type of what a read or a call of C# declaration `member` gives, with the type parameters it names. */
export const csharpValueTypeOf = oncePerNode((member, context): DotnetType => new TypeLookup(context).csharpValueType(member));

/** The type parameters C# declaration `node` lists; null where it cannot be read. */
export const csharpTypeParametersOf = oncePerNode((node, context) => new TypeLookup(context).csharpTypeParameters(node));

/** The bases the C# declaration `declaration` of a type names. */
export const csharpBasesOf = oncePerNode((declaration, context): DeclaredBases => new TypeLookup(context).csharpBases(declaration));

/** The declarations of C# type `type`: the parts of a partial one. */
export const csharpPartsOf = oncePerNode((type, context): readonly Node[] => new TypeLookup(context).partsOf(type));

/** The modifiers the C# declaration `node` is written with; null where it cannot be read. */
export const csharpModifiersOf = oncePerNode((node, context): readonly string[] | null => new TypeLookup(context).csharpModifiers(node));

/** The implicit conversions C# type `type` declares; null where a declaration of the type cannot be read. */
export const csharpConversionsOf = oncePerNode((type, context): ImplicitConversion[] | null => new TypeLookup(context).csharpConversions(type));

