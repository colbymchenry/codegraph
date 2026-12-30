/**
 * The public types and members of FSharp.Core and of .NET's base libraries,
 * as the F# compiler reads them: what the F# resolver knows of a type no
 * project declares (`Lazy<T>.Value`, `List.map`, `Some v`).
 *
 * They are read from `dotnet-library.json`, which
 * `scripts/gen-dotnet-library.fsx` writes; that script documents the file.
 * It is read once, the first time a type of it is asked for.
 */
import * as fs from 'fs';
import * as path from 'path';
import { joinPath, pathPrefixes } from './dotted-path';
import { grouped, groupedBy } from './grouped';

/** A type as a library declaration states it. */
export type LibraryType =
  | { is: 'unread' }
  | { is: 'named'; entity: LibraryEntity; arguments: readonly LibraryType[] }
  /** The i-th type parameter of the entity a member is declared in. */
  | { is: 'ofEntity'; index: number }
  /** The i-th type parameter a member lists itself. */
  | { is: 'ofMember'; index: number }
  | { is: 'function'; from: LibraryType; to: LibraryType }
  | { is: 'tuple'; items: readonly LibraryType[] }
  | { is: 'array'; of: LibraryType; rank: number }
  /** A reference to a value: `byref<T>`. */
  | { is: 'reference'; of: LibraryType };

export type LibraryEntityKind =
  | 'module' | 'abbreviation' | 'measure' | 'union' | 'record' | 'exception' | 'enum' | 'delegate' | 'interface' | 'struct' | 'class';

export interface LibraryParameter {
  type: LibraryType;
  /** The call may leave it out and get it back among the results. */
  out: boolean;
  optional: boolean;
  /** It takes any number of trailing arguments. */
  takesRest: boolean;
}

export interface LibraryMember {
  name: string;
  kind: 'value' | 'method' | 'property' | 'constructor';
  isStatic: boolean;
  /** Written as a member of another type than the one it is declared in. */
  isExtension: boolean;
  typeParameters: number;
  /** One group for a method's arguments; one for each argument of a curried function; none for a value. */
  groups: ReadonlyArray<readonly LibraryParameter[]>;
  result: LibraryType;
  /** Its own type parameters that are at least some type: `'C :> seq<'U>`. */
  atLeast: ReadonlyArray<{ parameter: number; type: LibraryType }>;
  /** The type an F# extension adds it to. */
  extended: LibraryEntity | null;
  /** Its own type parameters that each call resolves by the members its arguments have (`^T`), not by unification alone. */
  solvedByMembers: readonly number[];
  /** The members a call's types must have. */
  requires: readonly RequiredMember[];
}

/** A member one of some types must have for a call to compile: `(^T or ^U): (static member (+): ^T * ^U -> ^V)`. */
export interface RequiredMember {
  /** The types one of which has the member. */
  of: readonly LibraryType[];
  /** As F# source writes it: `(+)`, `Sqrt`, `get_Length`. */
  name: string;
  isStatic: boolean;
  takes: readonly LibraryType[];
  gives: LibraryType;
}

export interface LibraryEntity {
  /** .NET's full name, with the number of type parameters: `` System.Lazy`1 ``. Of an abbreviation, the path F# reads it by. */
  fullName: string;
  /** The namespace, module or type it is declared in, as F# writes it. */
  path: string;
  /** The name F# writes it with: `List` for both the module and the type. */
  name: string;
  kind: LibraryEntityKind;
  /** No type can inherit it. */
  isSealed: boolean;
  /** FSharp.Core declares it, not .NET. */
  inFSharpCore: boolean;
  typeParameters: number;
  /** A module that is opened wherever what it is declared in is. */
  opensItself: boolean;
  /** Its cases or values are written through its name only. */
  qualifiedOnly: boolean;
  base: LibraryType | null;
  /** What an abbreviation is another name of. */
  abbreviated: LibraryType | null;
  interfaces: readonly LibraryType[];
  /** Its members named `name`. */
  members(name: string): readonly LibraryMember[];
  /** Every member, for the ones that extend other types. */
  allMembers(): readonly LibraryMember[];
  fields: ReadonlyMap<string, { isStatic: boolean; type: LibraryType }>;
  /** A union's cases, in order, each with the types of its fields. */
  cases: ReadonlyMap<string, readonly LibraryType[]>;
  /** The member `x.[i]` reads: `Chars` of a string, and `Item` where the type names none. */
  indexer: string;
  /** Of a number with a unit of measure (`float<'u>`), the number it is without one; null for any other type. */
  unmeasured: LibraryType | null;
}

