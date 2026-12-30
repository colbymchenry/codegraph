/**
 * The methods of F# as every other .NET language has them: compiled, with
 * the types of .NET, by their .NET names, beside the methods a C# type
 * among those they are inherited with has.
 */
import type { Node } from '../../types';
import { dotnetLibrary } from '../dotnet-library';
import { asCompiled, basicType, libraryMethodOf, libraryMethodsNamed, UNKNOWN, withChosenAs, withOwnAs, type DotnetType } from '../dotnet-type';
import {
  ancestorsOf, ancestorsOfType, ANY_METHOD, declaredAs, declaredMethod, fsharpDeclarationsNamed, fsharpDotnetDeclaration, fsharpMembersNamed,
  homeOf, homePathOf, isExtensionMethod, meantBy, methodsOf, sameSignature, statedMethod, typeOfValue, typeParameterCountOf, typePathOf,
  type DeclaredMethod, type Meant,
} from '../fsharp-scope';
import { hasAttribute, kindOfType } from '../fsharp-type-kind';
import { groupedBy } from '../grouped';
import { chooseMethod, type Call, type CallRules, type Method, type Parameter } from '../overload-choice';
import { oncePer, oncePerName } from '../project-memo';
import type { ResolutionContext } from '../types';

/** `type` as every language but F# has it. */
function compiledType(type: DotnetType, context: ResolutionContext): DotnetType {
  return asCompiled(type, (declaration) => (declaration.language === 'fsharp' ? (fsharpDotnetDeclaration(declaration, context)?.typeParameters ?? null) : typeParameterCountOf(declaration, context)), dotnetLibrary());
}

/**
 * The type of what a read or a call of F# declaration `value` gives another language, as far as the declaration
 * alone says it: unknown in it is what a type parameter there stands for.
 */
export function fsharpGivenType(value: Node, context: ResolutionContext): DotnetType {
  const type = withOwnAs(withChosenAs(typeOfValue(value, context), () => UNKNOWN), () => UNKNOWN);
  return compiledType(type.is === 'named' || type.is === 'open' ? UNKNOWN : type, context);
}

/** `method` of F# as another language calls it: an optional parameter of F# (`?size: int`) is an option that is always passed. */
function compiledMethod<M>(method: Method<M, DotnetType>, context: ResolutionContext): Method<M, DotnetType> {
  return {
    ...method,
    parameters: method.parameters && method.parameters.map(({ declaredAs, elementType, ...p }): Parameter<DotnetType> => ({
      ...p,
      type: compiledType(declaredAs ?? p.type, context),
      optional: p.optional && declaredAs === undefined,
      ...(elementType === undefined ? {} : { elementType: compiledType(elementType, context) }),
    })),
  };
}

/**
 * The type that introduces the method `declarations` declare, among the `introduced` methods of its name: its own,
 * or for an override the nearest one of those it inherits that declares what it overrides.
 */
function introducerOf(declarations: readonly DeclaredMethod[], introduced: readonly DeclaredMethod[], owners: readonly string[], context: ResolutionContext): Method<Node, DotnetType>['introducedBy'] {
  const own = declarations[0]!;
  const place = (m: DeclaredMethod): number => owners.indexOf(homePathOf(m.node, context));
  const compared = declarations.some((d) => !d.overrides) ? [{ method: own, same: true }] : introduced
    .filter((m) => place(m) > place(own))
    .sort((a, b) => place(a) - place(b))
    .map((method) => ({ method, same: sameSignature(method, own, context) }));
  const found = compared.find(({ same }) => same === true)?.method;
  if (!found) return compared.some(({ same }) => same === null) ? 'unknown' : 'beyond';
  const home = homeOf(found.node, context);
  return home ? { identity: typePathOf(home, context), inherits: new Set([...ancestorsOfType(home, context).identities].filter((path) => path !== typePathOf(home, context))) } : 'unknown';
}

/**
 * The instance methods of .NET name `name` that `type` and the types it inherits declare in the project, without
 * those of `members`. What a class implements is a member of the interface alone.
 */
function methodsHeldBy(type: Node, name: string, members: readonly Node[], context: ResolutionContext): Node[] {
  const known = new Set(members.map((n) => n.id));
  const holders = ancestorsOfType(type, context).nodes.filter((ancestor) => type.kind === 'interface' || ancestor.kind !== 'interface');
  return holders.flatMap((ancestor) => (ancestor.language === 'fsharp'
    ? fsharpMembersNamed(name, ancestor, context)
    : context.getNodesByQualifiedName(`${ancestor.qualifiedName}::${name}`).filter((n) => n.language === ancestor.language && n.visibility !== 'private')))
    .filter((n) => n.kind === 'method' && n.isStatic !== true && !known.has(n.id));
}

