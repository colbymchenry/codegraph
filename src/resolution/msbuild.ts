/**
 * What resolution reads from an MSBuild project file (`.fsproj`, `.csproj`,
 * `.props`), by the names of its elements, wherever they stand, as MSBuild
 * evaluates a project without conditions.
 */

import * as path from 'path';
import picomatch from 'picomatch';

/** An element of an MSBuild file: its attributes by lower-cased name, and the text between its tags. */
export interface MsbuildElement {
  name: string;
  attributes: ReadonlyMap<string, string>;
  text: string;
}

const START_TAG = /<([A-Za-z_][\w.-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `text` with the characters its XML entities stand for: `R&amp;D` → `R&D`. */
function withoutEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name !== undefined) return ENTITIES[name] ?? whole;
    const code = hex !== undefined ? parseInt(hex, 16) : parseInt(decimal!, 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The elements of `xml` named one of `names` (lower-cased, as the names of what is found), in document order. Comments and character data hold none. */
export function msbuildElements(xml: string, names: ReadonlySet<string>): MsbuildElement[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  // Element names are ASCII; lower-casing only that keeps every offset where the text has it.
  const lower = text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase());
  // An end tag not found from one place is found from none after it.
  const unclosed = new Set<string>();
  const found: MsbuildElement[] = [];
  for (const tag of text.matchAll(START_TAG)) {
    const name = tag[1]!.toLowerCase();
    if (!names.has(name)) continue;
    const attributes = new Map<string, string>();
    for (const a of tag[2]!.matchAll(ATTRIBUTE)) attributes.set(a[1]!.toLowerCase(), withoutEntities(a[2] ?? a[3] ?? ''));
    let inner = '';
    if (tag[3] !== '/' && !unclosed.has(name)) {
      const start = tag.index! + tag[0].length;
      const end = lower.indexOf(`</${name}`, start);
      if (end < 0) unclosed.add(name);
      else inner = text.slice(start, end);
    }
    found.push({ name, attributes, text: withoutEntities(inner) });
  }
  return found;
}

/** Stands for a part of a path that only the build knows. */
const EVALUATED = '$()';

/** `text` with each `$(…)`, `@(…)` and `%(…)` of it, whatever is nested in it, as `EVALUATED`. */
function withEvaluatedMarked(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (!'$@%'.includes(text[i]!) || text[i + 1] !== '(') {
      out += text[i]!;
      continue;
    }
    let depth = 0;
    for (i++; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) break;
    }
    out += EVALUATED;
  }
  return out;
}

/** The paths or names of an MSBuild list, with `/` separators: `A.fs;B.fs` lists two, `My%20Lib` is `My Lib`. */
function listed(text: string): string[] {
  return withEvaluatedMarked(text).split(';')
    .map((i) => i.trim().replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\/g, '/'))
    .filter((i) => i !== '');
}

/** What an item's `Include` lists. */
function included(element: MsbuildElement): string[] {
  return listed(element.attributes.get('include') ?? '');
}

/** Whether an included path names no one file as written: a wildcard, a property, a list of items. */
function isPattern(included: string): boolean {
  return ['*', '?', EVALUATED].some((mark) => included.includes(mark));
}

/** Whether `written` is known as it stands, but for wildcards: nothing in it is what a build evaluates (`$(Root)`, `@(Files)`). */
export function isKnownPath(written: string): boolean {
  return !written.includes(EVALUATED);
}

/** The kinds of compile items, in the order F# compiles them. */
const COMPILE_GROUPS = ['compilebefore', 'compile', 'compileafter'] as const;

export type CompileGroup = (typeof COMPILE_GROUPS)[number];

/** A compile item that names no one file as written: `Samples/*.fs`, `$(Shared)/Log.fs`, `@(Linked)`. */
export interface CompilePattern {
  pattern: string;
  /** What its `Exclude` leaves out, where that is known as written. */
  except: string[];
}

/** An element that adds compile items, with `/` separators. */
export interface CompileItems {
  is: 'items';
  group: CompileGroup;
  /** The files it names by their paths. */
  paths: string[];
  patterns: CompilePattern[];
}

/** An `<Import>`, by what it names. */
export interface MsbuildImport {
  is: 'import';
  files: string[];
  isConditional: boolean;
}

/** A `<Using Include="X" [Static="true"] [Alias="A"] />` item: the `global using` directive it stands for. */
export interface MsbuildUsing {
  /** The namespace or type `Include` names, by its full path: `Shop.Model`. */
  path: string;
  alias: string | null;
  isStatic: boolean;
}

