/**
 * What C# or Razor code names of F#: the declaration a name, a call or an
 * extension method written there means, by C#'s own lookup.
 *
 * Names of types are looked up in ../dotnet-lookup. An expression is read
 * here: a simple name can be a local or a parameter around it, or a member of
 * a type around it, before it is a type; `Shape<int>.Empty` is a member of a
 * type, and `repo.Load(1).Confirm` a member of what `Load` returns.
 *
 * Code that compiles is taken as given: where C#'s rules would reject what a
 * lookup found (a static class as a field's type, an interface constructed),
 * the name means something the project does not declare.
 */
import type { Node } from '../../types';
import { pushAll } from '../../utils';
import { givenByBinary, givenByCast, givenByLiteral, givenByUnary, isWholeNumber, NOT_TOLD, varying, type Given } from './csharp-expression';
import {
  childOf, childrenOf, csharpUnitOf, enclosing, fieldOf, finalNameOf, finalSimpleNameOf, hasToken, isFieldOfParent, namedChildrenOf, once, perTree, releaseCsharpUnits, samePosition, simpleNameOf,
  type CsharpUnit, type SyntaxNode,
} from '../csharp-syntax';
import {
  aliasesIn, CSHARP_LANGUAGES, csharpNamespaceNodes, hasModifier, isCsharpType, isProduct, isTypeDeclaration, isTypePosition,
  projectUsingsOf, readUsing, TYPE_DECLARATIONS, TypeLookup, typeParameterNames, typeWritten, type Meaning as NameMeaning, type NamespaceLevel,
} from '../dotnet-lookup';
import { isFsharpFileVisibleFrom } from '../dotnet-projects';
import { basicType, heldByNullable, UNKNOWN, type DotnetType } from '../dotnet-type';
import type { FsharpRules } from '../fsharp-rules';
import { fsharpDotnetDeclaration, fsharpNamespaceNodes, fsharpResultTypes, hasFsharpFiles, isFsharpDotnetName, resolvedTo, typeRulesOf, type Meant } from '../fsharp-scope';
import { grouped } from '../grouped';
import { preferCallSiteFile } from '../name-matcher';
import type { Argument, Call } from '../overload-choice';
import { csharpCallRules } from './overload-choice-csharp';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';
import { compiledExtensionsNamed, fsharpGivenType, fsharpMembersMeant, isInvoked, type ExtendedValue } from './compiled-methods';

/** Syntax whose names are not in scope after it: a search for what is declared before a name does not enter it. */
const CLOSED_SCOPES: ReadonlySet<string> = new Set([
  'block', 'lambda_expression', 'anonymous_method_expression', 'local_function_statement', 'for_statement', 'foreach_statement',
  'using_statement', 'fixed_statement', 'catch_clause', 'switch_section', 'switch_expression_arm', 'query_expression',
  ...TYPE_DECLARATIONS,
]);

/** Syntax that binds a local name and states its type in its `type` field. */
const TYPED_BINDERS: ReadonlySet<string> = new Set([
  'parameter', 'parameter_list', 'declaration_pattern', 'recursive_pattern', 'declaration_expression', 'catch_declaration',
]);

/** What C# syntax that names neither a type nor a namespace denotes, as far as it tells of the project. */
type Value =
  /** A value, with what the tree says of its type. */
  | ({ is: 'value' } & Given)
  /**
   * A member. `members` are the F# declarations of its name its type has, any
   * of which it may be: the overloads of a method. None for C#'s. `yields` is
   * what a read of it (a field, a property) or a call of it (a method) gives,
   * not told where the overloads give several; `onValue` says it was reached
   * through a value rather than a name. `extended` is set where the name is
   * called on a value and can be an extension method's too.
   */
  | { is: 'member'; members: readonly Node[]; yields: Given; invocable: boolean; onValue: boolean; extended?: ExtendedValue };

type Meaning = NameMeaning<Value>;
type MemberMeaning = Extract<Value, { is: 'member' }>;

/**
 * Whether `meaning` is methods that stand beside those of the name their
 * type inherits. A static F# method does not: it is compiled as one that
 * hides every inherited method of its name, whatever that takes.
 */
function standsBesideInherited(meaning: Meaning): meaning is MemberMeaning {
  return meaning.is === 'member' && meaning.members.length > 0 && meaning.members.every((n) => n.kind === 'method' && n.isStatic !== true);
}

/** What C# declares as a member that yields `yields`, reached through a value or not. */
const csharps = (yields: Given, { invocable = false, onValue }: { invocable?: boolean; onValue: boolean }): MemberMeaning => ({ is: 'member', members: [], yields, invocable, onValue });

/** Syntax that declares what is called for what it gives. */
const INVOCABLE: ReadonlySet<string> = new Set(['method_declaration', 'local_function_statement', 'delegate_declaration', 'constructor_declaration']);

/** Syntax that, where it means nothing of the project, may still name a type or a namespace of a library: any other gives a value. */
const MAY_NAME_TYPE: ReadonlySet<string> = new Set([
  'identifier', 'generic_name', 'qualified_name', 'alias_qualified_name', 'member_access_expression', 'predefined_type',
]);

