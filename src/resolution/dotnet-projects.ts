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
import { friendAssemblies } from '../extraction/fsharp-lexer';
import {
  folderOf, inCompileOrder, includeMatcher, isKnownPath, mayBeName, oneName, onePathNamed, paketReferences, pathFrom, readMsbuild, withFilesAbove, withReservedProperties,
  type CompileItems, type MsbuildFile, type MsbuildUsing,
} from './msbuild';
import { groupedBy } from './grouped';
import { clearProjectMemos, oncePer, oncePerName, oncePerProject } from './project-memo';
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

/** A project a project file references: `isKnown` false where only the build knows that it does. */
interface ProjectReference {
  project: string;
  isKnown: boolean;
}

/** A name a project gives what it builds. */
interface Built {
  project: string;
  name: string;
}

interface Builds {
  /** The names known as written, in lower case. */
  named: ReadonlyMap<string, readonly Built[]>;
  /** Those with a part only the build knows. */
  written: readonly Built[];
}

/**
 * How sure a project is to be read with a file, the surest last: `possible`
 * where only the build knows which file is named, `conditional` where it is
 * named and the build decides whether it is read.
 */
const CERTAINTIES = ['possible', 'conditional', 'certain'] as const;
type Certainty = (typeof CERTAINTIES)[number];

/** An MSBuild file as a project reads it. */
interface ProjectPart {
  says: MsbuildFile;
  certainty: Certainty;
}

/** Compile items as a project reads them, from the file `from`. */
interface ProjectItems extends CompileItems {
  from: string;
  certainty: Certainty;
}

interface ProjectRead {
  parts: readonly ProjectPart[];
  /** In the order MSBuild reads them: what a file imports stands where it imports it. */
  items: readonly ProjectItems[];
}

/** The files a project compiles, by their place among them. */
export type CompileOrder = ReadonlyMap<string, number>;

/** The projects that compile a file. */
interface Compilers {
  /** Those whose items name it. */
  known: Set<string>;
  /** Those with an item only the build can read, which may. */
  possible: Set<string>;
}

function listDir(root: string, dir: string): string[] {
  try {
    return fs.readdirSync(path.join(root, dir));
  } catch {
    return [];
  }
}

/** The text of a file; `''` for one that cannot be read. */
function textAt(fullPath: string): string {
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch {
    return '';
  }
}

const readText = (file: string, context: ResolutionContext): string => textAt(path.join(context.getProjectRoot(), file));

/** What a project file says, read by itself. */
const projectFile = oncePerName((file, context) => readMsbuild(readText(file, context)));