/** An active pattern, by one of its cases: the function it is, which of its cases the name is, of how many, and whether it may match none (`(|Failure|_|)`). */
export interface LibraryPattern {
  member: LibraryMember;
  in: LibraryEntity;
  index: number;
  cases: number;
  partial: boolean;
}

/** The cases an active pattern's name lists, `(|Even|Odd|)` or `|Even|Odd|`, and whether it may match none (`(|Even|_|)`); null for any other name. */
export function activePatternCases(name: string): { cases: string[]; partial: boolean } | null {
  const bare = name.startsWith('(') && name.endsWith(')') ? name.slice(1, -1).trim() : name;
  if (bare.length < 3 || !bare.startsWith('|') || !bare.endsWith('|')) return null;
  const listed = bare.slice(1, -1).split('|').map((part) => part.trim());
  const partial = listed[listed.length - 1] === '_';
  const cases = partial ? listed.slice(0, -1) : listed;
  // An operator's name is of bars and symbols alone: `|||`, `|>`.
  return cases.length > 0 && cases.every((c) => c !== '' && c !== '_' && !c.includes('>') && !c.includes('<')) ? { cases, partial } : null;
}

export interface DotnetLibrary {
  /** What it was read from: `FSharp.Core 10.1…`. */
  from: readonly string[];
  /** The paths F# opens in every file, in order. */
  opened: readonly string[];
  /** Whether a path that begins with `name` can be read in `path`: an entity, a value or a case is there by that name, or in a module there that opens itself. */
  beginsPathIn(path: string, name: string): boolean;
  /** The entities F# writes as `name` in `path`: a module and types of several numbers of type parameters. */
  named(path: string, name: string): readonly LibraryEntity[];
  /** The entity of .NET full name `fullName`. */
  entity(fullName: string): LibraryEntity | null;
  /** Whether `path` is a namespace, a module or a type that holds entities. */
  holdsEntities(path: string): boolean;
  /** The modules declared in `path` that open themselves. */
  selfOpened(path: string): readonly LibraryEntity[];
  /** The unions declared in `path` with a case named `name`. */
  unionsWithCase(path: string, name: string): readonly LibraryEntity[];
  /** The active patterns the module `path` declares with a case named `name`. */
  patternsWithCase(path: string, name: string): readonly LibraryPattern[];
  /** The number with a unit of measure that `number` is without one: `float<'u>` for `float`. Null for a type that takes no unit. */
  measured(number: LibraryEntity): LibraryEntity | null;
  /** The members `name` that extend a type, by the paths they are declared in. */
  extensions(name: string): ReadonlyArray<{ in: LibraryEntity; member: LibraryMember }>;
  /** The static members the functions and operators named `name` require of the types they are given: `(+)` and `get_Zero` for `sum`. */
  requiredBy(name: string): ReadonlySet<string>;
}

type RawParameter = number | [number, number];
type RawRequired = [number[], number, number, number[], number];
type RawMember = [number, 'v' | 'm' | 'p' | 'c', number, number, RawParameter[][], number, Array<[number, number]>, number | null, number[], RawRequired[]];
type RawEntity = [number, number, number, LibraryEntityKind, number, number, number | null, number | null, number[], RawMember[], Array<[number, number, number]>, Array<[number, number[]]>, number | null, number | null];
interface RawLibrary {
  from: string[];
  opened: string[];
  short: Array<[name: string, path: string]>;
  strings: string[];
  types: number[][];
  entities: RawEntity[];
}

