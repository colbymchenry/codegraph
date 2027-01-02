/**
 * JS/TS workspace (monorepo) package resolution.
 *
 * npm / yarn / bun read member packages from the root `package.json`
 * `workspaces` field; pnpm from `pnpm-workspace.yaml`. A cross-package
 * import like `@scope/ui/widgets` is LOCAL to the monorepo, but to a
 * single-package resolver it looks exactly like a third-party npm
 * specifier — so `isExternalImport` flags it external and the
 * consumer↔definition edge is never created. For component barrels
 * (`export { default as X } from './x.svelte'`) that surfaces as a false
 * `0 callers` on a live component (issue #629).
 *
 * This module maps each member package's declared `name` to its
 * directory, and its package.json's declared entries (`exports`, `main`,
 * `module`, `types`) to files, so the resolver can rewrite `@scope/ui` →
 * `packages/ui/src/index.ts` and `@scope/ui/widgets` → the file its
 * `exports` names, or `packages/ui/widgets` with normal extension/index
 * resolution when the manifest names none (#2502).
 *
 *   - reads `workspaces` (array OR `{ packages: [...] }`) from package.json,
 *     plus a minimal `pnpm-workspace.yaml` `packages:` list
 *   - expands `*`, `?` and `{a,b}` within a folder name and `**` across
 *     folders (`packages/*`, pnpm's nested `packages/**\/*`), and leaves out
 *     what a negated glob (`!**\/example`) matches
 *   - reads the sibling packages a package.json depends on by path
 *     (`"acme-shared": "file:../common"`, `link:`, `portal:`), which need no
 *     workspace declaration at all: the root manifest's for every file, any
 *     other's for the files under it, as npm installs a package's
 *     dependencies for that package (#2456)
 *   - reads the name a package's own files may import it by, where its
 *     package.json has `exports` (`import { z } from "zod/v4"` in zod's tests)
 *   - returns null when the project declares none of these, so other single-
 *     package repos pay nothing and see no behaviour change.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { logDebug } from '../errors';
import { readRegularFileSync } from '../file-limits';
import { escapesRoot } from '../utils';

export interface WorkspacePackages {
  /**
   * Package `name` → directory relative to projectRoot (posix): the workspace
   * members, ohpm's `file:` dependencies, and the root package.json's path
   * dependencies.
   */
  byName: Map<string, string>;
  /**
   * Member package `name` → its declared ENTRY FILE relative to projectRoot
   * (posix), when the member's manifest names one (ohpm's oh-package.json5
   * `"main": "Index.ets"`). Lets a bare `import { X } from "data"` resolve to
   * the member's real barrel even when it doesn't follow an index-file
   * convention — and independent of the CONSUMER's language (a `.ts` file
   * importing an `.ets` barrel resolves without `.ets` in the TS candidate
   * list). npm/pnpm packages use `entriesByDir`.
   */
  entryByName?: Map<string, string>;
  /**
   * The entries an npm/pnpm/yarn/bun package's package.json declares, by the
   * package's directory (see PackageEntries).
   */
  entriesByDir?: Map<string, PackageEntries>;
  /**
   * The path dependencies a package.json below the root declares: its
   * directory → dependency name → target directory (all projectRoot-relative
   * posix). Seen only from the files under that manifest — a test fixture's
   * `"left-pad": "file:../stub"` is the fixture's own, and `left-pad` stays the
   * npm package for everyone else. The root manifest's are in `byName`.
   */
  scopedByName?: Map<string, Map<string, string>>;
  /**
   * The name a package's own files import it by, as Node and TypeScript read
   * it: the directory of a package.json with a `name` and `exports` → that
   * name (`''` is the project's own directory). It holds for the files whose
   * nearest package.json that is, so a manifest below one that names no such
   * package maps to `''`. Left out where `byName` says the same.
   */
  ownNames?: Map<string, string>;
  /**
   * Folders below the root whose package.json declares `workspaces` of its
   * own: a monorepo inside the repository, with an install of its own. Its
   * files see neither the root's packages nor the root's globals: react's
   * `compiler/` runs on an npm `react` and on `@types/jest`, not on
   * `packages/react` and `scripts/jest`.
   */
  nestedRoots?: string[];
}

/**
 * What a package.json declares a package's importers reach, as targets
 * relative to projectRoot (posix), best candidate first. A target may name
 * build output the index does not hold; the resolver then reads the source it
 * is built from, where that is clear.
 */
export interface PackageEntries {
  /**
   * The `exports` map: `.`, `./utils`, `./schema/*` → targets. A string, an
   * array or a conditions-only `exports` is the `.` entry. A key mapped to
   * `null` (not exported) holds no target.
   */
  exports?: Map<string, string[]>;
  /** What the same keys' `browser` condition names, for those that have one. */
  browser?: Map<string, string[]>;
  /**
   * The package root's `source`, `module`, `main`, `types` and `typings`
   * fields, read after `exports` (as TypeScript's older `node` resolution
   * reads them in its place).
   */
  main?: string[];
}

/** Where an import of a workspace or path-dependency package lands, before any file is probed. */
export interface WorkspaceImportTargets {
  /**
   * The entries the package declares for the import, best first: what
   * `exports` names for it in condition order, then, for the package root,
   * its `main`-style fields.
   */
  declared: string[];
  /** The entries the package declares for a browser (a `browser` condition), best first. */
  browser: string[];
  /** The package's directory plus the import's subpath (`packages/ui/widgets`), extension-less. */
  directory: string;
  /** The package's directory. */
  packageDir: string;
}

/**
 * Load workspace member packages for `projectRoot`. Returns `null` when
 * the project declares no workspaces, no package depends on another by path
 * and none can be imported by its own files (the common single-package case)
 * — callers then skip all workspace logic.
 *
 * Cheap to call repeatedly only via the resolver's per-instance cache;
 * this function itself touches the filesystem, so the resolver memoises it
 * the same way it does {@link loadProjectAliases} / {@link loadGoModule}.
 */
export function loadWorkspacePackages(projectRoot: string, knownManifests?: readonly string[]): WorkspacePackages | null {
  return loadWorkspacePackagesAndManifests(projectRoot, knownManifests).packages;
}

