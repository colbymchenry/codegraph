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

const START_TAG = /<([A-Za-z][\w.-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The elements of `xml` named one of `names` (lower-cased), in document order. Comments and character data hold none. */
export function msbuildElements(xml: string, names: ReadonlySet<string>): MsbuildElement[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const found: MsbuildElement[] = [];
  for (const tag of text.matchAll(START_TAG)) {
    const name = tag[1]!;
    if (!names.has(name.toLowerCase())) continue;
    const attributes = new Map<string, string>();
    for (const a of tag[2]!.matchAll(ATTRIBUTE)) attributes.set(a[1]!.toLowerCase(), a[2] ?? a[3] ?? '');
    let inner = '';
    if (tag[3] !== '/') {
      const start = tag.index! + tag[0].length;
      const end = text.toLowerCase().indexOf(`</${name.toLowerCase()}`, start);
      inner = end < 0 ? '' : text.slice(start, end);
    }
    found.push({ name, attributes, text: inner });
  }
  return found;
}

/** What an item's `Include` lists, with `/` separators: `A.fs;B.fs` lists two. */
function included(element: MsbuildElement): string[] {
  return (element.attributes.get('include') ?? '').split(';').map((i) => i.trim().replace(/\\/g, '/')).filter((i) => i !== '');
}

/** Whether an included path names no one file as written: a wildcard, a property, a list of items. */
function isPattern(included: string): boolean {
  return ['*', '?', '$(', '@(', '%('].some((mark) => included.includes(mark));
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
  for (const element of msbuildElements(xml, COMPILE_ITEMS)) groups.get(element.name.toLowerCase())!.push(...includedPaths(element));
  return [...groups.get('compilebefore')!, ...groups.get('compile')!, ...groups.get('compileafter')!];
}

/** The compile items that name no one file as written: `Samples/*.fs`, `$(Shared)/Log.fs`, `@(Linked)`. */
export function fsprojCompilePatterns(xml: string): string[] {
  return msbuildElements(xml, COMPILE_ITEMS).flatMap(included).filter(isPattern);
}

/** Whether what a build evaluates (`$(Root)`, `@(Files)`) stands in `text`. */
function isEvaluated(text: string): boolean {
  return ['$(', '@(', '%('].some((mark) => text.includes(mark));
}

/** MSBuild's wildcards are `*`, `?` and `**`; a bracket is a bracket. */
const WILDCARDS = { nocase: true, nobrace: true, nobracket: true, noextglob: true, dot: true } as const;

/**
 * Whether `pattern`, relative to folder `dir`, may name `file`: as MSBuild
 * matches its wildcards, and of a path with a part only the build knows, by
 * what is written after that part.
 */
export function mayInclude(pattern: string, dir: string, file: string): boolean {
  const parts = pattern.split('/');
  const evaluated = parts.reduce((last, part, i) => (isEvaluated(part) ? i : last), -1);
  if (evaluated === parts.length - 1) return true;
  const whole = evaluated < 0 ? path.posix.join(dir, pattern)
    : ['**', ...parts.slice(evaluated + 1).filter((p) => p !== '..' && p !== '.')].join('/');
  return picomatch.isMatch(file, whole, WILDCARDS);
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
  return msbuildElements(xml, new Set(['packagereference', 'reference'])).flatMap(included).map((name) => name.split(',')[0]!.trim());
}

/** The names a project gives what it builds: its `<AssemblyName>` and `<PackageId>`. */
export function msbuildOutputNames(xml: string): string[] {
  return msbuildElements(xml, new Set(['assemblyname', 'packageid'])).map((e) => e.text.trim()).filter((name) => name !== '' && !isEvaluated(name));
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
    ...fsprojCompilePatterns(xml),
    ...msbuildProjectReferencePatterns(xml),
    ...msbuildNamedReferences(xml),
    ...msbuildOutputNames(xml),
  ].join('\n');
}