const MEMBER_KINDS = { v: 'value', m: 'method', p: 'property', c: 'constructor' } as const;
/** The member `x.[i]` reads of a type that names none (F# language specification, "Indexer Properties"). */
const DEFAULT_INDEXER = 'Item';
const UNREAD: LibraryType = { is: 'unread' };
const NO_MEMBERS: ReadonlySet<string> = new Set();

/** `read`, called the first time its answer is asked for. */
function lazily<T>(read: () => T): () => T {
  let held: { answer: T } | undefined;
  return () => (held ??= { answer: read() }).answer;
}

function read(raw: RawLibrary): DotnetLibrary {
  const { strings } = raw;
  const entities: LibraryEntity[] = [];
  const types: Array<LibraryType | undefined> = [];
  const typeAt = (index: number): LibraryType => {
    const known = types[index];
    if (known) return known;
    const [tag, ...rest] = raw.types[index]!;
    let type: LibraryType;
    switch (tag) {
      case 1: type = { is: 'named', entity: entities[rest[0]!]!, arguments: rest.slice(1).map(typeAt) }; break;
      case 2: type = { is: 'ofEntity', index: rest[0]! }; break;
      case 3: type = { is: 'ofMember', index: rest[0]! }; break;
      case 4: type = { is: 'function', from: typeAt(rest[0]!), to: typeAt(rest[1]!) }; break;
      case 5: type = { is: 'tuple', items: rest.map(typeAt) }; break;
      case 6: type = { is: 'array', of: typeAt(rest[0]!), rank: rest[1]! }; break;
      case 7: type = { is: 'reference', of: typeAt(rest[0]!) }; break;
      default: type = UNREAD;
    }
    types[index] = type;
    return type;
  };
  const optionalType = (index: number | null): LibraryType | null => (index === null ? null : typeAt(index));
  const memberOf = ([name, kind, flags, typeParameters, groups, result, atLeast, extended, solvedByMembers, requires]: RawMember): LibraryMember => ({
    name: strings[name]!,
    kind: MEMBER_KINDS[kind],
    isStatic: (flags & 1) !== 0,
    isExtension: (flags & 2) !== 0,
    typeParameters,
    groups: groups.map((group) => group.map((p): LibraryParameter => {
      const [type, bits] = typeof p === 'number' ? [p, 0] : p;
      return { type: typeAt(type), out: (bits & 1) !== 0, optional: (bits & 2) !== 0, takesRest: (bits & 4) !== 0 };
    })),
    result: typeAt(result),
    atLeast: atLeast.map(([parameter, type]) => ({ parameter, type: typeAt(type) })),
    extended: extended === null ? null : entities[extended]!,
    solvedByMembers,
    requires: requires.map(([of, required, isStatic, takes, gives]) => ({ of: of.map(typeAt), name: strings[required]!, isStatic: isStatic === 1, takes: takes.map(typeAt), gives: typeAt(gives) })),
  });
  for (const [fullName, at, name, kind, typeParameters, flags, base, abbreviated, interfaces, members, fields, cases, indexer, unmeasured] of raw.entities) {
    const all = lazily(() => members.map(memberOf));
    const byName = lazily(() => groupedBy(all(), (member) => member.name));
    const fieldMap = lazily(() => new Map(fields.map(([field, bits, type]) => [strings[field]!, { isStatic: (bits & 1) !== 0, type: typeAt(type) }])));
    const caseMap = lazily(() => new Map(cases.map(([label, items]) => [strings[label]!, items.map(typeAt)])));
    const baseType = lazily(() => optionalType(base));
    const abbreviatedType = lazily(() => optionalType(abbreviated));
    const interfaceTypes = lazily(() => interfaces.map(typeAt));
    const unmeasuredType = lazily(() => optionalType(unmeasured));
    entities.push({
      fullName: strings[fullName]!,
      path: strings[at]!,
      name: strings[name]!,
      kind,
      typeParameters,
      opensItself: (flags & 1) !== 0,
      qualifiedOnly: (flags & 2) !== 0,
      isSealed: (flags & 4) !== 0,
      inFSharpCore: (flags & 8) !== 0,
      get base() { return baseType(); },
      get abbreviated() { return abbreviatedType(); },
      get interfaces() { return interfaceTypes(); },
      members: (wanted) => byName().get(wanted) ?? [],
      allMembers: all,
      get fields() { return fieldMap(); },
      get cases() { return caseMap(); },
      indexer: indexer === null ? DEFAULT_INDEXER : strings[indexer]!,
      get unmeasured() { return unmeasuredType(); },
    });
  }

  const byFullName = new Map(entities.map((e) => [e.fullName, e]));
  const byPlace = groupedBy(entities, (e) => `${e.path}\0${e.name}`);
  const holders = new Set(entities.flatMap((e) => pathPrefixes(e.path)));
  const selfOpened = groupedBy(entities, (e) => (e.kind === 'module' && e.opensItself ? e.path : null));
  const withCase = lazily(() => grouped(raw.entities.flatMap(([, , , , , , , , , , , cases], i) => {
    const union = entities[i]!;
    return cases.map(([label]): [string, LibraryEntity] => [`${union.path}\0${strings[label]!}`, union]);
  })));
  const extensions = lazily(() => groupedBy(
    // Only a member marked so is read: the rest of a type's members stay as they are written.
    raw.entities.flatMap(([, , , , , , , , , members], i) =>
      (members.some((m) => (m[2] & 2) !== 0) ? entities[i]!.allMembers().filter((m) => m.isExtension).map((member) => ({ in: entities[i]!, member })) : [])),
    ({ member }) => member.name));
  const measured = lazily(() => new Map(raw.entities.flatMap((row, i): Array<[LibraryEntity, LibraryEntity]> => {
    const plain = row[13] === null ? null : entities[i]!.unmeasured;
    return plain?.is === 'named' ? [[plain.entity, entities[i]!]] : [];
  })));
  const patterns = lazily(() => grouped(entities.filter((e) => e.kind === 'module').flatMap((module) => module.allMembers().flatMap((member) => {
    const listed = member.name.startsWith('|') && member.groups.length > 0 ? activePatternCases(member.name) : null;
    return (listed?.cases ?? []).map((name, index): [string, LibraryPattern] =>
      [`${joinPath(module.path, module.name)}\0${name}`, { member, in: module, index, cases: listed!.cases.length, partial: listed!.partial }]);
  }))));
  const required = lazily(() => {
    const statics = raw.entities.flatMap((row) => row[9]).flatMap(([name, , , , , , , , , requires]) =>
      requires.flatMap(([, member, isStatic]): Array<[string, string]> => (isStatic === 1 ? [[strings[name]!, strings[member]!]] : [])));
    return new Map([...grouped(statics)].map(([name, members]) => [name, new Set(members)]));
  });
  /** By the name a path begins with, the namespaces, modules and types it can be read in. */
  const placesRead = lazily(() => {
    const opensInto = new Map(entities.filter((e) => e.kind === 'module' && e.opensItself).map((e) => [joinPath(e.path, e.name), e.path]));
    const places = new Map<string, Set<string>>();
    const add = (at: string, name: string): void => {
      const known = places.get(name);
      if (known?.has(at)) return;
      if (known) known.add(at);
      else places.set(name, new Set([at]));
      const into = opensInto.get(at);
      if (into !== undefined) add(into, name);
    };
    const addPath = (at: string): void => {
      const dot = at.lastIndexOf('.');
      add(dot < 0 ? '' : at.slice(0, dot), at.slice(dot + 1));
    };
    raw.entities.forEach(([, , , , , , , , , members, , cases], i) => {
      const entity = entities[i]!;
      add(entity.path, entity.name);
      for (const [label] of cases) add(entity.path, strings[label]!);
      if (entity.kind === 'module') for (const [name] of members) add(joinPath(entity.path, entity.name), strings[name]!);
    });
    for (const holder of holders) addPath(holder);
    for (const [name] of raw.short) addPath(name);
    return places;
  });
  const whole = (at: string): string => {
    for (const [name, path] of raw.short) if (at === name || at.startsWith(`${name}.`)) return path + at.slice(name.length);
    return at;
  };
  return {
    from: raw.from,
    opened: raw.opened,
    beginsPathIn: (at, name) => placesRead().get(name)?.has(whole(at)) ?? false,
    named: (at, name) => byPlace.get(`${whole(at)}\0${name}`) ?? [],
    entity: (fullName) => byFullName.get(fullName) ?? null,
    measured: (number) => measured().get(number) ?? null,
    holdsEntities: (at) => holders.has(whole(at)),
    selfOpened: (at) => selfOpened.get(whole(at)) ?? [],
    unionsWithCase: (at, name) => withCase().get(`${whole(at)}\0${name}`) ?? [],
    patternsWithCase: (at, name) => patterns().get(`${whole(at)}\0${name}`) ?? [],
    extensions: (name) => extensions().get(name) ?? [],
    requiredBy: (name) => required().get(name) ?? NO_MEMBERS,
  };
}