/**
 * {@link loadWorkspacePackages}, and the walk that found the manifests it read
 * (see ManifestDiscovery). With `knownManifests`, the manifests a walk found
 * earlier, in its order, nothing is walked: they are read again, each as the
 * walk would read it, and `discovery` is null. A sync passes them when nothing
 * the walk sees can have changed since (see `trustedManifestList`).
 */
export function loadWorkspacePackagesAndManifests(
  projectRoot: string,
  knownManifests?: readonly string[]
): { packages: WorkspacePackages | null; discovery: ManifestDiscovery | null } {
  const discovery = knownManifests ? null : discoverManifests(projectRoot);
  return { packages: loadWithManifests(projectRoot, knownManifests ?? discovery!.manifests), discovery };
}

function loadWithManifests(projectRoot: string, manifests: readonly string[]): WorkspacePackages | null {
  const byName = new Map<string, string>();

  const patterns = readWorkspaceGlobs(projectRoot);
  // What a negated glob matches (`!examples/with-nx`, pnpm's `!**/example`) is
  // no member, wherever the glob is listed.
  const excluded = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    for (const dir of expandWorkspaceGlob(projectRoot, pattern)) {
      if (excluded.some((x) => workspaceGlobMatches(x, dir))) continue;
      const pkgName = readPackageName(path.join(projectRoot, dir));
      // First declaration wins — workspace patterns are tried in order.
      if (pkgName && !byName.has(pkgName)) byName.set(pkgName, dir);
    }
  }

  // HarmonyOS/OpenHarmony (ArkTS) modular projects: every module's
  // oh-package.json5 declares its local siblings as `"data": "file:../../
  // core/data"` dependencies, and code then imports the bare name
  // (`import { CartRepository } from "data"`). Same monorepo problem as npm
  // workspaces, different manifest. An npm package does the same with
  // `"acme-shared": "file:../common"` and no root `workspaces` (#2456).
  const { ohpm, npm, workspaceRoots } = collectPathDeps(projectRoot, manifests);
  const entryByName = new Map<string, string>();
  for (const [name, dir] of ohpm) {
    if (byName.has(name)) continue;
    byName.set(name, dir);
    const entry = readOhpmMain(projectRoot, dir);
    if (entry) entryByName.set(name, entry);
  }
  for (const [name, dir] of npm.get('') ?? []) {
    if (!byName.has(name)) byName.set(name, dir);
  }
  npm.delete('');

  // A member of the root's own workspace is installed with it, whatever its
  // manifest declares: package managers don't nest workspaces.
  const members = new Set(byName.values());
  const nestedRoots = workspaceRoots.filter((dir) => !members.has(dir));

  const ownNames = readOwnNames(projectRoot, manifests, byName);

  if (byName.size === 0 && npm.size === 0 && ownNames.size === 0 && nestedRoots.length === 0) return null;

  // What each npm-style package's manifest declares for its importers.
  const entriesByDir = new Map<string, PackageEntries>();
  const packageDirs = new Set(byName.values());
  for (const names of npm.values()) for (const dir of names.values()) packageDirs.add(dir);
  for (const [dir, name] of ownNames) if (name !== '') packageDirs.add(dir);
  for (const dir of packageDirs) {
    const entries = readPackageEntries(projectRoot, dir);
    if (entries) entriesByDir.set(dir, entries);
  }

  logDebug('workspace packages loaded', { count: byName.size, scoped: npm.size, entries: entriesByDir.size });
  return {
    byName,
    entryByName: entryByName.size > 0 ? entryByName : undefined,
    entriesByDir: entriesByDir.size > 0 ? entriesByDir : undefined,
    scopedByName: npm.size > 0 ? npm : undefined,
    ownNames: ownNames.size > 0 ? ownNames : undefined,
    nestedRoots: nestedRoots.length > 0 ? nestedRoots : undefined,
  };
}

/** The names packages are imported by in their own files (see WorkspacePackages.ownNames), from the manifests the walk found, outer ones first. */
function readOwnNames(projectRoot: string, manifests: readonly string[], byName: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const manifest of manifests) {
    const slash = manifest.lastIndexOf('/');
    if (manifest.slice(slash + 1) !== NPM_MANIFEST) continue;
    const dir = slash < 0 ? '' : manifest.slice(0, slash);
    const name = readOwnName(path.join(projectRoot, dir));
    if (name !== null && byName.get(name) !== dir) out.set(dir, name);
    else if (out.size > 0 && nearestOwnName(dir, out)) out.set(dir, '');
  }
  return out;
}

/** The name a package.json lets its own files import it by: its `name`, where it has `exports`. */
function readOwnName(dirAbs: string): string | null {
  try {
    const pkg = JSON.parse(readRegularFileSync(path.join(dirAbs, NPM_MANIFEST), 'utf-8'));
    return typeof pkg?.name === 'string' && pkg.name && pkg.exports !== undefined && pkg.exports !== null ? pkg.name : null;
  } catch {
    return null;
  }
}

/** The nearest entry of `ownNames` above `file`; null when there is none, or it says that the files there have no such name. */
function nearestOwnName(file: string, ownNames: ReadonlyMap<string, string>): { name: string; dir: string } | null {
  let dir = file;
  while (dir !== '') {
    const slash = dir.lastIndexOf('/');
    dir = slash < 0 ? '' : dir.slice(0, slash);
    const name = ownNames.get(dir);
    if (name !== undefined) return name === '' ? null : { name, dir };
  }
  return null;
}

/**
 * Condition keys an `exports` target is read through first: the ones
 * TypeScript and the bundlers resolve by. Any other condition (`browser`,
 * `development`, a custom `@acme/source`) comes next, and `types`/`typings`
 * last — a declaration file is the package as tsc reads it, the
 * implementation is what its importers run.
 */
const RESOLVING_CONDITIONS = new Set(['import', 'require', 'node', 'module', 'module-sync', 'default']);
const TYPE_CONDITIONS = new Set(['types', 'typings']);