/** How a name is used where it is written, as far as C# lets it mean only some types there. */
type Use = 'creation' | 'base' | 'type' | 'any';

interface Occurrence {
  node: SyntaxNode;
  use: Use;
}

/**
 * The words of a reference name: the name it refers to and, as the extractor writes a call with the text before its
 * dot, every other one in there. Which it refers to is read from the file's tree.
 */
const wordsOf = (referenceName: string): readonly string[] => referenceName.match(/\p{ID_Continue}+/gu) ?? [];

/** The reference name the extractor gives a call whose callee is written at `callee`: of a call on a call's result, without the arguments of that one. */
function calledAs(callee: SyntaxNode): string {
  const receiver = callee.type === 'member_access_expression' ? fieldOf(callee, 'expression') : null;
  const before = receiver?.type === 'invocation_expression' ? fieldOf(receiver, 'function') : null;
  const written = before ? `${before.text.replace(/\s+/g, '')}().${fieldOf(callee, 'name')?.text ?? ''}` : callee.text;
  return written.replace(/[?!]\./g, '.');
}

/** The call whose callee is written at `node`; null where it is not called there. */
const callOn = (node: SyntaxNode): SyntaxNode | null => (node.parent?.type === 'invocation_expression' && isFieldOfParent(node, 'function') ? node.parent : null);

/** How the name written at `node` is used (see `Use`). */
function useOf(node: SyntaxNode): Use {
  const parent = node.parent;
  // The type arguments of an alias are written in the directive too.
  const path = enclosing(node, (n) => !['qualified_name', 'generic_name', 'type_argument_list', 'alias_qualified_name'].includes(n.type));
  if (!parent || path?.type === 'using_directive' || parent.type === 'typeof_expression') return 'any';
  if (parent.type === 'base_list' || parent.type === 'primary_constructor_base_type') return 'base';
  if (parent.type === 'object_creation_expression' && isFieldOfParent(node, 'type')) return 'creation';
  return isTypePosition(node) ? 'type' : 'any';
}

/** The local names `node` binds. */
function namesBoundBy(node: SyntaxNode): string[] {
  const textOf = (named: SyntaxNode | null): string[] => (named ? [named.text] : []);
  switch (node.type) {
    case 'variable_declarator': {
      // A field's declarator is a member, found as one.
      const declaration = node.parent?.parent?.type;
      return declaration === 'field_declaration' || declaration === 'event_field_declaration' ? [] : textOf(fieldOf(node, 'name'));
    }
    case 'parameter':
    case 'declaration_pattern':
    case 'recursive_pattern':
    case 'catch_declaration':
    case 'local_function_statement':
    case 'from_clause':
      return textOf(fieldOf(node, 'name'));
    case 'declaration_expression':
      return isProduct(node) ? [] : textOf(fieldOf(node, 'name'));
    case 'parameter_list':
      // The grammar writes `params T[] rest` straight into the list, without a node of its own.
      return hasToken(node, 'params') ? textOf(fieldOf(node, 'name')) : [];
    case 'foreach_statement':
      return textOf(fieldOf(node, 'left'));
    case 'implicit_parameter':
      return [node.text];
    case 'var_pattern':
    case 'tuple_pattern':
    case 'parenthesized_variable_designation':
      return node.childrenForFieldName('name').flatMap(textOf);
    case 'let_clause':
    case 'join_clause':
    case 'join_into_clause': {
      // The range variable is the first name the clause writes.
      const first = namedChildrenOf(node)[0];
      return first?.type === 'identifier' ? [first.text] : [];
    }
    default:
      return [];
  }
}

/** A node that binds a local name, with where it stands in the text. */
interface Binder {
  node: SyntaxNode;
  start: number;
  end: number;
}

/** By local name, the nodes that bind it, in the order they are written. */
type Binders = ReadonlyMap<string, readonly Binder[]>;

