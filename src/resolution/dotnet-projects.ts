/**
 * The MSBuild projects of a .NET repository, as far as C# and Razor names of
 * F# declarations depend on them: which project a C# or Razor file belongs
 * to and what that project brings into every file (`<Using>`, the root
 * namespace), which F# projects compile an F# file, and which projects a
 * project references. A C# compilation sees the declarations of the
 * assemblies it references, directly or through a referenced project, and no
 * others.
 */

import * as fs from 'fs';
import * as path from 'path';
import { buildDefaultIgnore } from '../extraction';
import {
  fsprojCompileItems, fsprojCompilePatterns, includeMatcher, isKnownPath, mayBeName, msbuildImports, msbuildNamedReferences, msbuildOutputNames,
  msbuildProjectReferencePatterns, msbuildProjectReferences, msbuildRootNamespace, msbuildUsings, paketReferences, pathFrom, withFilesAbove, withReservedProperties,
  type MsbuildUsing,
} from './msbuild';
import type { ResolutionContext } from './types';

/** What an MSBuild project says about the names its C# and Razor files can write. */
export interface DotnetProject {
  /** The nearest `.csproj` at or above a file, project-relative; null with none. */
  file: string | null;
  /** The folder of `file`, project-relative (`''` for the repository root); null with none. */
  dir: string | null;
  /** The namespace a file at the project's top is in when it names none. */
  rootNamespace: string;
  /** The `<Using>` items of the project and of the `.props` files above it. */
  usings: MsbuildUsing[];
}

interface ProjectIndex {
  /** By folder, project-relative. */
  projects: Map<string, DotnetProject>;
  /** The F# projects that compile each F# file. */
  compiledBy: Map<string, Compilers> | null;
  /** The names of what each `.fsproj` file builds, as written. */
  builds: Map<string, string[]> | null;
  /** The projects that build what a name refers to, by the name. */
  buildersOf: Map<string, readonly string[]>;
  /** Every MSBuild file of the repository, project-relative. */
  msbuildFiles: readonly string[] | null;
  /** The files each project file is read with. */
  parts: Map<string, readonly ProjectPart[]>;
  /** Each project file and those it references, directly or through another: true for one it is known to. */
  referenced: Map<string, ReadonlyMap<string, boolean>>;
  /** Each project file's text. */
  texts: Map<string, string>;
  /** The root namespace of the VB.NET project the files of each folder belong to. */
  vbRoots: Map<string, string>;
}

/** An MSBuild file as a project reads it. */
interface ProjectPart {
  file: string;
  /** Its text, with the properties MSBuild sets by itself replaced by their values. */
  xml: string;
  /** False for one only the build knows to be imported. */
  isKnown: boolean;
}

/** The projects that compile a file. */
interface Compilers {
  /** Those whose items name it. */
  known: Set<string>;
  /** Those with an item only the build can read, which may. */
  possible: Set<string>;
}

const INDEXES = new WeakMap<ResolutionContext, ProjectIndex>();

function indexOf(context: ResolutionContext): ProjectIndex {
  let index = INDEXES.get(context);
  if (!index) INDEXES.set(context, (index = { projects: new Map(), compiledBy: null, builds: null, buildersOf: new Map(), msbuildFiles: null, parts: new Map(), referenced: new Map(), texts: new Map(), vbRoots: new Map() }));
  return index;
}

/** Forget what was read from project files; called when the resolver drops its caches. */
export function clearDotnetProjects(context: ResolutionContext): void {
  INDEXES.delete(context);
}

function listDir(root: string, dir: string): string[] {
  try {
    return fs.readdirSync(path.join(root, dir));
  } catch {
    return [];
  }
}

function projectText(file: string, context: ResolutionContext): string {
  const index = indexOf(context);
  let text = index.texts.get(file);
  if (text === undefined) {
    try {
      text = fs.readFileSync(path.join(context.getProjectRoot(), file), 'utf8');
    } catch {
      text = '';
    }
    index.texts.set(file, text);
  }
  return text;
}

