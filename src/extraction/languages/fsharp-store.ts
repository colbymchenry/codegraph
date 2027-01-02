/**
 * What the F# extractor reads from the syntax tree that codegraph's own
 * database has no place for — the parameters a declaration has, and what the
 * tree shows where a reference is written — kept in a database of F#'s own,
 * `fsharp.db`, beside `codegraph.db`. They come with what the extractor gives of
 * the file, and replace the file's rows where that is stored; the resolver reads them.
 *
 * It follows `codegraph.db`: built for one database file, it empties itself
 * when that file is a new one — a full re-index — so it never holds what a
 * file no longer says. It is of one shape: a store of another is replaced by
 * the first write that finds it, and read by no one.
 *
 * It also keeps the state of the project's files that the references of the
 * files a sync does not read were last resolved for, so a sync that is
 * stopped half way leaves the rest to the next.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createDatabase, type SqliteDatabase } from '../../db/sqlite-adapter';
import { getCodeGraphDir } from '../../directory';
import type { Node } from '../../types';
import type { At, Holder, PlacedBody } from './fsharp-body';
import type { Conditional } from './fsharp-branches';

/** The languages that name an F# declaration by the name .NET gives it. */
export const DOTNET_NAMING_LANGUAGES = ['csharp', 'razor'] as const;

/** The languages whose references can name an F# declaration. */
export const FSHARP_NAMING_LANGUAGES = ['fsharp', ...DOTNET_NAMING_LANGUAGES] as const;

/** Where the grammar places a name. */
export type FsharpPosition =
  /** Applied: `f x`, `b.Add(1)`, `x |> f`, `Tag "a"`. */
  | 'call'
  /** Used as a value: `List.map f`, `Calc.Limit`, `Done`. */
  | 'value'
  /** Where a type is written: an annotation, a field's or case's type, a type argument, `:?`, `:>`. */
  | 'type'
  /** A pattern's head: `| Circle r ->`. */
  | 'pattern'
  /** A record expression: `{ Name = n; Email = e }`. */
  | 'record'
  /** A label of a record expression or pattern: `Name` of `{ Name = n }`, with the labels written beside it. */
  | 'label'
  /** What a path is written through: `Scale` of `Scale.Zero`, with the name after it as the path's last. */
  | 'qualifier'
  /**
   * What the path of a type is written through: `Crate` of `l: Crate.Label`, with the name after it as the
   * path's last and that name's type arguments. A type, a module or a namespace, and no value.
   */
  | 'typeQualifier'
  /** What an `open` or a module abbreviation names: a namespace or a module. */
  | 'scope'
  /** An attribute's name: `Fact` of `[<Fact>]`, which a class named `FactAttribute` or `Fact` declares. */
  | 'attribute'
  /** One of `BUILDER_WORDS`, a local that a custom operation may be meant before, or the member a trait call names: what it means is the methods it calls. */
  | 'builder';

/**
 * What of a computation expression calls methods of its builder: its words, and the brace it opens with, where
 * the calls are placed that F# makes for the braces and what is between them with no word for them.
 */
export const BUILDER_WORDS: ReadonlySet<string> = new Set([
  '{', 'let!', 'and!', 'use', 'use!', 'do!', 'match!', 'return', 'return!', 'yield', 'yield!', 'for', 'while', 'while!', 'try',
]);

/** The name a computation expression calls the method `name` by, with its attributes `decorators`; null where it is no custom operation. */
export function customOperationOf(name: string, decorators: readonly string[]): string | null {
  for (const decorator of decorators) {
    const open = decorator.indexOf('(');
    const attribute = (open < 0 ? decorator : decorator.slice(0, open)).split('.').pop();
    if (attribute !== 'CustomOperation' && attribute !== 'CustomOperationAttribute') continue;
    const [called] = open < 0 ? [] : (JSON.parse(decorator.slice(open + 1, -1)) as string[]);
    return called ?? name;
  }
  return null;
}

