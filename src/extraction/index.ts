/**
 * Extraction Orchestrator
 *
 * Coordinates file scanning, parsing, and database storage.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import {
  Language,
  FileRecord,
  ExtractionResult,
  ExtractionError,
  Edge,
  UnresolvedReference,
} from '../types';
import { QueryBuilder, NodeIdentity } from '../db/queries';
import { extractFromSource } from './tree-sitter';
import { ParseWorkerPool, parseWindowSize, resolveParsePoolSize, resolveParseTimeoutMs } from './parse-pool';
import { StoreWriter, StoreBundle, finalizeStoreBundle } from './store-writer';
import { materializeKernelResult } from './kernel';
import { symbolKeyRows } from '../db/symbol-keys';
import { detectGeneratedFile } from './generated-detection';
import { detectLanguage, isSourceFile, isLanguageSupported, isFileLevelOnlyLanguage, initGrammars, loadGrammarsForLanguages, readGrammarWasmBytes, isMpegTransportStream, hasMpegTsExtension, MPEG_TS_SNIFF_BYTES, hasGrammarLoadFailure, createShopifyJsonClassifier, type ShopifyJsonClassification } from './grammars';
import { loadExtensionOverrides, loadIncludeIgnoredPatterns, loadExcludePatterns, loadIncludePatterns, PROJECT_CONFIG_FILENAME } from '../project-config';
import { isCodeGraphDataDir } from '../directory';
import { logDebug, logWarn } from '../errors';
import { validatePathWithinRoot, normalizePath, isMissingPathError, escapesRoot, safeJsonParse, lexicalPathWithinRoot } from '../utils';
import ignore, { Ignore } from 'ignore';
import { detectFrameworks, getFrameworkResolver } from '../resolution/frameworks';
import { declaredDependencies } from '../resolution/frameworks/package-deps';
import type { ResolutionContext } from '../resolution/types';
import { createYielder, type MaybeYield } from '../resolution/cooperative-yield';
import { resurrectRefFromDroppedEdge } from '../resolution/resurrect-ref';
import { createImportReader, reopenReferencesThroughRemovedFiles } from '../resolution/module-importers';
import { manifestEvidence, type ManifestEvidence } from '../resolution/workspace-packages';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp, readBoundedSource, readBoundedSourceSync, readRegularFileSync } from '../file-limits';
export { oversizeStamp };

/**
 * Number of files to read in parallel during indexing.
 * File reads are I/O-bound; batching overlaps I/O wait with CPU parse work.
 */
const FILE_IO_BATCH_SIZE = 10;

/**
 * How many files the `sync()` reconcile processes between cooperative yields to
 * the event loop. The reconcile runs two O(files) loops of synchronous `fs`
 * calls (existsSync for removals, statSync for adds/mods); on a very large repo
 * (~100k files) an un-yielded run wedges the main thread for minutes, which both
 * trips the liveness watchdog (it SIGKILLs a process whose loop stops turning)
 * and blocks the first MCP tool call behind the catch-up gate (issue #905).
 * Yielding every N files keeps the socket, the watchdog heartbeat, and any
 * concurrent read query responsive while the reconcile runs.
 */
const SYNC_RECONCILE_YIELD_INTERVAL = 1000;

// PARSER_RESET_INTERVAL moved to parse-worker.ts (runs in worker thread)

/**
 * Maximum time (ms) to wait for a single file to parse in the worker thread.
 * If tree-sitter hangs or WASM runs out of memory, this prevents the entire
 * indexing run from freezing. The worker is restarted after a (hard) timeout.
 * Env-overridable via CODEGRAPH_PARSE_TIMEOUT_MS for slow storage (#1231).
 */
const PARSE_TIMEOUT_MS = resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS);

/**
 * Number of files to parse before recycling the worker thread.
 * WASM linear memory can grow but NEVER shrink (WebAssembly spec limitation).
 * The only way to reclaim tree-sitter's WASM heap is to destroy the entire
 * V8 isolate by terminating the worker thread and spawning a fresh one.
 * This interval balances memory usage against the cost of reloading grammars.
 */
const WORKER_RECYCLE_INTERVAL = 250;

/**
 * Progress callback for indexing operations
 */
export interface IndexProgress {
  phase: 'scanning' | 'parsing' | 'storing' | 'resolving' | 'linking';
  current: number;
  total: number;
  currentFile?: string;
}

/**
 * Result of an indexing operation
 */
export interface IndexResult {
  success: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  /**
   * How many indexable files the scan discovered — the ground truth the
   * indexed/skipped/errored tallies must add up to. A shortfall means files
   * were silently dropped mid-pipeline (e.g. a killed worker under load) and
   * the index is PARTIAL; callers surface that rather than trusting the
   * counts. Only set by full-index runs (indexAll), not indexFiles/sync.
   */
  filesDiscovered?: number;
  /**
   * Files the scan saw but has no grammar for, tallied by extension. Only the
   * degenerate case needs it: a project of unsupported files otherwise looks
   * exactly like an empty one (0 files, state `complete`), so nothing tells the
   * user — or an agent — that there was code here CodeGraph could not read
   * (#1502). Counted during the scan's existing walk.
   */
  filesSkippedUnsupported?: number;
  /** The most common unsupported extensions, biggest first. */
  topUnsupportedExtensions?: { ext: string; count: number }[];
  nodesCreated: number;
  edgesCreated: number;
  errors: ExtractionError[];
  /**
   * Wall time in milliseconds. `CodeGraph.indexAll` reports the whole run —
   * scanning, parsing and storing, then resolving references and linking —
   * as it does the node and edge totals; the orchestrator's own result
   * covers only the files' extraction.
   */
  durationMs: number;
}

/** The languages whose modules pass bindings on with `export … from` (#2978). */
const RE_EXPORTING_LANGUAGES = new Set<string>(['typescript', 'tsx', 'javascript', 'jsx']);
const DEFERRED_CALLER_REBINDS = 'deferred_caller_rebinds';

/**
 * Files a resolution answer's receiver type can be read from (`typeFrom`):
 * python modules and stubs, and TS/JS modules, whose signatures type the
 * callbacks other files pass them.
 */
const TYPE_FROM_FILE = /\.(?:pyi?|[mc]?[jt]sx?)$/;

/**
 * Result of a sync operation
 */
export interface SyncResult {
  /** References attempted by the pending-reference recovery sweep, if run. */
  pendingRefsProcessed?: number;
  /** Pending references successfully resolved by the recovery sweep. */
  pendingRefsResolved?: number;
  /** Pending references the recovery sweep could not resolve. */
  pendingRefsUnresolved?: number;
  filesChecked: number;
  filesAdded: number;
  filesModified: number;
  filesRemoved: number;
  nodesUpdated: number;
  /**
   * Wall time in milliseconds. `CodeGraph.sync` reports the whole sync,
   * resolution and linking included; the orchestrator's own result covers
   * only reconciling and re-extracting the files.
   */
  durationMs: number;
  changedFilePaths?: string[];
  /**
   * The part of `changedFilePaths` that had nothing indexed before this sync:
   * new files, and tracked ones that had no nodes (over the size limit, or a
   * parse failure) and now do. The latter are still counted as modified.
   */
  addedFilePaths?: string[];
  /** Paths not absorbed because reading or extraction failed; retain for status/retry. */
  failedFilePaths?: string[];
  /** Project-relative files or directories for which sync encountered access denied. */
  permissionDeniedPaths?: string[];
  /**
   * Symbol names whose set of definitions this sync CHANGED — names the synced
   * files gained or lost, as the symmetric difference of their `file\0name`
   * definition pairs before and after the store phase (per file, so a name
   * moving between two changed files does not cancel itself out).
   * Resolution picks among all same-named definitions project-wide,
   * so these are exactly the names whose already-resolved edges — in files this
   * sync never touched — may now bind elsewhere and must be re-resolved for the
   * index to stay convergent with a full rebuild (CG-33).
   *
   * A body-only edit leaves this empty, which is the common case and costs
   * nothing downstream.
   */
  definitionDelta?: string[];
  /**
   * Modified ES modules whose `export … from` statements changed: a re-export
   * that points at another module now (`export { foo } from './a'` →
   * `'./b'`), one taken away or added, or a clause that passes other names on.
   * Their importers' bindings through them must be re-resolved: nothing those
   * files declare changed, and the importers never did (#2978). An edit to a
   * plain `import` leaves this empty.
   */
  reExportsChangedFilePaths?: string[];
  /** Tracked files this sync found gone and deleted from the index. */
  removedFilePaths?: string[];
  /** Shopify JSON files whose refs were re-opened after theme ownership changed. */
  shopifyReopenedFiles?: string[];
  /**
   * The frameworks extraction detected, when this sync had to detect them
   * again because what detection read had changed (#2516). Absent when the
   * cached detection still held.
   */
  detectedFrameworks?: string[];
}

/**
 * Calculate SHA256 hash of file contents
 */
export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}


/**
 * What change detection hashes for a file: its text when it is under the size
 * limit, the size stamp when it is over — an oversize file is never decoded.
 * Returns `null` for directories and MPEG transport streams named `.ts`
 * (#1910). The stream check uses the bytes already read and runs only for new,
 * changed or retried files, avoiding a read per `.ts` file at discovery.
 */
function readSourceOrStamp(fullPath: string, initialStats = fs.statSync(fullPath)): string | null {
  // Git can still name a source file that has been replaced by a directory.
  if (initialStats.isDirectory()) return null;
  const { stats, bytes } = readBoundedSourceSync(fullPath, initialStats);
  if (bytes === null) return oversizeStamp(stats.size);
  return isMpegTsBytes(fullPath, bytes) ? null : bytes.toString('utf8');
}

/**
 * What framework detection found at a path, to tell later whether it changed:
 * a file's size and modification time, a folder's sub-folders, or '-' when
 * nothing is there.
 */
function diskSignature(fullPath: string, isFolder = false): string {
  try {
    if (isFolder) {
      return fs.readdirSync(fullPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .join('/');
    }
    const stats = fs.statSync(fullPath, { throwIfNoEntry: false });
    return stats ? `${stats.size}:${stats.mtimeMs}` : '-';
  } catch {
    return '-';
  }
}

/** Whether these bytes, read from `filePath`, are a `.ts` MPEG transport stream (#1910). */
function isMpegTsBytes(filePath: string, bytes: Buffer): boolean {
  if (!hasMpegTsExtension(filePath) || !isMpegTransportStream(bytes.subarray(0, MPEG_TS_SNIFF_BYTES))) return false;
  logDebug('Skipping MPEG transport stream named .ts — not TypeScript', { filePath });
  return true;
}

/**
 * Directory names that are dependency, build, cache, or tooling output across the
 * languages/frameworks CodeGraph supports — curated from the canonical
 * github/gitignore templates. Excluded by default so the graph reflects your code,
 * not third-party noise, without requiring a `.gitignore` (issue #407). The
 * exclusion applies uniformly (git or not, tracked or not); the only opt-in is an
 * explicit `.gitignore` negation (e.g. `!vendor/`). First-party-prone or generic
 * names (`packages`, `lib`, `app`, `bin`, `src`, `deps`, `env`, `tmp`, `storage`,
 * `Library`) are deliberately NOT listed, to avoid ever hiding real source.
 *
 * Only dirs that actually contain *indexable source* (or are enormous) earn a slot
 * — IDE/state dirs like `.idea`/`.vs` are omitted because CodeGraph indexes only
 * recognized source extensions, so they produce no symbols regardless.
 */
const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  // JS / TS — dependency directories
  'node_modules', 'bower_components', 'jspm_packages', 'web_modules',
  '.yarn', '.pnpm-store',
  // JS / TS — framework & bundler build / cache / deploy output
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache', '.angular',
  '.docusaurus', 'storybook-static', '.vinxi', '.nitro', 'out-tsc',
  '.vercel', '.netlify', '.wrangler',
  // Build output (common across ecosystems)
  'dist', 'build', 'out', '.output',
  // Test / coverage
  'coverage', '.nyc_output',
  // Python
  '__pycache__', '__pypackages__', '.venv', 'venv', '.pixi', '.pdm-build',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.nox', '.hypothesis',
  '.ipynb_checkpoints', '.eggs',
  // Rust / JVM (Maven, Gradle, Scala)
  'target', '.gradle',
  // .NET
  'obj',
  // Vendored deps (Go, PHP/Composer, Ruby/Bundler)
  'vendor',
  // Swift / iOS
  '.build', 'Pods', 'Carthage', 'DerivedData', '.swiftpm',
  // Dart / Flutter
  '.dart_tool', '.pub-cache',
  // Native (Android NDK, C/C++ deps)
  '.cxx', '.externalNativeBuild', 'vcpkg_installed',
  // Scala tooling
  '.bloop', '.metals',
  // Lua / Luau (LuaRocks)
  'lua_modules', '.luarocks',
  // Delphi / RAD Studio IDE backups (duplicate .pas source — would double-count)
  '__history', '__recovery',
  // Generic cache
  '.cache',
]);

/**
 * Android resource directory types. A `res/` tree holds ONLY non-code resources —
 * layouts, drawables, value bags (strings/colors/styles), menus, navigation
 * graphs — split into one typed subdirectory per kind, optionally density/locale/
 * version-qualified (`values-es`, `drawable-hdpi`, `layout-v21`, …). None of it
 * yields an extractable code symbol, yet on an Android app it DOMINATES the tree
 * (one report: 26k XML files = 97% of the project, 0 symbols), bloating the DB,
 * slowing indexing, and skewing both the file count and `codegraph_explore`
 * results (#1047). So these are excluded by default. The structure is
 * self-identifying — a non-Android project has no `res/layout/` etc., so it's
 * untouched — and the only XML that DOES produce symbols (MyBatis mappers) lives
 * under `src/main/resources/`, never `res/`, so nothing useful is dropped.
 * `res/raw/` is deliberately NOT here: it holds arbitrary bundled assets that can
 * be code-ish (a `.sql` schema, a `.js`), so we leave it indexed. Override any of
 * these with a `.gitignore` negation (e.g. `!res/values/`).
 */
const ANDROID_RES_TYPES: readonly string[] = [
  'anim', 'animator', 'color', 'drawable', 'font', 'layout',
  'menu', 'mipmap', 'navigation', 'transition', 'values', 'xml',
];

/**
 * `build` is also a legal JVM package segment: directories named `build` under
 * a conventional source root (any source set: main, test, androidTest, ...) are
 * packages, not module/build output (#1642).
 */
const JVM_BUILD_PACKAGE_DIRS: readonly string[] = [
  '**/src/*/java/**/build/',
  '**/src/*/kotlin/**/build/',
  '**/src/*/scala/**/build/',
];

/** Gitignore-style patterns for the `ignore` matcher: the dirs above plus a few globs. */
const DEFAULT_IGNORE_PATTERNS: string[] = [
  ...Array.from(DEFAULT_IGNORE_DIRS, (d) => `${d}/`),
  '*.egg-info/',     // Python packaging metadata
  'cmake-build-*/',  // CLion / CMake build trees
  'bazel-*/',        // Bazel output symlink trees
  // Android resource dirs at any depth, with their qualifier variants (#1047).
  ...ANDROID_RES_TYPES.map((t) => `**/res/${t}*/`),
  // Keep JVM packages named `build` (#1642). Unignore only the directory, not
  // its subtree: other defaults still apply.
  ...JVM_BUILD_PACKAGE_DIRS.map((d) => `!${d}`),
  // Walk a `build` folder below `src/` too: a project can keep a whole
  // feature or module there. Only its hand-written source files are indexed
  // — see buildOutputFolderUnderSrc. Other defaults still apply inside it.
  '!**/src/**/build/',
];

/**
 * Source files no compiler or bundler writes into a build folder: TypeScript
 * (with its module and ArkTS variants), JSX, and Vue, Svelte and Astro
 * components, whose builds emit JavaScript, declarations, CSS, HTML and
 * source maps instead; and Go, C# and Rust, whose toolchains write elsewhere
 * (Go's binaries, .NET's `bin/` and `obj/`, Cargo's `target/`). Python, C and
 * C++, PHP and Java are left out: setuptools and frozen apps copy `.py` into
 * `build/`, CMake generates C and C++ there, WordPress builds `build/*.php`.
 */
const HAND_WRITTEN_SOURCE = /\.(?:[mc]?ts|tsx|ets|jsx|vue|svelte|astro|go|cs|rs)$/i;
/** TypeScript declarations, which `tsc` writes beside its JavaScript. */
const DECLARATION_FILE = /\.d\.(?:[mc]?ts|ets)$/i;
/** Matches the JVM packages named `build`, whose whole subtree stays indexed. */
const jvmBuildPackages = ignore().add(JVM_BUILD_PACKAGE_DIRS);

/**
 * The `build` folder below a `src/` folder that file `rel` sits in, with a
 * trailing slash (`src/build/` for `src/build/legacy/page.tsx`), or null. A JVM
 * package named `build` (#1642) does not count.
 */
function srcBuildFolderOf(rel: string): string | null {
  if (!/(?:^|\/)build\//i.test(rel)) return null;
  const parts = rel.split('/');
  let inSrc = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!.toLowerCase();
    if (part === 'src') {
      inSrc = true;
    } else if (part === 'build' && inSrc) {
      const folder = parts.slice(0, i + 1).join('/') + '/';
      return jvmBuildPackages.ignores(folder) ? null : folder;
    }
  }
  return null;
}

/**
 * When `rel` is a file in a `build` folder below `src/` that a build step could
 * have written, that folder (see {@link srcBuildFolderOf}); otherwise null.
 *
 * The folder itself is walked: projects keep real source there (luci-go
 * milo's whole `src/build/` feature, Go's `src/go/build`, a .NET solution's
 * `src/Build/` project). But an output tree built or copied into `src/` — a
 * nested CRA app's `build/`, a vendored pdf.js, a Laravel `public/build` —
 * holds JavaScript, CSS, HTML and maps, never {@link HAND_WRITTEN_SOURCE}, so
 * only those hand-written types are indexed from it. Paths
 * without an extension are left alone: they are directories (a watcher event
 * for a removed folder carries no trailing slash), never files a build writes.
 */
function buildOutputFolderUnderSrc(rel: string): string | null {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  if (!name.includes('.')) return null;
  if (HAND_WRITTEN_SOURCE.test(name) && !DECLARATION_FILE.test(name)) return null;
  return srcBuildFolderOf(rel);
}

/**
 * `ig` with {@link buildOutputFolderUnderSrc} applied on top of its patterns,
 * for every caller of the defaults alike. `projectRules` are the project's own
 * root ignore rules: a file they re-include by name, or whose folder they
 * re-include from the `build` folder down (`!src/build/`, the documented
 * opt-in), keeps every type, as it did before this rule.
 */
function excludeBuildOutputUnderSrc(ig: Ignore, projectRules: Ignore | null): Ignore {
  const ignoredByPatterns = ig.ignores.bind(ig);
  ig.ignores = (rel: string): boolean => {
    if (ignoredByPatterns(rel)) return true;
    const folder = buildOutputFolderUnderSrc(rel);
    if (folder === null) return false;
    if (!projectRules) return true;
    // The file, then each folder above it up to the `build` folder.
    for (let end = rel.length; end >= folder.length; end = rel.lastIndexOf('/', end - 2) + 1) {
      if (projectRules.test(rel.slice(0, end)).unignored) return false;
    }
    return true;
  };
  return ig;
}