function joinRelative(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

function parentDir(dir: string): string {
  return dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
}

/** The folder of a project-relative file. */
function dirOf(file: string): string {
  return file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
}

/** The project the files of folder `dir` (project-relative) belong to. */
export function dotnetProjectOf(dir: string, context: ResolutionContext): DotnetProject {
  const projects = indexOf(context).projects;
  const key = dir === '.' ? '' : dir;
  const cached = projects.get(key);
  if (cached) return cached;
  const root = context.getProjectRoot();
  const parent = key === '' ? null : dotnetProjectOf(parentDir(key), context);
  const entries = listDir(root, key).sort();
  const usings = [...(parent?.usings ?? [])];
  for (const entry of entries) if (/\.props$/i.test(entry)) usings.push(...msbuildUsings(projectText(joinRelative(key, entry), context)));
  const csproj = entries.find((e) => /\.csproj$/i.test(e));
  let project: DotnetProject;
  if (csproj !== undefined) {
    const file = joinRelative(key, csproj);
    const xml = projectText(file, context);
    usings.push(...msbuildUsings(xml));
    const rootNamespace = msbuildRootNamespace(xml) ?? csproj.replace(/\.csproj$/i, '').replace(/[^\w.]/g, '_');
    project = { file, dir: key, rootNamespace, usings };
  } else {
    project = { file: parent?.file ?? null, dir: parent?.dir ?? null, rootNamespace: parent?.rootNamespace ?? '', usings };
  }
  projects.set(key, project);
  return project;
}

/** The namespace everything VB.NET file `file` declares is inside: its project's root namespace, else the project's name; `''` outside any project. */
export function vbRootNamespace(file: string, context: ResolutionContext): string {
  const roots = indexOf(context).vbRoots;
  const rootOf = (dir: string): string => {
    let root = roots.get(dir);
    if (root === undefined) {
      const project = listDir(context.getProjectRoot(), dir).sort().find((e) => /\.vbproj$/i.test(e));
      root = project !== undefined ? (msbuildRootNamespace(projectText(joinRelative(dir, project), context)) ?? project.replace(/\.vbproj$/i, ''))
        : dir === '' ? '' : rootOf(parentDir(dir));
      roots.set(dir, root);
    }
    return root;
  };
  return rootOf(dirOf(file));
}

/** The namespace Razor gives a component in folder `dir` that no `@namespace` names: the project's root namespace, then the folders below the project. */
export function razorRootNamespace(dir: string, context: ResolutionContext): string {
  const project = dotnetProjectOf(dir, context);
  if (project.dir === null) return '';
  const below = dir === project.dir ? '' : dir.slice(project.dir === '' ? 0 : project.dir.length + 1);
  const folders = below === '' ? [] : below.split('/').map((f) => f.replace(/[^\w]/g, '_'));
  return [project.rootNamespace, ...folders].filter((p) => p !== '').join('.');
}

/** Every `.fsproj` file of the repository, project-relative, but for those in folders the index leaves out. */
export function fsharpProjectFiles(root: string): string[] {
  return msbuildFilesIn(root).filter((file) => /\.fsproj$/i.test(file));
}

/** Files that are MSBuild's by their extension: a project, or what one imports. */
const MSBUILD_FILE = /\.(?:fsproj|csproj|vbproj|proj|props|targets|projitems)$/i;
const PROJECT_FILE = /\.(?:fsproj|csproj|vbproj)$/i;

/** `msbuildFilesIn` the repository, read once per context. */
function msbuildFiles(context: ResolutionContext): readonly string[] {
  const index = indexOf(context);
  return (index.msbuildFiles ??= msbuildFilesIn(context.getProjectRoot()));
}

/** Every MSBuild file of the repository, project-relative, but for those in folders the index leaves out. */
function msbuildFilesIn(root: string): string[] {
  const ignored = buildDefaultIgnore(root);
  const found: string[] = [];
  const pending = [''];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = joinRelative(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !ignored.ignores(`${rel}/`)) pending.push(rel);
      } else if (MSBUILD_FILE.test(entry.name)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
}

/** The files `written` names from folder `dir`, of `files`, or may name where only the build knows; paths match as Windows matches them. */
function namedFrom(dir: string, written: string, files: readonly string[]): string[] {
  return files.filter(includeMatcher(written, dir));
}

/** The file `name` in folder `dir` or the nearest one above that holds it, of `files`. */
function nearestAbove(name: string, dir: string, files: readonly string[]): string | null {
  const found = files.find((f) => f.toLowerCase() === joinRelative(dir, name).toLowerCase());
  return found ?? (dir === '' ? null : nearestAbove(name, parentDir(dir), files));
}

/**
 * The files project file `project` is read with: itself, the nearest
 * `Directory.Build.props` and `Directory.Build.targets` above it, and what
 * each imports. An import from outside the repository is not among them.
 */
function partsOf(project: string, context: ResolutionContext): readonly ProjectPart[] {
  const index = indexOf(context);
  const cached = index.parts.get(project);
  if (cached) return cached;
  const files = msbuildFiles(context);
  const parts = new Map<string, ProjectPart>();
  const pending: Array<{ file: string; isKnown: boolean }> = [{ file: project, isKnown: true }];
  for (const name of ['directory.build.props', 'directory.build.targets']) {
    const found = nearestAbove(name, dirOf(project), files);
    if (found !== null) pending.push({ file: found, isKnown: true });
  }
  while (pending.length > 0) {
    const { file, isKnown } = pending.pop()!;
    const read = parts.get(file);
    if (read && (read.isKnown || !isKnown)) continue;
    const xml = withFilesAbove(withReservedProperties(projectText(file, context), file, project), file,
      (name, dir) => (MSBUILD_FILE.test(name) ? nearestAbove(name, dir, files) : undefined));
    parts.set(file, { file, xml, isKnown });
    for (const written of msbuildImports(xml)) {
      const direct = pathFrom(dirOf(file), written).toLowerCase();
      for (const imported of namedFrom(dirOf(file), written, files)) {
        // What a project imports is written to be: a project only where one is named.
        if (!PROJECT_FILE.test(imported) || PROJECT_FILE.test(written)) pending.push({ file: imported, isKnown: isKnown && imported.toLowerCase() === direct });
      }
    }
  }
  const all = [...parts.values()];
  index.parts.set(project, all);
  return all;
}

/** The F# projects that compile each F# file, by the items of every project file. */
function compiledBy(context: ResolutionContext): Map<string, Compilers> {
  const index = indexOf(context);
  if (index.compiledBy) return index.compiledBy;
  const byFile = new Map<string, Compilers>();
  const compilersOf = (file: string): Compilers => {
    let compilers = byFile.get(file);
    if (!compilers) byFile.set(file, (compilers = { known: new Set(), possible: new Set() }));
    return compilers;
  };
  const files = context.getFilePathsOfLanguage?.('fsharp') ?? [];
  const byName = new Map(files.map((f) => [f.toLowerCase(), f]));
  for (const project of files.length > 0 ? msbuildFiles(context).filter((f) => /\.fsproj$/i.test(f)) : []) {
    // An item is named from the project's folder, whichever file it is written in.
    const dir = dirOf(project);
    for (const { xml, isKnown } of partsOf(project, context)) {
      for (const item of fsprojCompileItems(xml)) {
        const file = byName.get(pathFrom(dir, item).toLowerCase());
        if (file !== undefined) compilersOf(file)[isKnown ? 'known' : 'possible'].add(project);
      }
      for (const pattern of fsprojCompilePatterns(xml)) for (const file of namedFrom(dir, pattern, files)) compilersOf(file).possible.add(project);
    }
  }
  index.compiledBy = byFile;
  return byFile;
}

/** The F# projects that build, or may build, an assembly or a package named `name`. */
function projectsBuilding(name: string, context: ResolutionContext): readonly string[] {
  const index = indexOf(context);
  index.builds ??= new Map(msbuildFiles(context).filter((f) => /\.fsproj$/i.test(f)).map((project) => {
    const file = project.slice(project.lastIndexOf('/') + 1).replace(/\.fsproj$/i, '');
    return [project, [file, ...partsOf(project, context).flatMap(({ xml }) => msbuildOutputNames(xml))]];
  }));
  let builders = index.buildersOf.get(name);
  if (!builders) {
    builders = [...index.builds].filter(([, names]) => names.some((built) => mayBeName(name, built))).map(([project]) => project);
    index.buildersOf.set(name, builders);
  }
  return builders;
}

/** The `paket.references` file that lists the packages of project file `project`. */
function paketFileOf(project: string): string {
  return joinRelative(dirOf(project), 'paket.references');
}

/** Project file `project` and every project it references or may reference, directly or through another: true for one it is known to. */
function referencedFrom(project: string, context: ResolutionContext): ReadonlyMap<string, boolean> {
  const index = indexOf(context);
  const cached = index.referenced.get(project);
  if (cached) return cached;
  const projects = msbuildFiles(context).filter((f) => PROJECT_FILE.test(f));
  const seen = new Map<string, boolean>();
  const pending = [{ project, isKnown: true }];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next.project) && (seen.get(next.project) === true || !next.isKnown)) continue;
    seen.set(next.project, next.isKnown);
    for (const { xml, isKnown } of partsOf(next.project, context)) {
      for (const written of [...msbuildProjectReferences(xml), ...msbuildProjectReferencePatterns(xml)]) {
        for (const named of namedFrom(dirOf(next.project), written, projects)) pending.push({ project: named, isKnown: next.isKnown && isKnown && isKnownPath(written) });
      }
      for (const name of new Set(msbuildNamedReferences(xml))) {
        for (const builder of projectsBuilding(name, context)) pending.push({ project: builder, isKnown: next.isKnown && isKnown && isKnownPath(name) });
      }
    }
    for (const name of paketReferences(projectText(paketFileOf(next.project), context))) {
      for (const builder of projectsBuilding(name, context)) pending.push({ project: builder, isKnown: next.isKnown });
    }
  }
  index.referenced.set(project, seen);
  return seen;
}