/** An `exports` value's targets, best first: a string, a fallback array, or (nested) conditions, by key order within each tier. */
function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (!value || typeof value !== 'object') return [];
  const conditions = Object.entries(value as Record<string, unknown>);
  const tier = (key: string): number => (RESOLVING_CONDITIONS.has(key) ? 0 : TYPE_CONDITIONS.has(key) ? 2 : 1);
  return [0, 1, 2].flatMap((t) => conditions.filter(([key]) => tier(key) === t).flatMap(([, v]) => exportTargets(v)));
}

/** What an `exports` value's `browser` condition names, at any depth of its conditions. */
function browserTargets(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const conditions = value as Record<string, unknown>;
  return 'browser' in conditions ? exportTargets(conditions.browser) : Object.values(conditions).flatMap(browserTargets);
}

/** The package.json fields an importer of the package root reaches without `exports`, best first. */
const MAIN_FIELDS = ['source', 'module', 'main', 'types', 'typings'];

/** Read a package's declared entries (see PackageEntries); null when its manifest declares none. */
function readPackageEntries(projectRoot: string, dirRel: string): PackageEntries | null {
  let pkg: Record<string, unknown> | null;
  try {
    pkg = JSON.parse(readRegularFileSync(path.join(projectRoot, dirRel, 'package.json'), 'utf-8')) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!pkg || typeof pkg !== 'object') return null;
  const inPackage = (target: string): string | null => packageTarget(projectRoot, dirRel, target);
  const out: PackageEntries = {};
  const exp = pkg.exports;
  if (exp !== undefined && exp !== null) {
    const exports = new Map<string, string[]>();
    const browser = new Map<string, string[]>();
    const subpaths = typeof exp === 'object' && !Array.isArray(exp) && Object.keys(exp).some((key) => key.startsWith('.'));
    const entries: Array<[string, unknown]> = subpaths
      ? Object.entries(exp as Record<string, unknown>).filter(([key]) => key.startsWith('.'))
      : [['.', exp]];
    for (const [key, value] of entries) {
      exports.set(key, [...new Set(exportTargets(value).map(inPackage).filter((t): t is string => t !== null))]);
      const forBrowser = browserTargets(value).map(inPackage).filter((t): t is string => t !== null);
      if (forBrowser.length > 0) browser.set(key, forBrowser);
    }
    out.exports = exports;
    if (browser.size > 0) out.browser = browser;
  }
  const main = MAIN_FIELDS
    .map((field) => pkg![field])
    .filter((value): value is string => typeof value === 'string')
    .map(inPackage)
    .filter((t): t is string => t !== null);
  if (main.length > 0) out.main = [...new Set(main)];
  return out.exports || out.main ? out : null;
}

/** A package-relative target (`./src/index.ts`) → projectRoot-relative posix, or null if it leaves the package. */
function packageTarget(projectRoot: string, dirRel: string, target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  const packageDir = path.resolve(projectRoot, dirRel);
  const abs = path.resolve(packageDir, trimmed);
  const inside = path.relative(packageDir, abs);
  if (inside.startsWith('..') || path.isAbsolute(inside)) return null;
  return path.relative(projectRoot, abs).replace(/\\/g, '/');
}

/**
 * Read an ohpm member's declared entry file: `<dir>/oh-package.json5`'s
 * `main`, normalized to a projectRoot-relative posix path. Null when the
 * manifest or field is missing/escaping.
 */
function readOhpmMain(projectRoot: string, dirRel: string): string | null {
  let parsed: unknown;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    parsed = require('jsonc-parser').parse(
      readRegularFileSync(path.join(projectRoot, dirRel, OHPM_MANIFEST), 'utf-8')
    );
  } catch {
    return null;
  }
  const main = (parsed as { main?: unknown } | null)?.main;
  if (typeof main !== 'string' || !main.trim()) return null;
  const entryAbs = path.resolve(projectRoot, dirRel, main.trim());
  const entryRel = path.relative(projectRoot, entryAbs).replace(/\\/g, '/');
  if (entryRel.startsWith('..')) return null;
  return entryRel;
}

/**
 * Scan the project for `oh-package.json5` manifests and collect their
 * `file:`-protocol dependencies as workspace members: dep name (what the
 * source imports) → target directory (projectRoot-relative posix).
 *
 * Precision rule: a name declared with DIFFERENT target directories in
 * different manifests (e.g. every sample in a samples monorepo has its own
 * "common") is AMBIGUOUS and dropped entirely — a missing edge beats a wrong
 * cross-module link. Registry dependencies (`@ohos/axios: "^2.0.0"`) don't
 * use `file:` and are ignored, staying external.
 *
 * The same walk reads every package.json's `file:`, `link:` and `portal:`
 * dependencies (#2456), by the directory of the manifest that declares them
 * (`''` for the root): npm installs a package's dependencies for that package,
 * so the files under it are the ones that see them. Only a directory of the
 * project counts, other than the root and nothing under `node_modules` — a
 * tarball or a path into installed packages maps nothing.
 *
 * The walk is bounded (depth + directory budget) and prunes build/dependency
 * dirs; a manifest is parsed only where the walk finds one. Finding them
 * ({@link discoverManifests}) and reading them (here) are apart, so a sync that
 * knows where they are reads them without walking the tree again.
 */
const OHPM_MANIFEST = 'oh-package.json5';
const NPM_MANIFEST = 'package.json';
const OHPM_WALK_MAX_DEPTH = 6;
const OHPM_WALK_DIR_BUDGET = 8000;
const OHPM_SKIP_DIRS = new Set([
  'node_modules', 'oh_modules', '.git', '.codegraph', '.hvigor', '.preview',
  'build', 'dist', 'out', 'oh-package-lock.json5',
]);

/**
 * What the manifest walk found: every `package.json` and `oh-package.json5`
 * as a projectRoot-relative posix path, in the order the walk met them (the
 * order {@link collectPathDeps} reads them in), how many folders it read, and
 * whether it stopped at its folder budget before reading them all.
 */
export interface ManifestDiscovery {
  manifests: string[];
  visited: number;
  truncated: boolean;
}