/** True if `buf` decodes as strict UTF-8 (no invalid byte sequences). */
function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a `.gitignore` and return patterns safe to hand to the `ignore` matcher —
 * never throwing, even when the file isn't real gitignore text. Two failure
 * modes, both seen in the wild (issue #682):
 *
 *  - The file isn't valid UTF-8 — e.g. transparently encrypted in place by
 *    corporate DLP / endpoint-security software, leaving a UTF-16 header plus
 *    ciphertext. None of it is meaningful patterns, so the whole file is skipped.
 *  - The file is text but a single line can't be compiled to a regex by the
 *    `ignore` library — `\\[` and friends throw "Unterminated character class".
 *    Crucially the throw is LAZY (at match time, not `.add()`), so it would
 *    otherwise escape mid-scan. That one pattern is dropped; the rest are kept.
 *
 * Either way a warning that NAMES the file is logged (the reporter couldn't tell
 * which `.gitignore` was at fault) and indexing continues instead of aborting.
 * Returns '' when there's nothing usable.
 */
function readGitignorePatterns(giPath: string): string {
  let buf: Buffer;
  try {
    buf = readRegularFileSync(giPath);
  } catch {
    return ''; // unreadable (permissions / race), or no regular file — treat as absent
  }
  // A NUL byte never appears in real gitignore text, and a fatal UTF-8 decode
  // catches the rest. Such a file isn't ignore patterns at all.
  if (buf.includes(0) || !isValidUtf8(buf)) {
    logWarn(
      'Ignoring a .gitignore that is not valid UTF-8 text — it may have been encrypted ' +
        'in place by endpoint-security software. Indexing continues without it.',
      { file: giPath },
    );
    return '';
  }
  const content = buf.toString('utf-8');
  // Fast path: one `.ignores()` call forces the library to compile EVERY rule,
  // so if it doesn't throw, the whole file is safe to use verbatim.
  try {
    ignore().add(content).ignores('.codegraph-probe');
    return content;
  } catch {
    // Fall through: a line is uncompilable — keep the good ones, drop the bad.
  }
  const kept: string[] = [];
  let dropped = 0;
  for (const line of content.split(/\r?\n/)) {
    try {
      ignore().add(line).ignores('.codegraph-probe');
      kept.push(line);
    } catch {
      dropped++;
    }
  }
  if (dropped > 0) {
    logWarn(
      `Skipped ${dropped} unparseable pattern(s) in a .gitignore; the rest are applied.`,
      { file: giPath },
    );
  }
  return kept.join('\n');
}

/**
 * Resolve the repository GIT_DIR for `repoRoot` (a `.git` directory, or the
 * target of a `.git` file pointer). Null when this isn't a git checkout.
 */
function resolveGitDir(repoRoot: string): string | null {
  const gitPath = path.join(repoRoot, '.git');
  let st: fs.Stats;
  try {
    st = fs.statSync(gitPath);
  } catch {
    return null;
  }
  if (st.isDirectory()) return gitPath;
  if (!st.isFile()) return null;
  try {
    const raw = fs.readFileSync(gitPath, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(repoRoot, raw);
  } catch {
    return null;
  }
}

/**
 * The sparse checkout of the repository holding `dir`, as a stamp to compare
 * ({@link INDEXED_SPARSE_CHECKOUT_KEY}): a hash of its patterns and of the config
 * lines that switch them, since `git sparse-checkout disable` leaves the patterns
 * as they were. No git process, so this is safe on every `status`: a repository
 * that has never been sparse has no patterns file, and that failed read is the
 * whole cost and the answer, ''.
 */
function sparseCheckoutStamp(dir: string): string {
  let repoRoot = path.resolve(dir);
  while (!fs.existsSync(path.join(repoRoot, '.git'))) {
    const parent = path.dirname(repoRoot);
    if (parent === repoRoot) return '';
    repoRoot = parent;
  }
  const gitDir = resolveGitDir(repoRoot);
  if (!gitDir) return '';
  let patterns: string;
  try {
    patterns = readRegularFileSync(path.join(gitDir, 'info', 'sparse-checkout'), 'utf8');
  } catch {
    return '';
  }
  // Which of the two git writes depends on `extensions.worktreeConfig`, and a
  // linked worktree's git dir holds only its own `config.worktree`.
  const switches = ['config', 'config.worktree'].flatMap((name) => {
    try {
      return readRegularFileSync(path.join(gitDir, name), 'utf8').split('\n').filter((line) => /sparsecheckout/i.test(line));
    } catch {
      return [];
    }
  });
  return hashContent(`${patterns}\0${switches.join('\n')}`);
}

/** Expand a leading `~/` the way git does for `core.excludesFile`. */
function expandUserPath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Root-relative exclude patterns from git sources that are NOT the root
 * `.gitignore`: `.git/info/exclude` and `core.excludesFile`. Same semantics as
 * the root `.gitignore`, so they merge into {@link buildDefaultIgnore}. Without
 * these, the watcher / FS-walk scope silently diverged from
 * `git ls-files --exclude-standard` (#1728).
 */
function readGitExcludeExtraPatterns(rootDir: string): string {
  const chunks: string[] = [];
  const gitDir = resolveGitDir(rootDir);
  if (gitDir) {
    const excludePath = path.join(gitDir, 'info', 'exclude');
    if (fs.existsSync(excludePath)) {
      const patterns = readGitignorePatterns(excludePath);
      if (patterns) chunks.push(patterns);
    }
  }
  try {
    const configured = execFileSync(
      'git',
      ['-C', rootDir, 'config', '--get', 'core.excludesFile'],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim();
    if (configured) {
      const abs = expandUserPath(configured);
      if (fs.existsSync(abs)) {
        const patterns = readGitignorePatterns(abs);
        if (patterns) chunks.push(patterns);
      }
    }
  } catch {
    // No git, unset, or timeout — leave extras empty.
  }
  return chunks.join('\n');
}

/**
 * Directories `git ls-files -o -i --exclude-standard --directory` reports as
 * ignored-untracked, relative to `rootDir` (git prints paths relative to its
 * cwd, also when `rootDir` is a subfolder of the repo) and trailing-slashed.
 * Seeded into {@link ScopeIgnore} so nested `.gitignore` effects (and any
 * exclude-standard rule the flat matcher might miss) prune the watcher the
 * same way the indexer skips them (#1728). Each one is a path, not a pattern:
 * see {@link ScopeIgnore}.
 */
function listGitIgnoredDirectories(rootDir: string, sink?: string[]): string[] {
  try {
    const out = execFileSync(
      'git',
      ['-C', rootDir, 'ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
      {
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 50 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    const dirs: string[] = [];
    for (const raw of out.split('\0')) {
      // `./` is git's "this whole directory" for a root that is itself ignored
      // (#936); the root's own files stay in scope.
      if (isWholeCwdEntry(raw)) continue;
      const entry = normalizePath(raw);
      dirs.push(entry.endsWith('/') ? entry : `${entry}/`);
      // As git gave it: a folder with its trailing slash, a file without.
      sink?.push(entry);
    }
    return dirs;
  } catch {
    return [];
  }
}

/**
 * An `ignore` matcher seeded with the built-in defaults, merged with the project's
 * root .gitignore so a negation there (e.g. `!vendor/`) overrides a default, plus
 * git's other root-relative exclude files (`.git/info/exclude`, `core.excludesFile`)
 * so watcher / FS-walk scope matches `git ls-files --exclude-standard` (#1728).
 * Shared by both enumeration paths so behavior is identical with or without git —
 * and so the defaults apply to tracked files too (committing a dependency dir
 * doesn't make it project code; the explicit `.gitignore` negation is the only
 * opt-in).
 */
export function buildDefaultIgnore(rootDir: string): Ignore {
  const ig = ignore().add(DEFAULT_IGNORE_PATTERNS);
  const projectRules = ignore();
  const rootGitignore = path.join(rootDir, '.gitignore');
  if (fs.existsSync(rootGitignore)) {
    const patterns = readGitignorePatterns(rootGitignore);
    ig.add(patterns);
    projectRules.add(patterns);
  }
  const extra = readGitExcludeExtraPatterns(rootDir);
  if (extra) {
    ig.add(extra);
    projectRules.add(extra);
  }
  return excludeBuildOutputUnderSrc(ig, projectRules);
}

/**
 * Defaults-only ignore matcher (no root `.gitignore` merged). Used wherever the
 * parent repo's own ignore rules must NOT apply — inside embedded child repos,
 * whose gitignore semantics their own `git ls-files` already enforced (#514).
 */
function defaultsOnlyIgnore(): Ignore {
  return excludeBuildOutputUnderSrc(ignore().add(DEFAULT_IGNORE_PATTERNS), null);
}

/**
 * Matcher for the project's `codegraph.json` `includeIgnored` patterns — the
 * explicit opt-in to index embedded git repos living inside gitignored
 * directories (#622, #699). Returns `null` when the project opted in nothing,
 * which is the zero-config DEFAULT: `.gitignore` is then fully respected and a
 * gitignored directory (even one holding nested repos) is never walked or
 * indexed (#970, #976). Built once per scan/sync/scope operation from the scan
 * root and threaded down — never global, so multi-project daemons stay isolated.
 */
function loadIncludeIgnoredMatcher(rootDir: string): Ignore | null {
  const patterns = loadIncludeIgnoredPatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/**
 * Matcher for the project's `codegraph.json` `exclude` patterns — paths to keep
 * OUT of the index even when git-tracked, which `.gitignore` cannot do (#999).
 * The escape hatch for a committed vendor/theme/SDK directory. Returns `null`
 * when nothing is excluded (the zero-config default → no overhead). Matched
 * against project-root-relative paths, so it applies uniformly across the whole
 * workspace, including inside embedded repos (excluding `static/` means gone
 * everywhere). Built once per scan/sync/scope operation from the scan root.
 */
function loadExcludeMatcher(rootDir: string): Ignore | null {
  const patterns = loadExcludePatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/**
 * Matcher for the project's `codegraph.json` `include` patterns — first-party
 * source to force INTO the index even when `.gitignore` drops it (the general
 * whitelist `includeIgnored` never was — that one only revives *embedded git
 * repos*). The case it exists for: a project under a second VCS (SVN/Perforce)
 * `.gitignore`s its own real source so it stays out of Git, yet we still want it
 * indexed. Returns `null` when nothing is force-included (the zero-config
 * default → no overhead, no extra walk). Built once per scan/sync/scope
 * operation from the scan root.
 */
function loadIncludeMatcher(rootDir: string): Ignore | null {
  const patterns = loadIncludePatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/** Glob metacharacters that end the static (literal) prefix of an `include` pattern. */
const GLOB_META = /[*?[\]{}!]/;

/**
 * The static directory prefix of each `include` pattern — the literal leading
 * path up to the first glob segment — trailing-slashed, used to (a) walk only
 * the opted-in subtrees in `collectIncludedFiles` and (b) let `ScopeIgnore` keep
 * the watcher descending toward them. `Tools/` stays `Tools/`; a recursive
 * `Tools/**` glob yields `Tools/`; `src/local/file.ts` yields `src/local/` (the
 * file's dir); a pattern that starts with a glob (like a leading `**`) yields
 * `''`, meaning "no static root — walk the whole tree". Duplicates and roots
 * nested under a broader root are collapsed so each subtree is walked once.
 */
function includeStaticRoots(patterns: string[]): string[] {
  const roots = new Set<string>();
  for (const pattern of patterns) {
    let p = pattern.replace(/^\/+/, '');
    const trailingSlash = p.endsWith('/');
    if (trailingSlash) p = p.slice(0, -1);
    const segs = p.split('/').filter(Boolean);
    const lead: string[] = [];
    for (const s of segs) {
      if (GLOB_META.test(s)) break;
      lead.push(s);
    }
    const hadWildcard = lead.length < segs.length;
    // A wholly-literal pattern with no trailing slash names a file (or a dir we
    // can't tell apart) — drop its last segment so we walk the containing dir
    // and let the matcher pick the file. A trailing slash or a glob means the
    // remaining `lead` is already the directory to walk.
    if (!hadWildcard && !trailingSlash && lead.length > 0) lead.pop();
    if (lead.length === 0) {
      roots.clear();
      roots.add('');
      return ['']; // a top-level glob forces a whole-tree walk; nothing narrower matters
    }
    roots.add(lead.join('/') + '/');
  }
  // Collapse roots nested under a broader one (e.g. drop `a/b/` if `a/` is present).
  const all = [...roots];
  return all.filter((r) => !all.some((other) => other !== r && r.startsWith(other)));
}

/**
 * A folder's real path, for the include walk's cycle guard. The OS's realpath
 * is one call a folder, where the JS one stats every part of the path, which
 * made the walk the bulk of a `status` on a project that includes a large
 * ignored tree (#3086). Some volumes refuse the OS call where the JS one works
 * (a RAM disk, some `subst` and network drives answer EISDIR or the like), so
 * the JS one answers there; throws only when both do.
 */
function walkRealpath(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return fs.realpathSync(dir);
  }
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

type DeniedDirectoryFilter = (filePath: string, checkSource: () => boolean) => boolean;

/** Eligibility evidence for paths a scan could not enumerate or resolve. */
class ScanAccessDenials {
  private readonly files = new Set<string>();
  private readonly directories = new Map<string, DeniedDirectoryFilter[]>();
  gitOmissions?: GitScanOmissions;

  constructor(private readonly reported: Set<string>) {}

  addFile(filePath: string): void {
    this.files.add(filePath);
    this.reported.add(filePath);
  }

  addDirectory(directory: string, allows: DeniedDirectoryFilter): void {
    const filters = this.directories.get(directory);
    if (filters) filters.push(allows);
    else this.directories.set(directory, [allows]);
    this.reported.add(directory || '.');
  }

  retains(filePath: string, checkSource: (filePath: string) => boolean): boolean {
    if (this.files.has(filePath)) return checkSource(filePath);
    if (this.directories.size === 0 || escapesRoot(filePath) || filePath.split('/').includes('..')) return false;
    // If both walks encountered a denial, share the direct file check.
    let isCurrentSource: boolean | undefined;
    const check = () => isCurrentSource ??= checkSource(filePath);
    // Only strict descendants of a directory are covered. A file once stored
    // under the directory's own name was replaced, regardless of its contents.
    for (let slash = filePath.lastIndexOf('/'); slash > 0; slash = filePath.lastIndexOf('/', slash - 1)) {
      if (this.directories.get(filePath.slice(0, slash))?.some((allows) => allows(filePath, check))) return true;
    }
    return this.directories.get('')?.some((allows) => allows(filePath, check)) ?? false;
  }
}

function probeSyncFile(fullPath: string, includeDirectory = false): fs.Stats | 'absent' | 'denied' | 'unknown' {
  try {
    const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
    return stat && (stat.isFile() || (includeDirectory && stat.isDirectory())) ? stat : 'absent';
  } catch (error) {
    if (isPermissionDenied(error)) return 'denied';
    return isMissingPathError(error) ? 'absent' : 'unknown';
  }
}

/**
 * Actively discover the source files an `include` whitelist forces in. `git
 * ls-files` never lists gitignored files, so a filtered filesystem walk of just
 * the opted-in subtrees (`includeStaticRoots`) is the only way to find them.
 * Returns project-root-relative, normalized source-file paths.
 *
 * A file is collected when it MATCHES `include`, is NOT hit by `exclude` (an
 * explicit exclude always wins), is a recognized source file, and does not live
 * under a built-in default-ignored dir (`node_modules`, `dist`, …), `.git`, or
 * CodeGraph's data dir — those are never resurfaced, mirroring `ScopeIgnore`.
 * `.gitignore` is deliberately NOT consulted: overriding it is the whole point.
 */
function collectIncludedFiles(
  rootDir: string,
  include: Ignore,
  exclude: Ignore | null,
  roots: string[],
  overrides: Record<string, Language>,
  isSource = isSourceFile,
  denials?: ScanAccessDenials,
): Set<string> {
  const out = new Set<string>();
  const defaults = defaultsOnlyIgnore();
  const visited = new Set<string>();

  const canWalk = (rel: string): boolean => !rel || (!defaults.ignores(rel + '/') && !exclude?.ignores(rel + '/'));
  const canInclude = (rel: string): boolean => !defaults.ignores(rel) && include.ignores(rel) && !exclude?.ignores(rel);
  const retainIncluded: DeniedDirectoryFilter = (filePath, checkSource) => canInclude(filePath) && checkSource();

  const consider = (abs: string, rel: string, isDir: boolean): void => {
    if (isDir) {
      // Never force in default-ignored directories or explicit exclusions.
      if (canWalk(rel)) walk(abs, rel);
    } else if (canInclude(rel) && isSource(rel, overrides, rootDir)) {
      out.add(rel);
    }
  };

  function walk(absDir: string, relDir: string): void {
    let realDir: string;
    try {
      realDir = walkRealpath(absDir);
    } catch (error) {
      if (denials && isPermissionDenied(error) && canWalk(relDir)) denials.addDirectory(relDir, retainIncluded);
      return;
    }
    if (visited.has(realDir)) return; // symlink-cycle guard
    visited.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      if (denials && isPermissionDenied(error) && canWalk(relDir)) denials.addDirectory(relDir, retainIncluded);
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = normalizePath(path.relative(rootDir, abs));
      if (!rel || escapesRoot(rel)) continue;
      if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(fs.realpathSync(abs));
          if (st.isDirectory()) consider(abs, rel, true);
          else if (st.isFile()) consider(abs, rel, false);
        } catch (error) {
          if (denials && isPermissionDenied(error)) {
            if (canWalk(rel)) denials.addDirectory(rel, retainIncluded);
            if (canInclude(rel) && isSource(rel, overrides, rootDir)) denials.addFile(rel);
          }
        }
        continue;
      }
      if (entry.isDirectory()) consider(abs, rel, true);
      else if (entry.isFile()) consider(abs, rel, false);
    }
  }

  for (const root of roots) {
    const rel = root.slice(0, -1);
    walk(rel ? path.join(rootDir, rel) : rootDir, rel);
  }
  return out;
}

/**
 * The included source files (`codegraph.json` `include`) for a scan root, or an
 * empty set when nothing is force-included. Centralizes loading the matcher,
 * roots, exclude, and overrides so both enumeration paths (git and filesystem
 * walk) add the same files.
 */
function collectIncludedFilesForRoot(rootDir: string, isSource = isSourceFile, denials?: ScanAccessDenials): Set<string> {
  const include = loadIncludeMatcher(rootDir);
  if (!include) return new Set();
  const roots = includeStaticRoots(loadIncludePatterns(rootDir));
  return collectIncludedFiles(rootDir, include, loadExcludeMatcher(rootDir), roots, loadExtensionOverrides(rootDir), isSource, denials);
}

/**
 * `git ls-files --directory` collapses a wholly-untracked/ignored directory into
 * one entry — and when the command's own cwd is such a directory (the indexed
 * root is itself a git-ignored subdir of an enclosing repo), git emits the
 * literal `./` meaning "this entire directory". That sentinel is not a real
 * nested path: feeding it to the `ignore` matcher throws ("path should be a
 * `path.relative()`d string, but got "./""), which used to abort `buildScopeIgnore`
 * and so break the MCP daemon's watcher/auto-sync on connect; and joining it back
 * onto `repoDir` would just re-point at the cwd. Drop it wherever we consume
 * `--directory` output. (#936)
 */
function isWholeCwdEntry(entry: string): boolean {
  return entry === './' || entry === '.' || entry === '';
}

/**
 * List the gitignored DIRECTORIES of a repo (collapsed, trailing-slash form),
 * relative to `repoDir`. These are invisible to every other `git ls-files` /
 * `git status` mode — and in a multi-repo workspace they are exactly where the
 * nested project repos live (a super-repo `.gitignore`s its child repos to keep
 * `git status` quiet; that does not make them third-party code). (#514)
 */
function listIgnoredDirs(repoDir: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
      { cwd: repoDir, encoding: 'utf-8' as const, timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    return out.split('\0').filter((e) => e.endsWith('/') && !isWholeCwdEntry(e));
  } catch {
    return [];
  }
}

/** Max directory depth searched below an ignored dir for nested `.git` roots. */
const EMBEDDED_REPO_SEARCH_DEPTH = 4;
/** Max directories examined per search — a huge ignored data dir must never stall a scan/sync. */
const EMBEDDED_REPO_SEARCH_ENTRIES = 2000;

/**
 * Classify a directory's `.git` entry for embedded-repo discovery.
 *
 * - A `.git` **directory** is an embedded clone — distinct first-party code a
 *   super-repo merely hides from git; index it (#193, #514).
 * - A `.git` **file** is a pointer (`gitdir: …`). A git **worktree** points into
 *   the host repo's own `.git/worktrees/<name>`, so it is a second working view
 *   of a repo CodeGraph already indexes — indexing it just duplicates the whole
 *   graph N times; skip it (#848). A **submodule worktree** points into
 *   `.git/modules/<module>/worktrees/<name>` — same duplication, so skip it too
 *   (#945). A **submodule** checkout points into `.git/modules/<module>` (no
 *   `worktrees/` segment) and is distinct code, so index it as before.
 *
 * Callers reconciling an incomplete listing can distinguish a denied marker.
 */
function classifyGitDir(absDir: string, onDenied?: () => void): 'embedded' | 'worktree' | 'none' {
  let st: fs.Stats;
  try {
    st = fs.statSync(path.join(absDir, '.git'));
  } catch (error) {
    if (onDenied && isPermissionDenied(error)) onDenied();
    return 'none';
  }
  if (st.isDirectory()) return 'embedded';
  if (!st.isFile()) return 'none';
  return gitFileNamesWorktree(path.join(absDir, '.git'), onDenied) ? 'worktree' : 'embedded';
}

/**
 * Whether a `.git` FILE points at a worktree's gitdir (see classifyGitDir).
 * An unreadable pointer, or a `.git` that is no file, is no worktree: the
 * folder is indexed, as before.
 */
function gitFileNamesWorktree(gitFile: string, onDenied?: () => void): boolean {
  try {
    const gitdir = fs.readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    // A worktree's gitdir lives under some repo's `.git/worktrees/<name>` —
    // either the top-level repo's (`.git/worktrees/`) or, for a worktree of a
    // submodule, that submodule's gitdir (`.git/modules/<module>/worktrees/`).
    // The optional `modules/<module>` segment covers the submodule case (#945).
    // Match both separators so a Windows-style pointer is recognized too.
    return !!gitdir && /(^|[\\/])\.git[\\/](modules[\\/][^\\/]+[\\/])?worktrees[\\/]/.test(gitdir);
  } catch (error) {
    if (onDenied && isPermissionDenied(error)) onDenied();
    return false;
  }
}

/** How long, at most, a folder seen NOT to be a linked worktree is taken to stay so (LinkedWorktreeProbe). */
const LINKED_WORKTREE_RECHECK_MS = 1000;
/** Folders a LinkedWorktreeProbe remembers before it starts over, whatever the time. */
const LINKED_WORKTREE_MEMO_ENTRIES = 50_000;

/**
 * Finds the linked git worktrees below the indexed root for the two readers
 * that judge ONE path at a time, the watcher and a scoped sync (#3495).
 *
 * A full scan needs none of this. git never lists the files of a nested
 * worktree, and the filesystem walk meets the worktree's `.git` on its way
 * down. A path handed over on its own has no such context: an edit inside a
 * worktree reached the index through the watcher even in a git repo, as
 * duplicate code until the next full sync took it out again.
 *
 * The worktrees are not listed up front. One made while the daemon runs must
 * be skipped from its first event, and finding them all means a walk of the
 * whole tree. Each folder above the path is asked instead: one `stat` of its
 * `.git`, nearly always of a name that is not there. A folder seen not to be
 * one is not asked again until the memo is dropped, which happens once it is
 * {@link LINKED_WORKTREE_RECHECK_MS} old, so a checkout's burst of events and
 * the watcher's walk of the tree ask each folder once. A worktree is never
 * remembered: once its `.git` is gone, or points elsewhere, its files are in
 * scope again at the next event.
 *
 * The root is never asked about. CodeGraph run inside a worktree indexes it.
 */
class LinkedWorktreeProbe {
  /** Root-relative folders (no trailing slash) seen not to be a linked worktree since `since`. */
  private clear = new Set<string>();
  /** When the memo was started, on the monotonic clock. */
  private since = 0;

  constructor(private readonly rootDir: string) {}

  /** True when `rel` lies inside a linked worktree below the root, or is one (written with its trailing slash). */
  covers(rel: string): boolean {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      if (this.isLinkedWorktree(rel.slice(0, slash))) return true;
    }
    return false;
  }

  /** Ask every folder again. A scoped sync starts from what is on disk now. */
  forget(): void {
    this.clear.clear();
  }

  private isLinkedWorktree(dir: string): boolean {
    const now = performance.now();
    if (now - this.since >= LINKED_WORKTREE_RECHECK_MS || this.clear.size >= LINKED_WORKTREE_MEMO_ENTRIES) {
      this.clear.clear();
      this.since = now;
    } else if (this.clear.has(dir)) {
      return false;
    }
    const gitFile = path.join(this.rootDir, dir, '.git');
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(gitFile, { throwIfNoEntry: false });
    } catch {
      st = undefined; // unreadable: not a worktree we can name
    }
    if (st?.isFile() && gitFileNamesWorktree(gitFile)) return true;
    this.clear.add(dir);
    return false;
  }
}

/**
 * Find git repositories nested under `absDir` (inclusive), shallow bounded BFS.
 * Stops descending at each repo root found — contents belong to that repo's own
 * enumeration. Skips default-ignored dirs (`node_modules` can contain `.git`
 * from npm git-dependencies — that never makes it project code) and CodeGraph
 * data dirs. Depth- and entry-capped so a huge ignored tree can't stall the scan.
 */
function findNestedGitRepos(absDir: string, relPrefix: string): string[] {
  const found: string[] = [];
  const defaults = defaultsOnlyIgnore();
  const queue: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: absDir, rel: relPrefix, depth: 0 },
  ];
  let examined = 0;
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift()!;
    if (++examined > EMBEDDED_REPO_SEARCH_ENTRIES) {
      logDebug('Embedded-repo search entry cap hit — deeper repos (if any) not discovered', { under: relPrefix });
      break;
    }
    const cls = classifyGitDir(abs);
    if (cls === 'worktree') {
      continue; // a git worktree duplicates an already-indexed repo (#848) — skip
    }
    if (cls === 'embedded') {
      found.push(rel);
      continue; // its own git handles everything below
    }
    if (depth >= EMBEDDED_REPO_SEARCH_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;
      const childRel = rel + entry.name + '/';
      if (defaults.ignores(childRel)) continue;
      queue.push({ abs: path.join(abs, entry.name), rel: childRel, depth: depth + 1 });
    }
  }
  return found;
}

/**
 * Workspace-scope ignore matcher. Ordinary paths get the root's matcher
 * (built-in defaults + root `.gitignore` + `.git/info/exclude` +
 * `core.excludesFile`, plus directories `git ls-files --exclude-standard`
 * reports as ignored); paths inside an EMBEDDED repo get that repo's own
 * matcher — the parent's `.gitignore` hides a child repo from git, not from
 * the index (#514). A directory path (trailing slash) that is an ANCESTOR of
 * an embedded root is never ignored, so directory-pruning callers (the Linux
 * per-directory watcher) still descend to reach the embedded repos.
 *
 * Shared by the indexer (scoped sync / skip checks) and the watcher so their
 * scope cannot diverge from each other or from `git ls-files --exclude-standard`
 * (#1728).
 */

/**
 * The grammars to preload for a file set.
 *
 * Path-only detection calls every `.h` file C, but parse-time detection reads
 * the source and can reclassify it as C++ or Objective-C (`detectLanguage`
 * with a `source` argument). Workers only ever get the grammars named here, so
 * a header that turns out to be Objective-C in a project with no `.m` file
 * found no parser and failed with `Failed to get parser for language: objc`
 * (#1628). C++ was already covered; Objective-C was not.
 */
export function preloadLanguagesForFiles(
  files: string[],
  overrides?: Record<string, Language>,
  rootDir?: string,
  shopifyLiquidJson?: (filePath: string) => boolean | undefined,
): Language[] {
  const languages = [...new Set(files.map((f) => detectLanguage(f, undefined, overrides, rootDir, shopifyLiquidJson?.(f))))];
  // A Flow-typed `.js` is read with the TSX grammar (see detectLanguage).
  if ((languages.includes('javascript') || languages.includes('jsx')) && !languages.includes('tsx')) languages.push('tsx');
  if (languages.includes('c')) {
    for (const ambiguous of ['cpp', 'objc'] as const) {
      if (!languages.includes(ambiguous)) languages.push(ambiguous);
    }
  }
  // An Objective-C++ file's C++ is read with the C++ grammar (objcpp-extractor.ts).
  if (!languages.includes('cpp') && files.some((f) => f.toLowerCase().endsWith('.mm'))) languages.push('cpp');
  // An `.inc` path-detects as PHP but may read as Pascal (#2279) — unless
  // codegraph.json maps `.inc` explicitly, which detectLanguage never overrides.
  if (
    !languages.includes('pascal') &&
    !(overrides && overrides['.inc']) &&
    files.some((f) => f.toLowerCase().endsWith('.inc'))
  ) {
    languages.push('pascal');
  }
  return languages;
}

type EmbeddedGitScope = { root: string; matcher: Ignore };

export class ScopeIgnore {
  private embedded: EmbeddedGitScope[];
  private defaults: Ignore = defaultsOnlyIgnore();
  constructor(
    private rootMatcher: Ignore,
    embedded: EmbeddedGitScope[],
    /**
     * Project `codegraph.json` `exclude` patterns (#999), matched against the
     * full root-relative path. Wins over everything else — an explicit user
     * exclude applies even to tracked files and even inside embedded repos.
     */
    private exclude: Ignore | null = null,
    /**
     * Project `codegraph.json` `include` patterns — first-party source forced
     * INTO the index despite `.gitignore`. When a path matches, it is NOT
     * ignored (so the watcher watches it), overriding `.gitignore`/`rootMatcher`
     * — but never `exclude` (checked first) and never a built-in default-ignored
     * dir. `includeRoots` are the static prefixes so a gitignored ANCESTOR
     * directory of an included subtree still isn't pruned by the directory
     * walker/watcher.
     */
    private include: Ignore | null = null,
    private includeRoots: string[] = [],
    /**
     * The directories `git ls-files --exclude-standard` reports as ignored
     * (see listGitIgnoredDirectories): root-relative, trailing-slashed paths.
     * Each names one directory and is matched as a literal path prefix, never
     * as a gitignore pattern. As a pattern, `src/` matched every `src/` below
     * the root too, hiding a whole Maven monorepo's sources (#2849), and a
     * folder named `[draft]` or `a[b` read as a glob (or did not compile).
     */
    private gitIgnoredDirs: ReadonlySet<string> = new Set(),
    /**
     * Set for the matchers that judge one path at a time (the watcher, a
     * scoped sync): asks the folders above a path whether one of them is a
     * linked git worktree (#3495). Null for a full scan's matcher, whose file
     * list never holds a worktree's files in the first place.
     */
    private linkedWorktrees: LinkedWorktreeProbe | null = null,
  ) {
    // Longest root first so paths in nested embedded repos hit the innermost matcher.
    this.embedded = [...embedded].sort((a, b) => b.root.length - a.root.length);
  }

  /**
   * Look at the disk again for linked worktrees, instead of trusting what the
   * last second's calls saw. A scoped sync calls this before it judges its
   * paths: a worktree that has just taken a folder's place is seen at once.
   */
  recheckLinkedWorktrees(): void {
    this.linkedWorktrees?.forget();
  }

  /** True when `rel` is one of {@link gitIgnoredDirs} or lies inside one. */
  private inGitIgnoredDir(rel: string): boolean {
    if (this.gitIgnoredDirs.size === 0) return false;
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      if (this.gitIgnoredDirs.has(rel.slice(0, slash + 1))) return true;
    }
    return false;
  }

  includesFile(rel: string): boolean {
    return this.include !== null && !this.defaults.ignores(rel) && this.include.ignores(rel);
  }

  ignores(rel: string, recoveredRepo?: EmbeddedGitScope | null): boolean {
    // User `exclude` (#999) is checked first and against the full root-relative
    // path: it must drop git-TRACKED paths (which `.gitignore` can't) and apply
    // everywhere, including ancestors of embedded repos.
    if (this.exclude && this.exclude.ignores(rel)) return true;
    // An inaccessible Git boundary leaves only project exclusions certain.
    if (recoveredRepo === null) return false;
    // User `include`: force first-party source in despite `.gitignore`. Never
    // resurfaces a built-in default-ignored dir (node_modules/dist/…), so an
    // include pattern can't accidentally pull in dependency/build trees.
    if (this.include && !this.defaults.ignores(rel)) {
      if (rel.endsWith('/')) {
        // A directory on (or leading to) an included subtree must stay walkable
        // so the watcher/walker descends to reach the forced-in files.
        if (this.includeRoots.some((r) => r.startsWith(rel) || rel.startsWith(r))) return false;
      } else if (this.include.ignores(rel)) {
        return false;
      }
    }
    // A linked worktree is asked about last, and only for a path every rule
    // leaves in scope: the rules cost no file call, so the churn under
    // `node_modules` or a build folder never reaches the disk. `exclude` and
    // `include` above are the user's own word and win over it.
    return this.ignoredByRules(rel, recoveredRepo) || (this.linkedWorktrees !== null && this.linkedWorktrees.covers(rel));
  }

  /** The embedded repos' own rules, then the root's: everything `ignores` decides without touching the disk. */
  private ignoredByRules(rel: string, recoveredRepo?: EmbeddedGitScope): boolean {
    for (const { root, matcher } of recoveredRepo ? [recoveredRepo] : this.embedded) {
      if (rel.startsWith(root)) {
        const inner = rel.slice(root.length);
        if (inner === '') return false;
        // Built-in defaults apply to the FULL path uniformly (#407) — an
        // embedded repo inside node_modules (an npm git-dependency) must stay
        // excluded even though its own rules wouldn't ignore its files.
        return this.defaults.ignores(rel) || matcher.ignores(inner);
      }
    }
    // Never prune a directory that leads to an embedded repo.
    if (rel.endsWith('/') && this.embedded.some(({ root }) => root.startsWith(rel))) {
      return false;
    }
    return this.rootMatcher.ignores(rel) || this.inGitIgnoredDir(rel);
  }
}

type GitDirectoryAccess = { denied: string | null; repo: string; ownerUnknown?: true; recoveredRepo?: EmbeddedGitScope };

/** Git can exit successfully without enumerating all untracked files. */
class GitScanOmissions {
  private readonly directories = new Map<string, GitDirectoryAccess | null>();
  private readonly candidates = new Map<string | null, string[]>();
  private readonly unknownRootFiles = new Map<string, string>();
  private readonly linkedWorktrees: LinkedWorktreeProbe;

  constructor(
    private readonly rootDir: string,
    private readonly listed: ReadonlySet<string>,
    private readonly scope: ScopeIgnore,
    private readonly embeddedRoots: ReadonlySet<string>,
    private readonly includeIgnored: Ignore | null,
  ) {
    this.linkedWorktrees = new LinkedWorktreeProbe(rootDir);
  }

  /** Inspect each ancestor at most once, and only for an omitted indexed path. */
  private inspectDirectory(dir: string): GitDirectoryAccess | null {
    const cached = this.directories.get(dir);
    if (cached !== undefined) return cached;
    const result = this.probeDirectory(dir);
    this.directories.set(dir, result);
    return result;
  }

  private probeDirectory(dir: string): GitDirectoryAccess | null {
    const parentDir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
    const parent = dir ? this.inspectDirectory(parentDir) : { denied: null, repo: '' };
    if (!parent) return null;
    let denied = parent.denied;
    const fullPath = path.join(this.rootDir, dir);
    try {
      // Git does not descend through symlink replacements. The scan root
      // itself may legitimately have been opened through a symlink.
      if (dir && !fs.lstatSync(fullPath).isDirectory()) return null;
      if (denied === null) {
        // Reading entries and searching by name are separate permissions.
        fs.accessSync(fullPath, fs.constants.R_OK | fs.constants.X_OK);
        fs.opendirSync(fullPath).closeSync();
      }
    } catch (error) {
      if (isMissingPathError(error)) return null;
      if (isPermissionDenied(error)) denied ??= dir;
    }
    const repoRoot = dir + '/';
    if (this.embeddedRoots.has(repoRoot)) return { denied, repo: dir };
    if (dir && denied !== null) {
      // A search-only ancestor can hide an embedded repo from enumeration
      // while its .git marker and ignore files are still readable by name.
      let markerDenied = false;
      const kind = classifyGitDir(fullPath, () => { markerDenied = true; });
      if (markerDenied) return { ...parent, denied, ownerUnknown: true };
      if (kind === 'worktree') return null;
      if (kind === 'embedded' && !parent.ownerUnknown) {
        if (!this.includesOmittedRepo(repoRoot, parent.repo)) return null;
        return { denied, repo: dir, recoveredRepo: { root: repoRoot, matcher: buildDefaultIgnore(fullPath) } };
      }
    }
    return { ...parent, denied };
  }

  private includesOmittedRepo(repoRoot: string, parentRepo: string): boolean {
    if (defaultsOnlyIgnore().ignores(repoRoot)) return false;
    if (this.includeIgnored?.ignores(repoRoot)) return true;
    // Confirm the boundary's scope in its parent, including rules in any
    // readable nested .gitignore. This also checks unexpanded gitlinks.
    const rel = parentRepo ? repoRoot.slice(parentRepo.length + 1) : repoRoot;
    const { status } = spawnSync('git', ['check-ignore', '-q', '--no-index', '--', './' + rel], {
      cwd: path.join(this.rootDir, parentRepo), timeout: 5000, stdio: 'ignore', windowsHide: true,
    });
    return status !== 0;
  }

  consider(filePath: string, checkSource: (filePath: string) => boolean, reported: Set<string>): void {
    if (this.listed.has(filePath) || escapesRoot(filePath) || filePath.split('/').includes('..')) return;
    const dir = filePath.slice(0, Math.max(0, filePath.lastIndexOf('/')));
    const access = this.inspectDirectory(dir);
    if (!access || access.denied === null) return;
    const repoScope = access.ownerUnknown ? null : access.recoveredRepo;
    if (this.scope.ignores(filePath, repoScope) || this.linkedWorktrees.covers(filePath)) return;
    reported.add(access.denied || '.');
    if (!checkSource(filePath)) return;
    if (access.ownerUnknown && access.repo === '' && access.denied &&
        !this.scope.includesFile(filePath) && !this.hasIncludedRepoAncestor(filePath)) {
      this.unknownRootFiles.set(filePath, access.denied + '/');
      return;
    }
    const repo = access.ownerUnknown ? null : access.repo;
    const candidates = this.candidates.get(repo);
    if (candidates) candidates.push(filePath);
    else this.candidates.set(repo, [filePath]);
  }

  private gitIgnoredPaths(repo: string, paths: readonly string[], directories = false): Set<string> {
    const args = ['check-ignore', '-z', '--stdin'];
    if (directories) args.push('--no-index');
    const input = paths.map((rel) => './' + rel).join('\0') + '\0';
    const { stdout } = spawnSync('git', args, {
      cwd: path.join(this.rootDir, repo), encoding: 'utf8', input, timeout: 5000,
      maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    // Only a complete match is evidence for removal. An interrupted command
    // may leave a partial path after the last NUL.
    const matches = stdout?.split('\0') ?? [];
    matches.pop();
    return new Set(matches.map((rel) => rel.slice(2)));
  }

  private hasIncludedRepoAncestor(filePath: string): boolean {
    if (!this.includeIgnored) return false;
    for (let slash = filePath.indexOf('/'); slash !== -1; slash = filePath.indexOf('/', slash + 1)) {
      if (this.includeIgnored.ignores(filePath.slice(0, slash + 1))) return true;
    }
    return false;
  }

  retained(): Set<string> {
    const retained = new Set<string>();
    if (this.unknownRootFiles.size > 0) {
      // Ask Git about the denied directory itself. Files below that boundary
      // may belong to an embedded repository that the listing could not see.
      const boundaries = [...new Set(this.unknownRootFiles.values())];
      const ignored = this.gitIgnoredPaths('', boundaries, true);
      for (const [filePath, boundary] of this.unknownRootFiles) {
        if (!ignored.has(boundary)) retained.add(filePath);
      }
    }
    for (const [repo, candidates] of this.candidates) {
      if (repo === null) {
        for (const filePath of candidates) retained.add(filePath);
        continue;
      }
      // A directly named path can still be checked against nested .gitignore
      // files when Git cannot enumerate its directory. Ask once per repo.
      const prefixLength = repo ? repo.length + 1 : 0;
      const ignored = this.gitIgnoredPaths(repo, candidates.map((filePath) => filePath.slice(prefixLength)));
      for (const filePath of candidates) {
        if (!ignored.has(filePath.slice(prefixLength))) retained.add(filePath);
      }
    }
    return retained;
  }
}

/**
 * Build the workspace-scope matcher. When the caller already knows the
 * embedded roots (the scanner discovers them during collection), pass them to
 * skip rediscovery; otherwise they're discovered here (the watcher path).
 *
 * A matcher built without them judges single paths, so it also leaves out
 * whatever lies inside a linked git worktree below the root (#3495, see
 * LinkedWorktreeProbe). The scanner's needs no such check and makes no file
 * call per path.
 */
export function buildScopeIgnore(rootDir: string, embeddedRoots?: Iterable<string>, ignoredEntries?: string[]): ScopeIgnore {
  const roots = embeddedRoots ? [...embeddedRoots] : discoverEmbeddedRepoRoots(rootDir);
  const include = loadIncludeMatcher(rootDir);
  // The root matcher has defaults + root `.gitignore` + info/exclude +
  // core.excludesFile. The ignored-untracked directories git reports join
  // them, so nested `.gitignore` effects prune the watcher identically to the
  // indexer (#1728) — as literal paths, not patterns (#2849).
  return new ScopeIgnore(
    buildDefaultIgnore(rootDir),
    roots.map((root) => ({ root, matcher: buildDefaultIgnore(path.join(rootDir, root)) })),
    loadExcludeMatcher(rootDir),
    include,
    include ? includeStaticRoots(loadIncludePatterns(rootDir)) : [],
    new Set(listGitIgnoredDirectories(rootDir, ignoredEntries)),
    // The scanner hands in the embedded roots it found, and filters a list
    // git made, which holds no worktree's files. Everyone else (the watcher,
    // a scoped sync) is handed single paths and has to ask.
    embeddedRoots ? null : new LinkedWorktreeProbe(rootDir),
  );
}

/**
 * Whether an embedded repo found as a tracked gitlink (mode 160000, #1031/#1033)
 * must be SKIPPED rather than indexed. A gitlink is tracked, so `.gitignore`
 * can't untrack it — but the discovery passes for it must still honor the same
 * scope rules as every other path, or a gitignored reference/data dir full of
 * `git add`ed clones gets pulled into the index against the user's stated intent
 * (#1065). Two reasons to skip:
 *   1. It sits in a built-in default-ignored location — an npm git-dependency
 *      under `node_modules` is never project code; not even an explicit opt-in
 *      revives it (matches `findIgnoredEmbeddedRepos`).
 *   2. The parent repo's own `.gitignore` covers its path and the project did
 *      NOT opt that path in via `codegraph.json` `includeIgnored`. The gitignore
 *      rule is the user's stated intent to keep that path out of scope, exactly
 *      as for an UNtracked embedded repo — respect it by default, opt back in
 *      with `includeIgnored` (#514, #970, #976).
 * `relDir` is repoDir-relative (trailing-slashed); `prefix` is repoDir's
 * scan-root-relative path so the `includeIgnored` pattern is matched on the full
 * scan-root-relative path. `defaults` is `defaultsOnlyIgnore()` and `repoIgnore`
 * is `buildDefaultIgnore(repoDir)` (defaults + the repo's own `.gitignore`),
 * both passed in so they're built once per repo level rather than per gitlink.
 */
function gitlinkEmbeddedRepoSkipped(
  relDir: string,
  prefix: string,
  defaults: Ignore,
  repoIgnore: Ignore,
  includeIgnored: Ignore | null,
): boolean {
  if (defaults.ignores(relDir)) return true;        // default-ignored — never index, opt-in can't revive
  if (!repoIgnore.ignores(relDir)) return false;    // not ignored at all — index as before (#1031/#1033)
  // Gitignored by the repo's own rules — skip unless the project opted it in.
  return !includeIgnored?.ignores(normalizePath(prefix + relDir));
}

/**
 * Standalone discovery of every embedded repo root under `rootDir` (relative,
 * trailing-slashed) — the untracked kind (#193) always, and the gitignored kind
 * (#514) only for directories the project opted in via `codegraph.json`
 * `includeIgnored` (#622, #699); otherwise `.gitignore` is respected and they
 * are not discovered (#970, #976). Recursive (an embedded repo can embed further
 * repos). Returns [] for non-git roots: the filesystem walk handles nested repos
 * there already.
 */
export function discoverEmbeddedRepoRoots(rootDir: string): string[] {
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  const defaults = defaultsOnlyIgnore();
  const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
  const visit = (repoAbs: string, prefix: string): void => {
    const candidates: string[] = [];
    try {
      const o = execFileSync(
        'git',
        ['ls-files', '-z', '-o', '--exclude-standard', '--directory'],
        { cwd: repoAbs, encoding: 'utf-8', timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      for (const e of o.split('\0')) {
        if (e.endsWith('/') && !isWholeCwdEntry(e) && !defaults.ignores(e)) {
          candidates.push(...findNestedGitRepos(path.join(repoAbs, e), e));
        }
      }
    } catch { /* untracked listing failed — ignored-side discovery still runs */ }
    // Unexpanded gitlinks (mode 160000) with a real checkout on disk — embedded
    // repos `git add`ed without `.gitmodules`, or submodules not active here. The
    // untracked listing above can't see them (they're tracked), so find them the
    // same way collectGitFiles does, keeping watcher scope == indexer scope.
    // (#1031, #1033)
    try {
      const staged = lsFilesStaged(
        { cwd: repoAbs, encoding: 'utf-8', timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      const repoIgnore = buildDefaultIgnore(repoAbs);
      for (const entry of staged.split('\0')) {
        if (!entry || !isGitlinkEntry(entry)) continue;
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const rel = entry.slice(tab + 1);
        const relDir = rel.endsWith('/') ? rel : rel + '/';
        // A gitlink under a gitignored path is respected (not indexed) unless the
        // project opted it in — same rule as the untracked-ignored kind (#1065).
        if (gitlinkEmbeddedRepoSkipped(relDir, prefix, defaults, repoIgnore, includeIgnored)) continue;
        if (classifyGitDir(path.join(repoAbs, rel)) === 'embedded') candidates.push(relDir);
      }
    } catch { /* staged listing failed — other discovery still runs */ }
    candidates.push(...findIgnoredEmbeddedRepos(repoAbs, includeIgnored, prefix));
    for (const rel of candidates) {
      const full = normalizePath(prefix + rel);
      out.push(full);
      visit(path.join(repoAbs, rel), full);
    }
  };
  visit(rootDir, '');
  return out;
}

/**
 * Cap on how many skipped gitignored repos the CLI hint enumerates — a huge
 * gitignored data dir full of clones must never turn the hint scan into a long
 * walk. Enough to make the point; the caller says "+N more" past this.
 */
const UNINDEXED_IGNORED_REPO_HINT_CAP = 100;

/**
 * The INVERSE of the gitignored side of {@link discoverEmbeddedRepoRoots}:
 * nested git repositories under a gitignored directory that the project has NOT
 * opted into via `codegraph.json` `includeIgnored`. These are real repos the
 * default `init`/`index` deliberately skips because `.gitignore` excludes them
 * (#970, #976) — most visibly the "super-repo `.gitignore`s its child repos"
 * layout (#1156), where `init` at the parent correctly indexes ~nothing while
 * `init` inside each child works. The CLI uses this to turn that silent empty
 * index into an actionable hint: it names the skipped repos and offers to opt
 * them in. Paths are `rootDir`-relative and trailing-slashed (valid
 * `includeIgnored` patterns as-is). Returns `[]` for a non-git root (a
 * filesystem walk already descends into nested repos there), skips built-in
 * default-ignored dirs (`node_modules`, …), and is bounded so it never stalls
 * on a giant ignored tree.
 */
export function findUnindexedIgnoredRepos(rootDir: string): string[] {
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    return [];
  }
  const defaults = defaultsOnlyIgnore();
  const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
  const repos: string[] = [];
  for (const dir of listIgnoredDirs(rootDir)) {
    if (defaults.ignores(dir)) continue; // node_modules etc. — never project code
    if (includeIgnored?.ignores(normalizePath(dir))) continue; // already opted in — nothing to nag about
    for (const repo of findNestedGitRepos(path.join(rootDir, dir), dir)) {
      // The index treats backslashes as separators. A POSIX name containing
      // a literal backslash cannot be safely expressed by an opt-in hint.
      if (process.platform !== 'win32' && repo.includes('\\')) continue;
      // Per-repo opt-in check, mirroring findIgnoredEmbeddedRepos: a child
      // pattern (`repos/a/`) doesn't match the parent dir above but DOES
      // cover this repo — it's indexed, so don't nag about it (#1295).
      if (includeIgnored?.ignores(normalizePath(repo))) continue;
      repos.push(repo);
      if (repos.length >= UNINDEXED_IGNORED_REPO_HINT_CAP) return repos;
    }
  }
  return repos;
}

/**
 * The `codegraph.json` `includeIgnored` pattern that opts in exactly the repo
 * at `repoDir`, a root-relative, trailing-slashed path from
 * {@link findUnindexedIgnoredRepos}. Patterns are gitignore syntax, so the
 * path is anchored to the root (a bare `child/` also matches every `child/`
 * below it), its `*` and `[` are escaped (#2849), and `[?]` matches a literal
 * question mark.
 */
export function includeIgnoredPatternFor(repoDir: string): string {
  return '/' + repoDir.replace(/[?*[]/g, (char) => char === '?' ? '[?]' : '\\' + char);
}

/**
 * Discover embedded repos hidden by `repoDir`'s OWN gitignore rules: for each
 * gitignored directory, search for nested `.git` roots. Returns repo paths
 * relative to `repoDir`, trailing-slashed.
 *
 * OPT-IN ONLY. Walking into a gitignored directory contradicts what every other
 * tool (and CodeGraph's own `git ls-files` foundation) does — `.gitignore`
 * excludes. So this returns `[]` unless the project opted the directory in via
 * `codegraph.json` `includeIgnored`; without that, a gitignored dir — including
 * a huge reference/data dir full of nested clones — is left untouched (#970,
 * #976). When opted in, it restores the super-repo-of-clones behavior (#622,
 * #699). `prefix` is the scan-root-relative path of `repoDir`, so a pattern like
 * `services/` opts that whole subtree in at any recursion depth. Built-in
 * default excludes (`node_modules`, …) are always skipped.
 */
function findIgnoredEmbeddedRepos(repoDir: string, includeIgnored: Ignore | null, prefix: string): string[] {
  if (!includeIgnored) return [];
  const defaults = defaultsOnlyIgnore();
  const repos: string[] = [];
  for (const dir of listIgnoredDirs(repoDir)) {
    if (defaults.ignores(dir)) continue;
    const nested = findNestedGitRepos(path.join(repoDir, dir), dir);
    if (includeIgnored.ignores(normalizePath(prefix + dir))) {
      // The whole ignored dir is opted in — every nested repo under it counts.
      repos.push(...nested);
    } else {
      // A single gitignore rule often covers the PARENT of the opted-in
      // repos: `.gitignore: /repos/` lists `repos/` as ONE ignored entry,
      // while `includeIgnored: ["repos/a/"]` (the CLI hint's own suggested
      // spelling) names the child — which never matches the parent path, so
      // the opt-in silently did nothing (#1295). Match each nested repo
      // root individually so both spellings work. The walk is bounded
      // (depth/entry caps in findNestedGitRepos) and only runs when
      // includeIgnored is configured at all.
      repos.push(...nested.filter((r) => includeIgnored.ignores(normalizePath(prefix + r))));
    }
  }
  return repos;
}

/**
 * `git ls-files -z -s -t`, expanding submodules where git allows it.
 *
 * `--recurse-submodules` could not be combined with `-s` before git 2.36:
 * `builtin/ls-files.c` listed `show_stage` among the modes that die, and the
 * check is unconditional — it does not look at whether the repo actually has
 * submodules, so every call fails on older git. Ubuntu 22.04 LTS (2.34.1) and
 * Debian 11 (2.30.2) are both below that line.
 *
 * Letting the throw escape cost far more than submodule expansion: it unwound
 * the whole git-visible pass, so `includeIgnored`, gitlink recursion and the
 * `codegraph.json` include allowlist silently stopped applying and files went
 * missing from the index with no error (#1549). Retry without the flag instead
 * — `-s` is the part that matters here, since gitlink detection reads the mode
 * bits, and embedded repos are reached through the gitlink recursion anyway.
 */
function lsFilesStaged(gitOpts: Parameters<typeof execFileSync>[2]): string {
  try {
    return execFileSync('git', ['ls-files', '-z', '-s', '-t', '--recurse-submodules'], gitOpts) as unknown as string;
  } catch {
    return execFileSync('git', ['ls-files', '-z', '-s', '-t'], gitOpts) as unknown as string;
  }
}

/** Whether an {@link lsFilesStaged} entry, `<tag> <mode> <object> <stage>\t<path>`, is a gitlink. */
function isGitlinkEntry(entry: string): boolean {
  return entry.slice(2, 8) === '160000';
}

/**
 * Collect git-visible files (tracked + untracked, .gitignore-respected) from the
 * git repository rooted at `repoDir`, adding each to `files` with `prefix`
 * prepended so paths stay relative to the original scan root.
 *
 * Recurses into embedded git repositories — nested repos that are NOT submodules
 * (independent clones living inside the workspace, common in CMake "super-repo"
 * layouts). The parent repo's `git ls-files` cannot see into them: tracked output
 * skips them entirely, and untracked output reports them only as an opaque
 * "subdir/" entry (trailing slash) rather than expanding their files. Each
 * embedded repo is its own git boundary, so we re-run `git ls-files` inside it.
 * (See issue #193.) GITIGNORED embedded repos are invisible even to that; they
 * are discovered separately via `findIgnoredEmbeddedRepos` (#514) but ONLY for
 * directories the project opted in through `codegraph.json` `includeIgnored`
 * (`includeIgnored` here, threaded from the scan root) — by default `.gitignore`
 * is respected and they stay out (#970, #976). Every embedded repo root (however
 * found) is recorded in `embeddedRoots` so callers can exempt its files from the
 * parent's own gitignore rules.
 */
function collectGitFiles(repoDir: string, prefix: string, files: Set<string>, embeddedRoots?: Set<string>, includeIgnored: Ignore | null = null, gitlinks?: string[]): void {
  const gitOpts = { cwd: repoDir, encoding: 'utf-8' as const, timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true };

  // Tracked files. --recurse-submodules pulls in files from active submodules,
  // which the index would otherwise represent only as a commit pointer.
  // Without this, monorepos using submodules index 0 files. (See issue #147.)
  // Note: --recurse-submodules only supports -c/--cached and --stage modes — it
  // can't be combined with -o, so untracked files are gathered separately below.
  //
  // We use --stage (-s) rather than -c so each entry carries its file mode. That
  // lets us spot gitlink entries (mode 160000) that --recurse-submodules did NOT
  // expand: a nested repo `git add`ed without a `.gitmodules` entry, or a
  // submodule that isn't active/initialized in this checkout. Such a gitlink
  // falls through every pass — it's tracked, so the untracked `-o` listing below
  // never reports it, and --recurse-submodules only expands ACTIVE submodules —
  // so its source would be silently skipped, leaving only the super-repo's own
  // files indexed. We collect those gitlinks here and recurse into them below.
  // (An active submodule is expanded inline by --recurse-submodules and so never
  // surfaces as a 160000 entry — only the unhandled gitlinks do.) (#1031, #1033)
  //
  // -z gives NUL-separated, unquoted output so non-ASCII (e.g. CJK) paths
  // survive verbatim. Without it git octal-escapes and double-quotes such paths
  // (the core.quotepath default), and the quoted form never matches a real file
  // on disk → those files are silently dropped from the index. (#541) With -s the
  // path follows a TAB after the `<mode> <object> <stage>` prefix.
  //
  // -t puts a status letter and a space before that prefix, and `S` is
  // skip-worktree: git lists the path without looking for it. A sparse checkout
  // leaves such files out of the working tree, so a sparse clone of a large repo
  // names tens of thousands of files that are not there, and every later pass
  // would try to read them. The bit alone does not say the file is gone, though:
  // `update-index --skip-worktree` hides local edits to a file that stays where
  // it is, so the disk decides.
  const gitlinkRels: string[] = [];
  const tracked = lsFilesStaged(gitOpts);
  for (const entry of tracked.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue; // --stage always emits "<tag> <mode> <object> <stage>\t<path>"
    const rel = entry.slice(tab + 1);
    if (isGitlinkEntry(entry)) {
      gitlinkRels.push(rel); // an unexpanded gitlink — recursed into below, not a source file itself
      gitlinks?.push(normalizePath(prefix + rel));
      continue;
    }
    if (entry[0] === 'S' && !fs.existsSync(path.join(repoDir, rel))) continue;
    files.add(normalizePath(prefix + rel));
  }

  // Untracked files (submodules manage their own untracked state). Embedded git
  // repos surface here as a single "subdir/" entry that git refuses to descend
  // into — recurse into those as their own repos so their source gets indexed.
  const untracked = execFileSync('git', ['ls-files', '-z', '-o', '--exclude-standard'], gitOpts);
  for (const rel of untracked.split('\0')) {
    if (!rel) continue;
    if (rel.endsWith('/')) {
      // git only emits a trailing-slash directory entry for an embedded repo.
      // Guard with a .git check anyway, and skip anything else exactly as git
      // itself skips it (we never descend into a non-repo opaque dir). Never
      // descend into default-ignored locations — an embedded repo inside
      // node_modules is an npm git-dependency, not project code.
      const childDir = path.join(repoDir, rel);
      // A git worktree surfaces here as an opaque untracked dir too — skip it,
      // it's a duplicate working view of an already-indexed repo (#848).
      if (classifyGitDir(childDir) === 'embedded' && !defaultsOnlyIgnore().ignores(rel)) {
        embeddedRoots?.add(normalizePath(prefix + rel));
        collectGitFiles(childDir, prefix + rel, files, embeddedRoots, includeIgnored);
      }
      continue;
    }
    files.add(normalizePath(prefix + rel));
  }

  // Gitlink entries (mode 160000) that --recurse-submodules left unexpanded —
  // an embedded repo `git add`ed without `.gitmodules`, or a submodule not
  // active/initialized in this checkout. When such a gitlink has a real working
  // tree on disk it is distinct first-party code we must index as its own
  // embedded repo: the tracked pass skipped its contents and the untracked pass
  // never sees it (it's tracked, not "other"). A gitlink with no checkout on disk
  // (an uninitialized submodule — empty dir, no `.git`) has nothing to index and
  // is left alone, as is a submodule worktree (a duplicate view, #945). (#1031, #1033)
  if (gitlinkRels.length > 0) {
    const defaults = defaultsOnlyIgnore();
    const repoIgnore = buildDefaultIgnore(repoDir);
    for (const rel of gitlinkRels) {
      const relDir = rel.endsWith('/') ? rel : rel + '/';
      // A gitlink under a gitignored path is respected (not indexed) unless the
      // project opted it in via `includeIgnored` — keep tracked gitlinks under
      // the same scope rule as the untracked-ignored kind below (#1065).
      if (gitlinkEmbeddedRepoSkipped(relDir, prefix, defaults, repoIgnore, includeIgnored)) continue;
      const childDir = path.join(repoDir, rel);
      // 'embedded' = a real .git checkout on disk; 'worktree' and 'none' are skipped.
      if (classifyGitDir(childDir) !== 'embedded') continue;
      embeddedRoots?.add(normalizePath(prefix + relDir));
      collectGitFiles(childDir, prefix + relDir, files, embeddedRoots, includeIgnored);
    }
  }

  // Embedded repos hidden by THIS repo's ignore rules (`/packages/` in a
  // super-repo .gitignore) never appear in any listing above. By default they
  // stay hidden — `.gitignore` is respected (#970, #976). They are recursed into
  // only when the project opted the directory in via `codegraph.json`
  // `includeIgnored` (#622, #699), which `findIgnoredEmbeddedRepos` enforces.
  for (const rel of findIgnoredEmbeddedRepos(repoDir, includeIgnored, prefix)) {
    embeddedRoots?.add(normalizePath(prefix + rel));
    collectGitFiles(path.join(repoDir, rel), prefix + rel, files, embeddedRoots, includeIgnored);
  }
}

/**
 * Whether the repository `rootDir` sits in gitignores `rootDir` itself. Git
 * then lists nothing inside it, so the git-backed scan and change detection
 * both step aside for the directory walk. Asked only of a folder below its
 * repository's root.
 */
function isIgnoredByEnclosingRepo(rootDir: string): boolean {
  try {
    // git check-ignore exits 0 if the path IS ignored, 1 if not
    execFileSync(
      'git',
      ['check-ignore', '-q', path.resolve(rootDir)],
      { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

/** {@link gitRepoPrefix} answers, by folder. */
const gitRepoPrefixes = new Map<string, string>();

/**
 * Where `dir` sits in its git repository: '' at the repository's root, else the
 * path from the root with a trailing slash (`app/`). Throws when `dir` is in no
 * repository. `git status --porcelain` prints every path from the repository's
 * root, whichever folder it runs in, so a project below the root takes this
 * off (#1636). A folder with its own `.git` is a repository or worktree root and
 * costs no git call; any other answer is kept, since a folder's place in its
 * repository does not move under a running process.
 */
function gitRepoPrefix(dir: string): string {
  if (fs.existsSync(path.join(dir, '.git'))) return '';
  const key = path.resolve(dir);
  let prefix = gitRepoPrefixes.get(key);
  if (prefix === undefined) {
    prefix = normalizePath(execFileSync(
      'git',
      ['rev-parse', '--show-prefix'],
      { cwd: dir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    ).trim());
    gitRepoPrefixes.set(key, prefix);
  }
  return prefix;
}

/**
 * Get all files visible to git (tracked + untracked but not ignored).
 * Respects .gitignore at all levels (root, subdirectories) and descends into
 * embedded (nested, non-submodule) git repos. Returns null on failure
 * (non-git project) so callers can fall back to a filesystem walk.
 */
function getGitVisibleFiles(
  rootDir: string,
  onManifestEvidence?: (evidence: ManifestEvidence) => void,
  isSource = isSourceFile,
  denials?: ScanAccessDenials,
): Set<string> | null {
  try {
    // Check if the project directory is gitignored by a parent repo.
    // When rootDir lives inside a parent git repo that ignores it,
    // `git ls-files` returns nothing — fall back to filesystem walk.
    const gitRoot = execFileSync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    ).trim();

    if (path.resolve(gitRoot) !== path.resolve(rootDir) && isIgnoredByEnclosingRepo(rootDir)) {
      // Directory is gitignored by parent repo — fall back to filesystem walk
      logDebug('project root is gitignored by a parent repo — falling back to filesystem walk', {
        rootDir,
        gitRoot,
      });
      return null;
    }

    const files = new Set<string>();
    const embeddedRoots = new Set<string>();
    const gitlinks: string[] = [];
    const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
    collectGitFiles(rootDir, '', files, embeddedRoots, includeIgnored, gitlinks);
    // Apply built-in default ignores uniformly — to tracked files too, since
    // committing a dependency/build dir doesn't make it project code. A
    // `.gitignore` negation (e.g. `!vendor/`) is the explicit opt-in. (issue #407)
    // Files inside an EMBEDDED repo are matched against that repo's own rules,
    // not the parent's: the parent's .gitignore hides the child repo from git,
    // not from the index. (#514)
    const ignoredEntries: string[] | undefined = onManifestEvidence ? [] : undefined;
    const ig = buildScopeIgnore(rootDir, embeddedRoots, ignoredEntries);
    // What git's listings say about the package manifests the workspace walk
    // reads, taken from the lists this scan made anyway: every file git
    // lists, before any scope rule, and what it ignores. A full sync compares
    // it with what the last walk found (see trustedManifestList).
    if (onManifestEvidence) {
      onManifestEvidence(manifestEvidence(rootDir, files, ignoredEntries!,
        embeddedRoots.size === 0 && gitlinks.length === 0 && !fs.existsSync(path.join(gitRoot, '.gitmodules'))));
    }
    const visible = new Set([...files].filter((f) => !ig.ignores(f)));
    // Force-include first-party source the project whitelisted in
    // `codegraph.json` `include`. These are gitignored, so `git ls-files` never
    // listed them above — discover them directly off disk and add them. (The
    // common SVN+Git dual-VCS case: source committed to SVN, gitignored out of
    // Git, but still wanted in the graph.)
    for (const f of collectIncludedFilesForRoot(rootDir, isSource, denials)) visible.add(f);
    if (denials) denials.gitOmissions = new GitScanOmissions(rootDir, files, ig, embeddedRoots, includeIgnored);
    return visible;
  } catch (error) {
    // Any failure here (git missing, a `git rev-parse`/`ls-files` timeout or
    // buffer overrun under load, an unreadable repo, unsupported flag combo on
    // older git, etc.) silently sent every caller to `scanDirectoryWalk` with
    // zero signal that the fast git-delegated path was skipped — making reports
    // like #1567 (nested-`.gitignore`-excluded `node_modules` walked into)
    // hard to triage, since both ignore implementations look correct in
    // isolation but there was no way to tell which one ran. Log it under the
    // existing CODEGRAPH_DEBUG gate so a future report can confirm or rule out
    // the fallback in one step.
    logDebug('git-based file listing unavailable — falling back to filesystem walk', {
      rootDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Result of git-based change detection.
 * Returns null when git is unavailable (non-git project or command failure),
 * signaling the caller to fall back to full filesystem scan.
 */
interface GitChanges {
  modified: string[];  // M, MM, AM — files to re-hash + re-index
  added: string[];     // ?? — new untracked files to index
  deleted: string[];   // D — files to remove from DB
}

/**
 * Use `git status` to detect changed files instead of scanning every file.
 * Returns null on failure so callers fall back to full scan.
 *
 * Recurses into embedded repos — the untracked kind (#193: the parent's status
 * collapses them to an opaque `?? subdir/` entry) always, and the gitignored
 * kind (#514: they never appear in the parent's status at all) only for
 * directories opted in via `codegraph.json` `includeIgnored` (#622, #699) —
 * running `git status` inside each, so changes in a multi-repo workspace sync
 * without a full rescan. By default a gitignored dir is left alone, matching the
 * full-index scan (#970, #976). Deleting an ENTIRE embedded repo dir is the one
 * case this cannot see (the child status that would report the deletions is gone
 * with it); a full `codegraph index` reconciles that.
 */
export function getGitChangedFiles(
  rootDir: string,
  sinceCommit?: string | null,
  isSource: typeof isSourceFile = isSourceFile,
): GitChanges | null {
  try {
    // `git status` only ever describes the WORKING TREE, so a change that has
    // been committed leaves no entry and never enters the candidate set — the
    // hash comparison in getChangedFiles is correct but is never reached for
    // it, and `pendingChanges` reads 0 while the index is genuinely behind
    // (#1829). `sinceCommit` — the commit the index was last brought up to
    // date at — adds the other half: what has been committed since. Callers
    // that hold no such stamp still get exactly what they always did, the
    // working-tree changes.
    const changes: GitChanges = { modified: [], added: [], deleted: [] };
    // Custom extension → language overrides from the project's codegraph.json,
    // so change detection sees the same custom-extension files the full index does.
    const overrides = loadExtensionOverrides(rootDir);
    const sourceFilter = (filePath: string): boolean => isSource(filePath, overrides, rootDir);
    // A project in a folder below its repository's root (#1636). Git can say
    // nothing about a folder its repository ignores: decline, as the scan
    // does, so callers take the full scan that indexed the project.
    const repoPrefix = gitRepoPrefix(rootDir);
    if (repoPrefix && isIgnoredByEnclosingRepo(rootDir)) return null;
    collectGitStatus(rootDir, '', changes, sourceFilter, loadIncludeIgnoredMatcher(rootDir), loadExcludeMatcher(rootDir), sinceCommit ?? undefined, repoPrefix);
    return changes;
  } catch {
    return null;
  }
}

/**
 * Metadata key: the commit the index was last brought up to date at. Written by
 * a full index AND by every successful sync — unlike the extraction stamp, which
 * a sync must not advance because it only touches a subset of files. This one is
 * about the tree; failed file paths remain explicit retry candidates. (#1829)
 */
export const INDEXED_AT_COMMIT_KEY = 'indexed_at_commit';

/**
 * Metadata key: the sparse checkout the index was last brought up to date at
 * ({@link sparseCheckoutStamp}), written with {@link INDEXED_AT_COMMIT_KEY} by a
 * full index and a full sync. Git says nothing when a checkout changes shape: the
 * files that come and go are skip-worktree, or were. Absent on an index built
 * before the stamp, which then reports no such change.
 */
const INDEXED_SPARSE_CHECKOUT_KEY = 'indexed_sparse_checkout';

/** HEAD's commit sha, or null in a non-git repo or one with no commits yet. */
export function getGitHeadSha(rootDir: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The environment for the git commands change detection runs, which only read.
 *
 * With git's "optional locks" on, `git status` writes the stat info it
 * refreshed back to the index, and to do that it takes `.git/index.lock` right
 * after the refresh and holds it through the diff and the whole untracked scan.
 * Change detection runs on every sync — the watcher's, `codegraph sync` and
 * `codegraph status`, and the MCP tools' freshness checks — and the watcher
 * wakes exactly when a commit, a checkout or a hook churns files, so the user's
 * `git add` or `git checkout` started inside that window failed at once with
 * "index.lock: File exists" (#3295). `GIT_OPTIONAL_LOCKS=0` skips only that
 * write-back: the output is the same, and the user's next git command refreshes
 * the index itself. An environment variable rather than `--no-optional-locks`,
 * which a git older than 2.15 would reject.
 */
function readOnlyGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

/**
 * NUL-delimited status/path pairs for every path committed
 * between `sinceCommit` and HEAD. Empty when the stamp IS HEAD, which is the
 * common case — one cheap git call on the hot path.
 */
function gitCommittedChangesSince(repoDir: string, sinceCommit: string): string[] {
  // NUL framing preserves Unicode, quotes, tabs and newlines in Git paths.
  // Let command failures reach getGitChangedFiles: [] would falsely mean clean.
  const out = execFileSync('git', ['diff', '--relative', '--name-status', '--no-renames', '-z', sinceCommit, 'HEAD', '--', '.'], {
    cwd: repoDir, encoding: 'utf-8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: readOnlyGitEnv(),
  });
  return out.split('\0');
}

/**
 * Can an INDEX trust the git fast path, given the commit it was built at?
 *
 * False means "fall back to the full scan" — the expensive path that compares
 * every file on disk against the DB, and the only correct read when git cannot
 * say what happened between the stamp and now:
 *
 *  - stamp present but unknown to this repo (rebase, gc, shallow clone, a stamp
 *    from a different checkout) — history moved under the index.
 *  - stamp absent while the repo HAS commits — an index built before stamping
 *    existed. One full scan; the next sync stamps it and the fast path returns.
 *
 * A repo with NO commits keeps the fast path with or without a stamp: every
 * file is untracked, so `git status` already sees all of them. Callers with no
 * index behind them (the exported `getGitChangedFiles`) never ask this — a
 * working-tree diff is the whole of what they wanted. (#1829)
 */
export function canTrustGitFastPath(rootDir: string, sinceCommit?: string | null): boolean {
  const head = getGitHeadSha(rootDir);
  if (head == null) return true; // no commits (or not a git repo — caller handles that)
  if (!sinceCommit) return false;
  if (sinceCommit === head) return true;
  try {
    execFileSync('git', ['cat-file', '-e', `${sinceCommit}^{commit}`], {
      cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * `repoPrefix` is where `repoDir` sits in its repository ({@link gitRepoPrefix}):
 * '' for a repository root, which every embedded repo below is, and the
 * folder's path from the root (`app/`) for a project below it (#1636).
 */
function collectGitStatus(repoDir: string, prefix: string, out: GitChanges, isSource: (filePath: string) => boolean, includeIgnored: Ignore | null = null, exclude: Ignore | null = null, sinceCommit?: string, repoPrefix = ''): void {
  const output = execFileSync(
    'git',
    // `-uall` lists individual untracked files instead of collapsing an
    // entirely-untracked directory into one `?? dir/` entry, which would
    // otherwise be dropped here (only embedded git repos are recursed into
    // below). Nested untracked git repos still collapse to `?? repo/` even
    // with `-uall` — git never crosses a repo boundary — so the recursion
    // still handles them. (#1213)
    // Below the repository's root, `-- .` keeps the report to this folder:
    // git reports the whole repository otherwise. A root runs the command
    // it always did.
    repoPrefix
      ? ['status', '--porcelain', '--no-renames', '-z', '-uall', '--', '.']
      : ['status', '--porcelain', '--no-renames', '-z', '-uall'],
    // Read-only: never take `.git/index.lock` from under the user's git (#3295).
    { cwd: repoDir, encoding: 'utf-8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: readOnlyGitEnv() }
  );

  // This repo's own ignore rules — built-in defaults (#407) plus its .gitignore.
  // Change detection must exclude the SAME files the full index does, but git
  // status hides neither: it ignores nothing for *tracked* paths, and the
  // built-in defaults aren't gitignore at all. Without this filter a committed
  // vendor/ dir, or a tracked file under a .gitignored dir, surfaces here as a
  // change — so `codegraph status` (which reads getChangedFiles) reports a
  // pending edit the full index never tracks and `sync` never clears. Matching
  // `repoDir`-relative `rel` at each recursion level mirrors getGitVisibleFiles'
  // ScopeIgnore: every embedded repo is judged by ITS OWN rules, never the
  // parent's, and a project below its repository's root by its own. (#766)
  const ig = buildDefaultIgnore(repoDir);

  // One classifier for both candidate sources below, so a committed change is
  // filtered by exactly the rules a working-tree change is (#766, #999, #1829).
  const classify = (statusCode: string, rel: string): void => {
    const filePath = normalizePath(prefix + rel);
    if (!isSource(filePath)) return;

    if (statusCode.includes('D')) {
      // Deletions stay unfiltered: getChangedFiles acts on one only when the
      // path is already tracked in the DB, where removal is always correct — and
      // that lets a newly-excluded dir's stale rows clean themselves up. (#766)
      out.deleted.push(filePath);
      return;
    }

    // Added (`??`) / modified files inside an excluded dir must not enter the
    // index — match against the `repoDir`-relative path, same as the full scan. (#766)
    if (ig.ignores(rel)) return;
    // User `codegraph.json` `exclude` (#999) is project-root-relative, so it's
    // matched against the full path — sync must not re-add a tracked file the
    // full index now keeps out. Deletions above stay unfiltered so a file that
    // WAS indexed before an exclude was added still cleans itself out.
    if (exclude && exclude.ignores(filePath)) return;

    if (statusCode === '??') {
      out.added.push(filePath);
    } else {
      // M, MM, AM, A (staged), etc. — treat as modified. getChangedFiles
      // re-decides added-vs-modified from the DB, so a committed `A` that the
      // index never saw still lands in `added`.
      out.modified.push(filePath);
    }
  };

  const untrackedDirs: string[] = [];
  for (const line of output.split('\0')) {
    if (line.length < 4) continue; // Minimum: "XY file"

    const statusCode = line.substring(0, 2);
    let rel = normalizePath(line.substring(3));
    // Porcelain paths run from the repository's root, whatever the cwd: take
    // them back to this folder, and leave out anything outside it.
    if (repoPrefix) {
      if (!rel.startsWith(repoPrefix) || rel.length === repoPrefix.length) continue;
      rel = rel.slice(repoPrefix.length);
    }

    // Untracked directory entries (trailing slash) may hide an embedded repo —
    // collect for the recursion below instead of treating as a file.
    if (statusCode === '??' && rel.endsWith('/')) {
      untrackedDirs.push(rel);
      continue;
    }

    classify(statusCode, rel);
  }

  // Committed but unindexed: everything between the commit this index was last
  // brought up to date at and HEAD. `git status` cannot see these — committing
  // is precisely what removes a file from its output — so without this pass a
  // `git commit` makes a real pending change read as zero (#1829). The stamp
  // belongs to the ROOT repo, so the embedded-repo recursion below passes none.
  if (sinceCommit) {
    const fields = gitCommittedChangesSince(repoDir, sinceCommit);
    for (let i = 0; i + 1 < fields.length; i += 2) {
      classify(`${fields[i]!.charAt(0)} `, normalizePath(fields[i + 1]!));
    }
  }

  // Recurse embedded repos found under untracked dirs (at the dir itself or
  // nested deeper). Gitignored dirs are walked only for the directories the
  // project opted in via `includeIgnored`; by default `.gitignore` is respected
  // and they are left alone (#970, #976), mirroring the full-index scan.
  for (const rel of untrackedDirs) {
    for (const repoRel of findNestedGitRepos(path.join(repoDir, rel), rel)) {
      collectGitStatus(path.join(repoDir, repoRel), prefix + repoRel, out, isSource, includeIgnored, exclude);
    }
  }
  for (const rel of findIgnoredEmbeddedRepos(repoDir, includeIgnored, prefix)) {
    collectGitStatus(path.join(repoDir, rel), prefix + rel, out, isSource, includeIgnored, exclude);
  }
}

/**
 * Recursively scan a directory for source files.
 *
 * In git repos, uses `git ls-files` (inherently respects .gitignore at all
 * levels), then keeps files with a supported source extension. For non-git
 * projects, falls back to a filesystem walk that parses .gitignore itself.
 */
export function scanDirectory(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  isSource = isSourceFile,
): string[] {
  return scanDirectoryWithAccess(rootDir, onProgress, isSource);
}

function scanDirectoryWithAccess(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  isSource = isSourceFile,
  denials?: ScanAccessDenials,
): string[] {
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  // Fast path: use git to get all visible files (respects .gitignore everywhere)
  const gitFiles = getGitVisibleFiles(rootDir, undefined, isSource, denials);
  if (gitFiles) {
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      if (isSource(filePath, overrides, rootDir)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
      }
    }
    return files;
  }

  // Fallback: walk filesystem for non-git projects
  return scanDirectoryWalk(rootDir, onProgress, undefined, isSource, denials);
}

/**
 * Async variant of scanDirectory that yields to the event loop periodically,
 * allowing worker threads to receive and render progress messages.
 */

/**
 * What a scan saw but could not index, tallied by extension.
 *
 * Filled during the walk the scan already performs — a project of unsupported
 * files is otherwise indistinguishable from an empty one, because unsupported
 * extensions are filtered out at discovery and never counted anywhere (#1502).
 */
export interface ScanSkipStats {
  /** Lowercased extension (with dot) → how many files carried it. */
  unsupportedByExtension: Map<string, number>;
}

/** Record one file the scan declined to index. */
function tallySkip(stats: ScanSkipStats | undefined, rel: string): void {
  if (!stats) return;
  const ext = path.extname(rel).toLowerCase();
  if (!ext) return;
  stats.unsupportedByExtension.set(ext, (stats.unsupportedByExtension.get(ext) ?? 0) + 1);
}

export async function scanDirectoryAsync(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  stats?: ScanSkipStats,
  /** Given what git's listings say about the package manifests (git repositories only; see ManifestEvidence). */
  onManifestEvidence?: (evidence: ManifestEvidence) => void,
  isSource = isSourceFile,
  denials?: ScanAccessDenials,
): Promise<string[]> {
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  const gitFiles = getGitVisibleFiles(rootDir, onManifestEvidence, isSource, denials);
  if (gitFiles) {
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      if (isSource(filePath, overrides, rootDir)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
        // Yield every 100 files so worker threads can render progress
        if (count % 100 === 0) {
          await new Promise<void>(r => setImmediate(r));
        }
      } else {
        tallySkip(stats, filePath);
      }
    }
    return files;
  }

  return scanDirectoryWalk(rootDir, onProgress, stats, isSource, denials);
}

/**
 * Filesystem walk fallback for non-git projects.
 */
function scanDirectoryWalk(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  stats?: ScanSkipStats,
  isSource = isSourceFile,
  denials?: ScanAccessDenials,
): string[] {
  const files: string[] = [];
  let count = 0;
  const visitedDirs = new Set<string>();
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  // A .gitignore matcher scoped to the directory that declared it. Patterns in
  // a nested .gitignore are relative to that directory, so we keep the dir
  // alongside the matcher and test paths relative to it — mirroring how git
  // applies .gitignore files at every level.
  interface ScopedIgnore {
    dir: string;
    ig: Ignore;
  }

  const loadIgnore = (dir: string): ScopedIgnore | null => {
    const giPath = path.join(dir, '.gitignore');
    if (!fs.existsSync(giPath)) return null;
    // readGitignorePatterns is defensive: a non-UTF-8 (DLP-encrypted) or
    // uncompilable .gitignore is skipped/filtered with a warning, never thrown
    // (issue #682) — so the per-file `.ignores()` calls below can't crash.
    const patterns = readGitignorePatterns(giPath);
    return patterns ? { dir, ig: ignore().add(patterns) } : null;
  };

  const isIgnored = (fullPath: string, isDir: boolean, matchers: ScopedIgnore[]): boolean => {
    for (const { dir, ig } of matchers) {
      let rel = normalizePath(path.relative(dir, fullPath));
      if (!rel || escapesRoot(rel)) continue; // not under this matcher's dir
      if (isDir) rel += '/'; // dir-only rules (e.g. `build/`) only match with the slash
      if (ig.ignores(rel)) return true;
    }
    return false;
  };

  let descendantIgnores: Map<string, ScopedIgnore | null> | undefined;
  function isIgnoredBelow(filePath: string, deniedDir: string): boolean {
    // A search-only directory can hide its listing while known descendant
    // paths, including .gitignore files, are still directly readable.
    const cache = descendantIgnores ??= new Map();
    for (let slash = filePath.indexOf('/', deniedDir.length + 1); slash !== -1; slash = filePath.indexOf('/', slash + 1)) {
      const parent = filePath.slice(0, slash);
      let matcher = cache.get(parent);
      if (matcher === undefined) {
        matcher = loadIgnore(path.join(rootDir, parent));
        cache.set(parent, matcher);
      }
      if (matcher?.ig.ignores(filePath.slice(slash + 1))) return true;
    }
    return false;
  }

  function recordDeniedDirectory(dir: string, active: ScopedIgnore[]): void {
    const relativeDir = normalizePath(path.relative(rootDir, dir));
    denials?.addDirectory(relativeDir, (filePath, checkSource) =>
      !isIgnored(path.join(rootDir, filePath), false, active) &&
      checkSource() &&
      !isIgnoredBelow(filePath, relativeDir));
  }

  function walk(dir: string, matchers: ScopedIgnore[]): void {
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch (error) {
      if (denials && isPermissionDenied(error)) {
        const own = dir === rootDir ? null : loadIgnore(dir);
        recordDeniedDirectory(dir, own ? [...matchers, own] : matchers);
      }
      logDebug('Skipping unresolvable directory', { dir });
      return;
    }

    if (visitedDirs.has(realDir)) {
      logDebug('Skipping already-visited directory (symlink cycle)', { dir, realDir });
      return;
    }
    visitedDirs.add(realDir);

    // This directory's own .gitignore (if present) applies to everything below it.
    // The root's .gitignore is already merged into the seeded base matcher (so a
    // negation there can override a built-in default), so skip it here.
    const own = dir === rootDir ? null : loadIgnore(dir);
    const active = own ? [...matchers, own] : matchers;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (denials && isPermissionDenied(error)) recordDeniedDirectory(dir, active);
      logDebug('Skipping unreadable directory', { dir, error: String(error) });
      return;
    }

    // A linked git worktree is a second working view of a repo, not more
    // code: the git listing has skipped one since #848, and this walk indexed
    // every symbol of it again, right beside its repo in a plain folder of
    // repos (#3495). Its `.git` is a FILE among the entries just read, so a
    // folder without one costs nothing more, and only that file is opened.
    // The root is indexed whatever it is: CodeGraph run inside a worktree
    // gets here when git cannot answer for it.
    if (
      dir !== rootDir &&
      entries.some((entry) => entry.name === '.git' && !entry.isDirectory()) &&
      gitFileNamesWorktree(path.join(dir, '.git'))
    ) {
      logDebug('Skipping linked git worktree', { dir });
      return;
    }

    for (const entry of entries) {
      // Never descend into git internals or any CodeGraph data directory
      // (the active one or a sibling another environment created — #636).
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      const relativePath = normalizePath(path.relative(rootDir, fullPath));

      if (entry.isSymbolicLink()) {
        try {
          const realTarget = fs.realpathSync(fullPath);
          const stat = fs.statSync(realTarget);
          if (stat.isDirectory()) {
            if (!isIgnored(fullPath, true, active)) {
              walk(fullPath, active);
            }
          } else if (stat.isFile()) {
            if (!isIgnored(fullPath, false, active)) {
              if (isSource(relativePath, overrides, rootDir)) {
                files.push(relativePath);
                count++;
                onProgress?.(count, relativePath);
              } else {
                tallySkip(stats, relativePath);
              }
            }
          }
        } catch (error) {
          if (denials && isPermissionDenied(error)) {
            if (!isIgnored(fullPath, true, active)) {
              const own = loadIgnore(fullPath);
              recordDeniedDirectory(fullPath, own ? [...active, own] : active);
            }
            if (!isIgnored(fullPath, false, active) && isSource(relativePath, overrides, rootDir)) {
              denials.addFile(relativePath);
            }
          }
          logDebug('Skipping broken symlink', { path: fullPath });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (!isIgnored(fullPath, true, active)) {
          walk(fullPath, active);
        }
      } else if (entry.isFile()) {
        if (!isIgnored(fullPath, false, active)) {
          if (isSource(relativePath, overrides, rootDir)) {
            files.push(relativePath);
            count++;
            onProgress?.(count, relativePath);
          } else {
            tallySkip(stats, relativePath);
          }
        }
      }
    }
  }

  // Seed a base matcher with the built-in default ignores (merged with the root
  // .gitignore so a negation can override). Nested .gitignores still layer per-dir.
  const baseMatchers: ScopedIgnore[] = [{ dir: rootDir, ig: buildDefaultIgnore(rootDir) }];
  // Project `codegraph.json` `exclude` patterns (#999), rooted at the project so
  // `isIgnored` matches them against root-relative paths — same coverage the
  // git path gets via ScopeIgnore, for non-git projects.
  const exclude = loadExcludeMatcher(rootDir);
  if (exclude) baseMatchers.push({ dir: rootDir, ig: exclude });
  walk(rootDir, baseMatchers);

  // Force-include first-party source whitelisted in `codegraph.json` `include`
  // — the walk above honours `.gitignore`, so anything gitignored was dropped;
  // add it back here (deduped). Mirrors the git path's union.
  const included = collectIncludedFilesForRoot(rootDir, isSource, denials);
  if (included.size > 0) {
    const seen = new Set(files);
    for (const f of included) {
      if (!seen.has(f)) {
        files.push(f);
        seen.add(f);
      }
    }
  }
  return files;
}

/**
 * What tells a file's nodes apart across a re-index, coarsest first. (kind,
 * name) is the #899 key and settles every name a file defines once; a name it
 * defines more than once — the same method on two classes, a method's
 * overloads — is split further by qualified name, then by signature (#2276).
 */
const REINDEX_IDENTITY_TIERS: ReadonlyArray<(n: NodeIdentity) => string> = [
  (n) => `${n.kind}\0${n.name}`,
  (n) => n.qualifiedName,
  (n) => n.signature ?? '',
];

function groupNodeIdentities(
  nodes: readonly NodeIdentity[],
  key: (n: NodeIdentity) => string
): Map<string, NodeIdentity[]> {
  const groups = new Map<string, NodeIdentity[]>();
  for (const n of nodes) {
    const k = key(n);
    const group = groups.get(k);
    if (group) group.push(n);
    else groups.set(k, [n]);
  }
  return groups;
}

/**
 * Pair each node a file had before a re-index with the node that replaces it,
 * old id → new id. Ids embed the start line, so they can't be compared across
 * an edit. Each tier of {@link REINDEX_IDENTITY_TIERS} splits the groups the
 * one before left ambiguous, and a group down to one node on each side is a
 * pair. Nodes still identical after every tier (overloads in a language that
 * records no signature) pair by position, but only when both sides have the
 * same number of them. Anything else stays unpaired: the caller re-resolves
 * its edges from their original reference instead of handing them all to
 * whichever same-named node happens to come last (#2276).
 */
function pairReindexedNodes(
  prior: readonly NodeIdentity[],
  next: readonly NodeIdentity[]
): Map<string, string> {
  const pairs = new Map<string, string>();
  const byPosition = (a: NodeIdentity, b: NodeIdentity) =>
    a.startLine - b.startLine || a.startColumn - b.startColumn;
  const pairGroups = (before: readonly NodeIdentity[], after: readonly NodeIdentity[], tier: number): void => {
    const key = REINDEX_IDENTITY_TIERS[tier]!;
    const afterGroups = groupNodeIdentities(after, key);
    for (const [k, group] of groupNodeIdentities(before, key)) {
      const match = afterGroups.get(k);
      if (!match) continue;
      if (group.length === 1 && match.length === 1) {
        pairs.set(group[0]!.id, match[0]!.id);
      } else if (tier + 1 < REINDEX_IDENTITY_TIERS.length) {
        pairGroups(group, match, tier + 1);
      } else if (group.length === match.length) {
        const a = [...group].sort(byPosition);
        const b = [...match].sort(byPosition);
        for (let i = 0; i < a.length; i++) pairs.set(a[i]!.id, b[i]!.id);
      }
    }
  };
  pairGroups(prior, next, 0);
  return pairs;
}

/**
 * Extraction orchestrator
 */
export class ExtractionOrchestrator {
  private rootDir: string;
  private queries: QueryBuilder;
  private callerRecovery?: {
    deferred: Set<string>;
    reconciled: Set<string>;
    readable: Set<string>;
    dirty: boolean;
  };
  /**
   * Names of frameworks detected for this project, populated by indexAll().
   * Passed to extractFromSource so framework-specific extractors (route nodes,
   * middleware, etc.) run after the tree-sitter pass. Cleared if detection
   * hasn't run yet so single-file re-index paths can detect on the spot.
   */
  private detectedFrameworkNames: string[] | null = null;
  /**
   * What the last detection read, so a sync can tell when it went stale
   * (#2516): the indexed source files it read or probed, which a sync's own
   * change lists cover, and every other path with what was there then
   * ({@link diskSignature}): the manifests, like `package.json`, that no sync
   * reports. Null until detection runs.
   */
  private detectionInputs: { sourceFiles: Set<string>; diskPaths: Map<string, string> } | null = null;
  /** Files were added or removed since the last detection: the file list it read is out of date. */
  private detectionFileListChanged = false;
  /**
   * What the last full scan's git listings said about the package manifests
   * (see ManifestEvidence): null when it listed no git repository, or before
   * a full index or full sync has scanned. Taken once by the caller.
   */
  private manifestEvidence: ManifestEvidence | null = null;
  /**
   * What detection read, by project-relative path, kept between detections: a
   * source file until a sync changes it, any other path while its signature
   * holds. Detecting again then reads only what changed, not the couple of
   * hundred files some detectors sample (react-native-bridge reads up to 200).
   * The contents are kept only while {@link keepDetectionContents} says so.
   */
  private detectionReads = new Map<string, { full: string; signature: string; content?: string | null }>();
  /**
   * Whether detection keeps what it read for the next detection: in a graph
   * that watches the project, which detects again as files change. A one-off
   * sync detects once, and what Spring's detector reads (every `.java` file of
   * a project without Spring, 50 MB on elasticsearch) would only sit in memory
   * through the rest of the sync, raising its peak. The signatures are kept
   * either way; they are what tells a later sync whether to detect again.
   */
  private keepDetectionContents = false;
  /**
   * Scope matcher for SCOPED syncs, memoized on the mtimes of the two root
   * files it is derived from (`codegraph.json`, `.gitignore`). See
   * {@link scopedSyncMatcher}.
   */
  private scopedMatcher: { key: string; matcher: ScopeIgnore } | null = null;

  constructor(rootDir: string, queries: QueryBuilder) {
    this.rootDir = rootDir;
    this.queries = queries;
  }

  /**
   * The scope matcher a scoped sync applies to the paths it was handed — the
   * same `buildScopeIgnore` the full scan uses, so an explicitly-passed path
   * that is OUT of scope (a user `exclude` in `codegraph.json`, a `.gitignore`
   * rule, a built-in default) is treated exactly as the full walk would treat
   * it: absent, hence removed if tracked, never parsed (#1590).
   *
   * Memoized on the root config + root `.gitignore` mtimes: building the
   * matcher runs embedded-repo discovery (`git ls-files`), which would defeat
   * the scoped path's whole point (skipping O(repo) work) if paid per sync.
   * Two `stat`s per sync while nothing changed. An embedded repo created
   * between config edits joins the scoped matcher on the next full sync, the
   * same lifecycle the watcher's own matcher already has.
   */
  private scopedSyncMatcher(): ScopeIgnore {
    // Bust when any root-level exclude source the matcher reads may have
    // changed. Nested `.gitignore` edits force a full watcher sync, which
    // clears this cache (see the full-reconcile branch in sync()).
    const gitDir = resolveGitDir(this.rootDir);
    const key = [
      PROJECT_CONFIG_FILENAME,
      '.gitignore',
      gitDir ? path.join(gitDir, 'info', 'exclude') : '',
    ]
      .map((name) => {
        if (!name) return '-';
        try {
          return String(fs.statSync(path.isAbsolute(name) ? name : path.join(this.rootDir, name)).mtimeMs);
        } catch {
          return '-';
        }
      })
      .join('|');
    if (this.scopedMatcher && this.scopedMatcher.key === key) {
      // The rules are kept; which folders are linked worktrees is read again,
      // so one made (or removed) since the last sync is judged as it is now.
      this.scopedMatcher.matcher.recheckLinkedWorktrees();
      return this.scopedMatcher.matcher;
    }
    const matcher = buildScopeIgnore(this.rootDir);
    this.scopedMatcher = { key, matcher };
    return matcher;
  }

  /**
   * Build a filesystem-backed ResolutionContext sufficient for framework
   * detection. Graph-query methods (getNodesByName etc.) return empty because
   * the DB hasn't been populated yet, but detect() only uses readFile,
   * fileExists, and getAllFiles, so that's fine.
   *
   * With `inputs`, every path a detector reads or probes is recorded there,
   * and answered from {@link detectionReads} when it was read before.
   */
  private buildDetectionContext(files: string[], inputs?: NonNullable<ExtractionOrchestrator['detectionInputs']>): ResolutionContext {
    const rootDir = this.rootDir;
    const listed = inputs ? new Set(files) : null;
    const reads = inputs ? this.detectionReads : null;
    // What is at a path, once per path until a sync says it changed.
    const probe = (relativePath: string): { full: string; signature: string; content?: string | null } | null => {
      const rel = normalizePath(relativePath);
      let known = reads?.get(rel);
      if (!known) {
        const full = validatePathWithinRoot(rootDir, relativePath, { readOnly: true });
        if (!full) return null;
        known = { full, signature: diskSignature(full) };
        reads?.set(rel, known);
      }
      if (inputs) {
        if (listed!.has(rel)) inputs.sourceFiles.add(rel);
        else if (!inputs.diskPaths.has(rel)) inputs.diskPaths.set(rel, known.signature);
      }
      return known;
    };
    return {
      getNodesInFile: () => [],
      getNodesByName: () => [],
      getNodesByQualifiedName: () => [],
      getNodesByKind: () => [],
      getNodesByLowerName: () => [],
      getImportMappings: () => [],
      getAllFiles: () => files,
      getProjectRoot: () => rootDir,
      fileExists: (relativePath: string) => {
        const known = probe(relativePath);
        return known !== null && known.signature !== '-';
      },
      readFile: (relativePath: string) => {
        const known = probe(relativePath);
        if (!known) return null;
        if (known.content === undefined) {
          try {
            // Framework detectors scan source by name; a file over the size
            // limit was never indexed and must not be decoded here either (#1910).
            known.content = readBoundedSourceSync(known.full).bytes?.toString('utf8') ?? null;
          } catch {
            known.content = null;
          }
        }
        return known.content;
      },
      // Monorepo support — needed by framework detect()s that probe
      // subpackage manifests (e.g. fabric-view looking at
      // packages/<sub>/package.json when the root manifest is just a
      // workspace declaration). Matches the resolver-context shape.
      listDirectories: (relativePath: string) => {
        const target =
          relativePath === '.' || relativePath === ''
            ? rootDir
            : path.join(rootDir, relativePath);
        // A folder appearing or going changes what a monorepo probe sees.
        if (inputs) {
          const key = normalizePath(path.relative(rootDir, target)) + '/';
          if (!inputs.diskPaths.has(key)) inputs.diskPaths.set(key, diskSignature(target, true));
        }
        try {
          return fs
            .readdirSync(target, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch {
          return [];
        }
      },
    };
  }

  /**
   * Detect frameworks on demand using the current scanned files (or a fresh
   * scan if none are provided). Cached on the orchestrator so repeat calls
   * inside a single run don't re-scan; a sync drops the cache when what it
   * read has changed ({@link refreshFrameworkDetection}).
   */
  private ensureDetectedFrameworks(files?: string[]): string[] {
    if (this.detectedFrameworkNames !== null) return this.detectedFrameworkNames;
    const fileList = files ?? scanDirectory(this.rootDir);
    const inputs = { sourceFiles: new Set<string>(), diskPaths: new Map<string, string>() };
    const context = this.buildDetectionContext(fileList, inputs);
    this.detectionInputs = inputs;
    this.detectionFileListChanged = false;
    this.detectedFrameworkNames = detectFrameworks(context).map((r) => r.name);
    const declared = declaredDependencies(context);
    // Keep only what this detection read, and its contents only for a graph
    // that will detect again (see keepDetectionContents).
    for (const [rel, known] of this.detectionReads) {
      if (!inputs.sourceFiles.has(rel) && !inputs.diskPaths.has(rel)) this.detectionReads.delete(rel);
      else if (!this.keepDetectionContents) known.content = undefined;
    }
    this.gatedFrameworks = new Map();
    for (const name of this.detectedFrameworkNames) {
      const deps = getFrameworkResolver(name)?.appDependencies;
      // Gated only when some manifest names the framework: otherwise detection
      // found it by other evidence and every file is its app's.
      if (deps && deps.some((d) => declared.has(d))) this.gatedFrameworks.set(name, deps);
    }
    this.appFrameworkMemo.clear();
    this.manifestDependencies.clear();
    return this.detectedFrameworkNames;
  }

  /** Detected frameworks whose extractors run only inside their own apps, with the packages that mark one. */
  private gatedFrameworks = new Map<string, readonly string[]>();
  /** `<dir>|<framework>` → does the package.json at or above `dir` declare the framework. */
  private appFrameworkMemo = new Map<string, boolean>();
  /** Directory → the dependency names its package.json declares, null without one. */
  private manifestDependencies = new Map<string, Set<string> | null>();

  /**
   * The detected frameworks whose extractors apply to `filePath`: all of them,
   * except one with `appDependencies` when neither the file's package.json nor
   * an enclosing one declares any of them.
   */
  private frameworksForFile(filePath: string, names: string[]): string[] {
    if (this.gatedFrameworks.size === 0) return names;
    const slash = filePath.lastIndexOf('/');
    const dir = slash < 0 ? '' : filePath.slice(0, slash);
    const kept = names.filter((name) => this.frameworkAppliesIn(dir, name));
    return kept.length === names.length ? names : kept;
  }

  private frameworkAppliesIn(dir: string, name: string): boolean {
    const deps = this.gatedFrameworks.get(name);
    if (!deps) return true;
    const key = `${dir}|${name}`;
    const memo = this.appFrameworkMemo.get(key);
    if (memo !== undefined) return memo;
    // The nearest manifest that names ANY gated framework decides: true-sheet's
    // root package.json declares expo-router for its example app, and its
    // `docs/` Next.js app — whose own package.json declares `next` — is not
    // an Expo app for it.
    let applies = false;
    for (let d: string | null = dir; d !== null; d = d === '' ? null : d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '') {
      const declared = this.dependenciesDeclaredIn(d);
      if (!declared) continue;
      if (deps.some((dep) => declared.has(dep))) {
        applies = true;
        break;
      }
      if ([...this.gatedFrameworks].some(([other, otherDeps]) => other !== name && otherDeps.some((dep) => declared.has(dep)))) break;
    }
    this.appFrameworkMemo.set(key, applies);
    return applies;
  }

  private dependenciesDeclaredIn(dir: string): Set<string> | null {
    if (this.manifestDependencies.has(dir)) return this.manifestDependencies.get(dir)!;
    let declared: Set<string> | null = null;
    const manifest = path.join(this.rootDir, dir, 'package.json');
    // Kept until the next detection, so an edit of this manifest must bring one about.
    const rel = dir ? `${dir}/package.json` : 'package.json';
    if (this.detectionInputs && !this.detectionInputs.diskPaths.has(rel)) this.detectionInputs.diskPaths.set(rel, diskSignature(manifest));
    try {
      const pkg = JSON.parse(readRegularFileSync(manifest, 'utf8')) as Record<string, unknown>;
      declared = new Set();
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const group = pkg[field];
        if (group && typeof group === 'object') for (const name of Object.keys(group)) declared.add(name);
      }
    } catch { /* no or unreadable manifest */ }
    this.manifestDependencies.set(dir, declared);
    return declared;
  }

  /**
   * Keep what framework detection reads for the next detection (a graph that
   * watches the project), or stop keeping it and let it go (see
   * keepDetectionContents).
   */
  setKeepDetectionContents(keep: boolean): void {
    this.keepDetectionContents = keep;
    if (!keep) for (const known of this.detectionReads.values()) known.content = undefined;
  }

  /** The frameworks extraction last detected, or null before any detection. */
  getDetectedFrameworkNames(): string[] | null {
    return this.detectedFrameworkNames;
  }

  /**
   * Bring framework detection up to date before a sync extracts `filesToIndex`
   * (#2516). Detection is cached for the life of this orchestrator, so in a
   * long-lived process (the MCP server's watcher) a framework that arrives
   * mid-session, like Express in a new `package.json`, would otherwise be
   * missing from every file synced after it. It runs again only when what it
   * read changed: files were added or removed since, a source file it read is
   * among those changed, or a manifest it read or probed changed on disk.
   * Otherwise this costs a set lookup per changed file and a stat per manifest,
   * and when it runs, it reads again only what changed ({@link detectionReads}).
   *
   * `scannedFiles` is a full reconcile's scan. A scoped sync never walks the
   * project: the file list is the index's, which already holds this sync's
   * removals, plus the files it adds. Returns the frameworks detected when
   * detection ran.
   */
  private refreshFrameworkDetection(scannedFiles: string[] | null, filesToIndex: string[], addedFiles: string[], removedFiles: string[]): string[] | undefined {
    for (const file of filesToIndex) this.detectionReads.delete(file);
    for (const file of removedFiles) this.detectionReads.delete(file);
    const inputs = this.detectionInputs;
    let stale = this.detectedFrameworkNames === null || inputs === null || this.detectionFileListChanged ||
      filesToIndex.some((f) => inputs.sourceFiles.has(f));
    for (const [rel, signature] of inputs?.diskPaths ?? []) {
      if (diskSignature(path.join(this.rootDir, rel), rel.endsWith('/')) === signature) continue;
      stale = true;
      this.detectionReads.delete(rel);
    }
    if (!stale) return undefined;
    this.detectedFrameworkNames = null;
    return this.ensureDetectedFrameworks(scannedFiles ?? [...this.queries.getAllFilePaths(), ...addedFiles]);
  }

  /**
   * Index all files in the project
   */
  async indexAll(
    onProgress?: (progress: IndexProgress) => void,
    signal?: AbortSignal,
    verbose?: boolean,
    // Writer-side backstop for deferred WAL checkpointing (#1231): returns
    // null in the normal case, or a promise to await (at this safe,
    // between-transactions boundary) when the WAL has outrun the off-thread
    // checkpointer past its hard cap. See db/wal-valve.ts.
    walBackpressure?: () => Promise<void> | null,
    // Fresh-DB store offload (perf): when set, per-file store bundles are
    // applied by a dedicated writer thread instead of the main thread. Only
    // passed for a COMPLETELY fresh database, where the main thread performs
    // no reads/writes during the parse loop, so one writer applying bundles
    // in file order preserves the #1015 determinism exactly.
    storeWriterOpts?: { dbPath: string; fastInit: boolean } | null
  ): Promise<IndexResult> {
    const tGrammar = Date.now();
    await initGrammars();
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] grammar-init: ${Date.now() - tGrammar}ms`);
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;

    // Custom extension → language overrides from the project's codegraph.json.
    // Threaded into language detection so custom-extension files load the right
    // grammar and store under the mapped language.
    const overrides = loadExtensionOverrides(this.rootDir);

    const log = verbose
      ? (msg: string) => { console.log(`[worker] ${msg}`); }
      : (_msg: string) => {};

    // Phase 1: Scan for files
    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    // Phase attribution to stderr (same opt-in as the synthesis timings):
    // early-run 5-10s single stalls were observed on 95k-file repos but never
    // attributed — these labels settle scan vs framework-detect vs grammars.
    const tScan = Date.now();
    const skipStats: ScanSkipStats = { unsupportedByExtension: new Map() };
    this.manifestEvidence = null;
    const files = await scanDirectoryAsync(this.rootDir, (current, file) => {
      onProgress?.({
        phase: 'scanning',
        current,
        total: 0,
        currentFile: file,
      });
    }, skipStats, (evidence) => { this.manifestEvidence = evidence; });
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] scan: ${Date.now() - tScan}ms (${files.length} files)`);
    /** Only meaningful when nothing was indexable — see IndexResult (#1502). */
    const skipSummary = (): Pick<IndexResult, 'filesSkippedUnsupported' | 'topUnsupportedExtensions'> => {
      let total = 0;
      for (const n of skipStats.unsupportedByExtension.values()) total += n;
      if (total === 0) return {};
      const top = [...skipStats.unsupportedByExtension.entries()]
        .map(([ext, count]) => ({ ext, count }))
        .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext))
        .slice(0, 5);
      return { filesSkippedUnsupported: total, topUnsupportedExtensions: top };
    };


    // A re-index over an existing DB skips unchanged-hash files at the store,
    // which would preserve wiped zero-node rows (#1541) — drop them first so
    // this run stores their files fresh. No-op on a fresh DB.
    this.healZeroNodeRows();

    // Detect frameworks once per indexAll run using the scanned file list.
    // Names are passed to each parse call so framework-specific extractors
    // (route nodes, middleware, etc.) run after the tree-sitter pass.
    // Framework detection is reset each run so adding e.g. requirements.txt
    // between runs is picked up without restarting the process. It reads
    // everything afresh: no sync has told this process what changed on disk.
    this.detectedFrameworkNames = null;
    this.detectionReads.clear();
    const tFw = Date.now();
    const frameworkNames = this.ensureDetectedFrameworks(files);
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] framework-detect: ${Date.now() - tFw}ms`);

    if (signal?.aborted) {
      return {
        success: false,
        filesIndexed: 0,
        filesSkipped: 0,
        filesErrored: 0,
        nodesCreated: 0,
        edgesCreated: 0,
        errors: [{ message: 'Aborted', severity: 'error' }],
        durationMs: Date.now() - startTime,
      };
    }

    // Phase 2: Parse files in a worker thread (keeps main thread unblocked for UI)
    const total = files.length;
    let processed = 0;

    // Emit parsing phase immediately so the progress bar appears during worker setup.
    // The yield lets the shimmer worker flush the phase transition to stdout before
    // the main thread starts synchronous grammar detection work.
    onProgress?.({
      phase: 'parsing',
      current: 0,
      total,
    });
    await new Promise(resolve => setImmediate(resolve));

    // Detect needed languages and load grammars in the parse worker
    const neededLanguages = preloadLanguagesForFiles(files, overrides, this.rootDir);

    // Parse files on a pool of worker threads (keeps the main thread free for UI
    // and uses every core). Falls back to in-process parsing when the compiled
    // worker is unavailable (e.g. running from source in tests).
    const parseWorkerPath = path.join(__dirname, 'parse-worker.js');
    const useWorker = fs.existsSync(parseWorkerPath);

    let pool: ParseWorkerPool | null = null;
    if (useWorker) {
      // CODEGRAPH_PARSE_WORKERS: explicit worker count; 1 = the old single-worker
      // behaviour (the conservative rollback). Unset → clamp(cores-1, 1, 8),
      // with cores from availableParallelism — cpuset/affinity-honest, where
      // os.cpus() enumerates the host's CPUs and spawned 8 wasm workers (and
      // their grammar heaps) inside a 2-CPU container for zero extra
      // throughput (§7a.1). Floored so a 2-core box still gets 2 workers:
      // parse is worker-side CPU, and 1 worker measured 34% slower than the
      // old oversubscribed pool on the kernel-scale 2-cpuset envelope
      // (493s vs 369s) — main + store-worker don't fill the second core.
      const poolSize = resolveParsePoolSize(process.env.CODEGRAPH_PARSE_WORKERS, Math.max(3, os.availableParallelism()));
      // Read each needed grammar's WASM ONCE here and hand the bytes to every
      // worker, so spawns/respawns load grammars from memory instead of
      // re-reading them from disk (#1231: on an HDD, respawn re-reads amplify
      // the very I/O contention that caused the respawn).
      const grammarBuffers = await readGrammarWasmBytes(neededLanguages);
      pool = new ParseWorkerPool({
        languages: neededLanguages,
        size: poolSize,
        // CODEGRAPH_PARSE_WORKERS names the pool outright; otherwise it starts at
        // what this many files are worth.
        expectedParses: process.env.CODEGRAPH_PARSE_WORKERS ? undefined : files.length,
        workerScriptPath: parseWorkerPath,
        recycleInterval: WORKER_RECYCLE_INTERVAL,
        parseTimeoutMs: PARSE_TIMEOUT_MS,
        log,
        grammarBuffers,
      });
      log(`Parse worker pool: up to ${poolSize} worker(s)`);
      // Bulk index: spawn the workers this many files need now, so worker boot
      // overlaps the first read batches instead of trickling in behind
      // queue-pressure growth.
      pool.prewarm();
    } else {
      // In-process fallback: load grammars locally and parse on the main thread.
      await loadGrammarsForLanguages(neededLanguages);
    }

    // Dedicated store writer thread (fresh DB only — see the parameter doc).
    // Same availability rule as the parse pool: needs the compiled worker
    // (absent when running from source in tests → main-thread fallback).
    const storeWorkerPath = path.join(__dirname, 'store-worker.js');
    let storeWriter: StoreWriter | null = null;
    if (
      storeWriterOpts &&
      process.env.CODEGRAPH_NO_STORE_WORKER !== '1' &&
      fs.existsSync(storeWorkerPath)
    ) {
      // Deliberately NOT awaiting ready(): worker_threads delivers messages in
      // order, so bundles posted while the worker is still booting queue
      // behind 'open'. A boot failure surfaces at the first drain() — same
      // propagation point as a store error.
      storeWriter = new StoreWriter(storeWorkerPath, storeWriterOpts.dbPath, storeWriterOpts.fastInit);
      log('Store writer thread active');
    }
    /** Queue-depth bound for un-acked bundles (bundles hold whole node/edge arrays). */
    const STORE_WRITER_WINDOW = 64;

    /**
     * Parse one file: on the pool when available (the promise REJECTS on a worker
     * crash/timeout — the caller records it and the retry pass re-attempts), or
     * in-process synchronously as the no-worker fallback. The language is resolved
     * here on the main thread, where the codegraph.json overrides are loaded.
     */
    const parseFile = (filePath: string, content: string): Promise<ExtractionResult> => {
      const language = detectLanguage(filePath, content, overrides, this.rootDir);
      const names = this.frameworksForFile(filePath, frameworkNames);
      if (!pool) return Promise.resolve(extractFromSource(filePath, content, language, names));
      return pool.requestParse({ filePath, content, language, frameworkNames: names });
    };

    // --- Bounded rolling-window dispatch, ordered commit ---
    // Reads stay batched/parallel; parses run concurrently across the pool; the
    // SQLite store stays on the main thread (it isn't thread-safe). Crucially we
    // COMMIT results in original file order, not parse-completion order: the
    // resolution phase (run after indexing) resolves an ambiguous reference to one
    // of several same-named candidates by the nodes' DB insertion order, so a
    // stable commit order keeps the resulting graph deterministic — byte-identical
    // to the single-worker path — instead of drifting with parse timing. The
    // `completed` buffer holds at most ~windowSize out-of-order results, so memory
    // stays bounded.
    const windowSize = pool ? parseWindowSize(pool.size) : 1;
    const inFlight = new Set<Promise<void>>();
    const completed = new Map<number,
      | { ok: true; filePath: string; content: string; stats: fs.Stats; result: ExtractionResult }
      | { ok: false; filePath: string; content: string; stats: fs.Stats; err: unknown }>();
    let nextSeq = 0;       // file-order sequence assigned at dispatch
    let nextToStore = 0;   // cursor: next sequence to commit
    let aborted = false;

    // Yielder for the in-order commit path: a single giant generated file's
    // store is otherwise one unyielding multi-second transaction span on the
    // main thread (5–14s single stalls measured on llvm-project), starving
    // the #850 watchdog heartbeat on slow hardware.
    const commitYield = createYielder();

    const storeResult = async (filePath: string, content: string, stats: fs.Stats, result: ExtractionResult): Promise<void> => {
      processed++;

      // WAL hard-cap backstop: between files (never mid-transaction), pause
      // the store until the off-thread checkpoint catches up. Resolves to
      // null in the normal case — a single size check, no cost.
      const bp = walBackpressure?.();
      if (bp) await bp;

      // Kernel deferred-decode results carry table sizes in kernelCounts
      // (their object arrays are empty — decode happens at the store).
      const nodeCount = result.kernelCounts?.nodes ?? result.nodes.length;
      const edgeCount = result.kernelCounts?.edges ?? result.edges.length;

      // A file whose grammar failed to load was never parsed (#2335).
      const grammarUnavailable = hasGrammarLoadFailure(result.errors);

      // Store: on the writer thread when active (fresh DB — bundles applied
      // in the same file order this chain dispatches them), else on the main
      // thread (SQLite connections are per-thread).
      const language = detectLanguage(filePath, content, overrides, this.rootDir);
      if (grammarUnavailable) {
        // Store nothing: a row from an earlier run keeps its data, and with no
        // row (or an older hash) the next sync or index retries the file.
      } else if (storeWriter) {
        if (result.kernelBuffers) {
          // Buffers go to the writer as-is; the worker decodes + finalizes.
          // The main thread's only per-file work stays O(1) + the content hash.
          storeWriter.send({
            kernel: true,
            filePath,
            language,
            buffers: result.kernelBuffers,
            content,
            file: this.buildFileRecord(filePath, content, language, stats, nodeCount, result.errors),
            ...(result.unresolvedReferences.length > 0 ? { extraRefs: result.unresolvedReferences } : {}),
          });
        } else {
          storeWriter.send(this.buildFreshStoreBundle(filePath, content, language, stats, result));
        }
        await storeWriter.waitBelow(STORE_WRITER_WINDOW);
      } else {
        const materialized = materializeKernelResult(result, filePath, language);
        await this.storeExtractionResult(filePath, content, language, stats, materialized, commitYield);
      }

      if (result.errors.length > 0) {
        for (const err of result.errors) {
          if (!err.filePath) err.filePath = filePath;
        }
        errors.push(...result.errors);
      }

      if (grammarUnavailable) {
        filesErrored++;
      } else if (nodeCount > 0) {
        filesIndexed++;
        totalNodes += nodeCount;
        totalEdges += edgeCount;
      } else if (result.errors.some((e) => e.severity === 'error')) {
        filesErrored++;
      } else {
        // Files with no symbols but no errors (yaml, twig, properties) are
        // tracked at the file level — count them as indexed so the CLI doesn't
        // misleadingly report "No files found to index".
        const lang = detectLanguage(filePath, content, overrides, this.rootDir);
        if (isFileLevelOnlyLanguage(lang)) {
          filesIndexed++;
        } else {
          filesSkipped++;
        }
      }

      onProgress?.({ phase: 'parsing', current: processed, total, currentFile: filePath });
    };

    const recordParseFailure = async (filePath: string, content: string, stats: fs.Stats, err: unknown): Promise<void> => {
      await storeResult(filePath, content, stats, {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{
          message: err instanceof Error ? err.message : String(err),
          filePath,
          severity: 'error',
          code: 'parse_error',
        }],
        durationMs: 0,
      });
    };

    // Commit buffered parses to the DB in file order, advancing the cursor over
    // contiguous completed results. Runs after each parse settles (and once more
    // after the drain). storeResult is now async (it yields between chunked
    // inserts), so commits are SERIALIZED on a promise chain — concurrent parse
    // completions append to the chain instead of interleaving mid-store, which
    // preserves both the file-order commit invariant (#1015: resolution
    // disambiguates same-named candidates by insertion order) and the
    // single-writer discipline for SQLite. Errors are recorded and re-thrown
    // at the drain, matching the old synchronous propagation.
    let flushChain: Promise<void> = Promise.resolve();
    let flushError: unknown = null;
    const flushOrdered = (): Promise<void> => {
      flushChain = flushChain.then(async () => {
        if (aborted || flushError) return;
        try {
          while (completed.has(nextToStore)) {
            const item = completed.get(nextToStore)!;
            completed.delete(nextToStore);
            nextToStore++;
            if (item.ok) await storeResult(item.filePath, item.content, item.stats, item.result);
            else await recordParseFailure(item.filePath, item.content, item.stats, item.err);
          }
        } catch (err) {
          flushError = err;
        }
      });
      return flushChain;
    };

    // Dispatch one file's parse (parses run concurrently across the pool), tagged
    // with its file-order sequence so flushOrdered commits results in order. The
    // backpressure below bounds how far parsing runs ahead of the in-order commit.
    const feed = async (filePath: string, content: string, stats: fs.Stats): Promise<void> => {
      const seq = nextSeq++;
      const p = (async () => {
        try {
          const result = await parseFile(filePath, content);
          completed.set(seq, { ok: true, filePath, content, stats, result });
        } catch (parseErr) {
          completed.set(seq, { ok: false, filePath, content, stats, err: parseErr });
        }
        flushOrdered();
      })();
      const tracked = p.finally(() => { inFlight.delete(tracked); });
      inFlight.add(tracked);
      // Backpressure on the dispatched-but-not-yet-committed count (in-flight +
      // buffered), not just in-flight: a slow file sitting at the commit cursor
      // lets later parses finish and buffer, which would otherwise grow without
      // bound. Wait for parses to settle (each may advance the cursor) until the
      // window has room. When nothing is in flight but the window is still full,
      // the async commit chain is what's behind — await it so the cursor
      // advances (buffered items hold whole file contents, so this bound is
      // load-bearing for memory). Once a store has failed the cursor never
      // moves again — flushOrdered returns at once — so stop waiting and let
      // the drain below rethrow; waiting would spin on microtasks forever,
      // pinning a core and starving every timer in the process.
      while (nextSeq - nextToStore >= windowSize && !flushError && !aborted) {
        if (inFlight.size > 0) await Promise.race(inFlight);
        else await flushOrdered();
      }
    };

    const tParseLoop = Date.now();
    for (let i = 0; i < files.length; i += FILE_IO_BATCH_SIZE) {
      if (signal?.aborted) { aborted = true; break; }

      const batch = files.slice(i, i + FILE_IO_BATCH_SIZE);

      // Read files in parallel (with path validation before any I/O)
      const fileContents = await Promise.all(
        batch.map(async (fp) => {
          try {
            // Indexing read: follow in-root symlinks the directory walk already
            // descended into (the `../` guard still applies) so files reached
            // via an in-root symlink-to-outside still index (#935).
            const fullPath = validatePathWithinRoot(this.rootDir, fp, { allowSymlinkEscape: true });
            if (!fullPath) {
              logWarn('Path traversal blocked in batch reader', { filePath: fp });
              return { filePath: fp, content: null as string | null, stats: null as fs.Stats | null, error: new Error('Path traversal blocked') };
            }
            // Stat first: a file over the size limit is stored as skipped
            // without ever being read or decoded (#1910), so ten oversize
            // fixtures in one I/O batch no longer cost their size in RSS.
            const { stats, bytes } = await readBoundedSource(fullPath);
            if (bytes === null) {
              return { filePath: fp, content: oversizeStamp(stats.size), stats, error: null as Error | null };
            }
            // Read bytes, not text: a `.ts` that is really an MPEG transport
            // stream (#1910) is recognised from its head here, at no extra I/O,
            // and never decoded or parsed.
            if (isMpegTsBytes(fp, bytes)) {
              return { filePath: fp, content: null as string | null, stats: null as fs.Stats | null, error: null as Error | null, skipped: true };
            }
            const content = bytes.toString('utf-8');
            return { filePath: fp, content, stats, error: null as Error | null };
          } catch (err) {
            // Nothing at the path is not a file that could not be read (#2904):
            // git keeps listing a tracked file deleted from the working tree
            // until the deletion is staged, a symlink can point at nothing (the
            // directory walk skips one quietly), and a file can go between the
            // scan and this read. Skip it. EACCES, EIO and the like still report.
            if (isMissingPathError(err)) {
              return { filePath: fp, content: null as string | null, stats: null as fs.Stats | null, error: null as Error | null, gone: true };
            }
            return { filePath: fp, content: null as string | null, stats: null as fs.Stats | null, error: err as Error };
          }
        })
      );

      // Dispatch each readable file into the bounded parse window; the window
      // stores results on the main thread as they arrive.
      for (const { filePath, content, stats, error, skipped, gone } of fileContents) {
        if (signal?.aborted) { aborted = true; break; }

        if (skipped) {
          // Not a source file after all — counted as done, stored as nothing.
          // Counted as skipped too: the scan found it, and a file no tally
          // holds reads as one the run lost, so the index was called PARTIAL.
          processed++;
          filesSkipped++;
          onProgress?.({ phase: 'parsing', current: processed, total });
          continue;
        }

        if (gone) {
          // Listed by the scan but not on disk: skipped, stored as nothing. It
          // still counts toward the tallies, or the run would read as PARTIAL.
          processed++;
          filesSkipped++;
          onProgress?.({ phase: 'parsing', current: processed, total });
          continue;
        }

        if (error || content === null || stats === null) {
          processed++;
          filesErrored++;
          errors.push({
            message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
            filePath,
            severity: 'error',
            code: 'read_error',
          });
          onProgress?.({ phase: 'parsing', current: processed, total });
          continue;
        }

        // Honour MAX_SOURCE_FILE_SIZE_BYTES. Without this check, vendored generated
        // headers, minified bundles, and other multi-MB files get indexed,
        // wasting WASM heap and the worker recycle budget on inputs with no
        // useful symbols. The single-file extractFile path already enforces
        // this; the bulk path used to silently skip the check.
        if (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
          await storeResult(filePath, content, stats, {
            nodes: [],
            edges: [],
            unresolvedReferences: [],
            errors: [{
              message: `File exceeds max size (${stats.size} > ${MAX_SOURCE_FILE_SIZE_BYTES})`,
              filePath,
              severity: 'warning',
              code: 'size_exceeded',
            }],
            durationMs: 0,
          });
          continue;
        }

        // Parse on the pool (main thread stays unblocked). Errors/timeouts are
        // handled inside feed() → recordParseFailure, feeding the retry pass.
        await feed(filePath, content, stats);
      }

      if (aborted) break;
    }

    // Drain parses still in flight (skip on abort — we tear down below instead),
    // then commit any results the cursor hasn't reached yet.
    if (!aborted) {
      await Promise.all(inFlight);
      await flushOrdered();
      if (flushError) {
        if (storeWriter) await storeWriter.close();
        // Its worker threads would otherwise outlive the failed index.
        if (pool) await pool.destroy();
        throw flushError;
      }
      // All bundles are posted; wait for the writer to apply them, then close
      // its connection BEFORE any main-thread DB work below (retry pass,
      // resolution) so exactly one connection writes at a time.
      if (storeWriter) {
        try {
          await storeWriter.drain();
        } finally {
          await storeWriter.close();
          storeWriter = null;
        }
      }
    }
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] parse-loop: ${Date.now() - tParseLoop}ms`);

    if (signal?.aborted || aborted) {
      if (storeWriter) await storeWriter.close();
      if (pool) await pool.destroy();
      return {
        success: false,
        filesIndexed,
        filesSkipped,
        filesErrored,
        filesDiscovered: total,
        ...skipSummary(),
        nodesCreated: totalNodes,
        edgesCreated: totalEdges,
        errors: [{ message: 'Aborted', severity: 'error' }, ...errors],
        durationMs: Date.now() - startTime,
      };
    }

    // Report 100% so the progress bar doesn't hang at 99%
    onProgress?.({
      phase: 'parsing',
      current: total,
      total,
    });

    // Yield so the shimmer worker's buffered stdout writes can flush.
    // Worker thread stdout is proxied through the main thread's event loop,
    // so synchronous work here blocks the animation from rendering.
    await new Promise(resolve => setImmediate(resolve));

    // Retry pass: files that failed due to WASM memory corruption may succeed
    // on a fresh worker with a clean heap. Recycle before each attempt so
    // every file gets the absolute cleanest WASM state possible. Timeouts are
    // retried too (#1231): most are main-thread-stall artifacts, not slow
    // parses, and this pass parses one file at a time with the store strictly
    // after each parse resolves, so the stall window can't recur here.
    const retryableErrors = errors.filter(
      (e) => e.code === 'parse_error' && e.filePath &&
        (e.message.includes('Worker exited') ||
         e.message.includes('memory access out of bounds') ||
         e.message.includes('timed out'))
    );

    if (retryableErrors.length > 0 && pool) {
      log(`Retrying ${retryableErrors.length} files that failed due to WASM memory errors or timeouts...`);

      // Fresh WASM heaps for the retry phase. A retry that still crashes its
      // worker makes the pool respawn it, so later retries keep landing on clean
      // workers too.
      pool.recycleAll();

      const stillFailing: typeof retryableErrors = [];

      for (const errEntry of retryableErrors) {
        const filePath = errEntry.filePath!;
        if (signal?.aborted) break;

        let content: string;
        try {
          const fullPath = validatePathWithinRoot(this.rootDir, filePath);
          if (!fullPath) continue;
          // Bounded like the first read: the file may have grown since (#1910).
          const bytes = (await readBoundedSource(fullPath)).bytes;
          if (bytes === null) continue;
          content = bytes.toString('utf8');
        } catch {
          continue;
        }

        let result: ExtractionResult;
        try {
          result = await parseFile(filePath, content);
        } catch {
          stillFailing.push(errEntry);
          continue;
        }

        // The pool hands kernel results back as an undecoded buffer transport
        // (`nodes`/`edges` EMPTY, tables in kernelBuffers). The main loop
        // decodes or forwards to the store worker; this path stores directly,
        // so decode here — otherwise a kernel-language retry passes the gate
        // below via `errors.length === 0`, stores nothing, and the file is
        // permanently recorded as "(0 symbols)" with the error erased (#1541).
        const language = detectLanguage(filePath, content, overrides, this.rootDir);
        result = materializeKernelResult(result, filePath, language);

        if (result.nodes.length > 0 || result.errors.length === 0) {
          const stats = await fsp.stat(path.join(this.rootDir, filePath));
          await this.storeExtractionResult(filePath, content, language, stats, result, commitYield);

          const idx = errors.indexOf(errEntry);
          if (idx >= 0) errors.splice(idx, 1);
          filesErrored--;
          filesIndexed++;
          totalNodes += result.nodes.length;
          totalEdges += result.edges.length;
          log(`Retry OK: ${filePath} (${result.nodes.length} nodes)`);
        }
      }

      // Last resort: for files that still crash on a clean worker, strip
      // comment-only lines to reduce WASM memory pressure. Many compiler
      // test files are 90%+ comments (CHECK directives) that don't contribute
      // code nodes but consume parser memory.
      if (stillFailing.length > 0) {
        log(`${stillFailing.length} files still failing — retrying with comments stripped...`);
        pool.recycleAll();

        for (const errEntry of stillFailing) {
          const filePath = errEntry.filePath!;
          if (signal?.aborted) break;

          let fullContent: string;
          try {
            const fullPath = validatePathWithinRoot(this.rootDir, filePath);
            if (!fullPath) continue;
            const bytes = (await readBoundedSource(fullPath)).bytes;
            if (bytes === null) continue;
            fullContent = bytes.toString('utf8');
          } catch {
            continue;
          }

          // Strip lines that are entirely comments (preserving line numbers
          // by replacing with empty lines so node positions stay correct)
          const stripped = fullContent
            .split('\n')
            .map(line => /^\s*\/\//.test(line) ? '' : line)
            .join('\n');

          let result: ExtractionResult;
          try {
            result = await parseFile(filePath, stripped);
          } catch {
            continue;
          }

          // Same undecoded-transport hazard as the first retry pass (#1541).
          const language = detectLanguage(filePath, fullContent, overrides, this.rootDir);
          result = materializeKernelResult(result, filePath, language);

          if (result.nodes.length > 0 || result.errors.length === 0) {
            const stats = await fsp.stat(path.join(this.rootDir, filePath));
            await this.storeExtractionResult(filePath, fullContent, language, stats, result, commitYield);

            // Salvaged from comment-stripped source: keep a visible trace in
            // the summary instead of erasing the failure outright — the
            // stored result may be missing whatever the failing parse choked
            // on, and a silently "clean" file here is how an index quietly
            // disagrees with a later per-file sync of the same bytes (#1565).
            errEntry.severity = 'warning';
            errEntry.code = 'salvaged_stripped';
            errEntry.message = `Indexed from comment-stripped source after repeated parse failures (symbols may be incomplete until the file is re-indexed): ${errEntry.message}`;
            filesErrored--;
            filesIndexed++;
            totalNodes += result.nodes.length;
            totalEdges += result.edges.length;
            log(`Retry (stripped) OK: ${filePath} (${result.nodes.length} nodes)`);
          }
        }
      }
    }

    // Shut down the parse worker pool.
    if (pool) await pool.destroy();

    return {
      success: filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0,
      filesIndexed,
      filesSkipped,
      filesErrored,
      filesDiscovered: total,
      ...skipSummary(),
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Index specific files
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;

    for (const filePath of filePaths) {
      const result = await this.indexFile(filePath);

      if (result.errors.length > 0) {
        errors.push(...result.errors);
      }

      if (hasGrammarLoadFailure(result.errors)) {
        filesErrored++; // nothing was stored (#2335)
      } else if (result.nodes.length > 0) {
        filesIndexed++;
        totalNodes += result.nodes.length;
        totalEdges += result.edges.length;
      } else if (result.errors.some((e) => e.severity === 'error')) {
        filesErrored++;
      } else {
        const tracked = this.queries.getFileByPath(filePath);
        if (tracked && isFileLevelOnlyLanguage(tracked.language)) {
          filesIndexed++;
        } else {
          filesSkipped++;
        }
      }
    }

    return {
      success: filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0,
      filesIndexed,
      filesSkipped,
      filesErrored,
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Index a single file
   */
  async indexFile(
    relativePath: string, shopifyLiquidJson?: boolean, forceStore = false
  ): Promise<ExtractionResult> {
    // Indexing read: follow in-root symlinks (the `../` guard still applies), #935.
    const fullPath = validatePathWithinRoot(this.rootDir, relativePath, { allowSymlinkEscape: true });

    if (!fullPath) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: `Path traversal blocked: ${relativePath}`, filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
      };
    }

    // Read file content and stats
    let content: string;
    let stats: fs.Stats;
    try {
      // An oversize file is stored as skipped; its bytes are never needed (#1910).
      const read = await readBoundedSource(fullPath);
      stats = read.stats;
      // An oversized file usually needs only a stat. Before clearing a
      // deferred caller, also confirm the file can be opened.
      if (forceStore && read.bytes === null) {
        fs.closeSync(fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)));
      }
      // An MPEG transport stream named `.ts` is not TypeScript (#1910).
      if (read.bytes !== null && isMpegTsBytes(relativePath, read.bytes)) {
        return { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
      }
      content = read.bytes === null ? oversizeStamp(stats.size) : read.bytes.toString('utf8');
    } catch (error) {
      // Nothing at the path: nothing to index, and not a read failure (#2904).
      if (isMissingPathError(error)) {
        return { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
      }
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
            filePath: relativePath,
            severity: 'error',
            code: 'read_error',
          },
        ],
        durationMs: 0,
      };
    }

    return this.indexFileWithContent(relativePath, content, stats, shopifyLiquidJson, forceStore);
  }

  /**
   * Index a single file with pre-read content and stats.
   * Used by the parallel batch reader to avoid redundant file I/O.
   */
  async indexFileWithContent(
    relativePath: string,
    content: string,
    stats: fs.Stats,
    shopifyLiquidJson?: boolean,
    forceStore = false,
  ): Promise<ExtractionResult> {
    // Prevent `../` traversal; follow in-root symlinks like the directory walk (#935).
    const fullPath = validatePathWithinRoot(this.rootDir, relativePath, { allowSymlinkEscape: true });
    if (!fullPath) {
      logWarn('Path traversal blocked in indexFileWithContent', { relativePath });
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: 'Path traversal blocked', filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
      };
    }

    const language = detectLanguage(relativePath, content, loadExtensionOverrides(this.rootDir), this.rootDir, shopifyLiquidJson);

    // Check file size
    if (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
      const result: ExtractionResult = {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `File exceeds max size (${stats.size} > ${MAX_SOURCE_FILE_SIZE_BYTES})`,
            filePath: relativePath,
            severity: 'warning',
            code: 'size_exceeded',
          },
        ],
        durationMs: 0,
      };
      await this.storeExtractionResult(relativePath, content, language, stats, result, createYielder(), shopifyLiquidJson !== undefined, forceStore);
      return result;
    }

    // Detect language (honoring the project's codegraph.json extension overrides)
    if (!isLanguageSupported(language)) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [],
        durationMs: 0,
      };
    }

    // Extract from source. Use cached framework names if indexAll has run,
    // otherwise detect on the spot so single-file re-index paths still emit
    // route nodes / middleware / etc.
    const frameworkNames = this.frameworksForFile(relativePath, this.ensureDetectedFrameworks());
    const result = extractFromSource(relativePath, content, language, frameworkNames);

    // Store in database
    await this.storeExtractionResult(relativePath, content, language, stats, result, createYielder(), shopifyLiquidJson !== undefined, forceStore);

    return result;
  }

  /**
   * Store extraction result in database
   */
  /**
   * Delete file rows recorded with ZERO nodes so their files re-index.
   *
   * No extraction path stores an empty, error-free result for a
   * symbol-bearing language — even an empty file keeps its file node — so a
   * zero-node row is a wiped one (#1541: an interrupted parse's retry stored
   * an undecoded kernel transport). The wiped row's content hash matches the
   * on-disk bytes, so every hash-based reconcile skips the file forever;
   * deleting the row lets the normal add path repair it. File-level-only
   * languages (yaml, twig, properties) are left alone. Deleting a zero-node
   * row cascades nothing: it has no nodes, so no edges or refs either.
   */
  private healZeroNodeRows(): void {
    for (const f of this.queries.getAllFiles()) {
      // A zero-node row WITH recorded errors is a deliberate skip marker
      // (#1557: oversized / repeatedly-unparseable files are persisted with
      // their reason so syncs stop retrying them) — leave those alone. The
      // #1541 wipe rows are the error-FREE zero-node rows.
      if (
        f.nodeCount === 0 &&
        !isFileLevelOnlyLanguage(f.language) &&
        (f.errors === undefined || f.errors.length === 0)
      ) {
        this.queries.deleteFile(f.path);
      }
    }
  }

  /**
   * Give the symbols of an index built before stable keys existed theirs: the
   * migration asks for it (`symbol_keys_pending`), since a key is worked out of
   * the file's text. No file is parsed, and one whose text is no longer what
   * was indexed is left to the sync that re-indexes it. A run that is cut short
   * is taken up by the next.
   */
  async backfillSymbolKeys(): Promise<void> {
    if (this.queries.getMetadata('symbol_keys_pending') !== '1') return;
    const maybeYield = createYielder();
    const PAGE = 500;
    for (let after = ''; ;) {
      const files = this.queries.getFilesWithoutSymbolKeys(after, PAGE);
      for (const file of files) {
        try {
          const fullPath = validatePathWithinRoot(this.rootDir, file.path, { allowSymlinkEscape: true });
          const content = fullPath ? readSourceOrStamp(fullPath) : null;
          if (content !== null && hashContent(content) === file.contentHash) this.queries.rekeyFile(file.path, content);
        } catch (err) {
          logDebug('No stable keys for a file that cannot be read', { filePath: file.path, error: String(err) });
        }
        await maybeYield();
      }
      if (files.length < PAGE) break;
      after = files[files.length - 1]!.path;
    }
    this.queries.setMetadata('symbol_keys_pending', '0');
  }

  private async storeExtractionResult(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    result: ExtractionResult,
    onYield?: MaybeYield,
    allowLanguageChange = false,
    forceStore = false,
  ): Promise<void> {
    // The file was never parsed: its grammar failed to load (#2335). Storing
    // this would replace the file's symbols with an empty row under the new
    // content hash, which no hash-based sync revisits. Keep whatever the index
    // has; the stale (or missing) row makes the next sync retry the file.
    if (hasGrammarLoadFailure(result.errors)) return;

    // A kernel result can arrive as an undecoded buffer transport (empty
    // node/edge arrays, tables riding in kernelBuffers). Decode it before
    // storing — persisting the transport as-is records the file as having no
    // symbols at all (#1541). No-op for already-decoded results.
    result = materializeKernelResult(result, filePath, language);

    // Bulk inserts run in bounded sub-transactions with a yield between, so a
    // giant generated file (tens of thousands of symbols) can't block the
    // event loop — and the #850 watchdog heartbeat — for the whole store.
    // That chunked path is not one atomic transaction (each insert call has
    // its own), and the files-table record still lands last, so a
    // partially-stored file has no record and re-indexes.
    const STORE_CHUNK = 2000;
    const contentHash = hashContent(content);

    // A Shopify template can need a different parser after a theme marker
    // changes, even at the same hash. A skip/failure MARKER row (zero nodes +
    // recorded errors, #1557) never blocks a store carrying
    // real content: markers are written BEFORE the retry pass under the same
    // content hash, so treating them as "no changes" would silently discard a
    // successful retry's symbols — a permanent empty file presented as
    // recovered (the #1541 wipe, reintroduced through the marker path).
    const existingFile = this.queries.getFileByPath(filePath);
    if (!forceStore && existingFile && existingFile.contentHash === contentHash && (!allowLanguageChange || existingFile.language === language)) {
      const existingIsMarker =
        existingFile.nodeCount === 0 && (existingFile.errors?.length ?? 0) > 0;
      const incomingHasContent = result.nodes.length > 0;
      // A row an older engine stored while the grammar could not load
      // (#2335) records no parse at all: any real result replaces it.
      const existingNeverParsed = hasGrammarLoadFailure(existingFile.errors);
      if (!existingNeverParsed && (!existingIsMarker || !incomingHasContent)) {
        return; // No changes
      }
    }

    // Re-decided on every re-index of a changed file, so a banner added (or
    // removed) by an edit is reflected on the next sync (#1500). Computed after
    // the unchanged-file early return so untouched files pay nothing.
    const generated = detectGeneratedFile(filePath, content);

    // Snapshot incoming cross-file edges BEFORE deleting this file's nodes.
    // `deleteFile` cascades to delete every edge whose source OR target is a
    // node in this file (edges.FK ... ON DELETE CASCADE). Edges whose SOURCE is
    // in this file are re-emitted by the extractor below, but edges whose SOURCE
    // is in a *different* (unchanged) file are not — they would be silently
    // dropped, which is issue #899: re-indexing a callee file severs `calls`/
    // `references` edges from callers that import it via module-attribute
    // access (`pkg.mod.fn(...)`).
    //
    // We snapshot the edges plus the identity of every node the file had, so
    // each edge can follow its old target to the re-indexed node that replaces
    // it. Node ids are `sha256(filePath:kind:name:line)`, so any line shift in
    // the callee file (e.g. a docstring-only edit above the symbol) changes
    // every target id and a naive re-insert by old id would silently drop
    // every edge. Pairing by (kind, name) — then qualified name, signature and
    // position when the file defines a name more than once (#2276) — is stable
    // across line shifts; if the symbol was renamed/removed, no pair is found
    // and the edge is re-resolved from its original reference (see below).
    const crossFileIncomingEdges = existingFile
      ? this.queries.getCrossFileIncomingEdgesWithTarget(filePath)
      : [];
    const priorNodes = crossFileIncomingEdges.length > 0
      ? this.queries.getNodeIdentitiesByFile(filePath)
      : [];

    // Filter out nodes with missing required fields before insertion.
    // This prevents FK violations when edges reference nodes that would
    // be silently skipped by insertNode() (see issue #42).
    const validNodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
    const keys = symbolKeyRows(validNodes, content);
    const insertedIds = new Set(validNodes.map((n) => n.id));
    const validEdges = result.edges.filter(
      (e) => insertedIds.has(e.source) && insertedIds.has(e.target)
    );
    const validRefs = result.unresolvedReferences
      .filter((ref) => insertedIds.has(ref.fromNodeId))
      .map((ref) => ({
        ...ref,
        filePath: ref.filePath ?? filePath,
        language: ref.language ?? language,
      }));

    // Fast path for the common case (everything fits one chunk): the whole
    // re-store — deleting the old rows, the new nodes, edges, refs and file
    // record, and the re-attached incoming edges — lands in ONE transaction
    // with no event-loop yields in between. Committed separately, a crash
    // after the delete left the file looking new (no snapshot next time) and
    // a crash before the re-attach left it looking current: either way other
    // files' edges into it were lost for good. Giant generated files keep the
    // chunked + yielding path below so the #850 watchdog heartbeat stays
    // serviced.
    const fitsOneChunk =
      validNodes.length <= STORE_CHUNK &&
      validEdges.length <= STORE_CHUNK &&
      validRefs.length <= STORE_CHUNK;
    if (fitsOneChunk) {
      this.queries.runInTransaction(() => {
        if (existingFile) {
          this.queries.deleteFile(filePath);
        }
        this.queries.storeFileBundle({
          nodes: validNodes,
          keys,
          edges: validEdges,
          refs: validRefs,
          file: {
            path: filePath,
            contentHash,
            language,
            size: stats.size,
            modifiedAt: stats.mtimeMs,
            indexedAt: Date.now(),
            nodeCount: result.nodes.length,
            errors: result.errors.length > 0 ? result.errors : undefined,
            generated,
          },
        });
        // On a fresh bulk index crossFileIncomingEdges is [].
        if (crossFileIncomingEdges.length > 0) {
          this.reattachCrossFileEdges(crossFileIncomingEdges, priorNodes, validNodes);
        }
      });
      if (language === 'liquid') this.reindexedTemplates?.add(filePath);
      return;
    }

    // Delete existing data for this file
    if (existingFile) {
      this.queries.deleteFile(filePath);
    }

    // Insert nodes (chunked — see STORE_CHUNK above)
    for (let i = 0; i < validNodes.length; i += STORE_CHUNK) {
      this.queries.insertNodes(validNodes.slice(i, i + STORE_CHUNK), keys);
      await onYield?.();
    }

    // Filter edges to only reference nodes that were actually inserted
    if (validEdges.length > 0) {
      for (let i = 0; i < validEdges.length; i += STORE_CHUNK) {
        this.queries.insertEdges(validEdges.slice(i, i + STORE_CHUNK));
        await onYield?.();
      }
    }

    // Re-insert cross-file incoming edges snapshotted before the delete,
    // moving each edge's target to the re-indexed node that replaces it (see
    // pairReindexedNodes). Node ids include the source line, so any line
    // shift in the callee file (e.g. a docstring-only edit above the symbol)
    // changes every target id and a naive re-insert by old id would drop them
    // all. `insertEdges` still filters to endpoints that exist. This closes
    // the #899 edge-drop on `sync`.
    //
    // Edges whose callee (target) was renamed/removed during the re-index, or
    // can't be told apart from a same-named sibling (#2276), are not silently
    // dropped or guessed at: each is resurrected as its ORIGINAL unresolved
    // ref (stamped on the edge as metadata.refName/refKind at creation) so
    // the same sync's resolution sweep can rebind it to the right definition
    // here or an alternative one elsewhere, or park it as status='failed' to
    // be retried when the symbol reappears — the removal-side counterpart of
    // #1240. Edges without refName (built before the stamp existed, or
    // synthesized) still drop silently: reconstructing a ref from the
    // target's plain name would strip receiver/qualifier context and risk a
    // rebind a full re-index would never make.
    if (crossFileIncomingEdges.length > 0) {
      this.reattachCrossFileEdges(crossFileIncomingEdges, priorNodes, validNodes);
    }

    // Insert unresolved references in batch with denormalized filePath/language
    for (let i = 0; i < validRefs.length; i += STORE_CHUNK) {
      this.queries.insertUnresolvedRefsBatch(validRefs.slice(i, i + STORE_CHUNK));
      await onYield?.();
    }

    // Insert file record
    const fileRecord: FileRecord = {
      path: filePath,
      contentHash,
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount: result.nodes.length,
      errors: result.errors.length > 0 ? result.errors : undefined,
      generated,
    };
    this.queries.upsertFile(fileRecord);
    if (language === 'liquid') this.reindexedTemplates?.add(filePath);
  }

  /**
   * Build one file's store bundle for the FRESH-DB path: no existing-file
   * check, no cross-file edge snapshot (both are re-index concerns — a fresh
   * database has neither). Filters mirror storeExtractionResult exactly.
   */
  /** The FileRecord for a fresh-index store (nodeCount is the PRE-filter count). */
  private buildFileRecord(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    nodeCount: number,
    resultErrors: ExtractionResult['errors']
  ): FileRecord {
    return {
      path: filePath,
      contentHash: hashContent(content),
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount,
      errors: resultErrors.length > 0 ? resultErrors : undefined,
      // Decided here, once, while the content is already in memory — never at
      // query time (#1500). The header scan short-circuits on a single
      // substring test for ~every hand-written file.
      generated: detectGeneratedFile(filePath, content),
    };
  }

  private buildFreshStoreBundle(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    result: ExtractionResult
  ): StoreBundle {
    return finalizeStoreBundle(
      result,
      filePath,
      language,
      this.buildFileRecord(filePath, content, language, stats, result.nodes.length, result.errors),
      content
    );
  }

  /**
   * Re-attach cross-file incoming edges snapshotted before a re-index delete
   * (#899): move each edge's target to the re-indexed node that replaces it
   * ({@link pairReindexedNodes}). Targets that vanished, or that can't be
   * told apart from a same-named sibling (#2276), are resurrected as their
   * original unresolved ref (#1240's removal-side counterpart) when the edge
   * carries its refName stamp, so resolution picks the target afresh.
   */
  private reattachCrossFileEdges(
    crossFileIncomingEdges: Array<Edge & { sourceFilePath: string; sourceLanguage: Language }>,
    priorNodes: readonly NodeIdentity[],
    validNodes: readonly NodeIdentity[]
  ): void {
    const replacementOf = pairReindexedNodes(priorNodes, validNodes);
    const reinserted: Edge[] = [];
    const resurrected: UnresolvedReference[] = [];
    for (const e of crossFileIncomingEdges) {
      const newTargetId = replacementOf.get(e.target);
      if (newTargetId) {
        reinserted.push({ source: e.source, target: newTargetId, kind: e.kind, metadata: e.metadata, line: e.line, column: e.column, provenance: e.provenance });
      } else {
        const ref = resurrectRefFromDroppedEdge(e);
        if (ref && this.canRebindCaller(e.sourceFilePath, e.sourceLanguage)) resurrected.push(ref);
      }
    }
    if (reinserted.length > 0) {
      this.queries.insertEdges(reinserted);
    }
    if (resurrected.length > 0) {
      this.queries.insertUnresolvedRefsBatch(resurrected);
    }
  }

  /**
   * A name-based rebind needs the caller's imports. Probe only indexed
   * candidates and remember the result for this sync. A deferred caller must
   * go through in-scope extraction before any of its old references retry.
   */
  canRebindCaller(
    filePath?: string,
    language?: Language,
    stageSource?: (filePath: string, fd: number, stats: fs.Stats) => void
  ): boolean {
    const recovery = this.callerRecovery;
    if (!recovery || !filePath || !language || !RE_EXPORTING_LANGUAGES.has(language)) return true;
    if (recovery.reconciled.has(filePath)) return true;
    if (recovery.deferred.has(filePath)) return false;
    if (recovery.readable.has(filePath)) return true;
    // Follow in-root links as indexing does, and reject paths outside the
    // project before opening anything.
    const fullPath = lexicalPathWithinRoot(this.rootDir, filePath);
    if (fullPath) {
      try {
        const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        try {
          const stats = fs.fstatSync(fd);
          if (stats.isFile()) {
            stageSource?.(filePath, fd, stats);
            recovery.readable.add(filePath);
            return true;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // A stat alone would accept a file whose contents we cannot open.
      }
    }
    this.deferCallerRebind(filePath);
    return false;
  }

  deferProbedCallerRebind(filePath: string): boolean {
    if (!this.callerRecovery?.readable.has(filePath)) return false;
    this.deferCallerRebind(filePath);
    return true;
  }

  deferCallerRebind(filePath: string): void {
    const recovery = this.callerRecovery;
    if (!recovery || recovery.deferred.has(filePath)) return;
    recovery.deferred.add(filePath);
    recovery.dirty = true;
  }

  persistCallerRecovery(deniedFiles?: ReadonlySet<string>): void {
    const recovery = this.callerRecovery;
    if (!recovery) return;
    if (deniedFiles) {
      for (const file of deniedFiles) {
        recovery.reconciled.delete(file);
        this.deferCallerRebind(file);
      }
    }
    if (!recovery.dirty) return;
    this.queries.setMetadata(DEFERRED_CALLER_REBINDS, JSON.stringify([...recovery.deferred]));
    recovery.dirty = false;
  }

  finishCallerRecovery(complete: boolean): void {
    const recovery = this.callerRecovery;
    if (!recovery) return;
    try {
      if (complete) {
        for (const file of recovery.reconciled) {
          if (recovery.deferred.delete(file)) recovery.dirty = true;
        }
      }
      this.persistCallerRecovery();
    } finally {
      this.callerRecovery = undefined;
    }
  }

  /**
   * Re-open, for re-resolution, every resolution edge whose answer this sync
   * may have changed — the fix for index drift (CG-33).
   *
   * Incremental sync re-resolves only the references IN the changed files, but
   * resolution's answer is a function of the WHOLE graph: a reference binds to
   * one of the same-named definitions project-wide, so adding or removing a
   * definition of `pct` can change which `pct` every other file's `pct(...)`
   * should bind to. Those other files are never revisited, and their references
   * resolved successfully once and were deleted from `unresolved_refs`, so
   * nothing existed to revisit them with — the index kept an answer that was
   * correct against an older graph. Measured on codegraph's own long-lived
   * index: 4.3% of distinct edges differed from a clean rebuild, in BOTH
   * directions, overwhelmingly `calls`. See docs/benchmarks/index-drift-cg33.md.
   *
   * This deletes each affected edge and re-inserts it as the reference that
   * created it (the refName/refKind stamp), status='pending', for the sync's
   * resolution sweep to bind against the post-sync graph — the same input a
   * full rebuild resolves from, which is what makes the two converge.
   *
   * Deliberately conservative in three ways, because a wrong deletion is a
   * permanent edge loss while a missed rebind is only residual drift:
   * - an edge with no refName stamp (synthesized, or built by an engine older
   *   than the stamp) is left ALONE rather than reconstructed from the target's
   *   plain name, same rule as `resurrectRefFromDroppedEdge`;
   * - edges whose source is in a file this sync already re-extracted are
   *   skipped — their references were re-resolved from scratch moments ago;
   * - very common names are skipped by the per-name ceiling in
   *   `getResolutionEdgesByTargetName`, counted over the edges up to
   *   `countedUpToEdgeId` when given (those before the sync's failed-ref retry).
   *
   * Returns the number of references resurrected.
   */
  resurrectStaleResolutionEdges(
    definitionDelta: string[],
    changedFilePaths: string[],
    countedUpToEdgeId: number | undefined,
    stageSource: (filePath: string, fd: number, stats: fs.Stats) => void,
    rememberEdge: (filePath: string, ref: UnresolvedReference, edge: Edge) => void
  ): number {
    if (definitionDelta.length === 0) return 0;
    const alreadyFresh = new Set(changedFilePaths);
    const candidates = this.queries.getResolutionEdgesByTargetName(definitionDelta, undefined, countedUpToEdgeId);

    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const e of candidates) {
      if (alreadyFresh.has(e.sourceFilePath)) continue;
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue;
      const mayReadSource = ref.referenceKind === 'calls' || ref.referenceKind === 'instantiates';
      if (!this.canRebindCaller(e.sourceFilePath, e.sourceLanguage, mayReadSource ? stageSource : undefined)) continue;
      if (RE_EXPORTING_LANGUAGES.has(e.sourceLanguage)) rememberEdge(e.sourceFilePath, ref, e);
      edgeIds.push(e.edgeId);
      refs.push(ref);
    }
    if (refs.length === 0) return 0;

    // Delete first. The sweep re-inserts whichever edge resolution now picks,
    // and `insertEdges` is INSERT OR IGNORE against idx_edges_identity — so a
    // rebind to the same target is a clean no-op, but leaving the old row in
    // place for a rebind ELSEWHERE would keep both, turning drift into
    // duplication.
    this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  /**
   * Re-open resolution edges whose answer was READ from a file this sync
   * touched, although neither end of the edge changed: a python attribute typed
   * through a factory or a base class in another file records those files as
   * `metadata.typeFrom`, as does a TS/JS receiver typed by the signature of a
   * function in another file (a callback's parameter). The definition delta
   * cannot see these — editing what a factory returns, what a base `__init__`
   * assigns or the type a callee gives its callback adds or removes no
   * definition — so without this a synced index keeps the old type forever.
   * The edges go back to pending refs; returns the files they come from, whose
   * pending rows the caller resolves.
   */
  resurrectTypeDependentEdges(
    touchedPaths: string[], changedFilePaths: string[], resolvePythonModule?: (source: string, importer: string) => string | null | undefined,
  ): string[] {
    const touched = new Set(touchedPaths.filter((p) => TYPE_FROM_FILE.test(p)));
    if (touched.size === 0) return [];
    const alreadyFresh = new Set(changedFilePaths);

    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    const files = new Set<string>();
    const changedModules = new Set<string>();
    if (resolvePythonModule) for (const file of touched) {
      const parts = file.split('/');
      const name = parts.pop();
      if (name === '__init__.py' || name === '__init__.pyi') changedModules.add(parts.pop() ?? '');
      else if (name && /\.pyi?$/.test(name)) changedModules.add(name.replace(/\.pyi?$/, ''));
    }
    const resolvedModules = new Map<string, boolean>();
    const classImportNowUsesTouchedFile = (source: unknown, importer: string): boolean => {
      if (!resolvePythonModule || typeof source !== 'string' || !changedModules.has(source.split('.').pop() ?? '')) return false;
      const key = `${importer}\0${source}`;
      let resolved = resolvedModules.get(key);
      if (resolved === undefined) {
        const target = resolvePythonModule(source, importer);
        resolved = !!target && touched.has(target);
        resolvedModules.set(key, resolved);
      }
      return resolved;
    };
    for (const e of this.queries.getEdgesWithTypeFrom()) {
      if (alreadyFresh.has(e.sourceFilePath)) continue;
      const from = e.metadata?.typeFrom;
      if ((!Array.isArray(from) || !from.some((f) => typeof f === 'string' && touched.has(f))) &&
        !classImportNowUsesTouchedFile(e.metadata?.missingClassImport, e.sourceFilePath)) continue;
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue;
      edgeIds.push(e.edgeId);
      refs.push(ref);
      files.add(e.sourceFilePath);
    }
    if (refs.length === 0) return [];
    this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return [...files];
  }

  /**
   * Re-open every resolution a language made, for the sync's sweep to redo
   * against the current graph — the answer when an input to that language's
   * resolution changed project-wide rather than per definition. Python
   * package roots are that kind of input: an added `__init__.py` or an edited
   * `pyproject.toml` moves where modules start for importers in files the
   * sync never touched, and CG-33's per-name rebind can't see it. Parked
   * failures are re-queued too, since some of them now resolve. Same
   * conservatism as {@link resurrectStaleResolutionEdges}: an edge without a
   * refName stamp is never deleted.
   */
  resurrectResolutionEdgesForLanguage(
    language: Language,
    rememberCallerEdge?: (filePath: string, ref: UnresolvedReference, edge: Edge) => void
  ): number {
    return (
      this.reopenEdges(
        this.queries.getResolutionEdgesBySourceLanguage(language),
        RE_EXPORTING_LANGUAGES.has(language) ? rememberCallerEdge : undefined
      ) + this.queries.requeueFailedReferencesByLanguage(language)
    );
  }

  /**
   * The narrow form, for modules or packages that appeared or vanished below
   * an unchanged set of roots: re-open the edges whose target lies in
   * `targetFiles` or whose source lies under `sourceDirs`, and re-queue the
   * parked failures naming one of `moduleLeaves`. Returns the files whose
   * references were re-opened.
   */
  resurrectResolutionEdgesTouching(
    language: Language,
    scope: { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] }
  ): string[] {
    const files = new Set<string>();
    const edges = this.queries.getResolutionEdgesTouchingFiles(language, scope.targetFiles, scope.sourceDirs, scope.moduleLeaves);
    for (const e of edges) files.add(e.sourceFilePath);
    this.reopenEdges(edges);
    this.queries.requeueFailedReferencesByLanguage(language, scope.moduleLeaves, files);
    return [...files];
  }

  /**
   * Re-open what importers bound from a Python package whose `__init__.py`
   * was edited: in each importing file, the edges and parked failures whose
   * reference starts with a name bound from that package (`N`, `N.run`,
   * `pkg.N`). A def or re-export added, removed or repointed there moves
   * exactly those answers — `from pkg import N` prefers what `__init__.py`
   * binds over a submodule `pkg/N` — and nothing in the importer's other
   * references. A name whose import edge already lands where the package
   * binds it now is left alone, so an edit that moves nothing re-resolves
   * nothing. Returns the files whose references were re-opened.
   */
  resurrectPythonPackageImporters(bindings: Map<string, Map<string, string | null>>): string[] {
    if (bindings.size === 0) return [];
    const edges = this.queries.getResolutionEdgesFromFiles('python', [...bindings.keys()]);
    const refHead = (e: { metadata?: Record<string, unknown> }): string | null => {
      const refName = e.metadata?.refName;
      return typeof refName === 'string' ? refName.split('.')[0]! : null;
    };
    // Where each bound name's own import edge lands today.
    const bindsNow = new Map<string, string>();
    for (const e of edges) {
      const refName = e.metadata?.refName;
      if (e.kind !== 'imports' || typeof refName !== 'string' || refName.includes('.')) continue;
      const target = this.queries.getNodeById(e.target);
      if (target) bindsNow.set(`${e.sourceFilePath}\0${refName}`, `${target.filePath}\0${target.kind === 'file' ? '' : target.name}`);
    }
    const moved = new Map<string, Set<string>>();
    for (const [file, names] of bindings) {
      for (const [name, binding] of names) {
        if (binding !== null && bindsNow.get(`${file}\0${name}`) === binding) continue;
        let set = moved.get(file);
        if (!set) moved.set(file, (set = new Set()));
        set.add(name);
      }
    }
    if (moved.size === 0) return [];
    this.reopenEdges(edges.filter((e) => moved.get(e.sourceFilePath)?.has(refHead(e) ?? '') === true));
    this.queries.requeueFailedReferencesBinding('python', moved);
    return [...moved.keys()];
  }

  private reopenEdges(
    edges: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }>,
    rememberCallerEdge?: (filePath: string, ref: UnresolvedReference, edge: Edge) => void
  ): number {
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const e of edges) {
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue;
      rememberCallerEdge?.(e.sourceFilePath, ref, e);
      edgeIds.push(e.edgeId);
      refs.push(ref);
    }
    if (refs.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  private reindexedTemplates?: Set<string>;

  // Unlike sync, indexFiles and an indexAll over an existing database do
  // not reconcile unchanged templates. Update only the rows actually stored:
  // stamping a hash-skipped template could hide a still-needed rebind.
  async trackReindexedTemplates(index: () => Promise<IndexResult>): Promise<IndexResult> {
    const written = new Set<string>();
    this.reindexedTemplates = written;
    try {
      return await index();
    } finally {
      this.reindexedTemplates = undefined;
      if (written.size > 0) {
        const owners = this.queries.getShopifyJsonOwners();
        const { classify, owner } = createShopifyJsonClassifier(this.rootDir);
        const callers = this.queries.getLiquidImportingFiles([...written]);
        for (const file of written) {
          if (/\.json$/i.test(file)) {
            if (classify(file) === undefined) continue;
          } else if (!callers.has(file)) {
            owners.delete(file);
            continue;
          }
          const result = owner(file);
          if ('root' in result) owners.set(file, result.root);
          else owners.delete(file);
        }
        this.saveShopifyOwners(owners);
      }
    }
  }

  /** Seed the owners used to resolve Liquid references in a fresh index. */
  snapshotShopifyOwners(): Map<string, string | null> {
    const { classify, owner } = createShopifyJsonClassifier(this.rootDir);
    const owners = new Map<string, string | null>();
    const files = this.queries.getFilePathsByLanguage('liquid');
    const callers = this.queries.getLiquidImportingFiles(files);
    for (const filePath of files) {
      if (/\.json$/i.test(filePath) ? classify(filePath) === undefined : !callers.has(filePath)) continue;
      const result = owner(filePath);
      if ('root' in result) owners.set(filePath, result.root);
    }
    return owners;
  }

  saveShopifyOwners(owners: Map<string, string | null>): void {
    this.queries.setShopifyJsonOwners(owners);
  }

  private refreshShopifyOwners(
    owners: Map<string, string | null>,
    observed: Map<string, string | null>,
    removed: string[],
    failed: string[],
  ): string[] {
    let changed = false;
    const unavailable = new Set(failed);
    for (const file of removed) {
      if (!unavailable.has(file) && owners.delete(file)) changed = true;
    }
    const reopen: string[] = [];
    for (const [file, owner] of observed) {
      if (unavailable.has(file) || owners.get(file) === owner) continue;
      // No owner entry on an older index: resolve these refs once against the
      // current theme, so the upgrade also repairs already-stale edges.
      // Even a file offered to extraction can be skipped if its hash matches.
      // Freshly stored files already have pending refs and no edges to reopen.
      reopen.push(file);
      owners.set(file, owner);
      changed = true;
    }
    if (reopen.length > 0) {
      this.reopenEdges(this.queries.getResolutionEdgesFromFiles('liquid', reopen));
      this.queries.requeueFailedReferencesInFiles(reopen);
    }
    // Re-queued refs are durable before recording the new owner. A stopped
    // sync leaves pending work for the next sync's recovery pass.
    if (changed) this.saveShopifyOwners(owners);
    return reopen;
  }

  /**
   * Sync the index with the current file state.
   *
   * Change detection is filesystem-based, never git: a (size, mtime) stat
   * pre-filter skips unchanged files, then a content-hash compare confirms real
   * changes. This works in non-git projects and catches committed changes from
   * `git pull`/`checkout`/`merge`/`rebase` that `git status` cannot see.
   */
  async sync(
    onProgress?: (progress: IndexProgress) => void,
    /**
     * Watcher fast path: the exact project-relative paths the OS reported as
     * changed. When provided, reconciliation runs over ONLY these paths —
     * per-path logic identical to the full walk (stat pre-filter, hash
     * confirm, the #1240 removal/resurrection flow) — skipping the O(repo)
     * scan and tracked-load. Callers must pass undefined whenever the change
     * set is not exactly known (directory removals, event overflow): the full
     * scan-diff remains the ground truth those cases need (#1285).
     */
    scopedPaths?: string[],
    /**
     * Writer-side WAL pressure valve (#1539). Called after every changed file
     * is stored, when no extraction transaction is open, so a checkpoint can
     * safely catch up before the next file grows the WAL further.
     */
    backpressure?: () => Promise<void> | null,
    /** Inspect changed inputs before deletion/re-extraction cascades their edges. */
    onFileChange?: (filePath: string, content?: string) => void,
    /** Recheck previously denied synthesis inputs if this sync encounters them. */
    synthesisRetry?: { shouldRetry: (filePath: string) => boolean; onReadable: () => void }
  ): Promise<SyncResult> {
    const metadata = this.queries.getMetadata(DEFERRED_CALLER_REBINDS);
    const stored = metadata === null ? null : safeJsonParse<unknown>(metadata, null);
    const recovery = {
      deferred: new Set(Array.isArray(stored) ? stored.filter((file): file is string => typeof file === 'string') : []),
      reconciled: new Set<string>(),
      readable: new Set<string>(),
      dirty: false,
    };
    this.callerRecovery = recovery;
    await initGrammars(); // Initialize WASM runtime (grammars loaded lazily below)
    const startTime = Date.now();
    let filesChecked = 0;
    let filesAdded = 0;
    let filesModified = 0;
    let filesRemoved = 0;
    let nodesUpdated = 0;
    const changedFilePaths: string[] = [];
    const addedFilePaths: string[] = [];
    // Tracked with no nodes and the reason recorded (over the size limit, a
    // parse or grammar failure): if this sync stores nodes for one, it is new
    // to its importers, so it joins `addedFilePaths` once stored.
    const indexedFromSkip: string[] = [];
    const removedFilePaths: string[] = [];
    // `file\0name` definition pairs for the files this sync touches, sampled
    // BEFORE their nodes are replaced/deleted. Compared against the post-store
    // pairs below to derive `definitionDelta` (CG-33).
    const pairsBefore = new Set<string>();
    // Importers' import statements, read once per sync for the files it removes.
    const importReader = createImportReader(this.rootDir);

    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    const filesToIndex: string[] = [];
    const failedFilePaths: string[] = [];
    const permissionDeniedPaths = new Set<string>();
    const unavailableFiles = new Set<string>();
    const recordUnavailableFile = (filePath: string, status: 'denied' | 'unknown'): void => {
      if (status === 'denied') permissionDeniedPaths.add(filePath);
      unavailableFiles.add(filePath);
      failedFilePaths.push(filePath);
    };
    const overrides = loadExtensionOverrides(this.rootDir);
    const liquidOverride = overrides['.json'] === 'liquid';
    const { classify: classifyShopifyJson, owner: shopifyOwner } = createShopifyJsonClassifier(this.rootDir);
    const shopifyOwners = new Map<string, string | null>();
    let indexedShopifyOwners: Map<string, string | null> | undefined;
    const getIndexedShopifyOwners = () => indexedShopifyOwners ??= this.queries.getShopifyJsonOwners();
    const removedShopifyFiles: string[] = [];
    type LiquidOwner = ReturnType<typeof shopifyOwner>;
    const liquidOwnersToVerify = new Map<string, { owner: LiquidOwner; checkReadable?: string }>();
    const applyLiquidOwner = (filePath: string, owner: LiquidOwner, checkReadable?: string): void => {
      if ('failure' in owner) {
        recordUnavailableFile(filePath, owner.failure);
        return;
      }
      if (getIndexedShopifyOwners().get(filePath) === owner.root) return;
      if (checkReadable !== undefined) {
        // The stat fast path did not open the source. Keep its previous owner
        // and references if it cannot be read, so a later sync can retry.
        try {
          fs.closeSync(fs.openSync(checkReadable, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)));
        } catch (error) {
          if (!isMissingPathError(error)) recordUnavailableFile(filePath, isPermissionDenied(error) ? 'denied' : 'unknown');
          return;
        }
      }
      shopifyOwners.set(filePath, owner.root);
    };
    const observeLiquidOwner = (filePath: string, checkReadable?: string): void => {
      const owner = shopifyOwner(filePath);
      const indexedOwner = getIndexedShopifyOwners().get(filePath);
      if ('root' in owner && indexedOwner === owner.root) return;
      if (indexedOwner === undefined) applyLiquidOwner(filePath, owner, checkReadable);
      else liquidOwnersToVerify.set(filePath, { owner, checkReadable });
    };
    const shopifyJson = new Map<string, ShopifyJsonClassification>();
    const isSource: typeof isSourceFile = (filePath, extensionOverrides) => {
      const classification = classifyShopifyJson(filePath);
      if (classification !== undefined) shopifyJson.set(filePath, classification);
      // Retain an eligible template in discovery if its marker is unreadable.
      // Reconciliation below keeps the old graph or defers indexing a new file.
      return (classification !== undefined && classification !== 'outside-theme') || isSourceFile(filePath, extensionOverrides);
    };
    const shopifyLiquidJson = (filePath: string): boolean | undefined => {
      const classification = shopifyJson.get(filePath);
      return classification === undefined ? undefined : classification === 'theme';
    };
    // === Filesystem reconcile (git-independent) ===
    // The source of truth for "what changed" is the filesystem vs the indexed
    // state — never git. We enumerate the current source files and reconcile
    // each against the DB. A cheap (size, mtime) stat pre-filter skips unchanged
    // files without reading or hashing them, so the expensive read+hash+parse
    // only runs for files that actually changed. This catches edits/adds/deletes
    // whether or not the project uses git, and crucially also catches committed
    // changes from `git pull`/`checkout`/`merge`/`rebase` — which `git status`
    // cannot see, because the working tree is clean afterward.
    const tSyncScan = Date.now();
    let currentFiles: string[];
    let trackedFiles: FileRecord[];
    let scanDenials: ScanAccessDenials | undefined;
    let scope: ScopeIgnore | undefined;
    let scopedFileStats: Map<string, fs.Stats> | undefined;
    if (scopedPaths && scopedPaths.length > 0) {
      // Scoped reconcile: stat only the reported paths. filesChecked counts
      // the PATHS examined (not the files found) — it must stay non-zero even
      // when every scoped path was a deletion, because CodeGraph.watch()
      // reads `filesChecked === 0 && durationMs === 0` as the
      // lock-unavailable signature (#449).
      const unique = [...new Set(scopedPaths)];
      // A scoped path is "present" only if it is a regular source file in
      // scope. Without the scope gate a caller's stale view of scope
      // leaked straight into the index: the watcher re-parsed a file the
      // user had just excluded in `codegraph.json` while `codegraph sync`
      // removed it (#1590). Out-of-scope paths fall out of `currentFiles`,
      // so a tracked one takes the removal branch below, exactly as a full
      // sync would treat it. (`include`-forced paths pass: ScopeIgnore
      // applies the include precedence itself.)
      scope = this.scopedSyncMatcher();
      // Carry each eligible file's stat into change detection and synthesis retry.
      scopedFileStats = new Map();
      for (const filePath of unique) {
        if (!isSource(filePath, overrides) || scope.ignores(filePath)) continue;
        const status = probeSyncFile(path.join(this.rootDir, filePath));
        if (typeof status !== 'string') scopedFileStats.set(filePath, status);
        else if (status === 'denied' || status === 'unknown') recordUnavailableFile(filePath, status);
        else if (shopifyJson.has(filePath)) removedShopifyFiles.push(filePath);
      }
      currentFiles = [...scopedFileStats.keys()];
      trackedFiles = [];
      for (const p of unique) {
        const rec = this.queries.getFileByPath(p);
        if (rec) trackedFiles.push(rec);
      }
      filesChecked = unique.length;
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-scoped: ${Date.now() - tSyncScan}ms (${unique.length} paths, ${trackedFiles.length} tracked)`);
    } else {
      // Full reconcile: drop the memoized scope matcher so a nested
      // `.gitignore` / exclude-standard change that forced this full sync is
      // visible to the next scoped sync (#1728).
      this.scopedMatcher = null;
      this.manifestEvidence = null;
      scanDenials = new ScanAccessDenials(permissionDeniedPaths);
      currentFiles = await scanDirectoryAsync(
        this.rootDir, undefined, undefined, (evidence) => { this.manifestEvidence = evidence; }, isSource, scanDenials,
      );
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-scan: ${Date.now() - tSyncScan}ms (${currentFiles.length} files)`);
      filesChecked = currentFiles.length;

      // Full reconcile only (scoped syncs must not touch rows outside their
      // scope): drop zero-node rows so the wiped files re-index as adds below.
      this.healZeroNodeRows();

      const tTracked = Date.now();
      trackedFiles = this.queries.getAllFiles();
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-tracked-load: ${Date.now() - tTracked}ms (${trackedFiles.length} tracked)`);
    }
    const currentSet = scopedFileStats ?? new Set(currentFiles);
    const trackedMap = new Map<string, FileRecord>();
    const unknownLiquidFiles: string[] = [];
    for (const f of trackedFiles) {
      trackedMap.set(f.path, f);
      // A recorded plain Liquid owner already identifies a caller. Look up
      // imports only for other files, including those from older indexes.
      if (f.language === 'liquid' && !/\.json$/i.test(f.path) && !getIndexedShopifyOwners().has(f.path)) {
        unknownLiquidFiles.push(f.path);
      }
    }
    const unrecordedCallers = this.queries.getLiquidImportingFiles(unknownLiquidFiles);
    const isLiquidCaller = (file: string) =>
      unrecordedCallers.has(file) || (indexedShopifyOwners?.has(file) && !/\.json$/i.test(file));

    // Removals: tracked in the DB but no longer a present source file. Check the
    // filesystem directly — `scanDirectory` (via `git ls-files`) still lists a
    // file deleted from disk but not yet staged, so set membership alone misses it.
    // `reconcileChecks` drives the cooperative yield shared with the adds/mods loop
    // below (see SYNC_RECONCILE_YIELD_INTERVAL / issue #905).
    let reconcileChecks = 0;
    // An older sync could remove the file row but leave its owner. If the
    // marker is gone too, discovery skips the template before the usual stat.
    // Only probe previously owned paths Git listed or this sync was given.
    if (scope || scanDenials?.gitOmissions) {
      for (const [filePath, classification] of shopifyJson) {
        if (classification !== 'outside-theme' || currentSet.has(filePath) || trackedMap.has(filePath)
          || unavailableFiles.has(filePath) || !getIndexedShopifyOwners().has(filePath)) continue;
        const fullPath = lexicalPathWithinRoot(this.rootDir, filePath);
        if (fullPath && !scope?.ignores(filePath) && probeSyncFile(fullPath) === 'absent') {
          removedShopifyFiles.push(filePath);
        }
        if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }
    const removeTracked = (tracked: FileRecord): void => {
      // Before the cascade deletes them, resurrect incoming cross-file
      // resolution edges as their original refs (#1240 removal case): the
      // callers live in files this sync will NOT revisit, so this is their
      // only chance to rebind to an alternative definition — or to park as
      // failed until the symbol reappears somewhere. (A deleted file whose
      // CALLERS are also being deleted is fine: their nodes cascade later
      // in this loop and take the resurrected rows with them.)
      // Every name this file defined is about to stop existing here, which
      // narrows the candidate set for that name repo-wide (CG-33).
      for (const pair of this.queries.getNodeNamePairsByFiles([tracked.path])) pairsBefore.add(pair);
      const incoming = this.queries.getCrossFileIncomingEdgesWithTarget(tracked.path);
      if (incoming.length > 0) {
        const resurrected = incoming.flatMap((e) => {
          const ref = resurrectRefFromDroppedEdge(e);
          return ref && this.canRebindCaller(e.sourceFilePath, e.sourceLanguage) ? [ref] : [];
        });
        if (resurrected.length > 0) {
          this.queries.insertUnresolvedRefsBatch(resurrected);
        }
      }
      onFileChange?.(tracked.path);
      this.queries.deleteFile(tracked.path);
      trackedMap.delete(tracked.path);
      if (recovery.deferred.delete(tracked.path)) recovery.dirty = true;
      removedFilePaths.push(tracked.path);
      if (tracked.language === 'liquid') removedShopifyFiles.push(tracked.path);
      filesRemoved++;
    };
    // Only inspect an omitted indexed path when a scan denial covers it.
    const checkOmittedSource = (filePath: string): boolean => {
      const fullPath = lexicalPathWithinRoot(this.rootDir, filePath);
      return !!fullPath && isSource(filePath, overrides) && probeSyncFile(fullPath) !== 'absent';
    };
    let removed: FileRecord[] = [];
    for (const tracked of trackedFiles) {
      if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const filePath = tracked.path;
      if (!scanDenials) {
        // Scoped paths already got a direct regular-file/permission check.
        if (!currentSet.has(filePath) && !unavailableFiles.has(filePath)) removed.push(tracked);
        continue;
      }
      if (currentSet.has(filePath)) {
        // Keep the ordinary full-scan existence check. Only a negative answer
        // needs an errno-aware probe, since existsSync also hides access errors.
        const fullPath = path.join(this.rootDir, filePath);
        if (fs.existsSync(fullPath)) continue;
        const status = probeSyncFile(fullPath);
        if (status === 'absent') removed.push(tracked);
        else if (status === 'denied' || status === 'unknown') recordUnavailableFile(filePath, status);
        continue;
      }
      if (scanDenials.retains(filePath, checkOmittedSource)) {
        failedFilePaths.push(filePath);
      } else {
        scanDenials.gitOmissions?.consider(filePath, checkOmittedSource, permissionDeniedPaths);
        removed.push(tracked);
      }
    }
    const retained = scanDenials?.gitOmissions?.retained();
    if (retained?.size) {
      for (const filePath of retained) failedFilePaths.push(filePath);
      removed = removed.filter((tracked) => !retained.has(tracked.path));
    }
    // The references other files make THROUGH the removed ones to files that
    // stay (a package `__init__.py` or an `index.ts` re-exporting what it
    // imports) go back to pending too: the cascade keeps their edges, and a
    // fresh index of the tree without these files binds them differently or
    // not at all. Before any of them is deleted, and for all of them at once.
    if (removed.length > 0) {
      const tImporters = Date.now();
      const reopened = reopenReferencesThroughRemovedFiles(this.queries, importReader, removed);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-removed-module-importers: ${Date.now() - tImporters}ms (${reopened} refs re-opened)`);
    }
    for (const tracked of removed) {
      removeTracked(tracked);
      if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    // Adds / modifications.
    for (const filePath of currentFiles) {
      // Same cooperative yield as the removals loop — this is the other O(files)
      // synchronous-stat loop that wedges the main thread on a large repo (#905).
      // Yield at the top of the body so the `continue` fast-paths below still hit it.
      if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (unavailableFiles.size > 0 && unavailableFiles.has(filePath)) continue;
      const fullPath = path.join(this.rootDir, filePath);
      const tracked = trackedMap.get(filePath);
      const retryCaller = recovery.deferred.has(filePath);
      const retrySynthesisInput = tracked && synthesisRetry?.shouldRetry(filePath);
      const shopifyClassification = shopifyJson.get(filePath);
      let initialStat = scopedFileStats?.get(filePath);
      if ((shopifyClassification === 'unknown' || shopifyClassification === 'denied') && !liquidOverride) {
        // A directory replacing the template can be reconciled without its theme marker.
        const status = initialStat ?? probeSyncFile(fullPath, true);
        if (typeof status === 'string' || !status.isDirectory()) {
          if (status === 'absent') removedShopifyFiles.push(filePath);
          else if (status === 'denied' || (typeof status !== 'string' && shopifyClassification === 'denied')) recordUnavailableFile(filePath, 'denied');
          else failedFilePaths.push(filePath);
          continue;
        }
        initialStat = status;
      }
      let shopifyLanguageChanged = false;
      if (shopifyClassification !== undefined) {
        const useLiquid = shopifyClassification === 'theme' || liquidOverride;
        if (useLiquid) {
          const owner = shopifyOwner(filePath);
          if ('failure' in owner) {
            // An explicit Liquid override still needs a confirmed owner for
            // a regular file, but a directory has no template to resolve.
            const status = initialStat ?? probeSyncFile(fullPath, true);
            if (typeof status === 'string' || !status.isDirectory()) {
              if (status === 'absent') removedShopifyFiles.push(filePath);
              else recordUnavailableFile(filePath, status === 'denied' ? 'denied' : owner.failure);
              continue;
            }
            initialStat = status;
          } else {
            shopifyOwners.set(filePath, owner.root);
          }
        } else if (tracked?.language === 'liquid') {
          removedShopifyFiles.push(filePath);
        }
        shopifyLanguageChanged = tracked !== undefined && (tracked.language === 'liquid') !== useLiquid;
      }
      // A row an older engine stored while the file's grammar could not load
      // (#2335) holds no parse of these bytes: re-index it even though its
      // size, mtime and hash all match. Rows with a real parse error are
      // deterministic and are not retried.
      const neverParsed = tracked !== undefined && hasGrammarLoadFailure(tracked.errors);

      // Cheap pre-filter: an already-indexed file whose size AND mtime both match
      // the DB is unchanged — skip it without reading or hashing. (A content
      // change that preserves both exactly is the blind spot every mtime-based
      // incremental tool accepts; `index --force` is the escape hatch. Git bumps
      // mtime on every file it writes during checkout/merge, so pulls are caught.)
      let unchanged = false;
      if (tracked && !neverParsed && !shopifyLanguageChanged && !retryCaller) {
        try {
          initialStat ??= fs.statSync(fullPath);
          unchanged = !initialStat.isDirectory() && initialStat.size === tracked.size &&
            Math.floor(initialStat.mtimeMs) === Math.floor(tracked.modifiedAt);
          if (unchanged && !retrySynthesisInput) {
            if (tracked.language === 'liquid' && isLiquidCaller(filePath)) observeLiquidOwner(filePath, fullPath);
            continue;
          }
        } catch (error) {
          logDebug('Skipping unstattable file during sync', { filePath, error: String(error) });
          if (isPermissionDenied(error)) permissionDeniedPaths.add(filePath);
          failedFilePaths.push(filePath);
          continue;
        }
      }

      // New, changed, or a retry — read + hash to confirm a real content change.
      // (An oversize file hashes as its size stamp, unread — #1910.)
      let content: string | null;
      try {
        content = readSourceOrStamp(fullPath, initialStat);
      } catch (error) {
        // Git can still list an unstaged deletion. If no indexed row remains,
        // a missing path has no work to retry.
        if (scanDenials?.gitOmissions && !tracked && isMissingPathError(error)) {
          shopifyOwners.delete(filePath);
          if (shopifyClassification !== undefined) removedShopifyFiles.push(filePath);
          continue;
        }
        if (isPermissionDenied(error)) permissionDeniedPaths.add(filePath);
        // An unchanged file probed for synthesis still needs no extraction.
        if (!unchanged) {
          logDebug('Skipping unreadable file during sync', { filePath, error: String(error) });
          failedFilePaths.push(filePath);
        }
        continue;
      }
      if (retrySynthesisInput) synthesisRetry?.onReadable();
      // A directory or an MPEG transport stream named `.ts` (#1910) can
      // replace an indexed source file. Apply the normal graph removal.
      if (content === null) {
        shopifyOwners.delete(filePath);
        if (tracked) {
          reopenReferencesThroughRemovedFiles(this.queries, importReader, [tracked]);
          removeTracked(tracked);
        } else if (shopifyClassification !== undefined) {
          removedShopifyFiles.push(filePath);
        }
        continue;
      }
      const contentHash = hashContent(content);

      if (!tracked) {
        onFileChange?.(filePath, content);
        filesToIndex.push(filePath);
        changedFilePaths.push(filePath);
        addedFilePaths.push(filePath);
        filesAdded++;
      } else if (tracked.contentHash !== contentHash || neverParsed || shopifyLanguageChanged || retryCaller) {
        onFileChange?.(filePath, content);
        filesToIndex.push(filePath);
        changedFilePaths.push(filePath);
        if (tracked.nodeCount === 0 && (tracked.errors?.length ?? 0) > 0) indexedFromSkip.push(filePath);
        filesModified++;
      } else if (tracked.language === 'liquid' && isLiquidCaller(filePath)) {
        observeLiquidOwner(filePath);
      }
    }

    if (liquidOwnersToVerify.size > 0) {
      // A stopped sync can remove a file's last import before saving owner
      // metadata. Check changed or uncertain records before acting on them.
      const callers = this.queries.getLiquidImportingFiles([...liquidOwnersToVerify.keys()]);
      for (const [file, { owner, checkReadable }] of liquidOwnersToVerify) {
        if (callers.has(file)) applyLiquidOwner(file, owner, checkReadable);
        else removedShopifyFiles.push(file);
        if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }

    // Sampled here — after the add/modify classification, before any file is
    // re-extracted — because `storeExtractionResult` deletes a file's nodes
    // before inserting the new ones, so this is the last point the pre-edit
    // definition set is readable (CG-33).
    if (filesToIndex.length > 0) {
      for (const pair of this.queries.getNodeNamePairsByFiles(filesToIndex)) pairsBefore.add(pair);
    }
    // The `export … from` statements of each file, before the store replaces
    // its import nodes (#2978).
    const reExportsBefore = filesToIndex.length > 0 ? this.queries.getReExportStatementsByFiles(filesToIndex) : new Set<string>();

    // The frameworks every file below is extracted with, current (#2516).
    if (addedFilePaths.length > 0 || removedFilePaths.length > 0) this.detectionFileListChanged = true;
    const tDetect = Date.now();
    const detectedFrameworks = filesToIndex.length === 0 ? undefined : this.refreshFrameworkDetection(
      scopedPaths && scopedPaths.length > 0 ? null : currentFiles, filesToIndex, addedFilePaths, removedFilePaths);
    if (process.env.CODEGRAPH_SYNTH_TIMINGS && filesToIndex.length > 0) {
      console.error(`[phase-timing] sync-framework-detect: ${Date.now() - tDetect}ms (${detectedFrameworks ? 'detected again' : 'unchanged'})`);
    }

    // Load only grammars needed for changed files
    if (filesToIndex.length > 0) {
      await loadGrammarsForLanguages(preloadLanguagesForFiles(filesToIndex, overrides, this.rootDir, shopifyLiquidJson));
    }

    // Index changed files
    const total = filesToIndex.length;
    const reindexedLiquid: string[] = [];
    for (let i = 0; i < filesToIndex.length; i++) {
      const filePath = filesToIndex[i]!;
      onProgress?.({
        phase: 'parsing',
        current: i + 1,
        total,
        currentFile: filePath,
      });

      const retryCaller = recovery.deferred.has(filePath);
      const result = await this.indexFile(filePath, shopifyLiquidJson(filePath), retryCaller);
      const failed = result.errors.some(e => e.severity === 'error');
      if (failed) failedFilePaths.push(filePath);
      else if (retryCaller && (result.nodes.length > 0 || result.errors.some(e => e.code === 'size_exceeded'))) {
        recovery.reconciled.add(filePath);
      }
      if (!hasGrammarLoadFailure(result.errors)) nodesUpdated += result.nodes.length; // else nothing was stored (#2335)

      if (!failed && !/\.json$/i.test(filePath) &&
        (isLiquidCaller(filePath) || detectLanguage(filePath, undefined, overrides) === 'liquid')) {
        reindexedLiquid.push(filePath);
      }

      const pause = backpressure?.();
      if (pause) await pause;
    }

    const reindexedCallers = this.queries.getLiquidImportingFiles(reindexedLiquid);
    for (const file of reindexedLiquid) {
      if (reindexedCallers.has(file)) applyLiquidOwner(file, shopifyOwner(file));
      else if (isLiquidCaller(file)) removedShopifyFiles.push(file);
    }
    const shopifyReopenedFiles = shopifyOwners.size > 0 || removedShopifyFiles.length > 0
      ? this.refreshShopifyOwners(getIndexedShopifyOwners(), shopifyOwners, removedShopifyFiles, failedFilePaths)
      : [];

    for (const filePath of indexedFromSkip) {
      if ((this.queries.getFileByPath(filePath)?.nodeCount ?? 0) > 0) addedFilePaths.push(filePath);
    }

    // Names whose definition set this sync changed: a `file\0name` pair present
    // before but not after (removed/renamed away) or after but not before
    // (added). A pair on both sides is untouched as far as resolution's
    // candidate set is concerned — only its node id moved, which
    // reattachCrossFileEdges already follows — so an edit that only changes
    // bodies yields an empty delta and no downstream rebind work (CG-33).
    //
    // Compared per FILE, not as one name set over the whole batch: a commit
    // that adds `collect` to a new file while an unrelated changed file already
    // defined `collect` must still flag the name, and a bare name set cancels
    // exactly that case out. That miss left the largest residual class in the
    // first measurement of this fix.
    const pairsAfter = this.queries.getNodeNamePairsByFiles(filesToIndex);
    const deltaNames = new Set<string>();
    const nameOf = (pair: string) => pair.slice(pair.indexOf('\0') + 1);
    for (const pair of pairsBefore) if (!pairsAfter.has(pair)) deltaNames.add(nameOf(pair));
    for (const pair of pairsAfter) if (!pairsBefore.has(pair)) deltaNames.add(nameOf(pair));
    const definitionDelta = [...deltaNames];

    // Modified ES modules whose `export … from` statements changed (#2978): a
    // re-export retargeted, removed or passing other names on changes what
    // their importers bind, which no definition delta records. A plain import
    // edit passes nothing on. An added module's importers are read by the
    // added-files pass.
    const reExportsChanged: string[] = [];
    if (filesToIndex.length > 0) {
      const reExportsAfter = this.queries.getReExportStatementsByFiles(filesToIndex);
      const fileOf = (pair: string) => pair.slice(0, pair.indexOf('\0'));
      const changed = new Set<string>();
      for (const pair of reExportsBefore) if (!reExportsAfter.has(pair)) changed.add(fileOf(pair));
      for (const pair of reExportsAfter) if (!reExportsBefore.has(pair)) changed.add(fileOf(pair));
      const added = new Set(addedFilePaths);
      for (const filePath of changed) {
        if (added.has(filePath)) continue;
        const record = this.queries.getFileByPath(filePath);
        if (record && RE_EXPORTING_LANGUAGES.has(record.language)) reExportsChanged.push(filePath);
      }
    }

    return {
      filesChecked,
      filesAdded,
      filesModified,
      filesRemoved,
      nodesUpdated,
      durationMs: Date.now() - startTime,
      changedFilePaths: changedFilePaths.length > 0 ? changedFilePaths : undefined,
      ...(addedFilePaths.length > 0 ? { addedFilePaths } : {}),
      ...(failedFilePaths.length > 0 ? { failedFilePaths } : {}),
      ...(permissionDeniedPaths.size > 0 ? { permissionDeniedPaths: [...permissionDeniedPaths] } : {}),
      definitionDelta: definitionDelta.length > 0 ? definitionDelta : undefined,
      ...(reExportsChanged.length > 0 ? { reExportsChangedFilePaths: reExportsChanged } : {}),
      ...(removedFilePaths.length > 0 ? { removedFilePaths } : {}),
      ...(shopifyReopenedFiles.length > 0 ? { shopifyReopenedFiles } : {}),
      ...(detectedFrameworks ? { detectedFrameworks } : {}),
    };
  }

  /** What the last full scan's git listings said about the package manifests, once (see manifestEvidence). */
  takeManifestEvidence(): ManifestEvidence | null {
    const evidence = this.manifestEvidence;
    this.manifestEvidence = null;
    return evidence;
  }

  private indexedDirtyPaths(stamp: string | null): string[] | null {
    try {
      const state = JSON.parse(this.queries.getMetadata('indexed_dirty_paths') ?? 'null');
      if (!state || state.commit !== (stamp ?? '') || !Array.isArray(state.paths)) return null;
      if (!state.paths.every((p: unknown) => typeof p === 'string' && p.length > 0 &&
        !path.isAbsolute(p) && !p.split('/').includes('..'))) return null;
      return state.paths;
    } catch { return null; }
  }

  /** Capture before file reads. In-flight/failed full writes must not claim freshness. */
  beginGitIndexState(full: boolean): { head: string; stamp: string; dirty: string[] | null; sparse: string } {
    const head = getGitHeadSha(this.rootDir) ?? '';
    const stamp = this.queries.getMetadata(INDEXED_AT_COMMIT_KEY) ?? '';
    const prior = this.indexedDirtyPaths(stamp);
    const status = getGitChangedFiles(this.rootDir);
    const dirty = status ? [...new Set([
      ...(full ? [] : prior ?? []), ...status.added, ...status.modified, ...status.deleted,
    ])] : null;
    if (full || prior === null || dirty === null) {
      this.queries.setMetadata(INDEXED_AT_COMMIT_KEY, '');
      this.queries.setMetadata('indexed_dirty_paths', '');
    } else {
      // Scoped writes leave the commit alone and retain dirty paths before the
      // first write, so a crash cannot forget an indexed uncommitted edit.
      this.queries.setMetadata('indexed_dirty_paths', JSON.stringify({ commit: stamp, paths: dirty }));
    }
    return { head, stamp, dirty, sparse: full ? sparseCheckoutStamp(this.rootDir) : '' };
  }

  finishGitIndexState(snapshot: { head: string; stamp: string; dirty: string[] | null; sparse: string }, full: boolean, retries: string[] = []): void {
    const after = getGitChangedFiles(this.rootDir);
    if (!snapshot.dirty || !after) return;
    const commit = full ? snapshot.head : snapshot.stamp;
    const paths = [...new Set([...snapshot.dirty, ...after.added, ...after.modified, ...after.deleted, ...retries])].sort();
    // The embedded commit makes a torn pair fail closed: readers reject a dirty
    // set that doesn't match the separately stored commit. Write the set first.
    this.queries.setMetadata('indexed_dirty_paths', JSON.stringify({ commit, paths }));
    if (full) {
      this.queries.setMetadata(INDEXED_AT_COMMIT_KEY, commit);
      this.queries.setMetadata(INDEXED_SPARSE_CHECKOUT_KEY, snapshot.sparse);
    }
  }

  /**
   * The files `codegraph.json` `include` brings in that may have changed since
   * they were indexed. They are gitignored, and `git status` never reports an
   * ignored file, so the git fast path below saw no edit, addition or deletion
   * among them (#3086). The test is sync's own: an included file on disk is a
   * candidate when the index doesn't hold it or holds another size or mtime,
   * and an indexed file `include` covers is one when its path no longer holds
   * a file. The caller checks the current contents and scope of each candidate.
   */
  private includedFileChanges(isSource: typeof isSourceFile): string[] {
    const include = loadIncludeMatcher(this.rootDir);
    if (!include) return [];
    const out: string[] = [];
    const onDisk = collectIncludedFilesForRoot(this.rootDir, isSource);
    for (const filePath of onDisk) {
      const tracked = this.queries.getFileByPath(filePath);
      if (!tracked) {
        out.push(filePath);
        continue;
      }
      try {
        const stats = fs.statSync(path.join(this.rootDir, filePath));
        if (stats.size !== tracked.size || Math.floor(stats.mtimeMs) !== Math.floor(tracked.modifiedAt)) out.push(filePath);
      } catch {
        out.push(filePath);
      }
    }
    for (const filePath of this.queries.getAllFilePaths()) {
      if (onDisk.has(filePath) || !include.ignores(filePath)) continue;
      if (probeSyncFile(path.join(this.rootDir, filePath)) === 'absent') out.push(filePath);
    }
    return out;
  }

  /**
   * The files a change of the sparse checkout brought in or took away since the
   * last full index or sync: where the scan and the index disagree. Nothing git
   * reports can supply them, so this runs on a clean tree too. It costs a scan
   * only when the stamp moved; a scan lists files, and reads none.
   */
  private sparseCheckoutChanges(): string[] {
    const indexedAt = this.queries.getMetadata(INDEXED_SPARSE_CHECKOUT_KEY);
    if (indexedAt === null || indexedAt === sparseCheckoutStamp(this.rootDir)) return [];
    const scanned = new Set(scanDirectory(this.rootDir));
    const indexed = this.queries.getAllFilePaths();
    const known = new Set(indexed);
    return [...[...scanned].filter((file) => !known.has(file)), ...indexed.filter((file) => !scanned.has(file))];
  }

  /**
   * Get files that have changed since last index.
   * Uses git status as a fast path when available, falling back to full scan.
   */
  getChangedFiles(): { added: string[]; modified: string[]; removed: string[] } {
    // The commit this index was last brought up to date at. Absent on an index
    // built before stamping existed — getGitChangedFiles then declines the fast
    // path and the full scan below answers correctly, once, until a sync or a
    // full index writes the stamp. (#1829)
    let sinceCommit: string | null = null;
    try { sinceCommit = this.queries.getMetadata(INDEXED_AT_COMMIT_KEY) ?? null; } catch { /* advisory */ }
    const dirtyPaths = this.indexedDirtyPaths(sinceCommit);
    const { classify: classifyShopifyJson } = createShopifyJsonClassifier(this.rootDir);
    const isStatusSource: typeof isSourceFile = (filePath, overrides) => {
      if (isSourceFile(filePath, overrides)) return true;
      const classification = classifyShopifyJson(filePath);
      if (classification === 'theme') return true;
      // A failed marker lookup leaves the indexed classification as evidence.
      // Keep that candidate so its own bytes or confirmed absence decide status.
      return (classification === 'denied' || classification === 'unknown') &&
        this.queries.getFileByPath(filePath)?.language === 'liquid';
    };
    const gitChanges = dirtyPaths !== null && canTrustGitFastPath(this.rootDir, sinceCommit)
      ? getGitChangedFiles(this.rootDir, sinceCommit, isStatusSource)
      : null;

    if (gitChanges) {
      // === Git fast path ===
      const added: string[] = [];
      const modified: string[] = [];
      const removed: string[] = [];

      // Git supplies candidates, never the verdict. A committed deletion may
      // have been recreated locally; a previously indexed dirty path may have
      // vanished from git status after restore. Classify current disk vs DB once.
      const candidates = new Set([...gitChanges.deleted, ...gitChanges.modified, ...gitChanges.added, ...dirtyPaths!, ...this.sparseCheckoutChanges(), ...this.includedFileChanges(isStatusSource)]);
      const scope = this.scopedSyncMatcher();
      const overrides = loadExtensionOverrides(this.rootDir);
      for (const filePath of candidates) {
        const tracked = this.queries.getFileByPath(filePath);
        const fullPath = path.join(this.rootDir, filePath);
        if (!isStatusSource(filePath, overrides) || scope.ignores(filePath)) {
          if (tracked) removed.push(filePath);
          continue;
        }
        // Sync can retain an indexed file after an access failure, so only a
        // confirmed absence counts as a removal here.
        const status = probeSyncFile(fullPath);
        if (typeof status === 'string') {
          if (status === 'absent' && tracked) removed.push(filePath);
          continue;
        }
        let content: string | null;
        try { content = readSourceOrStamp(fullPath, status); }
        catch (error) {
          logDebug('Skipping unreadable file while detecting changes', { filePath, error: String(error) });
          continue;
        }
        // A directory or an MPEG transport stream named `.ts` (#1910) can
        // replace an indexed source file.
        if (content === null) {
          if (tracked) removed.push(filePath);
          continue;
        }
        if (!tracked) added.push(filePath);
        else if (tracked.contentHash !== hashContent(content)) modified.push(filePath);
      }

      return { added, modified, removed };
    }

    // === Fallback: full scan (non-git project or git failure) ===
    const trackedFiles = this.queries.getAllFiles();

    // Build Map for O(1) lookups
    const trackedMap = new Map<string, FileRecord>();
    for (const f of trackedFiles) {
      trackedMap.set(f.path, f);
    }

    const isSource: typeof isSourceFile = (filePath, overrides) => {
      if (isSourceFile(filePath, overrides)) return true;
      const classification = classifyShopifyJson(filePath);
      if (classification === 'theme') return true;
      // Keep an indexed Liquid template eligible for content comparison while
      // its marker is inaccessible. A git listing can still name a deleted
      // template, so confirm its absence separately from the marker's status.
      return (classification === 'denied' || classification === 'unknown') &&
        trackedMap.get(filePath)?.language === 'liquid' &&
        probeSyncFile(path.join(this.rootDir, filePath)) !== 'absent';
    };
    const permissionDeniedPaths = new Set<string>();
    const scanDenials = new ScanAccessDenials(permissionDeniedPaths);
    const currentFiles = new Set(scanDirectoryWithAccess(this.rootDir, undefined, isSource, scanDenials));

    const added: string[] = [];
    const modified: string[] = [];
    let removed: string[] = [];

    // As in sync, check an omitted indexed path directly only if a scan denial
    // covers it. Current ignore and exclude rules still decide eligibility.
    let overrides: Record<string, Language> | undefined;
    const checkOmittedSource = (filePath: string): boolean => {
      const fullPath = lexicalPathWithinRoot(this.rootDir, filePath);
      return !!fullPath
        && isSource(filePath, overrides ??= loadExtensionOverrides(this.rootDir))
        && probeSyncFile(fullPath) !== 'absent';
    };
    for (const tracked of trackedFiles) {
      if (!currentFiles.has(tracked.path) && !scanDenials.retains(tracked.path, checkOmittedSource)) {
        scanDenials.gitOmissions?.consider(tracked.path, checkOmittedSource, permissionDeniedPaths);
        removed.push(tracked.path);
      }
    }
    // Git can omit a whole directory without reporting an error. Resolve
    // nested ignore rules in batches before accepting those removals.
    const retained = scanDenials.gitOmissions?.retained();
    if (retained?.size) removed = removed.filter(filePath => !retained.has(filePath));

    // Find added and modified files
    for (const filePath of currentFiles) {
      const fullPath = path.join(this.rootDir, filePath);
      const tracked = trackedMap.get(filePath);
      let content: string | null;
      try {
        content = readSourceOrStamp(fullPath);
      } catch (error) {
        // Git keeps listing a tracked file until its deletion is staged.
        if (tracked && isMissingPathError(error)) {
          removed.push(filePath);
          continue;
        }
        logDebug('Skipping unreadable file while detecting changes', { filePath, error: String(error) });
        continue;
      }

      // Directories and MPEG transport streams named `.ts` (#1910) are ineligible.
      if (content === null) {
        if (tracked) removed.push(filePath);
        continue;
      }
      const contentHash = hashContent(content);

      if (!tracked) {
        added.push(filePath);
      } else if (tracked.contentHash !== contentHash) {
        modified.push(filePath);
      }
    }

    return { added, modified, removed };
  }
}

// Re-export useful types and functions
export { extractFromSource } from './tree-sitter';
export { detectLanguage, isSourceFile, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './grammars';