/**
 * Whether the C# or Razor code of file `from` can see what F# file `fsharpFile`
 * declares: its project references a project that compiles the file. Where
 * the code is in no project, or no project compiles the F# file, nothing says
 * which assemblies meet, and it can.
 */
export function isFsharpFileVisibleFrom(fsharpFile: string, from: string, context: ResolutionContext): boolean {
  const project = dotnetProjectOf(dirOf(from), context).file;
  if (project === null) return true;
  const owners = compiledBy(context).get(fsharpFile);
  if (!owners) return true;
  const seen = referencedFrom(project, context);
  return [...owners.known, ...owners.possible].some((owner) => seen.has(owner));
}

/** Whether one file sees what another declares: `possible` where only the build knows. */
export type Sight = 'known' | 'possible' | 'none';

/**
 * Whether F# file `from` sees what F# file `fsharpFile` declares: a project
 * that compiles the one is, or references, a project that compiles the other.
 * Where no project compiles one of them, nothing says which assemblies meet;
 * but a script is only for scripts, not for what a project compiles.
 */
export function sightOfFsharp(fsharpFile: string, from: string, context: ResolutionContext): Sight {
  if (fsharpFile === from) return 'known';
  const [declaring, using] = [compiledBy(context).get(fsharpFile), compiledBy(context).get(from)];
  if (!declaring) return /\.fsx$/i.test(fsharpFile) && using && using.known.size > 0 ? 'none' : 'possible';
  if (!using) return 'possible';
  const sight = (users: ReadonlySet<string>, owners: ReadonlySet<string>): Sight => {
    const met = [...users].flatMap((project) => {
      const seen = referencedFrom(project, context);
      return [...owners].map((owner) => seen.get(owner));
    });
    return met.includes(true) ? 'known' : met.includes(false) ? 'possible' : 'none';
  };
  const certain = sight(using.known, declaring.known);
  if (certain !== 'none') return certain;
  // That one project may compile both says nothing of either.
  return sight(using.possible, declaring.known) !== 'none' || sight(using.known, declaring.possible) !== 'none' ? 'possible' : 'none';
}