/** What an MSBuild file says. */
export interface MsbuildFile {
  /** What says which files it compiles, in document order: what an `<Import>` brings stands where it is written. */
  compiles: Array<CompileItems | MsbuildImport>;
  usings: MsbuildUsing[];
  /** What its `<RootNamespace>` says, `''` when it is written empty; null where it has none. */
  rootNamespace: string | null;
  /** The project files its `<ProjectReference>` items name, relative to the project's folder, with `/` separators. */
  projects: string[];
  /** The assemblies and packages it references by name: `<PackageReference Include="Expecto" />`, `<Reference Include="Shop, Version=1.0" />`. */
  references: string[];
  /** The names it gives what it builds: its `<AssemblyName>` and `<PackageId>`. */
  builds: string[];
  /**
   * The assemblies it shows its `internal` declarations to: its `<InternalsVisibleTo>` items, and the attribute
   * written as an `<AssemblyAttribute>` with the assembly as its first parameter.
   */
  friends: string[];
}

const READ_ELEMENTS: ReadonlySet<string> = new Set([
  ...COMPILE_GROUPS, 'import', 'using', 'rootnamespace', 'projectreference', 'packagereference', 'reference', 'hintpath', 'assemblyname', 'packageid', 'internalsvisibleto',
  'assemblyattribute',
]);

export function readMsbuild(xml: string): MsbuildFile {
  const elements = msbuildElements(xml, READ_ELEMENTS);
  const named = (...names: string[]): MsbuildElement[] => elements.filter((e) => names.includes(e.name));
  /** A name without what follows its comma: a version, a key. */
  const nameAlone = (name: string): string => name.split(',')[0]!.trim();
  const rootNamespaces = named('rootnamespace').map((e) => e.text.trim()).filter((t) => /^[\w.]*$/.test(t));
  const attributes = named('assemblyattribute').filter((e) => included(e).some((name) => /(?:^|\.)InternalsVisibleTo(?:Attribute)?$/.test(name)));
  return {
    compiles: named(...COMPILE_GROUPS, 'import').map(compileStepOf),
    usings: named('using').flatMap(({ attributes: written }) => {
      const path = written.get('include')?.trim();
      return path ? [{ path, alias: written.get('alias')?.trim() || null, isStatic: written.get('static')?.trim().toLowerCase() === 'true' }] : [];
    }),
    rootNamespace: rootNamespaces[rootNamespaces.length - 1] ?? null,
    projects: named('projectreference').flatMap(included),
    // One given by a path is the assembly in that file.
    references: [...named('packagereference', 'reference').flatMap(included).map(nameAlone), ...named('hintpath').flatMap((e) => listed(e.text))]
      .map((name) => path.posix.basename(name).replace(/\.dll$/i, '')),
    builds: named('assemblyname', 'packageid').flatMap((e) => listed(e.text)),
    friends: [
      ...named('internalsvisibleto').flatMap(included),
      ...attributes.flatMap((e) => msbuildElements(e.text, new Set(['_parameter1']))).flatMap((e) => listed(e.text)),
    ].map(nameAlone),
  };
}

function compileStepOf(element: MsbuildElement): CompileItems | MsbuildImport {
  const group = COMPILE_GROUPS.find((name) => name === element.name);
  if (group === undefined) return { is: 'import', files: listed(element.attributes.get('project') ?? ''), isConditional: element.attributes.has('condition') };
  // What only the build knows leaves nothing out.
  const except = listed(element.attributes.get('exclude') ?? '').filter(isKnownPath);
  const left = except.map((e) => includeMatcher(e, ''));
  return {
    is: 'items',
    group,
    paths: included(element).filter((item) => !isPattern(item) && !left.some((matches) => matches(pathFrom('', item)))),
    patterns: included(element).filter(isPattern).map((pattern) => ({ pattern, except })),
  };
}

/** Compile items in the order F# compiles them: `<CompileBefore>`, then `<Compile>`, then `<CompileAfter>`, each as they came. */
export function inCompileOrder<T extends { group: CompileGroup }>(items: readonly T[]): T[] {
  return COMPILE_GROUPS.flatMap((group) => items.filter((item) => item.group === group));
}

/** The folder of the project-relative file or folder `path`; `''` for the repository root. */
export function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/**
 * `xml`, the text of MSBuild file `file` as project `project` reads it (both
 * by their paths in the repository), with the properties MSBuild sets by
 * itself replaced by their values. A folder is a path from the repository's
 * root, written with a leading `/`.
 */