/** Walk the project for manifests: breadth-first, bounded and pruned as described above. */
export function discoverManifests(projectRoot: string): ManifestDiscovery {
  const manifests: string[] = [];
  const queue: Array<{ rel: string; depth: number }> = [{ rel: '', depth: 0 }];
  let visited = 0;
  let truncated = false;
  while (queue.length > 0) {
    const { rel, depth } = queue.shift()!;
    if (++visited > OHPM_WALK_DIR_BUDGET) {
      truncated = true;
      visited = OHPM_WALK_DIR_BUDGET;
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(projectRoot, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (depth >= OHPM_WALK_MAX_DEPTH) continue;
        if (e.name.startsWith('.') || OHPM_SKIP_DIRS.has(e.name)) continue;
        queue.push({ rel: rel ? `${rel}/${e.name}` : e.name, depth: depth + 1 });
        continue;
      }
      if (e.name === NPM_MANIFEST || e.name === OHPM_MANIFEST) manifests.push(rel ? `${rel}/${e.name}` : e.name);
    }
  }
  return { manifests, visited, truncated };
}

/**
 * Whether the manifest walk reaches a path: a manifest name, under folders it
 * enters (none a dot-folder or one of OHPM_SKIP_DIRS), at most its depth down.
 * `rel` is projectRoot-relative posix.
 */
export function manifestWalkReaches(rel: string): boolean {
  // Nearly every path a listing holds is no manifest: tell from its end first.
  if (!rel.endsWith(NPM_MANIFEST) && !rel.endsWith(OHPM_MANIFEST)) return false;
  const parts = rel.split('/');
  const name = parts.pop()!;
  if (name !== NPM_MANIFEST && name !== OHPM_MANIFEST) return false;
  return walkEnters(parts);
}

/** Whether the walk enters every folder of `dirs` (projectRoot-relative segments, outermost first). */
function walkEnters(dirs: readonly string[]): boolean {
  if (dirs.length > OHPM_WALK_MAX_DEPTH) return false;
  for (const dir of dirs) {
    if (dir === '' || dir.startsWith('.') || OHPM_SKIP_DIRS.has(dir)) return false;
  }
  return true;
}

/**
 * What a git repository's own listings say about the manifests the walk would
 * find, read from the lists a full scan makes anyway, so a sync whose answer
 * cannot have moved needs no walk (see {@link trustedManifestList}).
 *
 * Git lists every file the walk could meet except two kinds: what it ignores,
 * which `git ls-files --others --ignored --directory` names folder by folder,
 * and empty folders, which hold no manifest and only count toward the walk's
 * folder budget. Embedded repositories and submodules keep their untracked
 * files to themselves, so a project with one gets no evidence.
 */
export interface ManifestEvidence {
  /** The manifests the walk reaches among the files git lists, tracked or untracked and not ignored, that are on disk. */
  listed: string[];
  /** The ignored entries the walk reaches: folders with a trailing slash, and manifests. */
  ignored: string[];
  /** The folders the walk enters that hold a file git lists, the root included (see countWalkedFolders). */
  listedFolders: number;
  /** False when git's listings leave out files the walk reads: embedded repositories, submodules. */
  complete: boolean;
}

/**
 * {@link ManifestEvidence} from a scan's lists: `files`, every path git lists
 * (projectRoot-relative posix, as `git ls-files` orders them), and
 * `ignoredEntries`, what git ignores (folders with their trailing slash).
 */
export function manifestEvidence(projectRoot: string, files: Iterable<string>, ignoredEntries: readonly string[], complete: boolean): ManifestEvidence {
  const listed: string[] = [];
  for (const file of files) {
    // A tracked file deleted from disk is still in git's index.
    if (manifestWalkReaches(file) && fs.existsSync(path.join(projectRoot, file))) listed.push(file);
  }
  const ignored = ignoredEntries.filter((entry) =>
    entry.endsWith('/') ? walkEnters(entry.slice(0, -1).split('/')) : manifestWalkReaches(entry));
  return { listed, ignored, listedFolders: countWalkedFolders(files), complete };
}

/**
 * How many folders the walk enters to reach `files`: every folder above a
 * file, down to the walk's depth and none it prunes, plus the root. One pass,
 * no set: in git's sorted order the files under a folder sit together, so a
 * folder is new exactly where a file's path parts from the one before it.
 * Out of order (git lists untracked files after tracked ones) a folder may be
 * counted twice, never missed.
 */
export function countWalkedFolders(files: Iterable<string>): number {
  let count = 1;
  let prev = '';
  for (const file of files) {
    // Folder by folder, while the path is still the previous one's: only the
    // walk's first levels are read, and a folder name is cut out only when its
    // length is one of the pruned names'.
    let shared = true;
    let start = 0;
    for (let depth = 1; depth <= OHPM_WALK_MAX_DEPTH; depth++) {
      const slash = file.indexOf('/', start);
      if (slash < 0) break;
      const length = slash - start;
      if (length === 0 || file.charCodeAt(start) === 46 /* . */ ||
        (SKIP_DIR_LENGTHS.has(length) && OHPM_SKIP_DIRS.has(file.slice(start, slash)))) break;
      if (shared) {
        if (prev.length <= slash || prev.charCodeAt(slash) !== 47 /* / */) shared = false;
        else for (let i = start; i < slash; i++) if (prev.charCodeAt(i) !== file.charCodeAt(i)) { shared = false; break; }
      }
      if (!shared) count++;
      start = slash + 1;
    }
    prev = file;
  }
  return count;
}
const SKIP_DIR_LENGTHS = new Set([...OHPM_SKIP_DIRS].map((dir) => dir.length));

/**
 * What the index records of the walk the workspace map was last read by, to
 * tell a later sync where the manifests are: those the walk found, sorted and
 * in its own order, how many folders it read, and how many of those git
 * listed a file in then.
 */
export interface ManifestStamp {
  v: 1;
  manifests: string[];
  walk: string[];
  visited: number;
  listedFolders: number;
}

/**
 * The walk reads few enough folders below this that walking costs less than
 * checking. Above half its folder budget a sync walks too: the folders git
 * cannot see (empty ones) count toward the budget, so only that much room
 * keeps a walk from stopping short of manifests it found before.
 */
