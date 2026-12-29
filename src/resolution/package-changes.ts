/**
 * What a sync re-opens when package.json files moved.
 *
 * The index records what resolution read from them: the workspace map (see
 * WorkspacePackages) and, for each package.json, what its readers see in it (see
 * PackageNames).
 * A sync compares that record with what the files say now and re-opens the
 * imports that can land elsewhere, not every one: an `exports` entry a package
 * gains moves the imports of that entry alone.
 */

import * as path from 'path';
import { readRegularFileSync } from '../file-limits';
import { canonicalWorkspace, workspaceFingerprint, workspaceImportTargets, type CanonicalWorkspace, type WorkspacePackages } from './workspace-packages';

/** How a package.json takes a dependency; one listed twice can be more than one of these. */
const OUTSIDE = 1; // from a registry or a URL
const PROTOCOL = 2; // from the repository, by a protocol: `workspace:`, `file:`, `link:`, `portal:`
const LOCAL = 4; // from the repository, by a protocol or a bare path

/** A dependency spec that takes the package from the project: a protocol, or npm's bare local path. */
export const LOCAL_DEPENDENCY_SPEC = /^(?:(?:workspace|file|link|portal):|\.{1,2}\/|~\/|\/)/;
export const PROTOCOL_DEPENDENCY_SPEC = /^(?:workspace|file|link|portal):/;
export const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** What the resolver's readers of a package.json see in it. */
interface PackageNames {
  /** '' for none. */
  name: string;
  /** How it takes each dependency. */
  deps: Map<string, number>;
  /**
   * It starts with a byte order mark. What reads a file's dependencies and the
   * package it is in (`manifestScope`, `packageManifest`) takes it for no
   * manifest at all; `projectPackageNames` and a folder's `main` read past it.
   */
  marked: boolean;
  /** It is in a folder at or above an indexed file, so its names are the project's own (see `projectPackageNames`). */
  aboveSource: boolean;
}

/** What the index was resolved by. */
export interface PackageRecord {
  packages: WorkspacePackages | null;
  /** By the package.json's folder, '' for the root's. */
  manifests: Map<string, PackageNames>;
}

const sortedEntries = <V>(map: Map<string, V>): Array<[string, V]> => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The record as the index stores it. An `exports` map keeps the order it is
 * written in: of two patterns that match an import alike, the first one answers.
 */
export function packageRecordText(
  projectRoot: string, packages: WorkspacePackages | null, manifests: Iterable<string>, isAboveSource: (dir: string) => boolean
): string {
  const names: StoredManifest[] = [];
  for (const manifest of manifests) {
    if (path.posix.basename(manifest) !== 'package.json') continue;
    const dir = manifest.slice(0, Math.max(0, manifest.lastIndexOf('/')));
    const read = readPackageNames(path.join(projectRoot, manifest));
    if (read) names.push([dir, read.name, sortedEntries(read.deps), read.marked, isAboveSource(dir)]);
  }
  names.sort(([a], [b]) => (a < b ? -1 : 1));
  const inOrder = packages && {
    ...canonicalWorkspace(packages),
    entries: sortedEntries(packages.entriesByDir ?? new Map()).map(([dir, e]) => [dir, [...e.exports ?? []], [...e.browser ?? []], e.main ?? []]),
  };
  return JSON.stringify({ v: 1, packages: inOrder, manifests: names });
}

/** A manifest as the record stores it: its folder, then PackageNames in order. */
type StoredManifest = [dir: string, name: string, deps: Array<[string, number]>, marked: boolean, aboveSource: boolean];