/**
 * The project files that decide what C# and Razor code sees of F#, and where
 * F# sees VB.NET code, project-relative: the `.csproj`, `.vbproj` and
 * `.props` files in the folders at and above each C#, Razor and VB.NET file,
 * and every project file with what it imports.
 */
export function dotnetProjectFiles(context: ResolutionContext): string[] {
  const root = context.getProjectRoot();
  // Read afresh: a sync asks after files came or went.
  clearDotnetProjects(context);
  const out = new Set<string>();
  const seenDirs = new Set<string>();
  const files = (['csharp', 'razor', 'vbnet'] as const).flatMap((language) => context.getFilePathsOfLanguage?.(language) ?? []);
  for (const file of files) {
    for (let dir = dirOf(file); !seenDirs.has(dir); dir = parentDir(dir)) {
      seenDirs.add(dir);
      for (const entry of listDir(root, dir)) if (/\.(csproj|vbproj|props)$/i.test(entry)) out.add(joinRelative(dir, entry));
      if (dir === '') break;
    }
  }
  // What an F# file sees is read from its projects, what they are read with, and the projects those reference.
  for (const project of msbuildFiles(context).filter((f) => PROJECT_FILE.test(f))) {
    for (const part of partsOf(project, context)) out.add(part.file);
    const paket = paketFileOf(project);
    if (fs.existsSync(path.join(root, paket))) out.add(paket);
  }
  return [...out];
}