const MANIFEST_STAMP_MIN_FOLDERS = 64;
const MANIFEST_STAMP_MAX_FOLDERS = OHPM_WALK_DIR_BUDGET / 2;

/** The entries of `evidence.ignored` that are folders, without their trailing slash, and that are manifests. */
function ignoredParts(evidence: ManifestEvidence): { dirs: string[]; files: Set<string> } {
  const dirs: string[] = [];
  const files = new Set<string>();
  for (const entry of evidence.ignored) {
    if (entry.endsWith('/')) dirs.push(entry.slice(0, -1));
    else files.add(entry);
  }
  return { dirs, files };
}

/**
 * The stamp to record for a walk, or null when a later sync should walk
 * again whatever it sees: no complete evidence, a walk too small to be worth
 * skipping or too near its budget, or evidence that does not account for
 * exactly the manifests the walk found outside what git ignores (a file
 * that came or went between the scan and the walk, say).
 */
export function manifestStamp(evidence: ManifestEvidence | null, discovery: ManifestDiscovery): ManifestStamp | null {
  if (!evidence || !evidence.complete || discovery.truncated) return null;
  if (discovery.visited < MANIFEST_STAMP_MIN_FOLDERS || discovery.visited > MANIFEST_STAMP_MAX_FOLDERS) return null;
  const { dirs, files } = ignoredParts(evidence);
  const isIgnored = (manifest: string): boolean => files.has(manifest) || dirs.some((dir) => manifest.startsWith(dir + '/'));
  const listed = new Set(evidence.listed);
  const found = new Set(discovery.manifests);
  for (const manifest of discovery.manifests) if (!isIgnored(manifest) && !listed.has(manifest)) return null;
  for (const manifest of listed) if (!found.has(manifest)) return null;
  return {
    v: 1,
    manifests: [...found].sort(),
    walk: discovery.manifests.slice(),
    visited: discovery.visited,
    listedFolders: evidence.listedFolders,
  };
}

/** A stamp read back from the index, or null when absent or not one this engine writes. */
export function parseManifestStamp(raw: string | null): ManifestStamp | null {
  if (!raw) return null;
  try {
    const stamp = JSON.parse(raw) as ManifestStamp;
    if (stamp?.v !== 1 || !Array.isArray(stamp.manifests) || !Array.isArray(stamp.walk) ||
      typeof stamp.visited !== 'number' || typeof stamp.listedFolders !== 'number') return null;
    return stamp;
  } catch {
    return null;
  }
}

/**
 * The manifests the stamped walk found, in its order, when the tree can hold
 * no other: git lists the same ones it listed then, the folders it ignores
 * hold the same ones (read again here, folder by folder, by the walk's own
 * rules), and the walk could not have reached its budget. Otherwise null,
 * and the sync walks. A manifest's content is no part of this: the caller
 * reads every one of them again either way.
 */
export function trustedManifestList(projectRoot: string, stamp: ManifestStamp | null, evidence: ManifestEvidence | null): string[] | null {
  if (!stamp || !evidence || !evidence.complete) return null;
  const { dirs, files } = ignoredParts(evidence);
  const room = MANIFEST_STAMP_MAX_FOLDERS - stamp.visited - Math.max(0, evidence.listedFolders - stamp.listedFolders);
  if (room < 0) return null;
  const now = new Set(evidence.listed);
  for (const file of files) now.add(file);
  // The ignored folders, walked as the walk would walk them.
  let read = 0;
  for (const dir of dirs) {
    const queue: Array<{ rel: string; depth: number }> = [{ rel: dir, depth: dir.split('/').length }];
    while (queue.length > 0) {
      const { rel, depth } = queue.shift()!;
      if (++read > room) return null;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(projectRoot, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (depth >= OHPM_WALK_MAX_DEPTH) continue;
          if (e.name.startsWith('.') || OHPM_SKIP_DIRS.has(e.name)) continue;
          queue.push({ rel: `${rel}/${e.name}`, depth: depth + 1 });
          continue;
        }
        if (e.name === NPM_MANIFEST || e.name === OHPM_MANIFEST) now.add(`${rel}/${e.name}`);
      }
    }
  }
  if (now.size !== stamp.manifests.length) return null;
  for (const manifest of stamp.manifests) if (!now.has(manifest)) return null;
  return stamp.walk;
}

function collectPathDeps(projectRoot: string, manifests: readonly string[]): { ohpm: Map<string, string>; npm: Map<string, Map<string, string>>; workspaceRoots: string[] } {
  const ohpm = new Map<string, string>();
  const ambiguous = new Set<string>();
  const npm = new Map<string, Map<string, string>>();
  const workspaceRoots: string[] = [];

  for (const manifest of manifests) {
    const slash = manifest.lastIndexOf('/');
    const rel = slash < 0 ? '' : manifest.slice(0, slash);
    const file = manifest.slice(slash + 1);
    const abs = path.join(projectRoot, rel);
    if (file === NPM_MANIFEST) {
      if (rel !== '' && readWorkspaceGlobs(abs).length > 0) workspaceRoots.push(rel);
      const deps = new Map<string, string>();
      for (const [name, target] of readNpmPathDeps(path.join(abs, NPM_MANIFEST))) {
        const targetAbs = path.resolve(abs, target);
        const targetRel = path.relative(projectRoot, targetAbs).replace(/\\/g, '/');
        if (targetRel === '' || targetRel.startsWith('..') || path.isAbsolute(targetRel)) continue;
        if (/(?:^|\/)node_modules(?:\/|$)/.test(targetRel) || !isDirectory(targetAbs)) continue;
        deps.set(name, targetRel);
      }
      if (deps.size > 0) npm.set(rel, deps);
      continue;
    }
    if (file !== OHPM_MANIFEST) continue;

    const deps = readOhpmFileDeps(path.join(abs, OHPM_MANIFEST));
    for (const [name, target] of deps) {
      const targetAbs = path.resolve(abs, target);
      const targetRel = path.relative(projectRoot, targetAbs).replace(/\\/g, '/');
      if (targetRel.startsWith('..')) continue; // escapes the project
      const existing = ohpm.get(name);
      if (existing === undefined) {
        if (!ambiguous.has(name)) ohpm.set(name, targetRel);
      } else if (existing !== targetRel) {
        ohpm.delete(name);
        ambiguous.add(name);
      }
    }
  }

  return { ohpm, npm, workspaceRoots };
}