function readPackageNames(abs: string): Omit<PackageNames, 'aboveSource'> | null {
  let json: Record<string, unknown> | null;
  let marked = false;
  try {
    const text = readRegularFileSync(abs, 'utf-8');
    marked = text.startsWith('\uFEFF');
    json = JSON.parse(marked ? text.slice(1) : text) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object') return null;
  const deps = new Map<string, number>();
  for (const field of DEPENDENCY_FIELDS) {
    const listed = json[field];
    if (!listed || typeof listed !== 'object') continue;
    for (const [name, spec] of Object.entries(listed)) {
      const text = typeof spec === 'string' ? spec : '';
      const how = (PROTOCOL_DEPENDENCY_SPEC.test(text) ? PROTOCOL : OUTSIDE) | (LOCAL_DEPENDENCY_SPEC.test(text) ? LOCAL : 0);
      deps.set(name, (deps.get(name) ?? 0) | how);
    }
  }
  return { name: typeof json.name === 'string' ? json.name : '', deps, marked };
}

/**
 * A stored record, or null when there is none, or when `fingerprint`, the
 * digest stored beside it, is of another map: an older release synced since
 * and moved the digest alone.
 */
export function parsePackageRecord(text: string | null, fingerprint: string | null): PackageRecord | null {
  if (!text) return null;
  try {
    const stored = JSON.parse(text) as {
      v: number;
      packages: CanonicalWorkspace | null;
      manifests: StoredManifest[];
    };
    if (stored.v !== 1) return null;
    const p = stored.packages;
    const packages: WorkspacePackages | null = p && {
      byName: new Map(p.byName),
      entryByName: new Map(p.entryByName),
      scopedByName: new Map(p.scoped.map(([dir, names]) => [dir, new Map(names)])),
      entriesByDir: new Map(p.entries.map(([dir, exports, browser, main]) =>
        [dir, { exports: new Map(exports), browser: new Map(browser), main }])),
      nestedRoots: p.nested,
    };
    if (workspaceFingerprint(packages) !== fingerprint) return null;
    return { packages, manifests: new Map(stored.manifests.map(([dir, name, deps, marked, aboveSource]) =>
      [dir, { name, deps: new Map(deps), marked, aboveSource }])) };
  } catch {
    return null;
  }
}

/** What moved between two records. */
export interface PackageChanges {
  /** The folders in which any reference can land elsewhere. */
  dirs: ReadonlySet<string>;
  /** The names that became, or stopped being, a package of the project's own. */
  ownNames: ReadonlySet<string>;
  /** Whether an import of `specifier` written in `file` can; absent when none can. */
  movesImport?(file: string, specifier: string): boolean;
}

/** Whether `file` is under one of `dirs` ('' for the project). */
export function isInFolders(file: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.has('')) return true;
  if (dirs.size === 0) return false;
  for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) if (dirs.has(file.slice(0, slash))) return true;
  return false;
}

/** The names in one set and not in the other. */
function difference(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  return [...[...a].filter((x) => !b.has(x)), ...[...b].filter((x) => !a.has(x))];
}