export function withReservedProperties(xml: string, file: string, project: string): string {
  const folder = (p: string): string => (p.includes('/') ? `/${folderOf(p)}/` : '/');
  const base = path.posix.basename;
  const stem = (p: string): string => base(p).replace(/\.[^.]*$/, '');
  const values: Readonly<Record<string, string>> = {
    msbuildthisfiledirectory: folder(file), msbuildthisfile: base(file), msbuildthisfilename: stem(file), msbuildthisfilefullpath: `/${file}`,
    msbuildprojectdirectory: folder(project), projectdir: folder(project), msbuildprojectfile: base(project), msbuildprojectname: stem(project),
    projectname: stem(project), msbuildprojectfullpath: `/${project}`,
  };
  return xml.replace(/\$\((\w+)\)/g, (whole, name: string) => values[name.toLowerCase()] ?? whole);
}

const QUOTE = `(?:['"]|&quot;|&apos;)?`;
const FILE_ABOVE = new RegExp(String.raw`\$\(\[MSBuild\]::GetPathOfFileAbove\(\s*${QUOTE}([^'",()&]+)${QUOTE}\s*(?:,\s*${QUOTE}([^'",()&]*)${QUOTE}\s*)?\)\)`, 'gi');
const FOLDER_ABOVE = new RegExp(String.raw`\$\(\[MSBuild\]::GetDirectoryNameOfFileAbove\(\s*${QUOTE}([^'",()&]*)${QUOTE}\s*,\s*${QUOTE}([^'",()&]+)${QUOTE}\s*\)\)`, 'gi');

/**
 * `xml`, the text of MSBuild file `file`, with MSBuild's two functions that
 * look for a file in the folders above replaced by what `nearest` finds from a
 * folder: null for a file that is nowhere above, undefined where that is not
 * known. Its reserved properties are replaced already.
 */
export function withFilesAbove(xml: string, file: string, nearest: (name: string, dir: string) => string | null | undefined): string {
  const found = (whole: string, name: string, from: string, read: (path: string) => string): string => {
    const at = nearest(name.trim(), pathFrom(folderOf(file), from.trim().replace(/\\/g, '/')).replace(/\/$/, ''));
    return at === undefined ? whole : at === null ? '' : read(`/${at}`);
  };
  return xml
    .replace(FILE_ABOVE, (whole, name: string, from = '') => found(whole, name, from, (p) => p))
    .replace(FOLDER_ABOVE, (whole, from: string, name: string) => found(whole, name, from, folderOf));
}

/** The path in the repository that `written` names from folder `dir`; one from the root starts with `/`. */
export function pathFrom(dir: string, written: string): string {
  return path.posix.join('.', written.startsWith('/') ? written.slice(1) : path.posix.join(dir, written)).replace(/^\/+/, '');
}

/** The one path `written` names from folder `dir`, in lower case, as Windows matches one; null for a wildcard or a path with a part only the build knows. */
export function onePathNamed(written: string, dir: string): string | null {
  return isPattern(written) ? null : pathFrom(dir, written).toLowerCase();
}

/** The one name `written` is, in lower case; null for one with a wildcard or a part only the build knows. */
export function oneName(written: string): string | null {
  return isPattern(written) ? null : written.toLowerCase();
}

/** MSBuild's wildcards are `*`, `?` and `**`; a bracket is a bracket. */
const WILDCARDS = { nocase: true, nobrace: true, nobracket: true, noextglob: true, dot: true } as const;

/**
 * Which files `written`, relative to folder `dir`, names or may name: a path,
 * as Windows matches one; a wildcard, as MSBuild does; and a path with a part
 * only the build knows, by what is written after that part.
 */
export function includeMatcher(written: string, dir: string): (file: string) => boolean {
  const named = onePathNamed(written, dir);
  if (named !== null) return (file) => file.toLowerCase() === named;
  const parts = written.split('/');
  const evaluated = parts.reduce((last, part, i) => (isKnownPath(part) ? last : i), -1);
  if (evaluated === parts.length - 1) return () => true;
  const whole = evaluated < 0 ? pathFrom(dir, written) : ['**', ...parts.slice(evaluated + 1).filter((p) => p !== '..' && p !== '.')].join('/');
  const matches = picomatch(whole, WILDCARDS);
  // Its own second parameter asks for a result object, so it is no callback of an array.
  return (file) => matches(file);
}

/** Whether `name` as a project file writes it may be the name `built`: they are equal but for what only the build knows. */
export function mayBeName(name: string, built: string): boolean {
  if (!isPattern(name) && !isPattern(built)) return name.toLowerCase() === built.toLowerCase();
  const matches = (pattern: string, text: string): boolean => picomatch.isMatch(text, pattern.split(EVALUATED).join('*'), WILDCARDS);
  return isPattern(name) ? isPattern(built) || matches(name, built) : matches(built, name);
}

/** The packages a `paket.references` file names. */
export function paketReferences(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !/^(?:\/\/|#|group\s|file:)/i.test(line)).map((line) => line.split(/\s/)[0]!);
}