function isDirectory(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** A package.json's dependencies on a path (`file:`, `link:`, `portal:`), from every dependency field → [name, target]. */
function readNpmPathDeps(manifestAbs: string): Array<[string, string]> {
  let pkg: Record<string, unknown> | null;
  try {
    pkg = JSON.parse(readRegularFileSync(manifestAbs, 'utf-8')) as Record<string, unknown> | null;
  } catch {
    return [];
  }
  if (!pkg || typeof pkg !== 'object') return [];
  const out: Array<[string, string]> = [];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, value] of Object.entries(deps as Record<string, unknown>)) {
      const m = typeof value === 'string' ? /^(?:file|link|portal):(.+)$/.exec(value.trim()) : null;
      if (m && m[1]!.trim()) out.push([name, m[1]!.trim()]);
    }
  }
  return out;
}

/** Parse one oh-package.json5's dependencies → [name, file-target] pairs. */
function readOhpmFileDeps(manifestAbs: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let parsed: unknown;
  try {
    // JSON5 tolerates comments and trailing commas; jsonc-parser (already a
    // dependency, used by the opencode installer target) handles both.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    parsed = require('jsonc-parser').parse(readRegularFileSync(manifestAbs, 'utf-8'));
  } catch {
    return out;
  }
  const deps = (parsed as { dependencies?: Record<string, unknown> } | null)?.dependencies;
  if (!deps || typeof deps !== 'object') return out;
  for (const [name, value] of Object.entries(deps)) {
    if (typeof value !== 'string' || !value.startsWith('file:')) continue;
    const target = value.slice('file:'.length).trim();
    if (target) out.push([name, target]);
  }
  return out;
}

/**
 * Rewrite a bare workspace import to a path relative to projectRoot,
 * WITHOUT an extension — the caller applies the language's extension/index
 * resolution. `@scope/ui/widgets` → `packages/ui/widgets`; the bare package
 * name `@scope/ui` → its directory, or the ohpm entry its manifest names.
 * `fromFile`, the importing file, sees its own package and the path
 * dependencies the manifests above it declare. Returns `null` when no package name matches.
 */
export function resolveWorkspaceImport(
  importPath: string,
  ws: WorkspacePackages,
  fromFile?: string
): string | null {
  const hit = matchPackage(importPath, ws, fromFile);
  if (!hit) return null;
  const subpath = importPath.slice(hit.name.length); // '' or '/widgets'
  // A bare member import resolves straight to the member's declared entry
  // file when the ohpm manifest names one — the caller's exact-path check
  // hits it without extension/index guessing.
  const ohpm = subpath ? undefined : ws.entryByName?.get(hit.name);
  return ohpm ?? directoryOf(hit.dir, subpath);
}

/** A package's directory plus an import's subpath; `.` for the project's own directory. */
function directoryOf(dir: string, subpath: string): string {
  return dir === '' ? subpath.replace(/^\/+/, '') || '.' : (dir + subpath).replace(/\/{2,}/g, '/');
}

/**
 * Where an import of a package of the project lands (see
 * WorkspaceImportTargets): what its manifest declares for the import, and
 * the directory form. Null when no package name matches.
 */
export function workspaceImportTargets(
  importPath: string,
  ws: WorkspacePackages,
  fromFile?: string
): WorkspaceImportTargets | null {
  const hit = matchPackage(importPath, ws, fromFile);
  if (!hit) return null;
  const subpath = importPath.slice(hit.name.length); // '' or '/widgets'
  const directory = directoryOf(hit.dir, subpath);
  const ohpm = subpath ? undefined : ws.entryByName?.get(hit.name);
  const entries = ws.entriesByDir?.get(hit.dir);
  const declared = ohpm ? [ohpm] : declaredEntries(entries, subpath);
  return { declared, browser: entries?.browser ? exportedTargets(entries.browser, '.' + subpath) : [], directory, packageDir: hit.dir };
}

/**
 * The package an import names: the one `fromFile` is in, else a path
 * dependency of the nearest manifest above it that declares a matching name,
 * else a workspace member or a root path dependency. The longest name wins, so `@scope/ui/core` prefers
 * a `@scope/ui/core` package over a `@scope/ui` one when both exist.
 */
function matchPackage(importPath: string, ws: WorkspacePackages, fromFile?: string): { name: string; dir: string } | null {
  const own = fromFile && ws.ownNames ? nearestOwnName(fromFile.replace(/\\/g, '/'), ws.ownNames) : null;
  if (own && longestName(importPath, [own.name]) !== null) return own;
  const scoped = scopedPackage(importPath, ws, fromFile);
  if (scoped) return scoped;
  const name = longestName(importPath, ws.byName.keys());
  if (name === null) return null;
  const dir = ws.byName.get(name)!;
  return fromFile !== undefined && leavesWorkspaceRoot(fromFile, dir, ws) ? null : { name, dir };
}

/** The nested root (see WorkspacePackages.nestedRoots) `file` is under, the deepest; `''` for the project's own. */
function workspaceRootOf(file: string, roots: string[]): string {
  let root = '';
  for (const dir of roots) {
    if (dir.length > root.length && file.startsWith(dir + '/')) root = dir;
  }
  return root;
}

/** Whether `target`, a project path, lies outside the nested root `file` is under, if it is under one. */
export function leavesWorkspaceRoot(file: string, target: string, ws: WorkspacePackages | null | undefined): boolean {
  const roots = ws?.nestedRoots;
  if (!roots) return false;
  const root = workspaceRootOf(file.replace(/\\/g, '/'), roots);
  return root !== '' && !target.replace(/\\/g, '/').startsWith(root + '/');
}