/** The methods named `name` that FSharp.Core or .NET declares for a value of one of `types`, as another language calls them. */
function libraryMethods(name: string, types: readonly DotnetType[], context: ResolutionContext): Method<Node, DotnetType>[] {
  return [...types, basicType('System.Object')].flatMap((type) => libraryMethodsNamed(name, type, dotnetLibrary()))
    .map((method) => compiledMethod<Node>({ ...method, introducedBy: 'beyond' }, context));
}

/** The methods of one name another language can mean on a type of the project. */
interface CompiledNamesakes {
  name: string;
  /** Null where the type is not told. */
  home: Node | null;
  /** The F# ones it has and inherits, the nearest type's first. */
  members: readonly Node[];
}

/**
 * `members`, the methods a C# type among those `home` inherits has, and the ones FSharp.Core or .NET declares
 * for one. `ANY_METHOD` stands for those of a type that is neither the project's nor of those.
 */
const compiledMethods = oncePer(({ name, home, members }: CompiledNamesakes) => [name, home?.id ?? '', ...members.map((n) => n.id)].join('\n'), ({ name, home, members }, context): Method<Node, DotnetType>[] => {
  const isStatic = members[0]?.isStatic === true;
  // A static method of F# is compiled as one that hides every inherited one of its name.
  const declared = home && !isStatic ? [...members, ...methodsHeldBy(home, name, members, context)] : members;
  const owners = [...new Set([...(home ? ancestorsOfType(home, context).identities : []), ...declared.map((n) => homePathOf(n, context))])];
  const methods = methodsOf({ members: declared, hiding: [], owners }, context);
  const introduced = declared.map((n) => declaredMethod(n, context)).filter((m) => !m.overrides);
  const all = methods.map((declarations) => compiledMethod({
    ...statedMethod(declarations, null, context),
    extension: null,
    introducedBy: introducerOf(declarations, introduced, owners, context),
  }, context));
  const above = home && !isStatic ? ancestorsOfType(home, context) : null;
  for (const method of above ? libraryMethods(name, above.known, context) : []) if (!all.some((other) => sameSignature(other, method, context) === true)) all.push(method);
  if (above && !above.membersWhole) all.push(ANY_METHOD);
  return all;
});

/** The methods named `name` a value of `type` has, as another language calls them. */
function methodsOnValue(name: string, type: DotnetType, context: ResolutionContext): Method<Node, DotnetType>[] {
  switch (type.is) {
    case 'declared': return compiledMethods({ name, home: type.declarations[0], members: [] }, context);
    case 'known':
    case 'array':
    case 'tuple': return libraryMethods(name, [type], context);
    case 'made': case 'outside': case 'pointer': case 'function': case 'chosen': case 'own': case 'named': case 'open': case 'unknown': return [ANY_METHOD];
  }
}

/** Whether another .NET language calls `node` as an extension method: a method or function marked `[<Extension>]`, or a C# one. */
function isCompiledExtension(node: Node, context: ResolutionContext): boolean {
  if (node.kind === 'function') return node.language === 'fsharp' && hasAttribute(node, 'Extension');
  return isExtensionMethod(node, context);
}

/** The extension methods of one name, by the path (`typePathOf`) of the type of the project each extends; under '' those that extend another type, or any. */
type ExtensionsByReceiver = ReadonlyMap<string, readonly Node[]>;

const extensionsByReceiver = oncePerName((name, context): ExtensionsByReceiver => {
  const fsharp = fsharpDeclarationsNamed(name, context).filter((n) => isCompiledExtension(n, context));
  const all = fsharp.length === 0 ? [] : [...fsharp, ...context.getNodesByName(name).filter((n) => n.language === 'csharp' && isCompiledExtension(n, context))];
  return groupedBy(all, (n) => {
    const extended = statedMethod([declaredMethod(n, context)], null, context).parameters?.[0]?.type;
    return extended?.is === 'declared' ? typePathOf(extended.declarations[0], context) : '';
  });
});

/**
 * The extension methods of the project another .NET language can call by `name` on a value of `type`: none unless
 * F# declares one of the name. One that extends a type of the project is called on a value of it and of what
 * inherits it, by no conversion of another kind.
 */