function joinRelative(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/** The project the files of folder `dir` (project-relative) belong to. */
export const dotnetProjectOf = oncePerName((dir, context): DotnetProject => {
  const root = context.getProjectRoot();
  const parent = dir === '' ? null : dotnetProjectOf(folderOf(dir), context);
  const entries = listDir(root, dir).sort();
  const usings = [...(parent?.usings ?? [])];
  for (const entry of entries) if (/\.props$/i.test(entry)) usings.push(...projectFile(joinRelative(dir, entry), context).usings);
  const csproj = entries.find((e) => /\.csproj$/i.test(e));
  if (csproj === undefined) return { file: parent?.file ?? null, dir: parent?.dir ?? null, rootNamespace: parent?.rootNamespace ?? '', usings };
  const file = joinRelative(dir, csproj);
  const says = projectFile(file, context);
  usings.push(...says.usings);
  const rootNamespace = says.rootNamespace ?? csproj.replace(/\.csproj$/i, '').replace(/[^\w.]/g, '_');
  return { file, dir, rootNamespace, usings };
});

/** The root namespace of the VB.NET project the files of folder `dir` belong to; `''` outside any. */
const vbRootOf = oncePerName((dir, context): string => {
  const project = listDir(context.getProjectRoot(), dir).sort().find((e) => /\.vbproj$/i.test(e));
  if (project !== undefined) return projectFile(joinRelative(dir, project), context).rootNamespace ?? project.replace(/\.vbproj$/i, '');
  return dir === '' ? '' : vbRootOf(folderOf(dir), context);
});

/** The namespace everything VB.NET file `file` declares is inside: its project's root namespace, else the project's name; `''` outside any project. */
export function vbRootNamespace(file: string, context: ResolutionContext): string {
  return vbRootOf(folderOf(file), context);
}

/** The namespace Razor gives a component in folder `dir` that no `@namespace` names: the project's root namespace, then the folders below the project. */
export function razorRootNamespace(dir: string, context: ResolutionContext): string {
  const project = dotnetProjectOf(dir, context);
  if (project.dir === null) return '';
  const below = dir === project.dir ? '' : dir.slice(project.dir === '' ? 0 : project.dir.length + 1);
  const folders = below === '' ? [] : below.split('/').map((f) => f.replace(/[^\w]/g, '_'));
  return [project.rootNamespace, ...folders].filter((p) => p !== '').join('.');
}

/** Files that are MSBuild's by their extension: a project, or what one imports. */
const MSBUILD_FILE = /\.(?:fsproj|csproj|vbproj|proj|props|targets|projitems)$/i;
const PROJECT_FILE = /\.(?:fsproj|csproj|vbproj)$/i;

const PAKET_FILE = /(?:^|\/)paket\.references$/i;

/** Whether `file` is one a .NET project is read from (see `dotnetProjectFiles`). */
export function isDotnetProjectFile(file: string): boolean {
  return MSBUILD_FILE.test(file) || PAKET_FILE.test(file);
}

/** What resolution reads from the project file at `fullPath`, by itself: what a sync compares to tell whether it changed. */
export function dotnetProjectDigestText(fullPath: string): string {
  const text = textAt(fullPath);
  const name = path.basename(fullPath);
  return JSON.stringify(PAKET_FILE.test(name) ? paketReferences(text) : readMsbuild(withReservedProperties(text, name, name)));
}

/** Every MSBuild file of the repository, project-relative, but for those in folders the index leaves out. */
const msbuildFiles = oncePerProject((context): readonly string[] => {
  const root = context.getProjectRoot();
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
});

const fsharpProjects = oncePerProject((context) => msbuildFiles(context).filter((f) => /\.fsproj$/i.test(f)));

/** The files `written` names from folder `dir`, of `files`, or may name where only the build knows; paths match as Windows matches them. */
function namedFrom(dir: string, written: string, files: readonly string[]): string[] {
  return files.filter(includeMatcher(written, dir));
}

/** The MSBuild files by path in lower case: more than one where they differ in case alone. */
const msbuildByPath = oncePerProject((context) => groupedBy(msbuildFiles(context), (file) => file.toLowerCase()));

/** The MSBuild file `name` in folder `dir` or the nearest one above that holds it. */
function nearestAbove(name: string, dir: string, context: ResolutionContext): string | null {
  const found = msbuildByPath(context).get(joinRelative(dir, name).toLowerCase());
  return found?.[0] ?? (dir === '' ? null : nearestAbove(name, folderOf(dir), context));
}

/** The files an `<Import>` of `file` that names `written` imports; `isNamed` false for one only the build knows to be meant. */
function importedFrom(file: string, written: string, context: ResolutionContext): Array<{ file: string; isNamed: boolean }> {
  const direct = pathFrom(folderOf(file), written).toLowerCase();
  return namedFrom(folderOf(file), written, msbuildFiles(context))
    // What a project imports is written to be: a project only where one is named.
    .filter((imported) => !PROJECT_FILE.test(imported) || PROJECT_FILE.test(written))
    .map((imported) => ({ file: imported, isNamed: imported.toLowerCase() === direct }));
}

/**
 * What project file `project` is read as: itself, the nearest `Directory.Build.props` and `Directory.Build.targets`
 * above it, and what each imports, read where it is imported. An import from outside the repository is not among them.
 */
const readProject = oncePerName((project, context): ProjectRead => {
  const parts = new Map<string, ProjectPart>();
  const items: ProjectItems[] = [];
  const least = (a: Certainty, b: Certainty): Certainty => CERTAINTIES[Math.min(CERTAINTIES.indexOf(a), CERTAINTIES.indexOf(b))]!;
  const readFile = (file: string, certainty: Certainty): void => {
    const before = parts.get(file);
    // MSBuild imports a file once.
    if (before && least(before.certainty, certainty) === certainty) return;
    const says = before?.says ?? readMsbuild(withFilesAbove(withReservedProperties(readText(file, context), file, project), file,
      (name, dir) => (MSBUILD_FILE.test(name) ? nearestAbove(name, dir, context) : undefined)));
    parts.set(file, { says, certainty });
    for (const step of says.compiles) {
      if (step.is === 'items') {
        items.push({ ...step, from: file, certainty });
        continue;
      }
      for (const { file: imported, isNamed } of step.files.flatMap((written) => importedFrom(file, written, context))) {
        readFile(imported, least(certainty, !isNamed ? 'possible' : step.isConditional ? 'conditional' : 'certain'));
      }
    }
  };
  const [props, targets] = ['directory.build.props', 'directory.build.targets'].map((name) => nearestAbove(name, folderOf(project), context));
  for (const file of [props, project, targets]) if (file) readFile(file, 'certain');
  return { parts: [...parts.values()], items: items.filter((item) => item.certainty === parts.get(item.from)!.certainty) };
});

/** The F# files of the index by path in lower case. */
const fsharpFilesByPath = oncePerProject((context) => new Map((context.getFilePathsByLanguage?.('fsharp') ?? []).map((f) => [f.toLowerCase(), f])));

/** The F# projects that compile each F# file, by the items of every project file: none for a file that projects only leave out. */
const compiledBy = oncePerProject((context): ReadonlyMap<string, Compilers> => {
  const byFile = new Map<string, Compilers>();
  const compilersOf = (file: string): Compilers => {
    let compilers = byFile.get(file);
    if (!compilers) byFile.set(file, (compilers = { known: new Set(), possible: new Set() }));
    return compilers;
  };
  const byPath = fsharpFilesByPath(context);
  const files = [...byPath.values()];
  for (const project of files.length > 0 ? fsharpProjects(context) : []) {
    // An item is named from the project's folder, whichever file it is written in.
    const dir = folderOf(project);
    for (const { paths, patterns, certainty } of readProject(project, context).items) {
      for (const item of paths) {
        const file = byPath.get(pathFrom(dir, item).toLowerCase());
        if (file !== undefined) compilersOf(file)[certainty === 'possible' ? 'possible' : 'known'].add(project);
      }
      for (const { pattern, except } of patterns) {
        const left = new Set(except.flatMap((e) => namedFrom(dir, e, files)));
        for (const file of namedFrom(dir, pattern, files)) {
          const compilers = compilersOf(file);
          if (!left.has(file)) compilers.possible.add(project);
        }
      }
    }
  }
  return byFile;
});

/**
 * Where `project` compiles each file it names by its path. A condition is not evaluated: what stands under one is
 * compiled where it stands, but for a file the project names for certain too, which is compiled there.
 */
const compileOrderIn = oncePerName((project, context): CompileOrder => {
  const items = inCompileOrder(readProject(project, context).items).filter(({ certainty }) => certainty !== 'possible').map(({ paths, certainty }) => ({
    certainty,
    files: paths.map((item) => {
      const named = pathFrom(folderOf(project), item);
      return fsharpFilesByPath(context).get(named.toLowerCase()) ?? named;
    }),
  }));
  const certain = new Set(items.flatMap(({ files, certainty }) => (certainty === 'certain' ? files : [])));
  const order = new Map<string, number>();
  for (const { files, certainty } of items) {
    for (const file of files) if (!order.has(file) && (certainty === 'certain' || !certain.has(file))) order.set(file, order.size);
  }
  return order;
});

/**
 * The order in which the F# project that compiles `file` compiles its files:
 * F# sees in a file only what the files before it declare. Of several projects
 * the first by path; null where none is certain to compile it.
 */
export function compileOrderOf(file: string, context: ResolutionContext): CompileOrder | null {
  for (const project of compiledBy(context).get(file)?.known ?? []) {
    const order = compileOrderIn(project, context);
    if (order.has(file)) return order;
  }
  return null;
}

/** The projects that compile F# file `file`, or may; null where nothing says which. */
function compilersOfCode(file: string, context: ResolutionContext): Compilers | null {
  const compilers = compiledBy(context).get(file);
  return compilers && compilers.known.size + compilers.possible.size > 0 ? compilers : null;
}

/** The projects that compile a file, and those that may. */
const everyOf = ({ known, possible }: Compilers): string[] => [...known, ...possible];

/** What the `.fsproj` files build. */
const builds = oncePerProject((context): Builds => {
  const built = fsharpProjects(context).flatMap((project) =>
    [path.posix.basename(project).replace(/\.fsproj$/i, ''), ...readProject(project, context).parts.flatMap(({ says }) => says.builds)].map((name) => ({ project, name })));
  return { named: groupedBy(built, ({ name }) => oneName(name)), written: built.filter(({ name }) => oneName(name) === null) };
});

/** The F# projects that build, or may build, an assembly or a package named `name`. */
const projectsBuilding = oncePerName((name, context): readonly string[] => {
  const { named, written } = builds(context);
  const one = oneName(name);
  // A name as it is names the projects that build it by a lookup; one with a part only the build knows may name any.
  const known = one !== null ? named.get(one) ?? [] : [...named].flatMap(([built, by]) => (mayBeName(name, built) ? by : []));
  const building = new Set([...known, ...written.filter(({ name: built }) => mayBeName(name, built))].map(({ project }) => project));
  return building.size === 0 ? [] : fsharpProjects(context).filter((project) => building.has(project));
});

/** The project files `written` names from folder `dir`, or may name where only the build knows. */
function projectsNamed(dir: string, written: string, context: ResolutionContext): readonly string[] {
  const one = onePathNamed(written, dir);
  return (one !== null ? msbuildByPath(context).get(one) ?? [] : namedFrom(dir, written, msbuildFiles(context))).filter((f) => PROJECT_FILE.test(f));
}

/** The projects project file `project` references itself. */
const referencesOf = oncePerName((project, context): readonly ProjectReference[] => [
  ...readProject(project, context).parts.flatMap(({ says, certainty }) => {
    const referenced = (projects: readonly string[], written: string): ProjectReference[] =>
      projects.map((named) => ({ project: named, isKnown: certainty !== 'possible' && isKnownPath(written) }));
    return [
      ...says.projects.flatMap((written) => referenced(projectsNamed(folderOf(project), written, context), written)),
      ...says.references.flatMap((name) => referenced(projectsBuilding(name, context), name)),
    ];
  }),
  ...paketReferences(readText(paketFileOf(project), context)).flatMap((name) => projectsBuilding(name, context).map((builder) => ({ project: builder, isKnown: true }))),
]);

/** The `paket.references` file that lists the packages of project file `project`. */
function paketFileOf(project: string): string {
  return joinRelative(folderOf(project), 'paket.references');
}

/** Project file `project` and every project it references or may reference, directly or through another: true for one it is known to. */
const referencedFrom = oncePerName((project, context): ReadonlyMap<string, boolean> => {
  const seen = new Map<string, boolean>();
  const pending = [{ project, isKnown: true }];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next.project) && (seen.get(next.project) === true || !next.isKnown)) continue;
    seen.set(next.project, next.isKnown);
    for (const reference of referencesOf(next.project, context)) pending.push({ project: reference.project, isKnown: next.isKnown && reference.isKnown });
  }
  return seen;
});

