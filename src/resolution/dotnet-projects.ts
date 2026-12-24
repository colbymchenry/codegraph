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
  fsprojCompileItems, fsprojCompilePatterns, mayInclude, msbuildNamedReferences, msbuildOutputNames, msbuildProjectReferencePatterns,
  msbuildProjectReferences, msbuildRootNamespace, msbuildUsings, type MsbuildUsing,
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
  /** The `.fsproj` files by the names of what they build, lower-cased. */
  builds: Map<string, string[]> | null;
  /** Each project file and those it references, directly or through another. */
  referenced: Map<string, ReadonlySet<string>>;
  /** Each project file's text. */
  texts: Map<string, string>;
  /** The root namespace of the VB.NET project the files of each folder belong to. */
  vbRoots: Map<string, string>;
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
  if (!index) INDEXES.set(context, (index = { projects: new Map(), compiledBy: null, builds: null, referenced: new Map(), texts: new Map(), vbRoots: new Map() }));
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
      } else if (/\.fsproj$/i.test(entry.name)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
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
  for (const project of files.length > 0 ? fsharpProjectFiles(context.getProjectRoot()) : []) {
    const dir = dirOf(project);
    const xml = projectText(project, context);
    for (const item of fsprojCompileItems(xml)) compilersOf(path.posix.normalize(joinRelative(dir, item))).known.add(project);
    for (const pattern of fsprojCompilePatterns(xml)) {
      for (const file of files) if (mayInclude(pattern, dir, file)) compilersOf(file).possible.add(project);
    }
  }
  index.compiledBy = byFile;
  return byFile;
}

/** The F# projects that build an assembly or a package named `name`. */
function projectsBuilding(name: string, context: ResolutionContext): readonly string[] {
  const index = indexOf(context);
  if (!index.builds) {
    index.builds = new Map();
    for (const project of fsharpProjectFiles(context.getProjectRoot())) {
      const file = project.slice(project.lastIndexOf('/') + 1).replace(/\.fsproj$/i, '');
      for (const built of new Set([file, ...msbuildOutputNames(projectText(project, context))].map((n) => n.toLowerCase()))) {
        index.builds.set(built, [...(index.builds.get(built) ?? []), project]);
      }
    }
  }
  return index.builds.get(name.toLowerCase()) ?? [];
}

/** Project file `project` and every project it references, directly or through a referenced one. */
function referencedFrom(project: string, context: ResolutionContext): ReadonlySet<string> {
  const index = indexOf(context);
  const cached = index.referenced.get(project);
  if (cached) return cached;
  const seen = new Set<string>();
  const pending = [project];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    const [dir, xml] = [dirOf(next), projectText(next, context)];
    for (const reference of msbuildProjectReferences(xml)) pending.push(path.posix.normalize(joinRelative(dir, reference)));
    for (const name of msbuildNamedReferences(xml)) pending.push(...projectsBuilding(name, context));
    for (const pattern of msbuildProjectReferencePatterns(xml)) {
      const file = pattern.slice(pattern.lastIndexOf('/') + 1);
      pending.push(...projectsBuilding(file.replace(/\.fsproj$/i, ''), context));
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

/**
 * Whether F# file `from` can see what F# file `fsharpFile` declares: a project
 * that compiles the one is, or references, a project that compiles the other.
 * Where no project compiles one of them (a script), nothing says which
 * assemblies meet, and it can.
 */
export function isFsharpFileSeenByFsharp(fsharpFile: string, from: string, context: ResolutionContext): boolean {
  if (fsharpFile === from) return true;
  const [declaring, using] = [compiledBy(context).get(fsharpFile), compiledBy(context).get(from)];
  if (!declaring || !using) return true;
  const meet = (users: ReadonlySet<string>, owners: ReadonlySet<string>): boolean => [...users].some((project) => {
    const seen = referencedFrom(project, context);
    return [...owners].some((owner) => seen.has(owner));
  });
  // That one project may compile both says nothing of either.
  return meet(using.known, declaring.known) || meet(using.possible, declaring.known) || meet(using.known, declaring.possible);
}

/**
 * The project files that decide what C# and Razor code sees of F#, and where
 * F# sees VB.NET code, project-relative: the `.csproj`, `.vbproj` and
 * `.props` files in the folders at and above each C#, Razor and VB.NET file. The `.fsproj` files are F#'s own
 * (`fsharpConfigFiles`).
 */
export function dotnetProjectFiles(context: ResolutionContext): string[] {
  const root = context.getProjectRoot();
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
  return [...out];
}