/** The path dependency the nearest declaring manifest above `fromFile` maps `importPath` to. */
function scopedPackage(importPath: string, ws: WorkspacePackages, fromFile?: string): { name: string; dir: string } | null {
  if (!fromFile || !ws.scopedByName) return null;
  let dir = fromFile.replace(/\\/g, '/');
  while (dir !== '') {
    const slash = dir.lastIndexOf('/');
    dir = slash < 0 ? '' : dir.slice(0, slash);
    const names = ws.scopedByName.get(dir);
    if (!names) continue;
    const name = longestName(importPath, names.keys());
    if (name !== null) return { name, dir: names.get(name)! };
  }
  return null;
}

function longestName(importPath: string, names: Iterable<string>): string | null {
  let best: string | null = null;
  for (const name of names) {
    if ((importPath === name || importPath.startsWith(name + '/')) && (best === null || name.length > best.length)) best = name;
  }
  return best;
}

/**
 * The targets a package's manifest declares for `subpath` (`''` or
 * `/widgets`), best first: its `exports` entry, then, for the package root,
 * its `main`-style fields.
 */
function declaredEntries(entries: PackageEntries | undefined, subpath: string): string[] {
  if (!entries) return [];
  const exported = entries.exports ? exportedTargets(entries.exports, '.' + subpath) : [];
  return subpath ? exported : [...new Set([...exported, ...(entries.main ?? [])])];
}