/**
 * Whether the C# or Razor code of file `from` can see what F# file `fsharpFile`
 * declares: its project references a project that compiles the file. Where
 * the code is in no project, or no project compiles the F# file, nothing says
 * which assemblies meet, and it can.
 */
export function isFsharpFileVisibleFrom(fsharpFile: string, from: string, context: ResolutionContext): boolean {
  const project = dotnetProjectOf(folderOf(from), context).file;
  if (project === null) return true;
  const owners = compiledBy(context).get(fsharpFile);
  if (!owners) return true;
  const seen = referencedFrom(project, context);
  return everyOf(owners).some((owner) => seen.has(owner));
}

/** The assemblies the code of a file shows its assembly's `internal` declarations to; null for one it does not name as written. */
export type FriendsIn = (text: string) => Array<string | null>;

/** A project whose code can name its friends, with how that is read. */
interface Befriending {
  project: string;
  files: () => string[];
  friendsIn: FriendsIn;
}

/**
 * The F# projects that see the `internal` declarations of `project`, which
 * compiles `files`: itself, and those an `InternalsVisibleTo` of its project
 * files or of its code names.
 */
const friendsOf = oncePer(({ project }: Befriending) => project, ({ project, files, friendsIn }, context): ReadonlySet<string> => {
  const named = [...readProject(project, context).parts.flatMap(({ says }) => says.friends), ...files().flatMap((file) => friendsIn(readText(file, context)))];
  const every = named.includes(null) ? fsharpProjects(context) : [];
  return new Set([project, ...every, ...named.flatMap((name) => (name === null ? [] : projectsBuilding(name, context)))]);
});