/**
 * A type's path with how many type arguments it is written with after a
 * backtick, as .NET's metadata names a generic type: `Shop.Repo` for `Repo`,
 * `` Map`2 `` for `Map<string, int>`. `Log` and `Log<int>` are two types.
 */
export function withTypeArguments(path: string, count: number): string {
  return count > 0 ? `${path}\`${count}` : path;
}

/** A body as the store keeps it. One nested deeper than the stack is not kept: nothing is inferred in it. */
function bodyText(body: PlacedBody['body']): string | null {
  try {
    return JSON.stringify(body);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function bodyRead(text: string): PlacedBody['body'] | null {
  try {
    return JSON.parse(text) as PlacedBody['body'];
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** `path` as F# writes it, without what `withTypeArguments` adds to any of its names. */
export function withoutTypeArguments(path: string): string {
  return path.replace(/`\d+(?=\.|$)/g, '');
}

/** How many type arguments the last name of `path` is written with. */
export function typeArgumentsOf(path: string): number {
  return Number(/`(\d+)$/.exec(path)?.[1] ?? 0);
}

/** One factor of a unit of measure, to the power `over / under`: `s^2`, and `s` to minus one for a unit a measure is divided by. */
export interface WrittenUnit {
  /** A unit's name, a type variable, or units the code writes the way it writes a type (`kg m`, `kg * m`). */
  unit: WrittenType;
  over: number;
  under: number;
}

/** A field of an anonymous record type: `Size: int`. */
export interface WrittenField {
  name: string;
  type: WrittenType;
}

/** A type as F# code writes it. */
export type WrittenType =
  /** `int`, `Repo`, `` Map`2 ``: a dotted path (see `withTypeArguments`), and the type arguments the path counts. */
  | { kind: 'name'; name: string; arguments?: WrittenType[] }
  /** `'T`: any type. */
  | { kind: 'variable'; name: string }
  /** `_`: a type the code leaves to what is around it. */
  | { kind: 'inferred' }
  | { kind: 'array'; of: WrittenType }
  | { kind: 'tuple'; items: WrittenType[]; struct?: true }
  | { kind: 'function'; from: WrittenType; to: WrittenType }
  /** `m / s^2`, `kg m`, `1`: units of measure multiplied together, each to a power. */
  | { kind: 'measure'; units: WrittenUnit[] }
  /** `{| Name: string; Size: int |}`: an anonymous record of these fields. */
  | { kind: 'record'; fields: WrittenField[]; struct?: true }
  /**
   * A type variable that not every type can stand for: `#seq<int>`, `'T when 'T :> seq<int>`,
   * `^T when ^T: (member Length: int)`. `atLeast` are the types it is, inherits or implements; `has`, the
   * names of the members a constraint says it has, whatever they are to take and give; `whole` is false where
   * something else limits it too (`'T: comparison`). `kinds` is what a constraint says it is to be.
   * `variable` is its name, none for `#T`.
   */
  | { kind: 'limited'; variable?: string; atLeast: WrittenType[]; has: string[]; kinds: TypeKind[]; whole: boolean }
  /** One the tree does not show whole. */
  | { kind: 'unread' };

/** The types `type` is written with. */
export function partsWritten(type: WrittenType): readonly WrittenType[] {
  switch (type.kind) {
    case 'name': return type.arguments ?? [];
    case 'array': return [type.of];
    case 'tuple': return type.items;
    case 'function': return [type.from, type.to];
    case 'record': return type.fields.map((field) => field.type);
    case 'measure': return type.units.map((written) => written.unit);
    case 'limited': return type.atLeast;
    case 'variable': case 'inferred': case 'unread': return [];
  }
}

/** A type variable as a declaration's head writes it: limited, or any type. */
export type TypeVariable = WrittenType & { kind: 'limited' | 'variable' };

/** What a constraint says a type is to be: `'T: struct`, `'T: not struct`, `'T: null`; and what a format asks of what it is given: `%d` an integer, `%f` a number with a fraction. */
export type TypeKind = 'struct' | 'reference' | 'nullable' | NumberKind;

export type NumberKind = 'integer' | 'fraction';

/** A declared parameter, as a call's arguments are matched against it. */
export interface FsharpParameter {
  name?: string;
  /**
   * Of a `default` member, the name the `abstract` member it implements gives the parameter, null where that one
   * gives none: a call names the parameter by it, and not by `name`.
   */
  namedBy?: string | null;
  /** Absent when no type is written. */
  type?: WrittenType;
  /** A call may leave it out: `?b`, `[<Optional>]`. */
  optional: boolean;
  /** Written `?b: int`: the method takes an `int option`, and a call may pass an `int`. */
  asOption?: true;
  /** It takes any number of trailing arguments: `[<ParamArray>]`. */
  paramArray: boolean;
  /** The call may leave it out and get it back among the results: `[<Out>] x: byref<int>`. */
  out?: true;
  /** A computation expression gives it what is written as a function of the names bound before it: `[<ProjectionParameter>]`. */
  projected?: true;
  /** A call gives it an expression as its code, unless it gives a quotation: `[<ReflectedDefinition>] e: Expr<int>`. */
  quoted?: true;
}

/** What the tree shows where an F# reference is written. */
export interface FsharpSite {
  /** The name path as written: `['Calc', 'helper']`, `['_', 'Add']` for a member on an expression. */
  path: string[];
  /** How many type arguments are written after it: 1 for `Log<int>`. Absent for none. */
  typeArguments?: number;
  position: FsharpPosition;
  /**
   * Only the body that reads this name can tell what it means: it is written on a value, or a local of that body
   * has the name unless it is a case, a label or an expression there.
   */
  toldByBody?: true;
  /** A record expression's labels, each a path (`Dom.Customer.Name`). */
  labels?: string[][];
  /** For a base type or an interface a type names (`inherit Box<int>()`, `interface IComparer<Tag> with`): the type as written. */
  baseType?: WrittenType;
  /** `{ c with … }`. */
  copy?: true;
}

/** Where a reference is written in its file, and what it is: the key a site is read back by. Two can start at one place (`f x >=. y`). */
export interface SiteKey {
  line: number;
  column: number;
  kind: string;
  name: string;
}

export type { Conditional };

/** Where a reference is written: in whose code, and where the body starts that reads it (`PlacedBody.start`), left out for what a declaration writes before its body. */
export interface SitePlace {
  holder: Holder;
  bodyAt?: At;
  /** Where the other bodies that read it start: one that starts under an `#if` and goes on after it is another on each side. */
  alsoIn?: readonly At[];
}

/** A reference as the store gives it. */
export interface PlacedSite extends FsharpSite {
  place: SitePlace;
}

/**
 * A `type A = B` written with one bare name that is not `A`. F# reads another name of the type `B` where one is in
 * scope, and else a union of the one case `B`: which, the declarations of the whole project say, and no file alone.
 * The extractor gives another name, and the case beside it. A file with an `#if` can have several of one `A`.
 */
export interface LoneCase {
  /** The node of `A`. */
  type: string;
  case: Node;
}

/** What the head of one declaration writes beside its name, each left out where it writes none of it. */
export interface DeclarationFacts {
  /** What it takes in its first argument group. */
  parameters?: FsharpParameter[];
  /** How many argument groups a function or a member takes: `f a b` 2, `x.M(a, b)` 1. */
  argumentGroups?: number;
  /**
   * The type parameters it lists, by name, `T` for `Box<'T>`, and how many .NET compiles it with, which leaves
   * units of measure out. A type lists every one it has, none too, where the tree shows it; another
   * declaration that lists none may have some F# infers.
   */
  typeParameters?: { names: string[]; compiled: number };
  /** The type variables it lists or limits, each as it limits them: `'T when 'T: struct`. */
  typeVariables?: TypeVariable[];
  /** The type it states for what it holds or gives, and an abbreviation (`type Id = int`) for what it stands for. */
  result?: WrittenType;
  /** A member its type has only as what implements an interface: `interface I with member …`. */
  implementsInterface?: true;
}

/** What the extractor records for one file. */
export interface FileFacts {
  sites: Array<{ key: SiteKey; site: FsharpSite; place: SitePlace }>;
  /** What the head of each declaration says, by its node's id. */
  declarations: Array<[nodeId: string, says: DeclarationFacts]>;
  conditionals: Conditional[];
  /** The body of each declaration and of each expression a module or a class runs, as type inference reads it. */
  bodies: PlacedBody[];
  loneCases: LoneCase[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (file TEXT PRIMARY KEY, outline TEXT NOT NULL, facts TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lone_cases (file TEXT NOT NULL, type_id TEXT NOT NULL, one_case TEXT NOT NULL);
`;

const META = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
/** Raised where what the texts of a file's row say changes, as the tables' own columns do not tell it. */
const TEXTS = 16;
const SHAPE = createHash('sha256').update(META).update(SCHEMA).update(String(TEXTS)).digest('hex');

const metaOf = (db: SqliteDatabase, key: string): string | undefined =>
  (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
const setMeta = (db: SqliteDatabase, key: string, value: string): void => {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
};

/**
 * Leave the store in this shape and in step with the `codegraph.db` of
 * `root`, empty when it was not. Inside the caller's write transaction.
 */
function bringInStep(db: SqliteDatabase, root: string): void {
  const generation = codegraphGeneration(root);
  const ofThisShape = metaOf(db, 'shape') === SHAPE;
  if (ofThisShape && (generation === null || metaOf(db, 'generation') === generation)) return;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'meta'").all() as Array<{ name: string }>).map((t) => t.name);
  for (const table of tables) db.exec(ofThisShape ? `DELETE FROM "${table}"` : `DROP TABLE "${table}"`);
  db.exec('DELETE FROM meta');
  db.exec(SCHEMA);
  setMeta(db, 'shape', SHAPE);
  if (generation !== null) setMeta(db, 'generation', generation);
}

/** Open the store of `root` and run `write` in one write transaction, on a store that is in step. */
function writeStore<T>(root: string, write: (db: SqliteDatabase) => T): T {
  const dir = getCodeGraphDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const { db } = createDatabase(path.join(dir, 'fsharp.db'));
  try {
    db.pragma('busy_timeout = 10000');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(META);
    return db.transaction(() => {
      bringInStep(db, root);
      return write(db);
    }, { immediate: true })();
  } finally {
    db.close();
  }
}

/**
 * Which `codegraph.db` of `root` is there: the file itself, by its number and
 * when it was created. A full re-index removes the file and builds a new one;
 * a sync or a migration writes into the same file.
 */
function codegraphGeneration(root: string): string | null {
  const stat = fs.statSync(path.join(getCodeGraphDir(root), 'codegraph.db'), { throwIfNoEntry: false, bigint: true });
  return stat ? `${stat.ino}:${stat.birthtimeNs}` : null;
}

/** `FileFacts` as the store holds them, and as they come with what the extractor gives of the file. */
export interface FileKept {
  /** Names all of them that resolution reads. */
  outline: string;
  loneCases: LoneCase[];
  /** Those only a reader of that file asks for, as `factsText` writes them. */
  facts: string;
}

export function fileKept({ loneCases, ...facts }: FileFacts, outline: string): FileKept {
  return { outline, loneCases, facts: factsText(facts) };
}

/**
 * Keep `facts` as what `file` of the project at `root` holds now, replacing
 * what the store held for it. The store is opened for this one write and
 * closed after it, so no connection outlives the write to hold the directory.
 * It has one writer, the thread that stores what is extracted, which keeps a
 * file's facts before it stores the file: a resolver never reads a file ahead of them.
 */
export function keepFileFacts(root: string, file: string, facts: FileKept): void {
  writeStore(root, (db) => {
    dropFileFacts(db, file);
    db.prepare('INSERT INTO files (file, outline, facts) VALUES (?, ?, ?)').run(file, facts.outline, facts.facts);
    const addLoneCase = db.prepare('INSERT INTO lone_cases (file, type_id, one_case) VALUES (?, ?, ?)');
    for (const lone of facts.loneCases) addLoneCase.run(file, lone.type, JSON.stringify(lone.case));
  });
}

/** What a project's files say, each group of them as one name: `declaring` those that declare what F# reads, F#'s and C#'s; `pages` Razor's, which name it alone. */
export interface FilesHeld {
  declaring: string;
  pages: string;
}

/**
 * What a sync has still to re-open in the files it did not read, or null when nothing: `inFsharp` is whether F#'s
 * own references are among it. `held` is what the project's files hold now, and `files` are its F# files: what the
 * store holds for any other file is dropped.
 */
export function unsettled(root: string, held: FilesHeld, files: ReadonlySet<string>): { inFsharp: boolean } | null {
  let settled = false;
  let inFsharp = true;
  readStore(root, (db) => {
    inFsharp = metaOf(db, 'settled') !== held.declaring;
    settled = !inFsharp && metaOf(db, 'settled_pages') === held.pages;
  });
  if (settled) return null;
  writeStore(root, (db) => {
    for (const { file } of db.prepare('SELECT file FROM files').all() as Array<{ file: string }>) if (!files.has(file)) dropFileFacts(db, file);
  });
  return { inFsharp };
}

/** The references `unsettled` told of are resolved for `held`. */
export function settle(root: string, held: FilesHeld): void {
  writeStore(root, (db) => {
    setMeta(db, 'settled', held.declaring);
    setMeta(db, 'settled_pages', held.pages);
  });
}

/** Drop what the store holds for `file`. */
function dropFileFacts(db: SqliteDatabase, file: string): void {
  for (const table of ['files', 'lone_cases']) db.prepare(`DELETE FROM ${table} WHERE file = ?`).run(file);
}

/** The facts of one file that only a reader of that file asks for. */
type OwnFacts = Omit<FileFacts, 'loneCases'>;

/** `OwnFacts` as they are kept: each body as its own text, and once what many sites hold: the labels of a record, and the place they are written in. */
interface KeptFacts extends Omit<OwnFacts, 'bodies' | 'sites'> {
  bodies: Array<Omit<PlacedBody, 'body'> & { body: string }>;
  sites: Array<{ key: SiteKey; site: Omit<FsharpSite, 'labels'>; labels?: number; place: number }>;
  labelLists: string[][][];
  places: SitePlace[];
}

function factsText({ bodies, sites, ...facts }: OwnFacts): string {
  const [lists, places] = [new Map<string[][], number>(), new Map<SitePlace, number>()];
  const numberIn = <T>(kept: Map<T, number>, one: T): number => {
    const number = kept.get(one) ?? kept.size;
    kept.set(one, number);
    return number;
  };
  // The lists are written after the sites, which number them.
  const kept: KeptFacts = {
    ...facts,
    bodies: bodies.flatMap(({ body, ...place }) => {
      const text = bodyText(body);
      return text === null ? [] : [{ ...place, body: text }];
    }),
    sites: sites.map(({ key, site: { labels, ...site }, place }) => ({ key, site, ...(labels ? { labels: numberIn(lists, labels) } : {}), place: numberIn(places, place) })),
    labelLists: [...lists.keys()],
    places: [...places.keys()],
  };
  return JSON.stringify(kept);
}

const byStart = (a: PlacedBody, b: PlacedBody): number => a.start[0] - b.start[0] || a.start[1] - b.start[1] || b.end[0] - a.end[0] || b.end[1] - a.end[1];

/**
 * Run `read` on the store of `root`, opened only for reading, when it is of
 * this shape and in step with `codegraph.db`; otherwise nothing it holds is
 * trusted, and `read` is not run. Readers never wait for a write: the store is in WAL mode.
 */
function readStore(root: string, read: (db: SqliteDatabase) => void): void {
  const file = path.join(getCodeGraphDir(root), 'fsharp.db');
  if (!fs.existsSync(file)) return;
  const generation = codegraphGeneration(root);
  const { db } = createDatabase(file, { readOnly: true });
  try {
    db.pragma('busy_timeout = 10000');
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
    if (hasMeta && metaOf(db, 'shape') === SHAPE && generation !== null && metaOf(db, 'generation') === generation) read(db);
  } finally {
    db.close();
  }
}

/** How a site is looked up in what `readFileFacts` returns. */
export function siteKeyOf(line: number, column: number, kind: string, name: string): string {
  return `${line}:${column}:${kind}:${name}`;
}

/** What the store holds for `file`. */
export interface StoredFacts {
  /** Its sites, by `siteKeyOf`. */
  sites: Map<string, PlacedSite>;
  /** What the head of each of its declarations says, by node id. */
  declarations: Map<string, DeclarationFacts>;
  /** Where a type of the file, by its node id, names a base type or an interface, and the path it is written with. */
  bases: Array<{ line: number; column: number; type: string; path: string; inherits: boolean; written?: WrittenType }>;
  conditionals: Conditional[];
  /** Its bodies, in the order it writes them. */
  bodies: PlacedBody[];
}

/** The outline of each file the store holds. */
export function readOutlines(root: string): Map<string, string> {
  const outlines = new Map<string, string>();
  readStore(root, (db) => {
    for (const { file, outline } of db.prepare('SELECT file, outline FROM files').all() as Array<{ file: string; outline: string }>) outlines.set(file, outline);
  });
  return outlines;
}

/** Every `LoneCase` of the project, in the order of the files and of each file's text. */
export function readLoneCases(root: string): LoneCase[] {
  const cases: LoneCase[] = [];
  readStore(root, (db) => {
    for (const lone of db.prepare('SELECT type_id AS type, one_case AS text FROM lone_cases ORDER BY file, rowid').all() as Array<{ type: string; text: string }>) {
      cases.push({ type: lone.type, case: JSON.parse(lone.text) as Node });
    }
  });
  return cases;
}

/** What the store holds for `file` (see `StoredFacts`). */
export function readFileFacts(root: string, file: string): StoredFacts {
  let kept: KeptFacts = {
    sites: [], labelLists: [], places: [], declarations: [], conditionals: [], bodies: [],
  };
  readStore(root, (db) => {
    const row = db.prepare('SELECT facts FROM files WHERE file = ?').get(file) as { facts: string } | undefined;
    if (row) kept = JSON.parse(row.facts) as KeptFacts;
  });
  const sites = new Map<string, PlacedSite>();
  const bases: StoredFacts['bases'] = [];
  for (const { key, site: read, labels, place } of kept.sites) {
    const at = siteKeyOf(key.line, key.column, key.kind, key.name);
    if (sites.has(at)) continue;
    const site: PlacedSite = { ...read, place: kept.places[place]!, ...(labels !== undefined ? { labels: kept.labelLists[labels]! } : {}) };
    sites.set(at, site);
    const { type } = site.place.holder;
    if (type !== undefined && (key.kind === 'extends' || key.kind === 'implements')) {
      bases.push({
        line: key.line, column: key.column, type, inherits: key.kind === 'extends', path: withTypeArguments(site.path.join('.'), site.typeArguments ?? 0),
        ...(site.baseType ? { written: site.baseType } : {}),
      });
    }
  }
  return {
    sites,
    bases: bases.sort((a, b) => a.line - b.line || a.column - b.column),
    declarations: new Map(kept.declarations),
    conditionals: kept.conditionals.sort((a, b) => a.start - b.start),
    bodies: kept.bodies.flatMap(({ body, ...place }) => {
      const read = bodyRead(body);
      return read === null ? [] : [{ ...place, body: read }];
    }).sort(byStart),
  };
}