export function compiledExtensionsNamed(name: string, type: DotnetType, context: ResolutionContext): readonly Node[] {
  const byReceiver = extensionsByReceiver(name, context);
  if (byReceiver.size === 0) return [];
  if (type.is === 'known' || type.is === 'array') return byReceiver.get('') ?? [];
  const inherited = type.is === 'declared' ? ancestorsOf(type.declarations, context) : null;
  if (!inherited?.whole) return [...byReceiver.values()].flat();
  return ['', ...inherited.identities].flatMap((path) => byReceiver.get(path) ?? []);
}

/** Whether C# can call a value of type `type` as it calls a method: a delegate. */
export function isInvoked(type: DotnetType): 'yes' | 'no' | 'unknown' {
  switch (type.is) {
    case 'declared': return type.declarations.some((d) => kindOfType(d) === 'delegate') ? 'yes' : 'no';
    case 'known': {
      const entity = dotnetLibrary().entity(type.name);
      return entity === null ? 'unknown' : entity.kind === 'delegate' ? 'yes' : 'no';
    }
    case 'array': case 'function': case 'tuple': case 'pointer': return 'no';
    case 'made': case 'outside': case 'chosen': case 'own': case 'named': case 'open': case 'unknown': return 'unknown';
  }
}

/** The value a call is written on, where an extension method can be what it calls. */
export interface ExtendedValue {
  type: DotnetType;
  /** The name called. */
  name: string;
  /** The extension methods of the project in scope there, each with how late it comes into scope: the greater is the nearer. */
  extensions: ReadonlyArray<{ method: Node; openedAt: number }>;
  /** How late a namespace comes into scope there; null where the code does not say that it does. */
  openedAt(namespace: string): number | null;
}

/** The extension methods in scope for a call on `value`, those of FSharp.Core and .NET too. */
function extensionsOn({ name, extensions, openedAt }: ExtendedValue, context: ResolutionContext): Method<Node, DotnetType>[] {
  const placed = new Map(extensions.map((e) => [e.method.id, e.openedAt]));
  const nodes = extensions.map((e) => e.method);
  const methods = methodsOf({ members: nodes, hiding: [], owners: [...new Set(nodes.map((n) => homePathOf(n, context)))] }, context);
  const declared = methods.map((declarations): Method<Node, DotnetType> => {
    const stated = compiledMethod<Node>({ ...statedMethod(declarations, null, context), extension: null }, context);
    const [self, ...passed] = stated.parameters ?? [];
    return { ...stated, parameters: stated.parameters && passed, extension: { openedAt: placed.get(declarations[0]!.node.id)!, receiver: self?.type ?? UNKNOWN } };
  });
  const outermost = Math.min(...extensions.map((e) => e.openedAt));
  const ofLibrary = dotnetLibrary().extensions(name).filter((e) => !e.in.inFSharpCore).map(({ in: holder, member }): Method<Node, DotnetType> => {
    const read = compiledMethod<Node>({ ...libraryMethodOf<never>(undefined as never, member, [], true), declarations: [] }, context);
    const opened = openedAt(holder.path);
    // A project can open a namespace for all its files without a word of it here.
    return { ...read, extension: { openedAt: opened ?? outermost, receiver: read.extension?.receiver ?? UNKNOWN }, ...(opened === null ? { settled: 'unknown' as const } : {}) };
  });
  return [...declared, ...ofLibrary];
}

/**
 * Which declarations the call `call` of another .NET language means, by that language's `rules`, where the name
 * it calls is that of `members`, the F# declarations of it a type has and inherits, the nearest type's first.
 * `value` is set where it can be an extension method instead, with none of `members` where the type has none.
 */
export function fsharpMembersMeant(members: readonly Node[], value: ExtendedValue | null, call: Call<DotnetType>, rules: CallRules<DotnetType>, context: ResolutionContext): Meant {
  const [first] = members;
  if (!members.every((n) => n.kind === 'method')) return declaredAs(members, context);
  const own = first ? compiledMethods({ name: fsharpDotnetDeclaration(first, context)?.name ?? first.name, home: homeOf(first, context), members }, context) : [];
  if (!value) return meantBy(chooseMethod(own, call, rules), own, false);
  const all = [...(first ? own : methodsOnValue(value.name, value.type, context)), ...extensionsOn(value, context)];
  return meantBy(chooseMethod(all, { ...call, receiver: value.type }, rules), own, false);
}