/** The package a specifier names: `@acme/ui` for `@acme/ui/button`. */
export function packageNameOf(specifier: string): string {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

/** The framework whose virtual modules `specifier` is one of (`$app/stores`, `astro:assets`), or null. */
export function virtualModuleProvider(specifier: string): string | null {
  if (specifier.startsWith('astro:')) return 'astro';
  return /^\$(?:app|env|service-worker)(?:\/|$)/.test(specifier) ? '@sveltejs/kit' : null;
}

/**
 * What moved from `was` to `now`, or `'all'` when that can be any reference.
 * `ambientFiles` are the files holding a `declare module`, which a package's
 * dependents read, and `autoImports` the packages that let a file call the
 * project's exports by a bare name.
 */
export function packageChanges(
  was: PackageRecord, now: PackageRecord, ambientFiles: readonly string[], autoImports: readonly string[]
): PackageChanges | 'all' {
  const dirs = new Set<string>();
  // Names whose meaning moved for every file, and the folders under which each other one's did.
  const ownNames = new Set<string>();
  const inFolders = new Map<string, Set<string>>();
  // Folders that got or lost a package.json, whose `main` an import of the folder reads.
  const packaged = new Set<string>();

  // A nested workspace root keeps the outer packages and globals from its files.
  for (const dir of difference(new Set(was.packages?.nestedRoots), new Set(now.packages?.nestedRoots))) dirs.add(dir);
  // A member is never an installed package, whether or not an import reaches it.
  for (const name of difference(new Set(was.packages?.byName.keys()), new Set(now.packages?.byName.keys()))) ownNames.add(name);

  // The project's own packages, whose installed copies are still the project's.
  const namesIn = (record: PackageRecord): Set<string> => {
    const names = new Set<string>();
    for (const { name, deps, aboveSource } of record.manifests.values()) {
      if (!aboveSource) continue;
      if (name) names.add(name);
      for (const [dep, how] of deps) if (how & LOCAL) names.add(dep);
    }
    return names;
  };
  for (const name of difference(namesIn(was), namesIn(now))) ownNames.add(name);

  // The packages below the root that hold a `declare module`: the root's is read by every file.
  const declaring = new Set<string>();
  for (const file of ambientFiles) {
    for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) declaring.add(file.slice(0, slash));
  }

  // Their names, by which their dependents read them.
  const declaringNames = new Set<string>();
  for (const { manifests } of [was, now]) {
    for (const [dir, { name }] of manifests) if (name && declaring.has(dir)) declaringNames.add(name);
  }

  for (const dir of new Set([...was.manifests.keys(), ...now.manifests.keys()])) {
    const before = was.manifests.get(dir);
    const after = now.manifests.get(dir);
    if (!before !== !after) packaged.add(dir);
    if (!before?.aboveSource && !after?.aboveSource) continue;
    // As those read it that take a marked one for none.
    const a = before?.marked ? undefined : before;
    const b = after?.marked ? undefined : after;
    const names = new Set<string>();
    // Its files are in a program of their own, or in the one above, by whether it is a package.
    const wasPackage = a !== undefined && (a.name !== '' || a.deps.size > 0);
    const isPackage = b !== undefined && (b.name !== '' || b.deps.size > 0);
    if (wasPackage !== isPackage && dir !== '') dirs.add(dir);
    if ((a?.name ?? '') !== (b?.name ?? '') || wasPackage !== isPackage) {
      if (a?.name) names.add(a.name);
      if (b?.name) names.add(b.name);
      // Who reads the declarations kept here goes by the package's name and folder.
      if (declaring.has(dir)) return 'all';
    }
    for (const dep of new Set([...(a?.deps.keys() ?? []), ...(b?.deps.keys() ?? [])])) {
      const from = a?.deps.get(dep) ?? 0;
      const to = b?.deps.get(dep) ?? 0;
      if (from === to) continue;
      names.add(dep);
      if (!from !== !to && declaringNames.has(dep)) dirs.add(dir);
    }
    if (autoImports.some((name) => names.has(name))) dirs.add(dir);
    for (const name of names) {
      const folders = inFolders.get(name);
      if (folders) folders.add(dir);
      else inFolders.set(name, new Set([dir]));
    }
  }

  const moved = movedPackages(was.packages, now.packages);
  const landsElsewhere = (file: string, specifier: string): boolean => {
    // Every name the specifier can match: a package's own, or one with a path in it.
    let named = false;
    for (let end = specifier.length; end > 0 && !named; end = specifier.lastIndexOf('/', end - 1)) named = moved.has(specifier.slice(0, end));
    if (!named) return false;
    const targets = (packages: WorkspacePackages | null): string =>
      JSON.stringify(packages && workspaceImportTargets(specifier, packages, file));
    return targets(was.packages) !== targets(now.packages);
  };

  if (moved.size === 0 && ownNames.size === 0 && inFolders.size === 0 && packaged.size === 0) return { dirs, ownNames };
  return {
    dirs,
    ownNames,
    movesImport(file, specifier) {
      if (specifier.startsWith('/')) return false;
      if (specifier.startsWith('.')) {
        if (packaged.size === 0) return false;
        const folder = path.posix.join(path.posix.dirname(file), specifier).replace(/\/$/, '');
        return packaged.has(folder === '.' ? '' : folder);
      }
      if (moved.size > 0 && landsElsewhere(file, specifier)) return true;
      const provider = virtualModuleProvider(specifier);
      for (const name of provider ? [packageNameOf(specifier), provider] : [packageNameOf(specifier)]) {
        if (ownNames.has(name)) return true;
        const folders = inFolders.get(name);
        if (folders && isInFolders(file, folders)) return true;
      }
      return false;
    },
  };
}

/** The names, members' and path dependencies', that point to another folder, or to one whose declared entries moved. */
function movedPackages(was: WorkspacePackages | null, now: WorkspacePackages | null): Set<string> {
  const entriesOf = (packages: WorkspacePackages | null, dir: string | undefined): string => {
    const entries = dir === undefined ? undefined : packages?.entriesByDir?.get(dir);
    return JSON.stringify([[...entries?.exports ?? []], [...entries?.browser ?? []], entries?.main ?? []]);
  };
  const names = new Set<string>();
  const compare = (a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined): void => {
    for (const name of new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])) {
      const from = a?.get(name);
      const to = b?.get(name);
      if (from !== to || entriesOf(was, from) !== entriesOf(now, to)) names.add(name);
    }
  };
  compare(was?.byName, now?.byName);
  for (const name of new Set([...(was?.entryByName?.keys() ?? []), ...(now?.entryByName?.keys() ?? [])])) {
    if (was?.entryByName?.get(name) !== now?.entryByName?.get(name)) names.add(name);
  }
  for (const dir of new Set([...(was?.scopedByName?.keys() ?? []), ...(now?.scopedByName?.keys() ?? [])])) {
    compare(was?.scopedByName?.get(dir), now?.scopedByName?.get(dir));
  }
  return names;
}