/** `exports`' targets for `key`: the exact key's, else the `*` pattern's with the longest prefix, its `*`s filled in. */
function exportedTargets(exports: Map<string, string[]>, key: string): string[] {
  const exact = exports.get(key);
  if (exact) return exact;
  let best: { prefix: string; match: string; targets: string[] } | null = null;
  for (const [pattern, targets] of exports) {
    const star = pattern.indexOf('*');
    if (star < 0 || pattern.indexOf('*', star + 1) >= 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (key.length < prefix.length + suffix.length || !key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (best && prefix.length <= best.prefix.length) continue;
    best = { prefix, match: key.slice(prefix.length, key.length - suffix.length), targets };
  }
  return best ? best.targets.map((t) => t.split('*').join(best!.match)) : [];
}

/**
 * The workspace map as a stable string: every name, scope, directory and
 * declared entry an import can be resolved by. Two loads that agree on it
 * resolve every package import the same way; sync compares it with the one
 * the index was built with to see a package.json edit (#2456, #2502).
 */
export function workspaceFingerprint(ws: WorkspacePackages | null): string {
  if (!ws) return 'none';
  const sorted = <V>(map: Map<string, V> | undefined): Array<[string, V]> =>
    map ? [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : [];
  const canonical = JSON.stringify({
    byName: sorted(ws.byName),
    entryByName: sorted(ws.entryByName),
    scoped: sorted(ws.scopedByName).map(([dir, names]) => [dir, sorted(names)]),
    entries: sorted(ws.entriesByDir).map(([dir, e]) => [dir, sorted(e.exports), sorted(e.browser), e.main ?? []]),
    nested: ws.nestedRoots ?? [],
    ...(ws.ownNames ? { own: sorted(ws.ownNames) } : {}),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Each map's package folders, outermost first. */
const PACKAGE_DIRS = new WeakMap<WorkspacePackages, string[]>();

/**
 * The folder of the package `file` is in — a workspace member, a path
 * dependency's target, or one its own files import by name — the outermost
 * when packages nest, or null. The project's own folder is `''`, for a file
 * in no other. Every
 * import of a package by its name lands in its folder, inner packages'
 * files included.
 */
export function workspacePackageDirOf(ws: WorkspacePackages, file: string): string | null {
  let dirs = PACKAGE_DIRS.get(ws);
  if (!dirs) {
    const all = new Set(ws.byName.values());
    for (const names of ws.scopedByName?.values() ?? []) for (const dir of names.values()) all.add(dir);
    for (const [dir, name] of ws.ownNames ?? []) if (name !== '') all.add(dir);
    dirs = [...all].filter((dir) => dir !== '').sort((a, b) => a.length - b.length);
    PACKAGE_DIRS.set(ws, dirs);
  }
  return dirs.find((dir) => file.startsWith(dir + '/')) ?? (ws.ownNames?.get('') ? '' : null);
}

/** Read workspace glob patterns from package.json + pnpm-workspace.yaml. */
function readWorkspaceGlobs(projectRoot: string): string[] {
  const out: string[] = [];

  // package.json `workspaces` (npm / yarn / bun): array, or Yarn's
  // `{ packages: [...], nohoist: [...] }` object form.
  try {
    const pkg = JSON.parse(
      readRegularFileSync(path.join(projectRoot, 'package.json'), 'utf-8')
    );
    const ws = pkg?.workspaces;
    if (Array.isArray(ws)) {
      out.push(...ws.filter((w: unknown): w is string => typeof w === 'string'));
    } else if (ws && Array.isArray(ws.packages)) {
      out.push(...ws.packages.filter((w: unknown): w is string => typeof w === 'string'));
    }
  } catch {
    /* no / invalid package.json — not a workspace root */
  }

  // pnpm-workspace.yaml `packages:` list. Parsed with a minimal line
  // scanner so we don't pull in a YAML dependency.
  try {
    const yaml = readRegularFileSync(path.join(projectRoot, 'pnpm-workspace.yaml'), 'utf-8');
    out.push(...parsePnpmPackages(yaml));
  } catch {
    /* no pnpm-workspace.yaml */
  }

  return out;
}

/**
 * Minimal pnpm-workspace.yaml `packages:` extractor. Handles the only shape
 * pnpm actually uses:
 *   packages:
 *     - 'packages/*'
 *     - "apps/*"
 *     - tools/build
 */
function parsePnpmPackages(yaml: string): string[] {
  const out: string[] = [];
  const lines = yaml.split(/\r?\n/);
  let inPackages = false;
  for (const line of lines) {
    if (/^\s*packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const item = line.match(/^\s*-\s*(.+?)\s*$/);
      if (item) {
        out.push(item[1]!.replace(/^['"]|['"]$/g, ''));
        continue;
      }
      // A non-list, non-blank line ends the `packages:` block.
      if (line.trim() !== '' && !/^\s/.test(line)) inPackages = false;
    }
  }
  return out;
}

/** Folders no wildcard matches: installed packages. */
const GLOB_SKIP_DIRS = new Set(['node_modules', 'bower_components']);
/**
 * Folders a `**` doesn't descend into either, as pnpm's default ignores
 * don't: their fixture packages are no members, and their names (`react`,
 * `lodash`) would make imports of the real package the project's.
 */
const GLOBSTAR_SKIP_DIRS = new Set(['test', 'tests']);
/** How far a `**` reaches below the glob's literal prefix, and how many folders one glob reads. */
const GLOBSTAR_MAX_DEPTH = 8;
const GLOB_DIR_BUDGET = 10_000;

/**
 * Expand a workspace glob to the member directories it matches, nearest
 * first: `packages/*`, `packages/plugin-*`, `apps/*\/web`, `{apps,libs}/*`,
 * and the nested members of pnpm's `packages/**\/*` or npm's `libs/**\/*`
 * (folo's `@follow/utils` is `packages/internal/utils`, two levels down).
 * A wildcard never matches a dot-folder or one of GLOB_SKIP_DIRS, and a `**`
 * none of GLOBSTAR_SKIP_DIRS; a folder the glob names literally is always
 * entered. Breadth-first with sorted names, so a member nearer the root wins
 * a package name a deeper copy also declares.
 *
 * A member is a folder of the project. An entry that leaves it (`../shared`,
 * `../*`, `packages/../../x`, an absolute path) names none: nothing there is
 * indexed, so taking its name for the project's own only stopped the import
 * from reading as an outside package's, and the name matcher then bound its
 * names to unrelated project code (#3093).
 */
function expandWorkspaceGlob(projectRoot: string, pattern: string): string[] {
  const norm = pattern.replace(/\\/g, '/').replace(/\/+$/, '');
  if (path.isAbsolute(norm) || escapesRoot(path.posix.normalize(norm))) return [];
  const glob = compileGlob(norm);
  const first = glob.findIndex((seg) => seg.wildcard);
  if (first === -1) return [norm]; // exact directory

  const base = glob.slice(0, first).map((seg) => seg.text).join('/');
  const start = globClosure(glob, new Set([first]));
  // `tools/**` is `tools` too, as npm and pnpm match `tools/**/package.json`.
  const out: string[] = start.has(glob.length) ? [base || '.'] : [];
  let level = [{ rel: base, states: start }];
  let read = 0;
  for (let depth = 0; level.length > 0 && depth <= GLOBSTAR_MAX_DEPTH; depth++) {
    const next: typeof level = [];
    for (const { rel, states } of level) {
      if (++read > GLOB_DIR_BUDGET) {
        logDebug('workspace glob stopped at its folder budget', { pattern, read });
        return out;
      }
      let names: string[];
      try {
        names = fs.readdirSync(path.join(projectRoot, rel), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort();
      } catch {
        continue;
      }
      for (const name of names) {
        const advanced = globStep(glob, states, name, true);
        if (advanced.size === 0) continue;
        const child = rel ? `${rel}/${name}` : name;
        if (advanced.has(glob.length)) out.push(child);
        if ([...advanced].some((state) => state < glob.length)) next.push({ rel: child, states: advanced });
      }
    }
    level = next;
  }
  return out;
}

/** Whether a negated workspace glob's pattern (`**\/example`, `examples/with-*`) matches a member directory. */
function workspaceGlobMatches(pattern: string, dir: string): boolean {
  const glob = compileGlob(pattern.replace(/\\/g, '/').replace(/\/+$/, ''));
  let states = globClosure(glob, new Set([0]));
  for (const name of dir.split('/').filter((s) => s !== '' && s !== '.')) {
    states = globStep(glob, states, name, false);
    if (states.size === 0) return false;
  }
  return states.has(glob.length);
}

interface GlobSegment {
  text: string;
  /** `**`: any number of folders, none included. */
  globstar: boolean;
  wildcard: boolean;
  re: RegExp | null;
}

/** A glob's folder segments: `*`, `?` and `{a,b}` within one, `**` across them. */
function compileGlob(pattern: string): GlobSegment[] {
  return pattern.split('/').filter((s) => s !== '' && s !== '.').map((text) => {
    if (text === '**') return { text, globstar: true, wildcard: true, re: null };
    if (!/[*?{]/.test(text)) return { text, globstar: false, wildcard: false, re: null };
    const source = text
      .replace(/[.+^$()|[\]\\]/g, '\\$&')
      .replace(/\*+/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\{([^{}]*)\}/g, (_, alts: string) => `(?:${alts.split(',').join('|')})`);
    return { text, globstar: false, wildcard: true, re: new RegExp(`^${source}$`) };
  });
}

/** The states a folder named `name` leads to from `states`; `walking` skips what pnpm's walk skips. */
function globStep(glob: GlobSegment[], states: Set<number>, name: string, walking: boolean): Set<number> {
  const next = new Set<number>();
  const hidden = walking && (name.startsWith('.') || GLOB_SKIP_DIRS.has(name));
  for (const i of states) {
    const seg = glob[i];
    if (!seg) continue;
    if (seg.globstar) {
      if (!hidden && !(walking && GLOBSTAR_SKIP_DIRS.has(name))) next.add(i);
    } else if (seg.re ? !hidden && seg.re.test(name) : seg.text === name) {
      next.add(i + 1);
    }
  }
  return globClosure(glob, next);
}

/** `states` with every `**` that can match no folder at all stepped over. */
function globClosure(glob: GlobSegment[], states: Set<number>): Set<number> {
  for (const i of [...states]) {
    for (let j = i; glob[j]?.globstar; j++) states.add(j + 1);
  }
  return states;
}

/** Read the `name` field from a member directory's package.json. */
function readPackageName(dirAbs: string): string | null {
  try {
    const pkg = JSON.parse(readRegularFileSync(path.join(dirAbs, 'package.json'), 'utf-8'));
    return typeof pkg?.name === 'string' && pkg.name ? pkg.name : null;
  } catch {
    return null;
  }
}
