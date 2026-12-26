/**
 * What resolution reads from MSBuild project files (`.fsproj`, `.csproj`,
 * `.props`): the F# compile order, the `<Using>` items, the root namespace and
 * the projects a project references. Each is read from the file's elements by
 * name, wherever they stand, as MSBuild evaluates a project without conditions.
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

/** The elements of `xml` named one of `names` (lower-cased), in document order. Comments and character data hold none. */
export function msbuildElements(xml: string, names: ReadonlySet<string>): MsbuildElement[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const found: MsbuildElement[] = [];
  for (const tag of text.matchAll(START_TAG)) {
    const name = tag[1]!;
    if (!names.has(name.toLowerCase())) continue;
    const attributes = new Map<string, string>();
    for (const a of tag[2]!.matchAll(ATTRIBUTE)) attributes.set(a[1]!.toLowerCase(), withoutEntities(a[2] ?? a[3] ?? ''));
    let inner = '';
    if (tag[3] !== '/') {
      const start = tag.index! + tag[0].length;
      const end = text.toLowerCase().indexOf(`</${name.toLowerCase()}`, start);
      inner = end < 0 ? '' : text.slice(start, end);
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

/** What an item's `Exclude` leaves out of its `Include`, but for what only the build knows. */
function excluded(element: MsbuildElement): string[] {
  return listed(element.attributes.get('exclude') ?? '').filter(isKnownPath);
}

/** Whether an included path names no one file as written: a wildcard, a property, a list of items. */
function isPattern(included: string): boolean {
  return ['*', '?', EVALUATED].some((mark) => included.includes(mark));
}

/** Whether what a list names is known as written, but for wildcards. */
export function isKnownPath(included: string): boolean {
  return !isEvaluated(included);
}

/** The files an item's `Include` names by their paths. */
function includedPaths(element: MsbuildElement): string[] {
  return included(element).filter((i) => !isPattern(i));
}

const COMPILE_ITEMS: ReadonlySet<string> = new Set(['compilebefore', 'compile', 'compileafter']);

/**
 * A project file's compile items, with `/` separators, in the order F#
 * compiles them: `<CompileBefore>`, then `<Compile>`, then `<CompileAfter>`,
 * each in document order, whatever order the element's attributes are in.
 */
export function fsprojCompileItems(xml: string): string[] {
  const groups = new Map<string, string[]>([...COMPILE_ITEMS].map((name) => [name, []]));
  for (const element of msbuildElements(xml, COMPILE_ITEMS)) {
    const left = excluded(element).map((e) => includeMatcher(e, ''));
    groups.get(element.name.toLowerCase())!.push(...includedPaths(element).filter((item) => !left.some((matches) => matches(pathFrom('', item)))));
  }
  return [...groups.get('compilebefore')!, ...groups.get('compile')!, ...groups.get('compileafter')!];
}

/** A compile item that names no one file as written: `Samples/*.fs`, `$(Shared)/Log.fs`, `@(Linked)`. */
export interface CompilePattern {
  pattern: string;
  /** What its `Exclude` leaves out, where that is known as written. */
  except: string[];
}

export function fsprojCompilePatterns(xml: string): CompilePattern[] {
  return msbuildElements(xml, COMPILE_ITEMS).flatMap((element) =>
    included(element).filter(isPattern).map((pattern) => ({ pattern, except: excluded(element) })));
}

/** Whether what a build evaluates (`$(Root)`, `@(Files)`) stands in `text`. */
function isEvaluated(text: string): boolean {
  return text.includes(EVALUATED);
}

/**
 * `xml`, the text of MSBuild file `file` as project `project` reads it (both
 * by their paths in the repository), with the properties MSBuild sets by
 * itself replaced by their values. A folder is a path from the repository's
 * root, written with a leading `/`.
 */
export function withReservedProperties(xml: string, file: string, project: string): string {
  const folder = (p: string): string => (p.includes('/') ? `/${p.slice(0, p.lastIndexOf('/'))}/` : '/');
  const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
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
  const own = path.posix.dirname(file);
  const found = (whole: string, name: string, from: string, read: (path: string) => string): string => {
    const at = nearest(name.trim(), pathFrom(own === '.' ? '' : own, from.trim().replace(/\\/g, '/')).replace(/\/$/, ''));
    return at === undefined ? whole : at === null ? '' : read(`/${at}`);
  };
  return xml
    .replace(FILE_ABOVE, (whole, name: string, from = '') => found(whole, name, from, (p) => p))
    .replace(FOLDER_ABOVE, (whole, from: string, name: string) => found(whole, name, from, (p) => p.slice(0, p.lastIndexOf('/'))));
}

/** The path in the repository that `written` names from folder `dir`; one from the root starts with `/`. */
export function pathFrom(dir: string, written: string): string {
  return path.posix.join('.', written.startsWith('/') ? written.slice(1) : path.posix.join(dir, written)).replace(/^\/+/, '');
}

/** MSBuild's wildcards are `*`, `?` and `**`; a bracket is a bracket. */
const WILDCARDS = { nocase: true, nobrace: true, nobracket: true, noextglob: true, dot: true } as const;

/**
 * Which files `written`, relative to folder `dir`, names or may name: a path,
 * as Windows matches one; a wildcard, as MSBuild does; and a path with a part
 * only the build knows, by what is written after that part.
 */
export function includeMatcher(written: string, dir: string): (file: string) => boolean {
  if (!isPattern(written)) {
    const named = pathFrom(dir, written).toLowerCase();
    return (file) => file.toLowerCase() === named;
  }
  const parts = written.split('/');
  const evaluated = parts.reduce((last, part, i) => (isEvaluated(part) ? i : last), -1);
  if (evaluated === parts.length - 1) return () => true;
  const whole = evaluated < 0 ? pathFrom(dir, written) : ['**', ...parts.slice(evaluated + 1).filter((p) => p !== '..' && p !== '.')].join('/');
  const matches = picomatch(whole, WILDCARDS);
  // Its own second parameter asks for a result object, so it is no callback of an array.
  return (file) => matches(file);
}

/** A `<Using Include="X" [Static="true"] [Alias="A"] />` item: the `global using` directive it stands for. */
export interface MsbuildUsing {
  /** The namespace or type `Include` names, by its full path: `Shop.Model`. */
  path: string;
  alias: string | null;
  isStatic: boolean;
}

/** The `<Using>` items of an MSBuild file. */
export function msbuildUsings(xml: string): MsbuildUsing[] {
  const usings: MsbuildUsing[] = [];
  for (const element of msbuildElements(xml, new Set(['using']))) {
    const include = element.attributes.get('include')?.trim();
    if (include === undefined || include === '') continue;
    usings.push({
      path: include,
      alias: element.attributes.get('alias')?.trim() || null,
      isStatic: element.attributes.get('static')?.trim().toLowerCase() === 'true',
    });
  }
  return usings;
}

/** What a project's `<RootNamespace>` says, `''` when it is written empty; null where the project has none. */
export function msbuildRootNamespace(xml: string): string | null {
  const named = msbuildElements(xml, new Set(['rootnamespace'])).map((e) => e.text.trim()).filter((t) => /^[\w.]*$/.test(t));
  return named.length > 0 ? named[named.length - 1]! : null;
}

/** The project files a project's `<ProjectReference>` items name, relative to its folder, with `/` separators. */
export function msbuildProjectReferences(xml: string): string[] {
  return msbuildElements(xml, new Set(['projectreference'])).flatMap(includedPaths);
}

/** The `<ProjectReference>` items with a part only the build knows: `$(Root)/Shop/Shop.fsproj`. */
export function msbuildProjectReferencePatterns(xml: string): string[] {
  return msbuildElements(xml, new Set(['projectreference'])).flatMap(included).filter(isPattern);
}

/** The assemblies and packages a project references by name: `<PackageReference Include="Expecto" />`, `<Reference Include="Shop, Version=1.0" />`. */
export function msbuildNamedReferences(xml: string): string[] {
  const named = msbuildElements(xml, new Set(['packagereference', 'reference'])).flatMap(included).map((name) => name.split(',')[0]!.trim());
  const files = msbuildElements(xml, new Set(['hintpath'])).flatMap((e) => listed(e.text));
  // One given by a path is the assembly in that file.
  return [...named, ...files].map((name) => name.slice(name.lastIndexOf('/') + 1).replace(/\.dll$/i, ''));
}

/** The files an MSBuild file imports, as `<Import>` names them. */
export function msbuildImports(xml: string): string[] {
  return msbuildElements(xml, new Set(['import'])).flatMap((e) => listed(e.attributes.get('project') ?? ''));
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

/** The names a project gives what it builds: its `<AssemblyName>` and `<PackageId>`. */
export function msbuildOutputNames(xml: string): string[] {
  return msbuildElements(xml, new Set(['assemblyname', 'packageid'])).flatMap((e) => listed(e.text));
}

/**
 * The assemblies a project shows its `internal` declarations to: its
 * `<InternalsVisibleTo>` items, and the attribute written as an
 * `<AssemblyAttribute>` with the assembly as its first parameter.
 */
export function msbuildFriends(xml: string): string[] {
  const attributes = msbuildElements(xml, new Set(['assemblyattribute'])).filter((e) => included(e).some((name) => /(?:^|\.)InternalsVisibleTo(?:Attribute)?$/.test(name)));
  return [
    ...msbuildElements(xml, new Set(['internalsvisibleto'])).flatMap(included),
    ...attributes.flatMap((e) => msbuildElements(e.text, new Set(['_parameter1']))).flatMap((e) => listed(e.text)),
  ].map((name) => name.split(',')[0]!.trim());
}

/** What resolution reads from a project file, as text: what a sync compares to tell whether it changed. */
export function msbuildDigestText(xml: string): string {
  return [
    ...fsprojCompileItems(xml),
    '',
    ...msbuildUsings(xml).map((u) => `${u.isStatic ? 'static ' : ''}${u.alias === null ? '' : `${u.alias} = `}${u.path}`),
    '',
    JSON.stringify(msbuildRootNamespace(xml)),
    '',
    ...msbuildProjectReferences(xml),
    '',
    ...fsprojCompilePatterns(xml).map(({ pattern, except }) => [pattern, ...except].join(' - ')),
    ...msbuildProjectReferencePatterns(xml),
    ...msbuildNamedReferences(xml),
    ...msbuildOutputNames(xml),
    ...msbuildImports(xml),
    '',
    ...msbuildFriends(xml),
  ].join('\n');
}