/** Whether F# file `from` sees what F# file `fsharpFile` declares `internal`; where no project compiles one of them, nothing says it does not. */
export function seesInternalsOf(fsharpFile: string, from: string, context: ResolutionContext): boolean {
  if (fsharpFile === from) return true;
  const [declaring, using] = [compiledBy(context).get(fsharpFile), compilersOfCode(from, context)];
  if (!declaring || !using) return true;
  return everyOf(declaring).some((owner) => {
    const compiled = (): string[] => [...compiledBy(context)].filter(([, compilers]) => everyOf(compilers).includes(owner)).map(([file]) => file);
    const friends = friendsOf({ project: owner, files: compiled, friendsIn: friendAssemblies }, context);
    return everyOf(using).some((user) => friends.has(user));
  });
}

/** Whether F# file `from` sees what C# file `csharpFile` declares `internal`; where one of them is in no project, nothing says it does not. */
export function seesCsharpInternalsOf(csharpFile: string, from: string, friendsIn: FriendsIn, context: ResolutionContext): boolean {
  const owner = dotnetProjectOf(folderOf(csharpFile), context).file;
  const using = compilersOfCode(from, context);
  if (owner === null || !using) return true;
  const compiled = (): string[] => (context.getFilePathsByLanguage?.('csharp') ?? []).filter((file) => dotnetProjectOf(folderOf(file), context).file === owner);
  const friends = friendsOf({ project: owner, files: compiled, friendsIn }, context);
  return everyOf(using).some((user) => friends.has(user));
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
  const [declaring, using] = [compiledBy(context).get(fsharpFile), compilersOfCode(from, context)];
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

/** The files F#, and the C# and Razor beside it, are resolved by outside the index, project-relative: none without F#. */
export function dotnetProjectFiles(context: ResolutionContext): string[] {
  if ((context.getFilePathsByLanguage?.('fsharp').length ?? 0) === 0) return [];
  // Read afresh: a sync asks after files came or went.
  clearProjectMemos(context);
  const files = msbuildFiles(context);
  return [...files, ...files.filter((f) => PROJECT_FILE.test(f)).map(paketFileOf).filter((f) => fs.existsSync(path.join(context.getProjectRoot(), f)))];
}