/** The type of FSharp.Core or .NET, as `make` makes one of a full name and type arguments, that the tuple `a * b` of `items` is. */
export function tupleTypeOf<T>(items: readonly T[], make: (name: string, args: readonly T[]) => T): T {
  // The eighth type argument holds the rest of the items, as a tuple of its own.
  return items.length < 8 ? make('System.Tuple' + '`' + items.length, items) : make('System.Tuple' + '`8', [...items.slice(0, 7), tupleTypeOf(items.slice(7), make)]);
}

/**
 * What an array or a tuple inherits and implements by itself, as `make` makes a type of a full name and type
 * arguments: an array is a list of its items (C# language specification, "Arrays and the generic collection
 * interfaces"), a tuple the `System.Tuple` of them.
 */
export function builtInBasesOf<T>(type: { is: 'array'; of: T } | { is: 'tuple'; items: readonly T[] }, make: (name: string, args: readonly T[]) => T): T[] {
  switch (type.is) {
    case 'array': return [make('System.Array', []), make('System.Collections.Generic.IList`1', [type.of]), make('System.Collections.Generic.IReadOnlyList`1', [type.of])];
    case 'tuple': return [tupleTypeOf(type.items, make)];
  }
}

/** What `entity` inherits and implements by itself. */
export function basesStatedBy(entity: LibraryEntity): readonly LibraryType[] {
  return entity.base ? [entity.base, ...entity.interfaces] : entity.interfaces;
}

const TYPES_ABOVE = new WeakMap<LibraryEntity, ReadonlySet<LibraryEntity>>();

/** `entity` and every type it inherits or implements. */
export function withTypesAbove(entity: LibraryEntity): ReadonlySet<LibraryEntity> {
  let above = TYPES_ABOVE.get(entity);
  if (!above) {
    const found = new Set([entity]);
    for (const one of found) for (const base of basesStatedBy(one)) if (base.is === 'named') found.add(base.entity);
    TYPES_ABOVE.set(entity, (above = found));
  }
  return above;
}

/** Whether `entity` is the type of full name `name`, or inherits or implements it. */
export function implementsType(entity: LibraryEntity, name: string): boolean {
  for (const above of withTypesAbove(entity)) if (above.fullName === name) return true;
  return false;
}

/** The full name of the .NET type that `struct (a * b)` of `items` items is. */
export function structTupleName(items: number): string {
  return 'System.ValueTuple' + '`' + items;
}

/** The library, read the first time it is asked for. */
export const dotnetLibrary = lazily((): DotnetLibrary => read(JSON.parse(fs.readFileSync(path.join(__dirname, 'dotnet-library.json'), 'utf8')) as RawLibrary));