/** The first of `binders` that starts at `index` or after it. */
function firstFrom(binders: readonly Binder[], index: number): number {
  let [low, high] = [0, binders.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (binders[middle]!.start < index) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * What binds a name inside `scope` and around it, up to what closes the scope
 * of the names in it, a type's member or the whole file: read once for all
 * the nodes in there. What something else inside it closes is left out.
 */
function bindersAround(scope: SyntaxNode): Binders {
  const memo = bindersIn(scope);
  const passed: number[] = [];
  let binders: Binders | undefined;
  for (let node = scope; !binders; ) {
    binders = memo.get(node.id);
    if (binders) break;
    passed.push(node.id);
    const parent: SyntaxNode | null = node.parent;
    if (CLOSED_SCOPES.has(node.type) || !parent || parent.type === 'declaration_list') binders = readBinders(node);
    else node = parent;
  }
  for (const id of passed) memo.set(id, binders);
  return binders;
}

const bindersIn = perTree(() => new Map<number, Binders>());

function readBinders(root: SyntaxNode): Binders {
  const binders: Array<[string, Binder]> = [];
  const pending = [...namedChildrenOf(root)].reverse();
  for (let node = pending.pop(); node; node = pending.pop()) {
    // A local function is named in the scope around it; what it declares stays inside.
    const isClosed = CLOSED_SCOPES.has(node.type);
    for (const name of !isClosed || node.type === 'local_function_statement' ? namesBoundBy(node) : []) {
      binders.push([name, { node, start: node.startIndex, end: node.endIndex }]);
    }
    if (!isClosed && node.type !== 'declaration_list') pushAll(pending, [...namedChildrenOf(node)].reverse());
  }
  return grouped(binders);
}

/** How late the namespaces whose extension methods are in scope somewhere come into scope there, and the types of a `using static`, by id: the greater is the nearer. */
interface ExtensionScopes {
  namespaces: Map<string, number>;
  types: Map<string, number>;
}

const extensionScopesIn = perTree(() => new Map<readonly NamespaceLevel[], ExtensionScopes>());

/** What each variable's declarator says it holds: one variable is in the initializers of many. */
const variablesIn = perTree(() => new Map<number, Given>());

/** The declaration of `type`, where the project declares it. */
const projectTypeOf = (type: DotnetType): Node | null => (type.is === 'declared' ? type.declarations[0] : null);

class ReferenceLookup extends TypeLookup<Value> {
  /** The value an expression of this meaning gives. */
  private givenOf(meaning: Meaning | null): Given {
    if (meaning?.is === 'value') return meaning;
    if (meaning?.is === 'member' && !meaning.invocable) return meaning.yields;
    return NOT_TOLD;
  }

  /** What the expression `node` gives. */
  private expression(node: SyntaxNode | null, unit: CsharpUnit): Given {
    return node ? this.givenOf(this.meaningOf(node, unit)) : NOT_TOLD;
  }

  /** What a value of the type C# type syntax `type` states gives. */
  private stated(type: SyntaxNode | null, unit: CsharpUnit): Given {
    return varying(this.statedType(type, unit));
  }

  /** What a member declaration in a C# tree means: what it yields is of its declared type, read where it is declared. */
  private csharpMemberSyntax(declaration: SyntaxNode, unit: CsharpUnit, onValue: boolean): MemberMeaning {
    const yields = declaration.type === 'variable_declarator' ? this.givenByVariable(declaration, unit) : this.stated(typeWritten(declaration), unit);
    return csharps(yields, { invocable: INVOCABLE.has(declaration.type), onValue });
  }

  /** What the variable or field `declarator` holds: of the type written for it, or for `var` of its initializer's. */
  private givenByVariable(declarator: SyntaxNode, unit: CsharpUnit): Given {
    return once(variablesIn(declarator), declarator.id, () => this.readVariable(declarator, unit));
  }

  private readVariable(declarator: SyntaxNode, unit: CsharpUnit): Given {
    const type = typeWritten(declarator);
    // What follows `=`: a named expression, or the `this` token.
    let initializer: SyntaxNode | null = null;
    for (let i = 0; i < declarator.childCount - 1; i++) if (declarator.child(i)?.type === '=') initializer = declarator.child(i + 1);
    if (!type || type.type === 'implicit_type') return varying(this.expression(initializer, unit).type);
    const stated = this.stated(type, unit);
    const holder = declarator.parent?.parent;
    return holder && hasModifier(holder, 'const') ? { ...stated, constant: this.expression(initializer, unit).constant } : stated;
  }

  protected override memberWritten(node: SyntaxNode, declaration: SyntaxNode, unit: CsharpUnit, onValue: boolean): Value {
    if (node.type !== 'enum_member_declaration') return this.csharpMemberSyntax(node, unit, onValue);
    const type = this.graphTypeOf(declaration, unit);
    return csharps(type ? { type: this.declaredType(type, []), constant: undefined } : NOT_TOLD, { onValue });
  }

  protected override memberDeclared(member: Node, owner: Node, onValue: boolean): Value {
    return member.language === 'fsharp' ? this.fsharpMember(member, onValue) : this.csharpMember(member, owner, onValue);
  }

  protected override memberOfValue(value: Value, name: string): Meaning | null {
    const type = projectTypeOf(this.givenOf(value).type);
    return type ? this.memberOfType(type, { name, typeArguments: null, through: 'value', typesOnly: false }) : null;
  }

  private csharpMember(member: Node, owner: Node, onValue: boolean): MemberMeaning {
    if (member.kind === 'enum_member') return csharps({ type: this.declaredType(owner, []), constant: undefined }, { onValue });
    const found = this.csharpDeclarationOf(member);
    return found
      ? this.csharpMemberSyntax(found.declaration, found.unit, onValue)
      : csharps(NOT_TOLD, { invocable: member.kind === 'method', onValue });
  }

  private fsharpMember(member: Node, onValue: boolean): MemberMeaning {
    const invocable = member.kind === 'function' || member.kind === 'method' || (member.kind === 'enum_member' && Boolean(member.signature));
    const type = fsharpGivenType(member, this.context);
    const named = type.is === 'unknown' ? fsharpResultTypes(member, this.context) : [];
    return {
      is: 'member',
      members: [member],
      // A `[<Literal>]` is a constant to C# too; its value is not read.
      yields: { type: named.length === 1 ? this.declaredType(named[0]!, null) : type, constant: member.kind === 'constant' ? undefined : null },
      invocable,
      onValue,
    };
  }

  /**
   * `own`, the methods F# type `type` declares, with those of the name the F#
   * types it inherits have, nearest first: a call chooses among them all.
   */
  protected override withInherited(own: Meaning, type: Node, memberOf: (parent: Node) => Meaning | null): Meaning {
    if (type.language !== 'fsharp' || !standsBesideInherited(own)) return own;
    const inherited = this.supertypesOf(type)
      .filter((parent) => parent.language === 'fsharp')
      .map(memberOf)
      .filter((m): m is MemberMeaning => m !== null && standsBesideInherited(m));
    return this.merged([own, ...inherited]);
  }

  /** One meaning of F# members of one name, which gives what each of them gives. */
  private merged(meanings: readonly [MemberMeaning, ...MemberMeaning[]]): MemberMeaning {
    const [first] = meanings;
    const { isSame } = typeRulesOf(this.context);
    const [type, named] = [first.yields.type, projectTypeOf(first.yields.type)];
    // Types of one declaration whose type arguments are not told the same are a type of it all the same.
    const common = meanings.every((m) => isSame(m.yields.type, type) === true) ? type
      : named && meanings.every((m) => projectTypeOf(m.yields.type)?.id === named.id) ? this.declaredType(named, null) : UNKNOWN;
    return {
      ...first,
      members: [...new Map(meanings.flatMap((m) => m.members).map((n) => [n.id, n])).values()],
      yields: { type: common, constant: meanings.every((m) => m.yields.constant === first.yields.constant) ? first.yields.constant : undefined },
      invocable: meanings.some((m) => m.invocable),
    };
  }

  /** F# members of one path are one meaning, which gives what each of them gives. */
  protected override pick(found: readonly Meaning[]): Meaning | null {
    if (found.length === 0) return null;
    const fsharp = (m: Meaning): Node | null =>
      m.is === 'type' ? (m.type.language === 'fsharp' ? m.type : null) : m.is === 'member' ? (m.members[0] ?? null) : null;
    const csharp = found.find((m) => fsharp(m) === null);
    if (csharp) return csharp;
    const names = new Set(found.map((m) => fsharp(m)!.qualifiedName));
    if (names.size !== 1) return null;
    const [first, ...others] = found.filter((m) => m.is === 'member');
    if (!first || others.length + 1 < found.length) return found[0]!;
    return this.merged([first, ...others]);
  }

  /** What a node that binds the local name `name` says the name is. */
  private bindingMeaning(binder: SyntaxNode, unit: CsharpUnit): Value {
    if (binder.type === 'local_function_statement') return this.csharpMemberSyntax(binder, unit, false);
    if (binder.type === 'variable_declarator') return { is: 'value', ...this.givenByVariable(binder, unit) };
    const type = TYPED_BINDERS.has(binder.type) || binder.type === 'foreach_statement' ? fieldOf(binder, 'type') : null;
    return { is: 'value', ...this.stated(type, unit) };
  }

  protected override localNamed(name: string, scope: SyntaxNode, below: SyntaxNode, at: SyntaxNode, unit: CsharpUnit): Value | undefined {
    const binder = this.localBinder(scope, below, name, at);
    return binder ? this.bindingMeaning(binder, unit) : undefined;
  }

  /**
   * The node that binds local name `name` for code at `at`, looking from
   * `scope` (an ancestor of `at`) at what it declares itself and at what its
   * children written before `below` (its child towards `at`) declare.
   */
  private localBinder(scope: SyntaxNode, below: SyntaxNode, name: string, at: SyntaxNode): SyntaxNode | null {
    // A type's members are found as members, in any order.
    if (scope.type === 'declaration_list') return null;
    if (namesBoundBy(scope).includes(name)) return scope;
    const binders = bindersAround(scope).get(name) ?? [];
    for (let i = firstFrom(binders, scope.startIndex); i < binders.length; i++) {
      const { node, start, end } = binders[i]!;
      if (start > at.startIndex) return null;
      const isInside = (around: SyntaxNode): boolean => start >= around.startIndex && end <= around.endIndex;
      if (isInside(scope) && !isInside(below)) return node;
    }
    return null;
  }

  /** What `left.name` means, where `left` is the syntax before the dot; `ofHeld` for `left?.name`, a member of what a `T?` holds. */
  private memberAccess(left: SyntaxNode | null, nameNode: SyntaxNode | null, at: SyntaxNode, unit: CsharpUnit, ofHeld = false): Meaning | null {
    const written = nameNode ? simpleNameOf(nameNode) : null;
    if (!left || !written) return null;
    if (left.type === 'this' || left.type === 'base') {
      const type = enclosing(at, isTypeDeclaration);
      const wanted = { name: written.name, typeArguments: null, through: 'inside', typesOnly: false } as const;
      if (left.type === 'base') return type && this.memberInherited(type, unit, wanted);
      return this.orExtension((type && this.memberOfEnclosing(type, unit, wanted)) ?? null, this.expression(left, unit).type, written.name, at, unit);
    }
    const before = this.meaningOf(left, unit);
    const held = ofHeld ? heldByNullable(this.givenOf(before).type) : null;
    const meaning: Meaning | null = held ? { is: 'value', ...varying(held) } : before;
    const isValue = meaning ? meaning.is === 'value' || (meaning.is === 'member' && !meaning.invocable) : !MAY_NAME_TYPE.has(left.type);
    if (!meaning) return isValue ? this.orExtension(null, UNKNOWN, written.name, at, unit) : null;
    const { type } = this.givenOf(meaning);
    const declared = projectTypeOf(type);
    const member = this.memberOf(meaning, written, false, unit.file) ??
      // `Color Color`: a member named like its type gives the type's static members too.
      (declared && left.type === 'identifier' && (fsharpDotnetDeclaration(declared, this.context)?.name ?? declared.name) === left.text
        ? this.memberOfType(declared, { ...written, through: 'name', typesOnly: false }) : null);
    return isValue ? this.orExtension(member, type, written.name, at, unit) : member;
  }

  /**
   * `member`, what the type `type` of a value has of the name `name`, as the call at `at` can mean it: an extension
   * method too, where F# declares one of the name that is in scope there. A call passes over a property that gives
   * no delegate (C# language specification, "Member lookup").
   */
  private orExtension(member: Meaning | null, type: DotnetType, name: string, at: SyntaxNode, unit: CsharpUnit): Meaning | null {
    if (!callOn(at) || (member && (member.is !== 'member' || member.members.some((n) => n.isStatic === true)))) return member;
    const own = member && !member.invocable && isInvoked(member.yields.type) === 'no' ? null : member;
    if (own && !own.invocable) return member;
    const methods = compiledExtensionsNamed(name, type, this.context);
    if (methods.length === 0) return member;
    // Of a value whose type is not told, C#'s own resolution finds the method where C# declares one of the name.
    if (type.is === 'unknown' && this.context.getNodesByName(name).some((n) => n.language === 'csharp' && n.kind === 'method' && !methods.includes(n))) return member;
    const scopes = this.extensionScopes(at, unit);
    const extensions = methods.flatMap((method) => {
      const openedAt = this.extensionOpenedAt(method, scopes, unit);
      return openedAt === null ? [] : [{ method, openedAt }];
    });
    if (!extensions.some((e) => e.method.language === 'fsharp')) return member;
    const extended: ExtendedValue = { type, name, extensions, openedAt: (namespace) => scopes.namespaces.get(namespace) ?? null };
    return own ? { ...own, extended } : { ...csharps(NOT_TOLD, { invocable: true, onValue: true }), extended };
  }

  /**
   * How late each namespace, and each type of a `using static`, comes into scope at `at`, the greater the nearer:
   * a namespace around the code before the ones the `using`s of its declaration name, and those before the
   * namespace around it.
   */
  private extensionScopes(at: SyntaxNode, unit: CsharpUnit): ExtensionScopes {
    const levels = this.levelsAt(at);
    return once(extensionScopesIn(at), levels, () => {
      const scopes: ExtensionScopes = { namespaces: new Map(), types: new Map() };
      const enter = (into: Map<string, number>, keys: readonly string[], openedAt: number): void => {
        for (const key of keys) if (!into.has(key)) into.set(key, openedAt);
      };
      levels.forEach((level, i) => {
        enter(scopes.namespaces, [level.path], -2 * i);
        for (const { namespaces, statics } of this.openedAt(level, unit)) {
          enter(scopes.namespaces, namespaces, -2 * i - 1);
          enter(scopes.types, statics.map((type) => type.id), -2 * i - 1);
        }
      });
      return scopes;
    });
  }

  /** How late the extension method `method` comes into scope by `scopes`; null where it does not, or the code of `unit` does not see it. */
  private extensionOpenedAt(method: Node, scopes: ExtensionScopes, unit: CsharpUnit): number | null {
    const holder = this.extensionHolder(method);
    if (!holder || (method.language === 'fsharp' && !isFsharpFileVisibleFrom(method.filePath, unit.file, this.context))) return null;
    const opened = [scopes.namespaces.get(holder.namespace), scopes.types.get(holder.type.id)].filter((at) => at !== undefined);
    return opened.length > 0 ? Math.max(...opened) : null;
  }

  /** The type extension method `method` is declared in, with that type's namespace; null for one inside another type, whose methods extend nothing. */
  private extensionHolder(method: Node): { type: Node; namespace: string } | null {
    if (method.language === 'fsharp') {
      const type = fsharpDotnetDeclaration(method, this.context)?.owner;
      const declaration = type ? fsharpDotnetDeclaration(type, this.context) : null;
      return type && declaration && declaration.owner === null ? { type, namespace: declaration.namespace } : null;
    }
    const type = this.context.getNodesByQualifiedName(method.qualifiedName.split('::').slice(0, -1).join('::')).find(isCsharpType);
    const namespace = type ? this.namespaceOf(type) : null;
    return type && namespace !== null ? { type, namespace } : null;
  }

  protected override expressionMeaning(node: SyntaxNode, unit: CsharpUnit): Meaning | null {
    switch (node.type) {
      case 'member_access_expression':
        return this.memberAccess(fieldOf(node, 'expression'), fieldOf(node, 'name'), node, unit);
      case 'conditional_access_expression': {
        const binding = childOf(node, 'member_binding_expression');
        return this.memberAccess(fieldOf(node, 'condition'), binding ? fieldOf(binding, 'name') : null, node, unit, true);
      }
      case 'invocation_expression': {
        const callee = fieldOf(node, 'function');
        const meaning = callee ? this.meaningOf(callee, unit) : null;
        if (callee && !meaning && callee.type === 'identifier' && callee.text === 'nameof') return { is: 'value', ...varying(basicType('System.String')) };
        return callee && meaning?.is === 'member' && meaning.invocable ? { is: 'value', ...this.givenBy(meaning, callee, unit) } : null;
      }
      case 'parenthesized_expression':
      case 'checked_expression': {
        const [inner] = namedChildrenOf(node);
        return inner ? this.meaningOf(inner, unit) : null;
      }
      case 'postfix_unary_expression': {
        const [operand] = namedChildrenOf(node);
        // `x!` is `x`; `x++` is a value of its type, and no constant.
        if (!operand || hasToken(node, '!')) return operand ? this.meaningOf(operand, unit) : null;
        return { is: 'value', ...givenByUnary(node.child(node.childCount - 1)?.type ?? '', this.expression(operand, unit), null) };
      }
      default: {
        const given = this.givenAt(node, unit);
        return given && { is: 'value', ...given };
      }
    }
  }

  /** What the expression `node`, which names nothing itself, gives; null for syntax that is not read. */
  private givenAt(node: SyntaxNode, unit: CsharpUnit): Given | null {
    const at = (field: string): Given => this.expression(fieldOf(node, field), unit);
    const type = fieldOf(node, 'type');
    switch (node.type) {
      case 'object_creation_expression':
      case 'array_creation_expression':
        return this.stated(type, unit);
      case 'implicit_object_creation_expression': {
        // `Order o = new();` builds the type its declaration states.
        const holder = node.parent?.type === 'variable_declarator' ? node.parent.parent : node.parent;
        return this.stated(holder?.type === 'variable_declaration' || holder?.type === 'property_declaration' ? fieldOf(holder, 'type') : null, unit);
      }
      case 'declaration_expression':
        return isProduct(node) && type ? givenByBinary('*', this.expression(fieldOf(type, 'type'), unit), at('name')) : this.stated(type, unit);
      case 'as_expression':
        return this.stated(fieldOf(node, 'right'), unit);
      case 'cast_expression':
        return givenByCast(this.statedType(type, unit), at('value'));
      case 'default_expression':
        return { type: this.statedType(type, unit), constant: undefined };
      case 'sizeof_expression':
        return { type: basicType('System.Int32'), constant: undefined };
      case 'typeof_expression':
        return varying({ is: 'known', name: 'System.Type', arguments: [] });
      case 'is_expression':
      case 'is_pattern_expression':
        return varying(basicType('System.Boolean'));
      case 'prefix_unary_expression': {
        const [operand] = namedChildrenOf(node);
        return givenByUnary(node.child(0)?.type ?? '', this.expression(operand ?? null, unit), operand?.type === 'integer_literal' ? operand.text : null);
      }
      case 'binary_expression': {
        const [left, right] = [at('left'), at('right')];
        const operator = fieldOf(node, 'operator')?.type ?? '';
        if (operator !== '??') return givenByBinary(operator, left, right);
        // `a ?? b` is what `a` holds, or `a`, where `b` is of that type.
        const { isSame } = typeRulesOf(this.context);
        return varying([heldByNullable(left.type), left.type].find((t) => t !== null && isSame(t, right.type) === true) ?? UNKNOWN);
      }
      case 'conditional_expression': {
        const [one, other] = [at('consequence'), at('alternative')];
        const isOneType = typeRulesOf(this.context).isSame(one.type, other.type) === true;
        return { type: isOneType ? one.type : UNKNOWN, constant: one.constant === null || other.constant === null ? null : undefined };
      }
      case 'element_access_expression': {
        // One item of an array; `a[1..2]` is an array again.
        const array = at('expression').type;
        const [argument, ...others] = childrenOf(fieldOf(node, 'subscript') ?? node, 'argument');
        const index = namedChildrenOf(argument).pop();
        if (array.is !== 'array' || !index || others.length > 0) return null;
        const isPlace = (index.type === 'prefix_unary_expression' && hasToken(index, '^')) || isWholeNumber(this.expression(index, unit).type);
        return varying(isPlace ? array.of : UNKNOWN);
      }
      case 'this': {
        const declaration = enclosing(node, isTypeDeclaration);
        const own = declaration && this.graphTypeOf(declaration, unit);
        return varying(own ? this.declaredType(own, typeParameterNames(declaration).length === 0 ? [] : null) : UNKNOWN);
      }
      default:
        return givenByLiteral(node);
    }
  }

  /** What a call of `member`, whose callee is written at `callee`, gives: what the overload it means does, where that is one. */
  private givenBy(member: MemberMeaning, callee: SyntaxNode, unit: CsharpUnit): Given {
    if (!member.extended && (member.yields.type.is !== 'unknown' || member.members.length < 2)) return member.yields;
    const { methods, of } = this.overloadsMeant(member, callee, unit);
    const [first, ...others] = of !== 1 ? [] : (methods[0] ?? [])
      .map((n) => (n.language === 'fsharp' ? this.fsharpMember(n, member.onValue) : this.csharpMember(n, n, member.onValue)));
    return first ? this.merged([first, ...others]).yields : NOT_TOLD;
  }

  /** Which declarations the call whose callee is written at `callee` means by `member`: F# overloads, or extension methods. */
  private overloadsMeant(member: MemberMeaning, callee: SyntaxNode, unit: CsharpUnit): Meant {
    return fsharpMembersMeant(member.members, member.extended ?? null, this.callOf(callee, unit), csharpCallRules(typeRulesOf(this.context)), this.context);
  }

  // ---------------------------------------------------------------- references

  /**
   * The `using` directive, the call or the name a reference the extractor
   * placed at `start` is written as; null where it is none of them.
   */
  private occurrenceAt(start: SyntaxNode, ref: UnresolvedRef): Occurrence | null {
    const words = new Set(wordsOf(ref.referenceName));
    const isNamed = (node: SyntaxNode): boolean => words.has(finalNameOf(node) ?? '');
    const chain: SyntaxNode[] = [];
    for (let n: SyntaxNode | null = start; n && samePosition(n, start); n = n.parent) chain.push(n);

    if (ref.referenceKind === 'imports') {
      const directive = chain.find((n) => n.type === 'using_directive');
      const using = directive ? readUsing(directive) : null;
      return using && { node: using.target, use: 'any' };
    }
    if (ref.referenceKind === 'calls') {
      // `a.Then(x).Then(y)` starts two calls where it starts.
      const callees = chain.filter((n) => n.type === 'invocation_expression').map((call) => fieldOf(call, 'function'));
      const node = callees.find((callee) => callee && calledAs(callee) === ref.referenceName);
      return node ? { node, use: 'any' } : null;
    }
    if (ref.referenceKind === 'instantiates') {
      const creation = chain.find((n) => n.type === 'object_creation_expression' || n.type === 'implicit_object_creation_expression');
      if (creation?.type === 'implicit_object_creation_expression') return { node: creation, use: 'creation' };
      const type = creation ? fieldOf(creation, 'type') : null;
      if (type) return isNamed(type) ? { node: type, use: 'creation' } : null;
    }
    // A name: the whole path it ends, where the reference starts at the path (`System.Drawing.Color`).
    let found: SyntaxNode | null = null;
    for (const n of chain) {
      if (n.type !== 'identifier' && n.type !== 'generic_name' && n.type !== 'qualified_name' && n.type !== 'alias_qualified_name') {
        if (n.isNamed) break;
        continue;
      }
      if (isNamed(n)) found = n;
    }
    return found && { node: found, use: useOf(found) };
  }

  /** The whole path an identifier ends: `Acme.IService<T>` for its `IService`. */
  private pathEndingAt(identifier: SyntaxNode): SyntaxNode {
    let node = identifier;
    for (let parent = node.parent; parent; parent = node.parent) {
      const ends = parent.type === 'generic_name' || ((parent.type === 'qualified_name' || parent.type === 'alias_qualified_name') && isFieldOfParent(node, 'name'));
      if (!ends) break;
      node = parent;
    }
    return node;
  }

  /** Where the reference `ref` is written in `unit`. */
  occurrencesOf(ref: UnresolvedRef, unit: CsharpUnit): Occurrence[] {
    const placed = unit.nodesAt(ref.line, ref.column).flatMap((start) => this.occurrenceAt(start, ref) ?? []);
    if (placed.length > 0) return placed;
    // A Razor directive or tag: the extractor gives its line and the name's last part.
    return unit.identifiersOn(ref.line, ref.referenceName).map((identifier) => {
      const node = this.pathEndingAt(identifier);
      return { node, use: useOf(node) };
    });
  }

  /** Whether C# lets a name used as `use` mean type `type`: what it would reject, the name does not mean. */
  private fitsUse(type: Node, use: Use): boolean {
    if (type.language !== 'fsharp') return true;
    const declaration = fsharpDotnetDeclaration(type, this.context);
    if (!declaration) return false;
    switch (use) {
      case 'any':
        return true;
      case 'type':
        return !declaration.isStatic;
      case 'creation':
        return !declaration.isStatic && type.kind !== 'interface' && type.kind !== 'enum';
      case 'base':
        return type.kind === 'class' || type.kind === 'interface';
    }
  }

  /**
   * The call whose callee is written at `callee`, by what C# shows of its
   * arguments (`meaningOf`). No arguments where the name is not called there.
   */
  private callOf(callee: SyntaxNode, unit: CsharpUnit): Call<DotnetType> {
    const typeArguments = finalSimpleNameOf(callee)?.typeArguments ?? 0;
    const call = callOn(callee);
    const list = call && fieldOf(call, 'arguments');
    if (!list || list.hasError) return { arguments: null, typeArguments };
    return { arguments: childrenOf(list, 'argument').map((argument) => this.argumentOf(argument, unit)), typeArguments };
  }

  private argumentOf(argument: SyntaxNode, unit: CsharpUnit): Argument<DotnetType> {
    const name = fieldOf(argument, 'name');
    const value = namedChildrenOf(argument).find((c) => c.id !== name?.id && c.type !== 'comment');
    return {
      ...(name ? { name: name.text } : {}),
      byAddress: (['ref', 'out', 'in'] as const).some((word) => hasToken(argument, word)),
      ...this.expression(value ?? null, unit),
    };
  }

  /** What the reference written at `occurrence` means of F#, with how it was found; null when it means nothing of it. */
  targetOf(occurrence: Occurrence, ref: UnresolvedRef, unit: CsharpUnit): { meant: Meant; resolvedBy: ResolvedRef['resolvedBy'] } | null {
    const meaning = this.meaningOf(occurrence.node, unit);
    if (!meaning) return null;
    const only = (node: Node): Meant => ({ methods: [[node]], of: 1 });
    switch (meaning.is) {
      case 'namespace': {
        const declared = fsharpNamespaceNodes(meaning.path, this.context).find((n) => isFsharpFileVisibleFrom(n.filePath, unit.file, this.context));
        if (ref.referenceKind !== 'imports' || !declared) return null;
        // A namespace a C# declaration names too is, to a C# `using`, the one C# declares.
        const [ofCsharp] = preferCallSiteFile(csharpNamespaceNodes(this.context).get(meaning.path) ?? [], unit.file);
        return { meant: only(ofCsharp ?? declared), resolvedBy: 'import' };
      }
      case 'type':
        if (meaning.type.language !== 'fsharp' || ref.referenceKind === 'calls' || !this.fitsUse(meaning.type, occurrence.use)) return null;
        return { meant: only(meaning.type), resolvedBy: ref.referenceKind === 'imports' ? 'import' : 'qualified-name' };
      case 'member': {
        const isFsharps = meaning.members.length > 0;
        if ((!isFsharps && !meaning.extended) || ref.referenceKind === 'imports' || ref.referenceKind === 'instantiates') return null;
        const meant = this.overloadsMeant(meaning, occurrence.node, unit);
        // What a type of C# has is C#'s own resolution to link.
        if (!isFsharps && meant.methods.flat().every((n) => n.language !== 'fsharp')) return null;
        return { meant, resolvedBy: meaning.onValue ? 'instance-method' : 'qualified-name' };
      }
      case 'value': {
        // `Order o = new();` builds the type its declaration states.
        const type = projectTypeOf(meaning.type);
        if (ref.referenceKind !== 'instantiates' || type?.language !== 'fsharp' || !this.fitsUse(type, 'creation')) return null;
        return { meant: only(type), resolvedBy: 'qualified-name' };
      }
    }
  }
}

/**
 * Whether what C# or Razor write in a file may mean something of F#, by the name alone: whatever
 * moves an F# answer can move each of these. An alias stands where a `using` of the file gives one, or in Razor,
 * whose `@using`s the index does not hold: no other file is read for its aliases.
 */
function mayMeanFsharp(context: ResolutionContext): (referenceName: string, file: string) => boolean {
  const aliasing = new Set([
    ...context.getNodesByKind('import').filter((n) => n.language === 'csharp' && n.signature?.includes('=')).map((n) => n.filePath),
    ...(context.getFilePathsByLanguage?.('razor') ?? []),
  ]);
  return (referenceName, file) => {
    const aliases = aliasing.has(file) ? aliasesIn(file, context) : projectUsingsOf(file, context).aliases;
    return wordsOf(referenceName).some((word) => isFsharpDotnetName(word, context) || aliases.has(word));
  };
}

/**
 * The F# declaration a C# or Razor reference means, by C#'s lookup; null when
 * it means none — a C# declaration, which C#'s own resolution finds, or
 * nothing the project declares.
 */
function meantInFsharp(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!CSHARP_LANGUAGES.has(ref.language) || !hasFsharpFiles(context)) return null;
  // No tree read for an earlier reference is in use now.
  releaseCsharpUnits(context);
  const lookup = new ReferenceLookup(context);
  // What a reference means is named by one of its words: a name .NET gives an F# declaration
  // or namespace, or an alias that stands for one.
  const words = wordsOf(ref.referenceName);
  if (!words.some((word) => isFsharpDotnetName(word, context)) && !words.some((word) => aliasesIn(ref.filePath, context).has(word))) return null;
  const unit = csharpUnitOf(ref.filePath, context);
  if (!unit) return null;
  const targets = lookup.occurrencesOf(ref, unit).map((occurrence) => lookup.targetOf(occurrence, ref, unit));
  const first = targets[0];
  if (!first) return null;
  const idsOf = ({ methods }: Meant): string => methods.flat().map((n) => n.id).sort().join('\n');
  // Several places the reference may be written at: all of them mean the same declarations, or the reference is not decided.
  if (targets.some((t) => t === null || idsOf(t.meant) !== idsOf(first.meant))) return null;
  const resolved = resolvedTo(first.meant, ref);
  return resolved && { ...resolved, resolvedBy: first.resolvedBy };
}

export const referencesFromCsharp: FsharpRules = { fromOtherLanguages: { meant: meantInFsharp, mayMean: mayMeanFsharp } };
