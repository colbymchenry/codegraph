#!/usr/bin/env node
/**
 * CodeGraph CLI
 *
 * Command-line interface for CodeGraph code intelligence.
 *
 * Usage:
 *   codegraph                    Run interactive installer (when no args)
 *   codegraph install            Run interactive installer
 *   codegraph uninstall          Remove CodeGraph from your agents
 *   codegraph init [path]        Initialize CodeGraph in a project
 *   codegraph uninit [path]      Remove CodeGraph from a project
 *   codegraph index [path]       Index all files in the project
 *   codegraph sync [path]        Sync changes since last index
 *   codegraph status [path]      Show index status
 *   codegraph query <search>     Search for symbols
 *   codegraph files [options]    Show project file structure
 *   codegraph context <task>     Build context for a task
 *   codegraph callers <symbol>   Find what calls a function/method
 *   codegraph callees <symbol>   Find what a function/method calls
 *   codegraph impact <symbol>    Analyze what code is affected by changing a symbol
 *   codegraph implementations <symbol>  List the types that implement or extend a trait, interface or class
 *   codegraph affected [files]   Find test files affected by changes
 *   codegraph cycles [path]      List circular imports between files
 *   codegraph ui [path]          Open the browser viewer (alias: web; not released yet — needs CODEGRAPH_UI=1)
 *   codegraph upgrade [version]  Update CodeGraph to the latest release
 */

// FIRST import, before anything else loads: capture process.ppid while our
// launcher is (almost certainly) still alive. A launcher killed mid-startup
// otherwise blinds the PPID watchdog forever (#1185) — see early-ppid.ts.
import '../mcp/early-ppid';

// The browser viewer is not part of a release yet (see viewer-gate). Refuse
// `ui` / `web` — also as `help ui` or `ui --help` — before any startup work,
// unless CODEGRAPH_UI=1 opts in.
import { requestedViewerCommand, viewerEnabled } from './viewer-gate';
{
  const viewerCommand = requestedViewerCommand(process.argv.slice(2));
  if (viewerCommand && !viewerEnabled()) {
    process.stderr.write(`error: 'codegraph ${viewerCommand}' is not in this release yet. The browser viewer is coming in an upcoming release.\n`);
    process.exit(1);
  }
}

// Persist V8 compile artifacts across runs. Every invocation — and every worker
// thread, which re-requires the whole extraction module graph — skips
// recompiling unchanged sources.
import '../compile-cache';

import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { prepareDataDirectory, getCodeGraphDir, locateDataDir, hasRemovableIndex, removalPlan, classifyRecord, folderProblemMessage, unreadableRecordMessage, unreadableRecordRefusal, isKeptFolder, removeLoneIndexRecord, holdsNothingOf, indexRecordProblemMessage, missingIndexMessage, makeGitignoreLocalOnly, isInitialized, withRelinkHint, hasSchemalessDb, hasForeignDbFile, unsafeIndexRootReason, findNearestCodeGraphRoot, planFrontload, isTaskNotification, isAgentMessage, isCrossSessionMessage, stripSystemReminders, hasStructuralKeyword, extractCodeTokens, capPromptHookInjection, codeGraphDirName, DEFAULT_CODEGRAPH_DIR, WSL_CODEGRAPH_DIR, inspectCodeGraphRemovalSchema, UninitVerificationError, recordWinsOver, findIndexRecord, isWindowsSharedDir, assertRemovableIndex, type RemovedIndex, type RemovalPlan, type LocalOnlyGitignoreResult } from '../directory';
import { indexRecordsDir } from '../index-records';
import { LockUnavailableError } from '../errors';
import { extractProseCandidates } from '../search/identifier-segments';
import { isWslWindowsDrive } from '../sync/watch-policy';
import { detectWorktreeIndexMismatch, worktreeMismatchWarning } from '../sync/worktree';
import { createShimmerProgress } from '../ui/shimmer-progress';
import { getGlyphs } from '../ui/glyphs';
import { ansiColorsEnabled } from '../ui/color';

import { buildNode25BlockBanner, buildNodeTooOldBanner, MIN_NODE_MAJOR } from './node-version-check';
import { installFatalHandlers } from './fatal-handler';
import { relaunchWithWasmRuntimeFlagsIfNeeded } from '../extraction/wasm-runtime-flags';
import { installCommandSupervision, watchParent } from './command-supervision';
import { canAskInTerminal, offerReindex, type ReindexReason } from './reindex-offer';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { getTelemetry, TELEMETRY_DOCS, recordIndexEvent } from '../telemetry';
// Value import, but dependency-free by design so `--help` text can name the
// default port without dragging node:http into every other subcommand; the
// server itself is loaded lazily inside the `ui` action. See ui-server/constants.
import { BROWSER_ENV, DEFAULT_UI_PORT } from '../ui-server/constants';
import type { UiServerHandle } from '../ui-server';
import { lookupSymbolNodes, describeSymbolNode, groupDefinitions } from '../graph/symbol-lookup';
import { callSiteLines, formatCallSiteLines, nonTestFirst } from '../graph/call-sites';
import { goPackageReaderFor } from '../graph/go-package';
import { groupFilesByPackage, packageGroupTitle, packageListingTitle } from '../graph/owning-package';
import { buildTypeHierarchy, canHaveHierarchy, MAX_DESCENDANTS, MAX_DESCENDANT_DEPTH } from '../graph/type-hierarchy';
import { isTestCode, testCodeReading } from '../graph/test-code';
import type { Node, Edge, Language } from '../types';
import { isTestPath } from '../search/query-utils';

// Decided once, before `--color`/`--no-color` are stripped from argv below
// (#1281). Piped/redirected stdout, NO_COLOR, or --no-color -> plain output.
const COLORS_ENABLED = ansiColorsEnabled();

// Lazy-load heavy modules (CodeGraph, runInstaller) to keep CLI startup fast.
async function loadCodeGraph(): Promise<typeof import('../index')> {
  try {
    return await import('../index');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const [red, reset] = COLORS_ENABLED ? ['\x1b[31m', '\x1b[0m'] : ['', ''];
    console.error(`${red}${getGlyphs().err}${reset} Failed to load CodeGraph modules.`);
    console.error(`\n  Node: ${process.version}  Platform: ${process.platform} ${process.arch}`);
    console.error(`\n  Error: ${msg}`);
    console.error('\n  Try reinstalling with: npm install -g @colbymchenry/codegraph\n');
    process.exit(1);
  }
}

// Dynamic import helper — tsc compiles import() to require() in CJS mode,
// which fails for ESM-only packages. This bypasses the transformation.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importESM = new Function('specifier', 'return import(specifier)') as
  (specifier: string) => Promise<typeof import('@clack/prompts')>;

// Block CodeGraph on Node.js 25.x — V8's turboshaft WASM JIT has a Zone
// allocator bug that reliably crashes when compiling tree-sitter
// grammars (see #54, #81, #140). The previous behaviour was a soft
// console.warn that scrolls off-screen before the OOM crash 30 seconds
// later, leading to a steady stream of "what is this OOM" reports.
// Hard-exit before any WASM work; allow override via env var for users
// who patched V8 themselves or want to test a future fix.
const nodeVersion = process.versions.node;
const nodeMajor = parseInt(nodeVersion.split('.')[0] ?? '0', 10);
if (nodeMajor >= 25) {
  process.stderr.write(buildNode25BlockBanner(nodeVersion) + '\n');
  if (!process.env.CODEGRAPH_ALLOW_UNSAFE_NODE) {
    process.exit(1);
  }
  // Override active — banner shown for visibility, continuing.
}
// Enforce the supported Node floor. `engines` in package.json only *warns* on
// install (unless engine-strict), so hard-block here to actually keep users off
// unsupported versions. Mirrors the 25+ block above. See package.json `engines`.
if (nodeMajor < MIN_NODE_MAJOR) {
  process.stderr.write(buildNodeTooOldBanner(nodeVersion) + '\n');
  if (!process.env.CODEGRAPH_ALLOW_UNSAFE_NODE) {
    process.exit(1);
  }
  // Override active — banner shown for visibility, continuing.
}

// Re-exec with V8's `--liftoff-only` if it isn't already set, so tree-sitter's
// large WASM grammars never hit the turboshaft Zone OOM (`Fatal process out of
// memory: Zone`) on Node >= 22. No-op under the bundled launcher, which already
// passes the flag. Must run before any grammar (in the parse worker, which
// inherits this process's flags) is compiled. See ../extraction/wasm-runtime-flags.
relaunchWithWasmRuntimeFlagsIfNeeded(__filename);

// Last-resort fatal handlers: log a bounded line and exit non-zero. A fault
// that reaches here escaped every boundary, so the process is in an undefined
// state — keeping it alive is what let the detached MCP daemon orphan and pin a
// CPU core with no recovery (#799, #850). Installed before the command branch
// so it also covers a synchronous throw during startup. See ./fatal-handler.
installFatalHandlers();

// Check if running with no arguments - run installer
if (process.argv.length === 2) {
  import('../installer').then(({ runInstaller }) =>
    runInstaller()
  ).then(({ notInstalled }) => {
    if (notInstalled.length > 0) process.exitCode = 1;
  }).catch((err) => {
    console.error('Installation failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  // Normal CLI flow
  main();
}

function main() {

const program = new Command();

// Version from package.json
const packageJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')
);

// Make the version trivial to reach. commander's `.version()` (below) wires up
// `--version` and `-V`; intercept the spellings it can't — lowercase `-v` and
// single-dash `-version` — before any parsing. (commander's version short flag
// is the capital `-V`, and its parser rejects a multi-character single-dash
// flag.) The bare `codegraph version` subcommand is registered further down so
// the affordance also shows up in `codegraph --help`.
const firstArg = process.argv[2];
if (firstArg === '-v' || firstArg === '-version') {
  console.log(packageJson.version);
  return;
}

// =============================================================================
// ANSI Color Helpers (avoid chalk ESM issues)
// =============================================================================

// `--color` / `--no-color` are global and position-independent — they were
// already read by ansiColorsEnabled() at module load, so strip them before
// commander parses (a subcommand would otherwise reject the unknown flag).
process.argv = process.argv.filter((a) => a !== '--color' && a !== '--no-color');

const colors = COLORS_ENABLED
  ? {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      red: '\x1b[31m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      blue: '\x1b[34m',
      cyan: '\x1b[36m',
      white: '\x1b[37m',
      gray: '\x1b[90m',
    }
  : {
      reset: '',
      bold: '',
      dim: '',
      red: '',
      green: '',
      yellow: '',
      blue: '',
      cyan: '',
      white: '',
      gray: '',
    };

const chalk = {
  bold: (s: string) => `${colors.bold}${s}${colors.reset}`,
  dim: (s: string) => `${colors.dim}${s}${colors.reset}`,
  red: (s: string) => `${colors.red}${s}${colors.reset}`,
  green: (s: string) => `${colors.green}${s}${colors.reset}`,
  yellow: (s: string) => `${colors.yellow}${s}${colors.reset}`,
  blue: (s: string) => `${colors.blue}${s}${colors.reset}`,
  cyan: (s: string) => `${colors.cyan}${s}${colors.reset}`,
  white: (s: string) => `${colors.white}${s}${colors.reset}`,
  gray: (s: string) => `${colors.gray}${s}${colors.reset}`,
};

program
  .name('codegraph')
  .description('Code intelligence and knowledge graph for any codebase')
  .version(packageJson.version)
  // Parsed manually before commander runs (any argv position works); declared
  // here so they show up in --help. NO_COLOR / FORCE_COLOR env vars are also
  // honored, and piped output defaults to no color (#1281).
  .option('--color', 'force ANSI colors even when stdout is not a TTY')
  .option('--no-color', 'disable ANSI colors (NO_COLOR env is also honored)');

// Anonymous usage telemetry (see TELEMETRY.md): record the invoked subcommand
// NAME only — never arguments or paths. Counts buffer locally; network sends
// piggyback on commands that run long anyway (quick commands only append to
// the local buffer at exit, costing nothing).
// install/uninstall are absent on purpose: the installer flushes at its own
// end, AFTER its consent prompt — a flush here would fire the first-run
// notice before the user ever sees the toggle.
const TELEMETRY_FLUSH_COMMANDS = new Set(['init', 'uninit', 'index', 'sync', 'upgrade']);
program.hook('preAction', (_thisCommand, actionCommand) => {
  try {
    // The detached daemon re-invokes `serve --mcp` internally — not a user action.
    if (process.env.CODEGRAPH_DAEMON_INTERNAL) return;
    const name = actionCommand.name();
    if (name === 'telemetry') return; // managing telemetry is not usage
    getTelemetry().recordUsage('cli_command', name, true);
    if (TELEMETRY_FLUSH_COMMANDS.has(name)) getTelemetry().maybeFlush();
  } catch {
    /* telemetry must never break the CLI */
  }
});

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Resolve project path from argument or current directory
 * Walks up parent directories to find nearest initialized CodeGraph project
 * (must have .codegraph/codegraph.db, not just .codegraph/lessons.db)
 */
function resolveProjectPath(pathArg?: string): string {
  const absolutePath = path.resolve(pathArg || process.cwd());

  // An external index whose folder is missing still marks its project: the
  // command says so there, instead of answering from a project above it.
  const isProject = (dir: string): boolean => isInitialized(dir) || missingIndexMessage(dir) !== null;

  // If exact path is initialized (has codegraph.db), use it
  if (isProject(absolutePath)) {
    return absolutePath;
  }

  // Walk up to find nearest parent with CodeGraph initialized
  // Note: findNearestCodeGraphRoot finds any .codegraph folder, but we need one with codegraph.db
  let current = absolutePath;
  const root = path.parse(current).root;

  while (current !== root) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;

    if (isProject(current)) {
      return current;
    }
  }

  // Not found - return original path (will fail later with helpful error)
  return absolutePath;
}

type UninitTarget = {
  projectPath: string;
  indexDir: string;
  projectIdentity: string;
  entryIdentity: string;
  entryIsLink: boolean;
  directoryIdentity: string;
  databaseIdentity: string;
};

function uninitFileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function uninitStat(file: string, allowNonDirectory = false): fs.BigIntStats | undefined {
  try {
    return fs.statSync(file, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (allowNonDirectory && code === 'ENOTDIR')) return;
    throw new Error(`Could not inspect ${file}. Check access and retry.`, { cause: err });
  }
}

/** Throws when a folder below the project chosen may be having its index built. */
function assertNoBuildBelow(skipped: string[]): void {
  for (const descendantDir of skipped) {
    const marker = path.join(descendantDir, 'rebuild.pid');
    try {
      // Presence is enough to make fallback ambiguous. Never open a
      // marker, which may be a link, pipe or device.
      fs.lstatSync(marker);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw new Error(`Could not inspect ${marker}. Check access and retry.`, { cause: err });
    }
    throw new Error(
      `An index build may be in progress in ${path.dirname(descendantDir)} (marker: ${marker}). ` +
      'Retry when it finishes or run uninit from the intended project root.'
    );
  }
}

/** {@link UninitTarget} of a project on record; what can't be looked at has an empty identity. */
function recordedUninitTarget(projectPath: string): UninitTarget {
  const indexDir = getCodeGraphDir(projectPath);
  const look = (file: string, follow = true): fs.BigIntStats | undefined => {
    try {
      return follow ? fs.statSync(file, { bigint: true }) : fs.lstatSync(file, { bigint: true });
    } catch {
      return undefined;
    }
  };
  const identity = (stat: fs.BigIntStats | undefined): string => (stat ? uninitFileIdentity(stat) : '');
  const entry = look(indexDir, false);
  return {
    projectPath, indexDir,
    projectIdentity: identity(look(projectPath)),
    entryIdentity: identity(entry), entryIsLink: entry?.isSymbolicLink() ?? false,
    directoryIdentity: identity(look(indexDir)), databaseIdentity: identity(look(path.join(indexDir, 'codegraph.db'))),
  };
}

/**
 * Destructive commands cannot use the read lookup's best-effort absence check.
 * Keep skipped directories to check for rebuild markers only below the target.
 * The second lookup is bounded by the original target.
 */
function findUninitTarget(startPath: string, stopPath = path.parse(startPath).root): UninitTarget | undefined {
  const skipped: string[] = [];
  for (let current = startPath; ; current = path.dirname(current)) {
    // A project on record is never walked past: its index is elsewhere, or
    // nowhere to be found.
    if (classifyRecord(current).kind !== 'none') {
      assertNoBuildBelow(skipped);
      return recordedUninitTarget(current);
    }

    const wslFallback = !process.env.CODEGRAPH_DIR?.trim() && isWslWindowsDrive(current);
    const preferredDir = path.join(current, wslFallback ? WSL_CODEGRAPH_DIR : codeGraphDirName());
    const preferredStat = uninitStat(preferredDir, true);
    // A legacy WSL index may disappear from its usual lookup during rebuild.
    const checkLegacy = wslFallback && !preferredStat?.isDirectory();
    const indexDir = checkLegacy ? path.join(current, DEFAULT_CODEGRAPH_DIR) : preferredDir;
    const directory = checkLegacy ? uninitStat(indexDir, true) : preferredStat;

    if (directory?.isDirectory()) {
      const project = uninitStat(current);
      let entry: fs.BigIntStats | undefined;
      try {
        // Cleanup unlinks a directory link and removes CodeGraph's files from a
        // real directory. Both can still point the schema probe at the same DB.
        entry = fs.lstatSync(indexDir, { bigint: true, throwIfNoEntry: false });
      } catch (err) {
        throw new Error(`Could not inspect ${indexDir}. Check access and retry.`, { cause: err });
      }
      if (!project?.isDirectory() || !entry || (!entry.isSymbolicLink() && !entry.isDirectory())) {
        throw new Error('The CodeGraph index selected for removal changed. Retry from the intended project root.');
      }

      const database = path.join(indexDir, 'codegraph.db');
      const stat = uninitStat(database);
      if (stat) {
        const schema = inspectCodeGraphRemovalSchema(database, stat);
        if (schema === 'unknown') throw new Error(`Could not inspect ${database}. Check access and retry.`);
        if (schema === 'unverified') {
          throw new UninitVerificationError(`Could not verify ${database} as a CodeGraph index. Removal cancelled.`);
        }
        if (schema === 'schema') {
          assertNoBuildBelow(skipped);
          return {
            projectPath: current, indexDir,
            projectIdentity: uninitFileIdentity(project),
            entryIdentity: uninitFileIdentity(entry), entryIsLink: entry.isSymbolicLink(),
            directoryIdentity: uninitFileIdentity(directory), databaseIdentity: uninitFileIdentity(stat),
          };
        }
      }
    }

    skipped.push(indexDir);
    if (checkLegacy) skipped.push(preferredDir);
    if (current === stopPath) return;
  }
}

/**
 * Throws unless what was chosen, and shown, still is what is there. Once the
 * project is `held` its data folder has been written into, which moves its birth
 * time where Node reports the change time as one: compare what it is.
 */
function assertUninitTarget(startPath: string, target: UninitTarget, held = false): void {
  const current = findUninitTarget(startPath, target.projectPath);
  const folder = (identity: string): string => (held ? identity.split(':', 2).join(':') : identity);
  if (!current || current.projectPath !== target.projectPath || current.indexDir !== target.indexDir ||
    current.projectIdentity !== target.projectIdentity ||
    folder(current.entryIdentity) !== folder(target.entryIdentity) || current.entryIsLink !== target.entryIsLink ||
    folder(current.directoryIdentity) !== folder(target.directoryIdentity) ||
    current.databaseIdentity !== target.databaseIdentity) {
    throw new Error('The CodeGraph index selected for removal changed. Retry from the intended project root.');
  }
}

/**
 * What became of each data folder `uninit` acted on, past the line that says it
 * removed. `emptiedTarget`: the link inside led to a folder that was emptied.
 */
function reportRemovedFolders(removed: RemovedIndex[], emptiedTarget: boolean): void {
  for (const folder of removed) {
    if (folder.missing) {
      info(`Removed the record of ${folder.dir}, which could not be found; nothing in it was removed.`);
      continue;
    }
    if (folder.notEmptied) {
      warn(folder.notEmptied);
      continue;
    }
    if (removed.length > 1 && !folder.link) info(`Removed CodeGraph's files in ${folder.dir}`);
    if (folder.userState.length > 0) {
      info(`${folder.userState.join(', ')} in ${folder.dir} belong to CodeGraph's per-user state and stay`);
    }
    if (folder.link) {
      info(`Removed the link ${folder.dir}${emptiedTarget ? '.' : '; the folder it pointed to is as it was.'}`);
    } else if (folder.remaining.length > 0) {
      warn(`Kept ${folder.dir}: CodeGraph did not create ${folder.remaining.join(', ')}`);
    }
  }
}

class UninitCleanupError extends Error {}

/**
 * Remove the index chosen, claimed against builds and servers for as long (see
 * `CodeGraph.removeIndex`). No server is stopped or made to step aside for it.
 */
async function removeUninitTarget(
  startPath: string,
  target: UninitTarget,
  plan: RemovalPlan,
  emptiedTarget: boolean
): Promise<RemovedIndex[]> {
  const { default: CodeGraph } = await loadCodeGraph();
  assertUninitTarget(startPath, target);
  const directory = fs.realpathSync(target.indexDir);
  const stat = fs.statSync(directory, { bigint: true });
  if (uninitFileIdentity(stat) !== target.directoryIdentity) {
    throw new Error('The CodeGraph index selected for removal changed. Retry from the intended project root.');
  }

  const databaseName = 'codegraph.db';
  const database = path.join(directory, databaseName);
  const hadDatabase = fs.existsSync(database);
  let claimed = false;
  let removed: RemovedIndex[];
  try {
    removed = CodeGraph.removeIndex(target.projectPath, plan, () => {
      // Recheck identity and schema under both locks. A rebuild or schema
      // change may have finished between confirmation and the claim.
      assertUninitTarget(startPath, target, true);
      claimed = true;
    });
  } catch (err) {
    const databaseRemoved = claimed && hadDatabase && !fs.existsSync(database);
    if (!databaseRemoved) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new UninitCleanupError(`The selected CodeGraph index was removed, but its directory could not be cleared. ${detail}`);
  }
  // A new init can start as soon as the slot is released. What it created by
  // then, or anything else that arrived, keeps the folder.
  const detail = removed.flatMap((folder) => folder.warning ?? []).join(' ');
  if (detail) {
    // The other folder may have something to say too.
    reportRemovedFolders(removed.map((folder) => ({ ...folder, warning: undefined })), emptiedTarget);
    throw new UninitCleanupError(`The selected CodeGraph index was removed, but its directory could not be cleared. ${detail}`);
  }
  return removed;
}

/**
 * The project `move` acts on: the exact folder while anything of
 * its own index is left in it, so that finishing an interrupted run never
 * reaches the index of a project above. A record stops the way up too, whatever
 * state its folder is in; one that can't be read refuses, also with an index
 * inside the project, since what it names can't be told.
 */
function ownOrNearestProject(pathArg: string | undefined): string {
  const exact = path.resolve(pathArg || process.cwd());
  const project = hasRemovableIndex(exact) ? exact : nearestProject(exact) ?? exact;
  refuseUnreadableRecord(project);
  return project;
}

/** The first folder from `from` up that has an index or a record. */
function nearestProject(from: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (isInitialized(dir) || classifyRecord(dir).kind !== 'none') return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

/** Throws when the record of `project` can't be read: nothing is removed or moved past it. */
function refuseUnreadableRecord(project: string): void {
  const record = classifyRecord(project);
  if (record.kind !== 'unreadable') return;
  let way: string;
  if (record.file === indexRecordsDir()) {
    way = 'Restore access to it, then run the command again.';
  } else {
    // Without its record and with no index inside, a rerun would go on up.
    const above = hasRemovableIndex(project) || project === path.dirname(project) ? null : nearestProject(path.dirname(project));
    way = above
      ? `Repair it, then run the command again. If you delete it instead, ${project} is no longer registered, ` +
        `and the command run again would act on the project above it, ${above}.`
      : 'Repair or delete it, then run the command again.';
  }
  throw new Error(`${unreadableRecordMessage(project, record)}\nNothing was removed or moved. ${way}`);
}

function notInitializedMessage(projectPath: string): string {
  return missingIndexMessage(projectPath) ?? withRelinkHint(`CodeGraph not initialized in ${projectPath}`, projectPath);
}

/** The record of this project's external index can't be used: say so. */
function indexRecordProblem(projectPath: string): string | null {
  return indexRecordProblemMessage(projectPath);
}

/** `errors.log` as a message names it. */
function errorLogName(projectPath: string): string {
  const { dir, external } = locateDataDir(projectPath);
  return external ? path.join(dir, 'errors.log') : '.codegraph/errors.log';
}

/**
 * Format a number with commas
 */
function formatNumber(n: number): string {
  return n.toLocaleString();
}

/**
 * Format duration in milliseconds to human readable
 */
function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds.toFixed(0)}s`;
}

// Shimmer progress renderer (runs in a worker thread for smooth animation)
// Imported at top of file from '../ui/shimmer-progress'

/**
 * Create a plain-text progress callback for --verbose mode.
 * No animations, no ANSI tricks — just timestamped lines to stdout.
 */
function createVerboseProgress(): (progress: { phase: string; current: number; total: number; currentFile?: string }) => void {
  let lastPhase = '';
  let lastPct = -1;
  const startTime = Date.now();

  return (progress) => {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    if (progress.phase !== lastPhase) {
      lastPhase = progress.phase;
      lastPct = -1;
      console.log(`[${elapsed}s] Phase: ${progress.phase}`);
    }

    if (progress.total > 0) {
      const pct = Math.floor((progress.current / progress.total) * 100);
      // Log every 5% to keep output manageable
      if (pct >= lastPct + 5 || progress.current === progress.total) {
        lastPct = pct;
        console.log(`[${elapsed}s]   ${progress.current}/${progress.total} (${pct}%)${progress.currentFile ? ` ${getGlyphs().dash} ${progress.currentFile}` : ''}`);
      }
    } else if (progress.current > 0) {
      // Scanning phase (no total yet) — log periodically
      if (progress.current % 1000 === 0 || progress.current === 1) {
        console.log(`[${elapsed}s]   ${formatNumber(progress.current)} files found`);
      }
    }
  };
}

/**
 * Print success message
 */
function success(message: string): void {
  console.log(chalk.green(getGlyphs().ok) + ' ' + message);
}

/**
 * Print error message
 */
function error(message: string): void {
  console.error(chalk.red(getGlyphs().err) + ' ' + message);
}

/**
 * Print info message
 */
function info(message: string): void {
  console.log(chalk.blue(getGlyphs().info) + ' ' + message);
}

/**
 * Print warning message
 */
function warn(message: string): void {
  console.log(chalk.yellow(getGlyphs().warn) + ' ' + message);
}

/**
 * Open a project's index for a command that only reads it: `query`,
 * `explore`, `node`, the prompt hook and the rest (#2913).
 *
 * Opened read-write, the index runs the writer's repairs: migrations, the
 * rebuild of the indexes and search triggers an interrupted bulk load left
 * out, and WAL maintenance. While `codegraph index` or a sync writes in
 * another process, those repairs recreate the indexes its bulk load dropped,
 * and its next write fails with SQLITE_BUSY_SNAPSHOT, "database is locked".
 * Read-only, a command leaves all of that to the writer, as `status` does
 * since #2930; an index an older release built is read as it is (see
 * QueryBuilder.hasSchema).
 *
 * During a rebuild the answer comes from a graph still being built, so the
 * command says so, on stderr to keep a `--json` answer parseable.
 */
async function openIndexToRead(projectPath: string): Promise<import('../index').CodeGraph> {
  const { default: CodeGraph } = await loadCodeGraph();
  const cg = await CodeGraph.open(projectPath, { readOnly: true });
  const { isRebuildInProgress } = await import('../mcp/writer-lock');
  if (isRebuildInProgress(projectPath)) {
    console.error(`${chalk.yellow(getGlyphs().warn)} An index rebuild ("codegraph index") is running in another process — this answer comes from the part of the index it has rebuilt so far.`);
  }
  return cg;
}

/**
 * Say which files of an answer changed on disk after they were last indexed
 * (#3260). A CLI answer comes straight from the index with no watcher behind
 * it, so the line numbers of an edited file can point at other code; `node`
 * and `explore` already flag such a file, and `callers`, `callees` and
 * `impact` say it too. Under `--json` the warning goes to stderr, as the
 * rebuild notice does, so stdout stays parseable; the answer lists the files
 * as `changedOnDisk`.
 */
function warnChangedOnDisk(changed: string[], json: boolean | undefined): void {
  if (changed.length === 0) return;
  const named = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
  const message = changed.length === 1
    ? `${named} changed on disk after it was last indexed, so line numbers from it may be off. Run "codegraph sync" to update the index.`
    : `${changed.length} files changed on disk after they were last indexed (${named}), so line numbers from them may be off. Run "codegraph sync" to update the index.`;
  if (json) console.error(`${chalk.yellow(getGlyphs().warn)} ${message}`);
  else warn(message);
}

/** "not found" (+ optional did-you-mean) when no exact symbol matches. */
function formatSymbolNotFound(symbol: string, fuzzyNames: string[]): string {
  const suggestions = [...new Set(fuzzyNames.filter((n) => n !== symbol))].slice(0, 3);
  if (suggestions.length === 0) return `Symbol "${symbol}" not found`;
  return `Symbol "${symbol}" not found — did you mean: ${suggestions.join(', ')}?`;
}

/** Compact node shape retained by the CLI's existing JSON lists. */
function cliNode(node: Node) {
  return { name: node.name, kind: node.kind, filePath: node.filePath, startLine: node.startLine };
}

/** Call-site lines `codegraph callers` prints for one caller; `--json` lists them all. */
const CLI_CALL_SITES_SHOWN = 10;

/** Attribute a group's edges to every overload of this definition. */
function cliDefinition(group: Node[]) {
  const head = group[0]!;
  return {
    definition: { ...cliNode(head), id: head.id, qualifiedName: head.qualifiedName, language: head.language },
    roots: group.map((node) => node.id),
  };
}

type IndexResult = {
  success: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  nodesCreated: number;
  edgesCreated: number;
  errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>;
  durationMs: number;
  filesSkippedUnsupported?: number;
  topUnsupportedExtensions?: { ext: string; count: number }[];
};

/**
 * Print indexing results using clack log methods
 */
function printIndexResult(clack: typeof import('@clack/prompts'), result: IndexResult, projectPath?: string): void {
  const hasErrors = result.filesErrored > 0;
  const parseWarnings = result.errors.filter((e) => e.code === 'parse_error' && e.severity === 'warning');

  // Surface non-file-level failures (e.g. lock-acquisition failure
  // when another indexer is running) before the file-count branches.
  // Without this the CLI falls through to "No files found to index",
  // which is actively misleading — the index DID run, it just couldn't
  // get the lock.
  //
  // If success is false but no severity:'error' entry exists in
  // `result.errors` (degenerate case — shouldn't happen in practice
  // but worth guarding because the result shape is plumbed through
  // multiple call sites), fall back to a generic message rather than
  // continuing to the misleading "No files found" branch or throwing.
  if (!result.success && !hasErrors && result.filesIndexed === 0) {
    const generic = result.errors.find((e) => e.severity === 'error');
    clack.log.error(generic?.message ?? `Indexing failed ${getGlyphs().dash} no further details available`);
    return;
  }

  if (result.filesIndexed > 0) {
    if (hasErrors) {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files (${formatNumber(result.filesErrored)} could not be parsed)`);
    } else {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files`);
    }
    clack.log.info(`${formatNumber(result.nodesCreated)} nodes, ${formatNumber(result.edgesCreated)} edges in ${formatDuration(result.durationMs)}`);
    // Warning-only parse failures keep indexing successful, but must be visible.
    for (const warning of parseWarnings) {
      clack.log.warn(warning.message);
    }
    // A PARTIAL index (files silently dropped mid-pipeline) must not pass
    // as a clean run — it's the difference between "indexed the repo" and
    // "indexed most of the repo, quietly". Only the completeness
    // reconciliation warning; per-file extractor warnings stay in the
    // error-code summary below.
    for (const w of result.errors.filter((e) => e.code === 'index_partial')) {
      clack.log.warn(w.message);
    }
    // Files salvaged from comment-stripped source after repeated parser
    // failures are indexed but possibly incomplete — say so here, or the run
    // reads as fully clean and the index quietly disagrees with a later
    // re-parse of the same bytes (#1565).
    // Files over the size limit are stored without being parsed. That is on
    // purpose, and it used to be silent: "Indexed 1,678 files" with one of
    // them, 37,000 lines of hand-written source, holding no symbol at all.
    const oversize = describeOversizeFiles(
      result.errors
        .filter((e) => e.code === 'size_exceeded' && e.filePath)
        .map((e) => ({ path: e.filePath!, size: Number(/\((\d+) > \d+\)/.exec(e.message)?.[1] ?? 0) })),
    );
    if (oversize) clack.log.warn(oversize);
    const salvaged = result.errors.filter((e) => e.code === 'salvaged_stripped');
    if (salvaged.length > 0) {
      const sample = salvaged.slice(0, 3).map((e) => e.filePath).filter(Boolean).join(', ');
      const more = salvaged.length > 3 ? ', ...' : '';
      clack.log.warn(`${formatNumber(salvaged.length)} file(s) indexed from comment-stripped source after repeated parse failures ${getGlyphs().dash} symbols may be incomplete (${sample}${more})`);
    }
  } else if (hasErrors) {
    clack.log.error(`Indexing failed ${getGlyphs().dash} all ${formatNumber(result.filesErrored)} files had errors`);
  } else if (result.filesSkippedUnsupported) {
    // A project CodeGraph has no grammar for used to be indistinguishable from
    // an empty one: same message, same `complete` state, same exit 0. Say which
    // files were there and that the graph is empty on purpose, so nobody — and
    // no agent trusting the graph — reads silence as "this code doesn't exist"
    // (#1502).
    const top = (result.topUnsupportedExtensions ?? [])
      .map(e => `${e.ext} (${formatNumber(e.count)})`)
      .join(', ');
    clack.log.warn(
      `No supported source files found ${getGlyphs().dash} ${formatNumber(result.filesSkippedUnsupported)} file(s) present, none in a language CodeGraph indexes`
      + (top ? `: ${top}` : '')
    );
    clack.log.info('CodeGraph is inactive for this workspace — searches will return nothing. Use your own file tools here.');
  } else {
    clack.log.warn('No files found to index');
  }

  if (hasErrors) {
    const errorsByCode = new Map<string, number>();
    for (const err of result.errors) {
      if (err.severity === 'error') {
        const code = err.code || 'unknown';
        errorsByCode.set(code, (errorsByCode.get(code) || 0) + 1);
      }
    }

    const codeLabels: Record<string, string> = {
      parse_error: 'files failed to parse',
      read_error: 'files could not be read',
      size_exceeded: 'files exceeded size limit',
      path_traversal: 'blocked paths',
      unsupported_language: 'unsupported language',
      parser_error: 'parser initialization failures',
    };

    const breakdown = Array.from(errorsByCode)
      .map(([code, count]) => `${formatNumber(count)} ${codeLabels[code] || code}`)
      .join('\n');
    clack.note(breakdown, 'Error breakdown');

    if (projectPath) {
      writeErrorLog(projectPath, result.errors);
      clack.log.info(`See ${errorLogName(projectPath)} for details`);
    }

    if (result.filesIndexed > 0) {
      clack.log.info(`The index is fully usable ${getGlyphs().dash} only the failed files are missing.`);
    }
  } else if (projectPath) {
    // No hard errors. Salvaged-file warnings still belong in the log — it
    // carries the per-file detail behind the one-line summary above.
    if (result.errors.some((e) => e.code === 'salvaged_stripped')) {
      writeErrorLog(projectPath, result.errors);
      clack.log.info(`See ${errorLogName(projectPath)} for details`);
    } else {
      const logPath = path.join(getCodeGraphDir(projectPath), 'errors.log');
      if (fs.existsSync(logPath)) {
        fs.unlinkSync(logPath);
      }
    }
  }
}

/**
 * When an `init`/`index` produced an EMPTY graph and the reason is that the
 * project's own `.gitignore` excludes nested git repositories — the "super-repo
 * gitignores its child repos" layout (#1156), where `init` at the parent
 * correctly indexes ~nothing while `init` inside each child works — name those
 * repos and offer to index them. An interactive terminal gets a yes/no prompt
 * that writes `includeIgnored` to codegraph.json and re-indexes; a
 * non-interactive run just prints the one-line opt-in snippet. The caller gates
 * this on `nodesCreated === 0`, so a project that DID index real content is
 * never nagged about the gitignored reference clones it deliberately keeps out
 * (#970, #1065). Best-effort throughout: detection never breaks the command.
 */
async function offerIndexIgnoredRepos(
  clack: typeof import('@clack/prompts'),
  projectPath: string,
  reindex: () => Promise<IndexResult>,
  opts: { interactive: boolean },
): Promise<IndexResult | undefined> {
  let repos: string[];
  let patterns: string[];
  try {
    const { findUnindexedIgnoredRepos, includeIgnoredPatternFor } = await import('../extraction');
    repos = findUnindexedIgnoredRepos(projectPath);
    patterns = repos.map(includeIgnoredPatternFor);
  } catch {
    return; // detection is advisory — never let it break the command
  }
  if (repos.length === 0) return;

  const { PROJECT_CONFIG_FILENAME } = await import('../project-config');
  const isOne = repos.length === 1;
  const SHOWN = 6;
  const names = repos.slice(0, SHOWN).map((r) => r.replace(/\/$/, ''));
  const extra = repos.length > SHOWN ? ` (+${formatNumber(repos.length - SHOWN)} more)` : '';
  const snippet = `{ "includeIgnored": [${patterns.map((p) => JSON.stringify(p)).join(', ')}] }`;

  clack.log.warn(
    `Your .gitignore excludes ${isOne ? 'a nested git repository' : `${formatNumber(repos.length)} nested git repositories`} here, ` +
    `so ${isOne ? 'it was' : 'they were'} not indexed: ${names.join(', ')}${extra}.`,
  );

  const manualHint = () => {
    clack.log.info(
      `If ${isOne ? "it's" : "they're"} your code, add ${isOne ? 'it' : 'them'} to ${PROJECT_CONFIG_FILENAME} and re-index:`,
    );
    clack.log.info(`  ${snippet}`);
  };

  if (!opts.interactive || !process.stdin.isTTY) {
    manualHint();
    return;
  }

  const yes = await clack.confirm({
    message: `Index ${isOne ? 'it' : `these ${formatNumber(repos.length)}`} now? Adds ${isOne ? 'it' : 'them'} to ${PROJECT_CONFIG_FILENAME}.`,
    initialValue: true,
  });
  if (clack.isCancel(yes) || !yes) {
    manualHint();
    return;
  }

  let added: number;
  try {
    const { addIncludeIgnoredPatterns } = await import('../project-config');
    added = addIncludeIgnoredPatterns(projectPath, patterns);
  } catch (err) {
    clack.log.error(`Could not update ${PROJECT_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
    manualHint();
    return;
  }
  clack.log.success(`Added ${formatNumber(added)} ${added === 1 ? 'entry' : 'entries'} to ${PROJECT_CONFIG_FILENAME} ${getGlyphs().dash} re-indexing…`);

  const result = await reindex();
  printIndexResult(clack, result, projectPath);
  return result;
}

/**
 * Write detailed error log to .codegraph/errors.log
 */
function writeErrorLog(projectPath: string, errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>): void {
  const cgDir = getCodeGraphDir(projectPath);
  if (!fs.existsSync(cgDir)) return;

  const logPath = path.join(cgDir, 'errors.log');

  // Group errors by file path
  const errorsByFile = new Map<string, Array<{ message: string; code?: string }>>();
  const noFileErrors: Array<{ message: string; code?: string }> = [];

  for (const err of errors) {
    if (err.severity !== 'error') continue;
    if (err.filePath) {
      let list = errorsByFile.get(err.filePath);
      if (!list) {
        list = [];
        errorsByFile.set(err.filePath, list);
      }
      list.push({ message: err.message, code: err.code });
    } else {
      noFileErrors.push({ message: err.message, code: err.code });
    }
  }

  const lines: string[] = [
    `CodeGraph Error Log - ${new Date().toISOString()}`,
    `${errorsByFile.size} files with errors`,
    '',
  ];

  for (const [filePath, fileErrors] of errorsByFile) {
    for (const err of fileErrors) {
      lines.push(`${filePath}: ${err.message}`);
    }
  }

  for (const err of noFileErrors) {
    lines.push(err.message);
  }

  fs.writeFileSync(logPath, lines.join('\n') + '\n');
}

/**
 * Telemetry for a completed full index (see TELEMETRY.md). The bounded flush
 * keeps init/index responsive (these commands just ran for seconds anyway)
 * while delivering the event promptly.
 */
async function recordIndexTelemetry(
  cg: { getStats(): { filesByLanguage: Record<string, number> }; getBackend(): string },
  result: IndexResult,
): Promise<void> {
  recordIndexEvent(cg, result);
  await getTelemetry().flushNow();
}

// =============================================================================
// Commands
// =============================================================================

function gitignoreMetadata(projectPath: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(path.join(getCodeGraphDir(projectPath), '.gitignore'), { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** `init --local-only`: make the project's `.gitignore` ignore itself, and say what happened. */
function applyLocalOnlyGitignore(
  clack: { log: { success(message: string): void; info(message: string): void; warn(message: string): void } },
  projectPath: string,
  beforeRepair: fs.BigIntStats | undefined,
  result?: LocalOnlyGitignoreResult,
): void {
  if (locateDataDir(projectPath).external) {
    clack.log.info("The index is outside the project, so there is nothing of CodeGraph's in it to keep out of git.");
    return;
  }
  result ??= makeGitignoreLocalOnly(projectPath);
  const file = `${path.basename(getCodeGraphDir(projectPath))}/.gitignore`;
  switch (result) {
    case 'written':
      clack.log.success(`${file} now ignores itself, so nothing of CodeGraph's shows in git.`);
      break;
    case 'unchanged':
      clack.log.info(`${file} already ignores itself.`);
      break;
    case 'customized':
      clack.log.warn(`Left ${file} as it is because it has your own rules. A lone * in it would keep the whole folder out of git.`);
      break;
    case 'linked':
      clack.log.warn(`Left ${file} as it is because it is a link. Index files may still appear in git status.`);
      break;
    case 'tracked': {
      // The normal init/open path still restores a missing or stale default.
      const afterRepair = gitignoreMetadata(projectPath);
      if (beforeRepair && afterRepair &&
          beforeRepair.dev === afterRepair.dev && beforeRepair.ino === afterRepair.ino &&
          beforeRepair.size === afterRepair.size &&
          beforeRepair.mtimeNs === afterRepair.mtimeNs && beforeRepair.ctimeNs === afterRepair.ctimeNs) {
        clack.log.warn(`Left ${file} as it is because it is committed to this repository, so changing it would show up in git.`);
      } else {
        clack.log.warn(`Skipped local-only conversion of ${file} because Git tracks it.`);
      }
      break;
    }
  }
}

/**
 * What `status` and `init` say about an index whose last run didn't end well:
 * null for a complete index, and for one another process is rebuilding right
 * now, whose `indexing` is that run's own, not an interrupted one's.
 */
function unfinishedIndexWarning(indexState: string | null, rebuildInProgress: boolean): string | null {
  if (rebuildInProgress) return null;
  switch (indexState) {
    case 'indexing':
      return 'The last index run never finished (killed mid-index?) — the index is truncated. Re-run "codegraph index".';
    case 'partial':
      return 'The last index run silently dropped files — the index is partial. Re-run "codegraph index".';
    case 'failed':
      return 'The last index run failed — results may be incomplete. Re-run "codegraph index".';
    default:
      return null;
  }
}

/**
 * How the last index run of an initialized project ended, read the way
 * `status` reads it: read-only, and with a rebuild running in another process
 * told apart from a run that died. An index that can't be opened reads as
 * finished, so `init` says what it always said.
 */
async function readLastIndexRun(projectPath: string): Promise<{ unfinished: string | null; rebuildInProgress: boolean }> {
  const { isRebuildInProgress } = await import('../mcp/writer-lock');
  const rebuildInProgress = isRebuildInProgress(projectPath);
  let indexState: string | null = null;
  try {
    const { default: CodeGraph } = await loadCodeGraph();
    const cg = await CodeGraph.open(projectPath, { readOnly: true });
    try {
      indexState = cg.getIndexState();
    } finally {
      cg.destroy();
    }
  } catch { /* unreadable index: nothing to add */ }
  return { unfinished: unfinishedIndexWarning(indexState, rebuildInProgress), rebuildInProgress };
}

/**
 * The `init` flow — shared by `codegraph init` and `codegraph install --init`
 * (#1578): refuse an unsafe root, create `.codegraph/`, build the initial
 * index under supervision, then the post-index offers. `yes` makes every
 * offer non-interactive (defaults only), so a container / CI bootstrap never
 * blocks on a prompt. An unsafe root sets `process.exitCode = 1` and returns
 * (no `--force` is implied by any caller); an index failure exits 1.
 */
async function runInit(
  projectPath: string,
  options: { index?: boolean; force?: boolean; verbose?: boolean; yes?: boolean; localOnly?: boolean; external?: boolean; indexDir?: string },
): Promise<void> {
  const clack = await importESM('@clack/prompts');

  clack.intro('Initializing CodeGraph');

  let release: (() => void) | null = null;
  try {
    // Refuse to index your home directory / a filesystem root — it pulls in
    // caches, other projects, and your whole tree (a multi-GB index + watcher
    // churn, and on pre-1.0 macOS a machine-crashing fd blowup, #845).
    const unsafe = unsafeIndexRootReason(projectPath);
    if (unsafe && !options.force) {
      clack.log.error(`Refusing to initialize in ${projectPath} — it looks like ${unsafe}.`);
      clack.log.info('Run this inside a specific project directory, or pass --force if you really mean to index everything under it.');
      clack.outro('');
      process.exitCode = 1;
      return;
    }

    const external = options.external || options.indexDir !== undefined;
    if (external && options.localOnly) {
      clack.log.error('--local-only is for an index inside the project; it cannot be combined with --external or --index-dir.');
      clack.outro('');
      process.exitCode = 1;
      return;
    }
    // Past a record that can't be read, `init` would build beside the index it
    // names, or register another over it. An index inside goes on working.
    const record = classifyRecord(projectPath);
    if (record.kind === 'unreadable' && record.file !== indexRecordsDir() &&
        (external || locateDataDir(projectPath).unreadable)) {
      throw new Error(unreadableRecordRefusal(projectPath, record, 'Nothing was changed.'));
    }

    // Loaded only when asked for: plain `init` needs none of it.
    const places = external ? await import('../external-index') : null;
    // Also checks `--index-dir`: a bad one is reported whatever state the index is in.
    const asked = places?.externalIndexPlace(projectPath, { indexDir: options.indexDir }).folder;
    const optIn = async (): Promise<void> => {
      const { optInExternalIndex } = await import('../external-index');
      for (const warning of optInExternalIndex(projectPath, { indexDir: options.indexDir }).warnings) {
        clack.log.warn(warning);
      }
    };
    const recordProblem = external ? null : indexRecordProblem(projectPath);
    if (recordProblem) clack.log.warn(recordProblem);

    const ignoreBeforeRepair = options.localOnly ? gitignoreMetadata(projectPath) : undefined;
    // On a Windows drive under WSL a record wins over `.codegraph`, so an index there stops no opt-in.
    const found = locateDataDir(projectPath);
    const optsInBeside = external && !found.external && recordWinsOver(projectPath, path.basename(found.dir));
    if (!optsInBeside && isInitialized(projectPath)) {
      if (external && found.external) {
        await optIn(); // refuses another place
      } else if (places && asked !== undefined) {
        const option = places.placeOption(options.indexDir, asked);
        const recorded = findIndexRecord(projectPath)?.record?.folder;
        let next = `To move it outside the project, run "codegraph move ${option}" in ${projectPath}.`;
        if (recorded !== undefined && !places.isRecordedPlace(recorded, asked)) {
          next = `The project is also registered with an index in ${recorded}. ${places.otherPlaceAdvice(projectPath, recorded, option)}`;
        } else if (!found.external && isWindowsSharedDir(projectPath, path.basename(found.dir))) {
          // Only `CODEGRAPH_DIR` leads here, and no move takes an index out of that folder.
          next = recorded !== undefined
            ? `Unset CODEGRAPH_DIR to use the index registered in ${recorded}.`
            : `To build an index for WSL outside the project, unset CODEGRAPH_DIR, then run "codegraph init ${option}" in ${projectPath}.`;
        }
        clack.log.warn(`init does not move an existing index: it stays in ${found.dir}. ${next}`);
      }
      if (found.external) clack.log.info(`The index is in ${found.dir}, outside the project.`);

      // `.codegraph/` alone isn't a working index: a first run that was killed
      // or failed partway leaves it behind, and "Already initialized" then reads
      // like a setup that only needs a sync (#3228). Say how the last run ended,
      // as `status` does.
      const { unfinished, rebuildInProgress } = await readLastIndexRun(projectPath);
      if (unfinished) {
        clack.log.warn(`Initialized in ${projectPath}, but its index is incomplete.`);
        clack.log.warn(unfinished);
      } else {
        clack.log.warn(`Already initialized in ${projectPath}`);
        clack.log.info(rebuildInProgress
          ? 'An index rebuild ("codegraph index") is running in another process.'
          : 'Use "codegraph index" to re-index or "codegraph sync" to update');
      }
      if (options.localOnly) applyLocalOnlyGitignore(clack, projectPath, ignoreBeforeRepair);
      try {
        const { offerWatchFallback } = await import('../installer');
        // No git hooks unasked when the index is, or was asked to be, outside the project.
        await offerWatchFallback(clack, projectPath, { yes: options.yes, external: external || found.external });
      } catch { /* non-fatal */ }
      clack.outro('');
      return;
    }

    if (external) await optIn();
    if (hasForeignDbFile(projectPath)) {
      const dbFile = path.join(getCodeGraphDir(projectPath), 'codegraph.db');
      clack.log.error(`${dbFile} is not a SQLite database, so it cannot be rebuilt in place.`);
      clack.log.info('Move or delete that file, then run "codegraph init" again.');
      clack.outro('');
      process.exitCode = 1;
      return;
    }
    if (hasSchemalessDb(projectPath)) {
      clack.log.warn(`Found a codegraph.db without the codegraph schema in ${getCodeGraphDir(projectPath)} (left by an interrupted init?).`);
    }
    const { default: CodeGraph, getDatabasePath } = await loadCodeGraph();
    // The folder's .gitignore first, so the lock files below never show in git;
    // with --local-only the one that hides itself too, from the start.
    let localOnly: LocalOnlyGitignoreResult | undefined;
    if (options.localOnly && !locateDataDir(projectPath).external) {
      fs.mkdirSync(getCodeGraphDir(projectPath), { recursive: true });
      localOnly = makeGitignoreLocalOnly(projectPath);
    }
    prepareDataDirectory(projectPath);
    // Held from before the database exists until the index is whole: a server
    // that opened it in between repaired the indexes this run drops for its
    // bulk load, and the run failed with "database is locked".
    const { getWriterPidPath, rebuildHandoverWaitMs } = await import('../mcp/writer-lock');
    let deadline: number | null = null;
    for (;;) {
      try {
        release = await holdProjectForIndexing(projectPath);
        break;
      } catch (err) {
        // Two processes opting in at once both succeed: the second waits.
        if (!external || !(err instanceof Error) || err.message !== REBUILD_IN_PROGRESS) throw err;
        const waitMs = rebuildHandoverWaitMs();
        const lock = getWriterPidPath(projectPath, 'rebuild.pid');
        if (deadline === null) {
          deadline = Date.now() + waitMs;
          clack.log.info(`Waiting up to ${Math.round(waitMs / 1000)}s for the CodeGraph command that is indexing this project (lock ${lock}).`);
        } else if (Date.now() >= deadline) {
          throw new Error(
            `Another CodeGraph command is still indexing this project after ${Math.round(waitMs / 1000)}s (lock ${lock}). ` +
              'Run "codegraph status" to see how far it is.'
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    if (external && isInitialized(projectPath)) {
      release();
      // The one waited for may have died partway.
      const { unfinished } = await readLastIndexRun(projectPath);
      if (unfinished) {
        clack.log.warn(`Initialized in ${projectPath}, but its index is incomplete.`);
        clack.log.warn(unfinished);
        process.exitCode = 1;
      } else {
        clack.log.success(`Already initialized in ${projectPath}`);
      }
      clack.log.info(`The index is in ${getCodeGraphDir(projectPath)}, outside the project.`);
      clack.outro('');
      return;
    }
    const cg = await CodeGraph.init(projectPath, { index: false });
    clack.log.success(`Initialized in ${projectPath}`);
    if (options.localOnly) applyLocalOnlyGitignore(clack, projectPath, ignoreBeforeRepair, localOnly);
    // A fresh index on a Windows drive under WSL gets its own directory (#995).
    // It isn't the documented name, so say where it went and why.
    const location = locateDataDir(projectPath);
    const dataDir = path.basename(location.dir);
    if (location.external) {
      clack.log.info(`The index is in ${location.dir}, outside the project.`);
    } else if (dataDir !== codeGraphDirName()) {
      clack.log.info(
        `The index is in ${dataDir}/: this project is on a Windows drive, so WSL keeps its own index ` +
        `rather than share ${DEFAULT_CODEGRAPH_DIR}/ with CodeGraph on Windows. Set CODEGRAPH_DIR to choose the name yourself.`
      );
    }

    // Indexing runs by default now. The legacy -i/--index flag is still
    // accepted (so existing muscle memory and scripts don't break) but is a
    // no-op — initializing always builds the initial index.
    // Supervise the index: self-terminate if orphaned or wedged (#999).
    // The DB + WAL paths let the liveness watchdog tell a slow store on
    // degraded storage from a true wedge (#1231).
    // A closure so we can re-run the exact same supervised, progress-rendered
    // index if the user opts gitignored child repos in below (#1156).
    const dbPath = getDatabasePath(projectPath);
    const runIndex = async (): Promise<IndexResult> => {
      const supervision = installCommandSupervision('init', { progressPaths: [dbPath, `${dbPath}-wal`] });
      try {
        if (options.verbose) {
          return await cg.indexAll({ onProgress: createVerboseProgress(), verbose: true });
        }
        process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
        const progress = createShimmerProgress();
        const r = await cg.indexAll({ onProgress: progress.onProgress });
        await progress.stop();
        return r;
      } finally {
        supervision.stop();
      }
    };
    const result = await runIndex();
    printIndexResult(clack, result, projectPath);
    await recordIndexTelemetry(cg, result);

    // An empty graph at a git super-repo usually means `.gitignore` excludes
    // the child repos that hold the code — surface them and offer to opt in
    // rather than leaving the user with a silent 0-node "Done". (#1156)
    // Under --yes the offer prints its one-line opt-in snippet instead of
    // prompting (same as a non-TTY run).
    if (result.nodesCreated === 0) {
      await offerIndexIgnoredRepos(clack, projectPath, runIndex, { interactive: !options.yes });
    }
    cg.destroy();
    release();

    try {
      const { offerWatchFallback } = await import('../installer');
      await offerWatchFallback(clack, projectPath, { yes: options.yes, external: external || location.external });
    } catch { /* non-fatal */ }

    clack.outro('Done');
  } catch (err) {
    release?.();
    clack.log.error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/**
 * codegraph init [path]
 */
program
  .command('init [path]')
  .description('Initialize CodeGraph in a project directory and build the initial index')
  .option('-i, --index', 'Deprecated: indexing now runs by default; flag accepted for backward compatibility')
  .option('-f, --force', 'Initialize even if the path looks like your home directory or a filesystem root')
  .option('-v, --verbose', 'Show detailed worker lifecycle and memory info')
  .option('-y, --yes', 'Non-interactive: skip every prompt and take the defaults (for scripts / CI / container bootstraps)')
  .option('--local-only', 'Keep .codegraph/ out of git entirely: its .gitignore ignores itself too. Also converts an initialized project')
  .option('--external', 'Keep the index outside the project, in your local data folder; every command finds it there')
  .option('--index-dir <dir>', 'Keep the index outside the project, in a folder of its own under <dir> (implies --external)')
  .action(async (pathArg: string | undefined, options: { index?: boolean; force?: boolean; verbose?: boolean; yes?: boolean; localOnly?: boolean; external?: boolean; indexDir?: string }) => {
    await runInit(path.resolve(pathArg || process.cwd()), options);
  });

/**
 * codegraph uninit [path]
 */
program
  .command('uninit [path]')
  .description('Remove CodeGraph from a project: delete the files CodeGraph created in its index folder (saved trails included), then the folder if nothing else is in it')
  .option('-f, --force', 'Skip confirmation prompt')
  .action(async (pathArg: string | undefined, options: { force?: boolean }) => {
    const startPath = path.resolve(pathArg || process.cwd());

    try {
      const target = findUninitTarget(startPath);
      if (!target) {
        warn(`CodeGraph is not initialized in ${startPath}`);
        return;
      }
      const { projectPath } = target;
      refuseUnreadableRecord(projectPath);
      const plan = removalPlan(projectPath);
      const { inside, external } = plan;
      // Nothing of an index on either side: only the record is left to remove.
      const recordOnly =
        external && external.kind !== 'unreachable' && !hasRemovableIndex(projectPath) && holdsNothingOf(external.folder, projectPath)
          ? external.folder
          : null;
      if (!recordOnly && !hasRemovableIndex(projectPath)) {
        // Beside a database that is not CodeGraph's: refused with the ways out.
        if (external?.kind === 'foreign') assertRemovableIndex(projectPath);
        warn(external?.kind === 'unreachable'
          ? `${folderProblemMessage(projectPath, external)} Nothing was removed.`
          : `CodeGraph is not initialized in ${projectPath}`);
        return;
      }

      // A refusal comes before the question, not after a yes to it.
      if (!recordOnly) assertRemovableIndex(projectPath);

      // A link inside to the recorded folder itself: that folder does not stay.
      const emptiedTarget = inside !== null && external !== null && 'database' in external && !isKeptFolder(external) &&
        fs.lstatSync(inside).isSymbolicLink() && !fs.lstatSync(external.folder).isSymbolicLink() &&
        fs.realpathSync(inside) === fs.realpathSync(external.folder);

      if (!options.force) {
        // Confirm with user
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const emptying = (dir: string): string => `permanently delete CodeGraph's files in ${dir} (index, logs and saved trails)`;
        const what: string[] = [];
        if (inside) {
          what.push(fs.lstatSync(inside).isSymbolicLink()
            ? `remove the link ${inside}${emptiedTarget ? '' : '; the folder it points to stays'}`
            : emptying(inside));
        }
        if (external?.kind === 'unreachable') what.push(`keep ${external.folder} and its record, which can't be reached (${external.why})`);
        else if (external?.kind === 'missing') what.push(`remove the record of ${external.folder}, which can't be found`);
        else if (external && isKeptFolder(external)) {
          what.push(external.kind === 'foreign' && external.database
            ? `keep ${external.folder} and its record, which may not be this project's`
            : `remove the record of ${external.folder}, which holds no index of this project`);
        } else if (external) what.push(emptying(external.folder));
        const question = recordOnly
          ? (external?.kind === 'missing'
              ? `The index folder ${recordOnly} can't be found (its drive may not be mounted).`
              : `The index folder ${recordOnly} holds no index of this project, and nothing in it is touched.`) +
            ' Remove just the record of it?'
          : `This will ${what.join(', and ')}. Continue?`;
        const answer = await new Promise<string>((resolve) => {
          rl.question(chalk.yellow(`${getGlyphs().warn} ${question} (y/N) `), resolve);
        });
        rl.close();

        if (answer.toLowerCase() !== 'y') {
          info('Cancelled');
          return;
        }
      }

      /** What was shown, and agreed to, still is what there is to remove. */
      const assertSamePlan = (): void => {
        if (JSON.stringify(removalPlan(projectPath)) !== JSON.stringify(plan)) {
          throw new Error('What there is to remove changed meanwhile. Nothing was removed; run the command again.');
        }
      };

      let removed: RemovedIndex[] = [];
      try {
        if (recordOnly) {
          assertUninitTarget(startPath, target);
          assertSamePlan();
          // Nothing is claimed: nothing in the folder is written.
          removeLoneIndexRecord(projectPath);
        } else {
          removed = await removeUninitTarget(startPath, target, plan, emptiedTarget);
        }
      } catch (err) {
        if (err instanceof UninitCleanupError || err instanceof UninitVerificationError) throw err;
        // Unless another `uninit` finished first and there is nothing left.
        const now = uninitStat(projectPath);
        if (!recordOnly && !hasRemovableIndex(projectPath) && !fs.existsSync(path.join(target.indexDir, 'rebuild.pid')) &&
            now !== undefined && uninitFileIdentity(now) === target.projectIdentity) {
          // The run that did may have found this one's lock files in the folder.
          try { fs.rmdirSync(target.indexDir); } catch { /* gone, or not empty */ }
          warn(`CodeGraph is not initialized in ${projectPath}`);
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        if (/\bretry\b/i.test(reason)) throw err;
        throw new Error(`${reason} Retry after any other CodeGraph process finishes.`);
      }

      // Clean up any git sync hooks we installed (no-op if none / not a repo).
      try {
        const { removeGitSyncHook } = await import('../sync/git-hooks');
        const removed = removeGitSyncHook(projectPath);
        if (removed.installed.length > 0) {
          info(`Removed git ${removed.installed.join(', ')} sync hook${removed.installed.length > 1 ? 's' : ''}`);
        }
      } catch { /* non-fatal */ }

      if (recordOnly) {
        success(`Removed the record of the index of ${projectPath}`);
        info(external?.kind === 'missing'
          ? `${recordOnly} could not be found, so nothing in it was removed.`
          : `${recordOnly} holds no index of this project, so nothing in it was removed.`);
      } else {
        const stays = removed.find((folder) => folder.stillRegistered);
        if (stays) warn(`Removed the index inside ${projectPath}, but the project is still registered with an index in ${stays.dir}.`);
        else success(`Removed CodeGraph from ${projectPath}`);
      }
      reportRemovedFolders(removed, emptiedTarget);

      // Churn signal — and flush now, since after an uninit there may be no
      // "next run" to deliver it.
      try {
        getTelemetry().recordLifecycle('uninstall', {});
        await getTelemetry().flushNow();
      } catch { /* non-fatal */ }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      error(err instanceof UninitCleanupError ? message : `Failed to uninitialize: ${message}`);
      process.exit(1);
    }
  });

/**
 * A yes to `question`, from a flag or the terminal. Without a terminal there is
 * nobody to ask: the answer is no.
 */
async function confirmed(question: string, yes: boolean | undefined): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question(chalk.yellow(`${getGlyphs().warn} ${question} (y/N) `), resolve);
  });
  rl.close();
  return answer.toLowerCase() === 'y';
}

/**
 * codegraph move [path]
 */
program
  .command('move [path]')
  .description('Move an index out of its project or back into it, without indexing again')
  .option('--external', 'Move it outside the project, into your local data folder')
  .option('--index-dir <dir>', 'Move it outside the project, into a folder of its own under <dir>')
  .option('--internal', 'Move it back into the project')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (pathArg: string | undefined, options: { external?: boolean; indexDir?: string; internal?: boolean; yes?: boolean }) => {
    try {
      if ([options.external, options.indexDir !== undefined, options.internal].filter(Boolean).length !== 1) {
        throw new Error('Say where to move the index, with exactly one of --external, --index-dir <dir> or --internal.');
      }
      const target = { external: !options.internal, indexDir: options.indexDir };
      const { planMove, moveIndex } = await import('../index-management');
      const projectPath = ownOrNearestProject(pathArg);
      const plan = planMove(projectPath, target);
      const { from, to, older, finish } = plan;
      let question = `Move the index of ${projectPath} from ${from} to ${to}?`;
      if (finish) {
        question = `The index of ${projectPath} is already in ${to}. Remove what a move left in ${from}?`;
      } else if (older !== undefined) {
        question = !target.external
          ? `The index of ${projectPath} is in ${to}. Remove the older external index in ${older}? Its saved trails are kept, except one the index in use also has.`
          : `${question} The older external index in ${older} will be replaced; its saved trails are kept, except one the index in use also has.`;
      }
      if (!(await confirmed(question, options.yes))) {
        if (process.stdin.isTTY) {
          info('Cancelled');
          return;
        }
        throw new Error(`Nothing was moved: there is no terminal to ask on. Pass -y, --yes to answer yes to: ${question}`);
      }

      const dataDir = getCodeGraphDir(projectPath);
      const hadDataDir = fs.existsSync(dataDir);
      const release = await holdProjectForIndexing(projectPath, false, 'move');
      let result;
      try {
        result = moveIndex(projectPath, target, { confirmed: plan });
      } finally {
        release();
        // Holding a project that has no index makes the folder.
        if (!hadDataDir) {
          try { fs.rmdirSync(dataDir); } catch { /* the move put something there */ }
        }
      }
      for (const message of result.warnings) warn(message);
      success(`The index of ${projectPath} is in ${result.to}`);
      const linked = result.remaining.includes('.gitignore') &&
        (fs.lstatSync(path.join(result.from, '.gitignore'), { throwIfNoEntry: false })?.nlink ?? 0) > 1;
      const others = linked ? result.remaining.filter((name) => name !== '.gitignore') : result.remaining;
      if (linked) info(`Kept ${result.from}: .gitignore is shared by a hard link`);
      if (others.length > 0) {
        info(`Kept ${result.from}: CodeGraph did not create ${others.join(', ')}`);
      }
    } catch (err) {
      error(`Failed to move: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph relink <from> [path]
 */
program
  .command('relink <from> [path]')
  .description('Connect an external index to its moved or renamed project. <from> is the old project path or the index folder')
  .action(async (from: string, pathArg: string | undefined) => {
    try {
      const { relinkIndex } = await import('../index-management');
      // The path as given: a project with no index of its own is the point.
      const projectPath = path.resolve(pathArg || process.cwd());
      const { root, folder } = relinkIndex(from, projectPath, { fromCwd: pathArg === undefined });
      success(`${root} now uses the index in ${folder}`);
      info('Run "codegraph sync" to bring it up to date with what changed since.');
    } catch (err) {
      error(`Failed to relink: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph indexes
 */
program
  .command('indexes')
  .description('List the indexes kept outside their projects')
  .option('-j, --json', 'Output as JSON')
  .option('--prune', 'Remove the indexes and records whose project is gone, asking about each one')
  .option('-y, --yes', 'With --prune, answer yes to every question')
  .action(async (options: { json?: boolean; prune?: boolean; yes?: boolean }) => {
    try {
      const { listIndexes, pruneRefusal, pruneIndex } = await import('../index-management');
      const entries = listIndexes();
      const size = (bytes: number | null): string =>
        bytes === null ? '-' : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

      if (!options.json) {
        if (entries.length === 0) info('No indexes are kept outside their projects.');
        for (const entry of entries) {
          if (entry.root === undefined) {
            console.log(`${entry.state}  ${entry.record}: ${entry.problem}`);
          } else {
            console.log(`${entry.state}  ${size(entry.size)}  ${entry.root}\n    ${entry.folder}`);
            if (entry.problem !== undefined) console.log(`    ${entry.problem}`);
          }
        }
      }

      const pruned: { root: string; folder: string; removed: boolean; reason?: string; remaining?: string[]; notes?: string[] }[] = [];
      if (options.prune) {
        for (const entry of entries) {
          if (entry.state !== 'project missing' && entry.state !== 'project and folder missing') continue;
          const { root, folder } = entry as { root: string; folder: string };
          const recordOnly = entry.state === 'project and folder missing';
          let reason: string | null;
          let remaining: string[] = [];
          const notes: string[] = [];
          try {
            reason = pruneRefusal(entry);
            // --json keeps stdout to the one document, so it asks nothing.
            if (!reason && !(await confirmed(
              (recordOnly
                ? `${root} and its index folder ${folder} are both gone (or on a drive that is not mounted). Remove the record?`
                : `${root} is gone (or on a drive that is not mounted). Remove its index in ${folder}?`),
              options.yes || (options.json ? false : undefined),
            ))) {
              reason = process.stdin.isTTY && !options.json ? 'not confirmed' : 'pass -y to remove it';
            }
            if (!reason) remaining = pruneIndex(entry, notes);
          } catch (err) {
            // One entry that fails does not stop the others.
            reason = err instanceof Error ? err.message : String(err);
            process.exitCode = 1;
          }
          if (reason) {
            pruned.push({ root, folder, removed: false, reason });
            if (!options.json) warn(`Kept ${folder}: ${reason}`);
            continue;
          }
          pruned.push({ root, folder, removed: true, remaining, ...(notes.length ? { notes } : {}) });
          if (!options.json) {
            success(recordOnly ? `Removed the record of ${root}` : `Removed the index of ${root}`);
            if (remaining.length > 0) warn(`Kept ${folder}: CodeGraph did not create ${remaining.join(', ')}`);
            for (const note of notes) warn(note);
          }
        }
      }
      if (options.json) {
        console.log(JSON.stringify({ indexes: entries, ...(options.prune ? { pruned } : {}) }));
      }
    } catch (err) {
      error(`Failed to list indexes: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph index [path]
 */
program
  .command('index [path]')
  .description('Rebuild the full index from scratch (same result as a fresh init)')
  .option('-f, --force', 'Index even if the path looks like your home directory or a filesystem root')
  .option('-q, --quiet', 'Suppress progress output')
  .option('-v, --verbose', 'Show detailed worker lifecycle and memory info')
  .action(async (pathArg: string | undefined, options: { force?: boolean; quiet?: boolean; verbose?: boolean }) => {
    // An EXPLICIT path names the project to rebuild — it is never a hint to go
    // looking for one. resolveProjectPath walks up to the nearest initialized
    // ancestor, which is right for `codegraph query` run from a subdirectory,
    // but for a full re-index it silently rebuilt the parent's graph under a
    // normal "Done" when <path> had no index of its own (#1524). Only a bare
    // `codegraph index` (cwd) may resolve upward.
    const projectPath = pathArg ? path.resolve(pathArg) : resolveProjectPath();

    try {
      // Don't (re)index your home directory / a filesystem root (#845). --force
      // doubles as the override.
      const unsafe = unsafeIndexRootReason(projectPath);
      if (unsafe && !options.force) {
        error(`Refusing to index ${projectPath} — it looks like ${unsafe}. Pass --force to override.`);
        process.exit(1);
      }

      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        const ancestor = pathArg ? resolveProjectPath(pathArg) : projectPath;
        if (ancestor !== projectPath) {
          info(`The nearest initialized project is ${ancestor} — pass that path to rebuild it, or run "codegraph init" in ${projectPath} to index it on its own.`);
        } else {
          info('Run "codegraph init" first');
        }
        process.exit(1);
      }

      await rebuildIndex(projectPath, options);
    } catch (err) {
      // The rebuild now takes the write lock before it replaces the database,
      // so a busy lock is reported here instead of from indexAll's result.
      if (err instanceof LockUnavailableError) {
        if (!options.quiet) error(err.message);
        process.exit(1);
      }
      error(`Failed to index: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

const REBUILD_IN_PROGRESS = 'Another index rebuild is already in progress.';

/**
 * Take the project for a full index, for `codegraph index` and for the first
 * index of `codegraph init`: tell every server to keep off it (`rebuild.pid`),
 * stop the project's daemon, and take the writer slot, waiting a bounded time
 * for a server that holds it without the daemon to step aside. Returns what
 * lets the project go again; throws, holding nothing, when a lock or the
 * daemon stands in the way. A process that dies holding it leaves locks naming
 * a dead process, which count as released.
 */
async function holdProjectForIndexing(
  projectPath: string,
  quiet = false,
  command: 'index' | 'move' = 'index',
): Promise<() => void> {
  const {
    tryAcquireWriterLock, releaseWriterLockAt, writerLockHeldMessage,
    acquireWriterLockForRebuild, rebuildHandoverWaitMs, writerBlockingRebuild,
  } = await import('../mcp/writer-lock');
  const rebuild = tryAcquireWriterLock(projectPath, 'rebuild', 'rebuild.pid');
  if (rebuild.kind === 'taken') {
    throw new Error(command === 'index'
      ? REBUILD_IN_PROGRESS
      : 'Another CodeGraph command (init, index, move or uninit) is working on this project. Nothing was changed.');
  }
  // By path: `move` leaves the project resolving to another folder.
  let writerPidPath: string | null = null;
  const release = (): void => {
    if (writerPidPath) releaseWriterLockAt(writerPidPath);
    releaseWriterLockAt(rebuild.pidPath);
  };
  try {
    // A live MCP daemon keeps SQLite handles open. Verify it by its socket
    // before stopping it so a stale pidfile can never signal another process.
    // A lock left naming a process that isn't CodeGraph is cleared (#2770).
    const { stopDaemonAt, daemonStopFailureMessage } = await import('../mcp/daemon-registry');
    const realRoot = fs.realpathSync(projectPath);
    const daemonStop = await stopDaemonAt(realRoot, { preserveUnverified: true });
    if (daemonStop.outcome === 'unverified' || daemonStop.outcome === 'still-running') {
      throw new Error(await daemonStopFailureMessage(realRoot, daemonStop, command));
    }

    // Keep the writer slot through recreation AND indexing. A reconnecting
    // proxy/daemon must not open the replacement database halfway through.
    // A direct-mode or fallback server is the MCP host's own process, so it is
    // never stopped: it sees rebuild.pid, closes the index and lets the slot
    // go, and comes back once the rebuild is done. So does any server holding
    // the project as one it opened by `projectPath` (its lease holds the slot
    // in fallback mode), the daemon of another project included. Wait a
    // bounded time for it.
    const waitMs = rebuildHandoverWaitMs();
    const writer = await acquireWriterLockForRebuild(projectPath, waitMs, (holder) => {
      if (!quiet) {
        info(`Waiting up to ${Math.round(waitMs / 1000)}s for the CodeGraph server with PID ${holder.pid} (${holder.mode} mode) to step aside for the rebuild...`);
      }
    });
    if (writer.kind === 'taken') {
      const held = writerLockHeldMessage(writer.existing, writer.pidPath);
      const blocker = writerBlockingRebuild(projectPath);
      throw new Error(blocker
        ? `${held}. It did not step aside for the rebuild within ${Math.round(waitMs / 1000)}s: it may be a CodeGraph server ` +
          'older than this one, which never steps aside, or one still finishing a long tool call or sync.'
        : held);
    }
    writerPidPath = writer.pidPath;
    return release;
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * The full rebuild behind `codegraph index`, for an initialized project whose
 * root has already been checked: stop the project's daemon, recreate the
 * database and index every file, with the progress display and result lines.
 * `codegraph status` runs it too, when the user says yes to rebuilding an
 * out-of-date index, so both print the same thing. Exits 1 when the index
 * fails; throws when a lock or the daemon stands in the way. A server holding
 * the project without the daemon is waited for, a bounded time, while it steps
 * aside.
 */
async function rebuildIndex(projectPath: string, options: { quiet?: boolean; verbose?: boolean }): Promise<void> {
  const release = await holdProjectForIndexing(projectPath, options.quiet);
  try {
    const { default: CodeGraph, getDatabasePath } = await loadCodeGraph();
    // `index` is a FULL re-index — identical to a fresh `init`. RECREATE the
    // database from scratch (discard .codegraph/codegraph.db + its WAL) rather
    // than opening the old graph and DELETE-ing every row. The clear-then-index
    // approach reported "0 nodes" without the clear (#874); the recreate keeps
    // that fixed AND avoids the failure mode where, on a large or pre-fix
    // poisoned index, the per-row FTS delete churn wedged the main thread long
    // enough to trip the liveness watchdog before scanning even began (#1067).
    // recreate() hands back a fresh, empty instance — no clear() needed. For
    // fast incremental updates use `sync`.
    const cg = await CodeGraph.recreate(projectPath);

    // Supervise the indexer: self-terminate if orphaned (parent shim killed)
    // or if the main thread wedges — neither was guarded on this path (#999).
    // The DB + WAL paths let the liveness watchdog tell a slow store on
    // degraded storage from a true wedge (#1231).
    const dbPath = getDatabasePath(projectPath);
    const supervision = installCommandSupervision('index', { progressPaths: [dbPath, `${dbPath}-wal`] });
    try {
      if (options.quiet) {
        // Quiet mode: no UI, just run against the freshly-recreated graph.
        const result = await cg.indexAll();
        if (!result.success) process.exit(1);
        return;
      }

      const clack = await importESM('@clack/prompts');
      clack.intro('Indexing project');

      // A closure so a re-index (after opting gitignored child repos in, #1156)
      // renders identically. Supervision already wraps the whole command.
      const renderIndex = async (): Promise<IndexResult> => {
        if (options.verbose) {
          return await cg.indexAll({ onProgress: createVerboseProgress(), verbose: true });
        }
        process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
        const progress = createShimmerProgress();
        const r = await cg.indexAll({ onProgress: progress.onProgress });
        await progress.stop();
        return r;
      };

      const result = await renderIndex();

      printIndexResult(clack, result, projectPath);
      await recordIndexTelemetry(cg, result);

      // Empty graph at a git super-repo → likely `.gitignore`d child repos;
      // name them and offer to opt in instead of a silent 0-node result (#1156).
      let finalResult = result;
      if (result.nodesCreated === 0) {
        finalResult = (await offerIndexIgnoredRepos(clack, projectPath, renderIndex, { interactive: true })) ?? result;
      }

      if (!finalResult.success) {
        process.exit(1);
      }

      clack.outro('Done');
    } finally {
      supervision.stop();
      cg.destroy();
    }
  } finally {
    release();
  }
}

/**
 * codegraph sync [path]
 */
program
  .command('sync [path]')
  .description('Sync changes since last index')
  .option('-q, --quiet', 'Suppress output (for git hooks)')
  .action(async (pathArg: string | undefined, options: { quiet?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        if (!options.quiet) {
          error(notInitializedMessage(projectPath));
        }
        process.exit(1);
      }

      // Before opening: opened to write, the index gets its open-time repairs,
      // which recreate the indexes a full index has dropped for its bulk load,
      // and that index then fails with "database is locked" (#2913). The git
      // hooks run this command, so a commit was enough.
      const { isRebuildInProgress } = await import('../mcp/writer-lock');
      if (isRebuildInProgress(projectPath)) {
        if (!options.quiet) {
          info('A full index of this project ("codegraph init" or "codegraph index") is running in another process, so nothing was synced. Run "codegraph sync" once it finishes to pick up later changes.');
        }
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await CodeGraph.open(projectPath);

      try {
        if (options.quiet) {
          await cg.sync();
          return;
        }

        const clack = await importESM('@clack/prompts');
        clack.intro('Syncing CodeGraph');

        process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
        const progress = createShimmerProgress();

        const result = await cg.sync({
          onProgress: progress.onProgress,
        }).finally(() => progress.stop());

        const totalChanges = result.filesAdded + result.filesModified + result.filesRemoved;
        // Sync re-reads changed files only, so a file left alone keeps what an
        // older engine extracted from it, and the index isn't up to date however
        // little changed. It warns and carries on: the git hooks discard this
        // output, so a refusal would quietly stop them after every upgrade.
        const staleIndex = cg.isIndexStale();
        const denied = result.permissionDeniedPaths;

        if (totalChanges === 0 && !result.pendingRefsProcessed) {
          clack.log.info(staleIndex || denied?.length ? 'No files changed' : 'Already up to date');
        } else if (totalChanges > 0) {
          clack.log.success(`Synced ${formatNumber(totalChanges)} changed files`);
          const details: string[] = [];
          if (result.filesAdded > 0) details.push(`Added: ${result.filesAdded}`);
          if (result.filesModified > 0) details.push(`Modified: ${result.filesModified}`);
          if (result.filesRemoved > 0) details.push(`Removed: ${result.filesRemoved}`);
          clack.log.info(`${details.join(', ')} ${getGlyphs().dash} ${formatNumber(result.nodesUpdated)} nodes in ${formatDuration(result.durationMs)}`);
        }

        if (result.pendingRefsProcessed) {
          const unresolved = result.pendingRefsUnresolved
            ? ` (${formatNumber(result.pendingRefsUnresolved)} unresolved)` : '';
          clack.log.info(`Resolved ${formatNumber(result.pendingRefsResolved ?? 0)} pending references${unresolved}`);
        }

        if (staleIndex) {
          clack.log.warn('This index was built by an older CodeGraph engine, and sync only re-reads changed files. Run "codegraph index" for a full rebuild.');
        }

        if (denied?.length) {
          clack.log.warn(`Permission denied for ${samplePaths(denied)}. Sync coverage is incomplete.`);
        }

        // Up to date and still not whole: the files left out for their size,
        // whether or not this sync touched them.
        const oversize = describeOversizeFiles(cg.getIndexHealth().oversize);
        if (oversize) clack.log.warn(oversize);

        clack.outro('Done');
      } finally {
        cg.destroy();
      }
    } catch (err) {
      if (!options.quiet) {
        error(`Failed to sync: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exit(1);
    }
  });

/** Up to three of `paths`, and how many more there are. */
function samplePaths(paths: string[]): string {
  return paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` (+${formatNumber(paths.length - 3)} more)` : '');
}

/** A file size as people say it: "1.9 MB", "640 KB". */
function formatFileSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * One line naming the source files left out of the graph for their size, or
 * null when there are none. `init`, `index`, `sync` and `status` all say it:
 * a file over the limit is tracked but never parsed, and until this line the
 * only sign of that was a search that came back without it.
 *
 * The smallest are named first. A generated parser of 30 MB is what the limit
 * is for; a file just over it is the one most likely to be written by hand,
 * and the one a reader needs to see.
 */
function describeOversizeFiles(files: { path: string; size: number }[]): string | null {
  if (files.length === 0) return null;
  const smallest = [...files].sort((a, b) => a.size - b.size);
  const named = smallest.slice(0, 3).map((f) => `${f.path} (${formatFileSize(f.size)})`).join(', ');
  const more = files.length > 3 ? ` (+${formatNumber(files.length - 3)} more)` : '';
  const one = files.length === 1;
  return `${formatNumber(files.length)} source ${one ? 'file is' : 'files are'} over the ${formatFileSize(MAX_SOURCE_FILE_SIZE_BYTES)} size limit and not in the graph ${getGlyphs().dash} ` +
    `${one ? 'its' : 'their'} symbols, callers and impact are missing from every answer: ${named}${more}`;
}

/**
 * The `status` warnings for indexed files whose symbols are missing although
 * their content is current (#2335, #2336): one line per group, saying what is
 * wrong, what to do, and naming up to three of the files.
 */
function describeFilesMissingSymbols(health: { needsReindex: string[]; parseErrors: string[] }): string[] {
  const dash = getGlyphs().dash;
  const lines: string[] = [];
  const reindex = health.needsReindex.length;
  if (reindex > 0) {
    lines.push(
      `${formatNumber(reindex)} ${reindex === 1 ? 'file is missing its' : 'files are missing their'} symbols ${dash} ` +
      `run "codegraph sync" to re-index ${reindex === 1 ? 'it' : 'them'}: ${samplePaths(health.needsReindex)}`
    );
  }
  const unparsed = health.parseErrors.length;
  if (unparsed > 0) {
    lines.push(
      `${formatNumber(unparsed)} ${unparsed === 1 ? 'file could not be parsed, so its symbols are' : 'files could not be parsed, so their symbols are'} ` +
      `missing: ${samplePaths(health.parseErrors)} ${dash} "codegraph files --json" shows the errors`
    );
  }
  return lines;
}

/**
 * codegraph status [path]
 */
program
  .command('status [path]')
  .description('Show index status and statistics')
  .option('-j, --json', 'Output as JSON')
  .option('--strict', 'Exit 1 unless the index is finished, up to date, and every language that should yield symbols did')
  .action(async (pathArg: string | undefined, options: { json?: boolean; strict?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    // The directory the user actually ran from, before walking up to the index
    // root. Used to detect when the resolved index lives in a different git
    // working tree (e.g. a nested worktree borrowing the main checkout's index).
    const startPath = path.resolve(pathArg || process.cwd());
    const worktreeMismatch = detectWorktreeIndexMismatch(startPath, projectPath);

    try {
      if (!isInitialized(projectPath)) {
        // A gate with no index to read has proved nothing.
        if (options.strict) process.exitCode = 1;
        // Past a record that can't be read there is no saying where the index is.
        const location = locateDataDir(projectPath);
        const lost = location.unreadable !== undefined && missingIndexMessage(projectPath) !== null;
        if (options.json) {
          const indexProblem = missingIndexMessage(projectPath) ?? indexRecordProblem(projectPath);
          console.log(JSON.stringify({
            initialized: false,
            version: packageJson.version,
            projectPath,
            ...(lost ? {} : { indexPath: location.dir }),
            lastIndexed: null,
            ...(indexProblem ? { indexProblem } : {}),
          }));
          return;
        }
        console.log(chalk.bold('\nCodeGraph Status\n'));
        info(`Project: ${projectPath}`);
        if (!lost) info(`Index: ${location.dir}`);
        const unavailable = missingIndexMessage(projectPath);
        if (unavailable) {
          warn(unavailable);
          return;
        }
        const problem = indexRecordProblem(projectPath);
        if (problem) warn(problem);
        warn(withRelinkHint('Not initialized', projectPath));
        info('Run "codegraph init" to initialize');
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      // Status only reads. Opened read-write, it ran the open-time repairs
      // meant for the writer: during a rebuild's bulk load it recreated the
      // secondary indexes the indexer had dropped, and the indexer's next
      // edge write failed with SQLITE_BUSY_SNAPSHOT, "database is locked"
      // (#2913). Read-only, it leaves migrations, index repair and WAL
      // maintenance to the writer.
      const cg = await CodeGraph.open(projectPath, { readOnly: true });
      const { isRebuildInProgress } = await import('../mcp/writer-lock');
      // A `codegraph index` in another process owns the database: the
      // numbers below are a snapshot of a graph being rebuilt.
      const rebuildInProgress = isRebuildInProgress(projectPath);
      const stats = cg.getStats();
      const changes = cg.getChangedFiles();
      const backend = cg.getBackend();
      const journalMode = cg.getJournalMode();

      const buildInfo = cg.getIndexBuildInfo();
      const reindexRecommended = cg.isIndexStale();
      // Frameworks that came or went since the last full index (#2516), as a
      // sync recorded them or as detected now: files indexed before then were
      // read without the change.
      const frameworkChanges = cg.getFrameworkChangesSinceIndex();
      const indexState = cg.getIndexState();
      // Zero on a healthy index; non-zero at rest means a resolution pass was
      // interrupted, so some files' call edges are missing (#1187).
      const pendingRefs = cg.getPendingReferenceCount();
      // Files whose content is current but whose symbols are missing — the
      // content-hash check behind "up to date" cannot see them (#2336).
      const health = cg.getIndexHealth();
      // Files found against files that yielded symbols: a language can be
      // listed with its full count and have nothing in the graph.
      const coverage = cg.getLanguageCoverage();

      // Reached by every output mode below. A grammar that can't load leaves no
      // row and no zero to count, only files the index doesn't have yet, so
      // "up to date" is part of the gate as much as the language check is.
      // Parse errors are not: one bad fixture shouldn't fail a whole project.
      const totalChanges = changes.added.length + changes.modified.length + changes.removed.length;
      if (options.strict && (
        rebuildInProgress ||
        indexState === 'indexing' || indexState === 'partial' || indexState === 'failed' ||
        totalChanges > 0 ||
        health.needsReindex.length > 0 ||
        coverage.unparsedLanguages.length > 0
      )) {
        process.exitCode = 1;
      }

      // JSON output mode
      if (options.json) {
        const lastIndexedMs = cg.getLastIndexedAt();
        console.log(JSON.stringify({
          initialized: true,
          version: packageJson.version,
          projectPath,
          indexPath: getCodeGraphDir(projectPath),
          lastIndexed: lastIndexedMs != null ? new Date(lastIndexedMs).toISOString() : null,
          fileCount: stats.fileCount,
          nodeCount: stats.nodeCount,
          edgeCount: stats.edgeCount,
          dbSizeBytes: stats.dbSizeBytes,
          walSizeBytes: stats.walSizeBytes,
          backend,
          journalMode,
          nodesByKind: stats.nodesByKind,
          languages: Object.entries(stats.filesByLanguage).filter(([, count]) => count > 0).map(([lang]) => lang),
          filesByLanguage: stats.filesByLanguage,
          // Files that yielded a symbol, for the languages expected to.
          parsedFilesByLanguage: coverage.parsedFilesByLanguage,
          // Of those, the languages with files and no symbols at all.
          unparsedLanguages: coverage.unparsedLanguages,
          pendingChanges: {
            added: changes.added.length,
            modified: changes.modified.length,
            removed: changes.removed.length,
          },
          worktreeMismatch: worktreeMismatch
            ? { worktreeRoot: worktreeMismatch.worktreeRoot, indexRoot: worktreeMismatch.indexRoot }
            : null,
          // True while another process runs `codegraph index` on this
          // project: the statistics are a snapshot of the rebuild (#2913).
          rebuildInProgress,
          index: {
            builtWithVersion: buildInfo.version,
            builtWithExtractionVersion: buildInfo.extractionVersion,
            currentExtractionVersion: EXTRACTION_VERSION,
            reindexRecommended: reindexRecommended || frameworkChanges !== null,
            // { added, removed } frameworks since the last full index, or null.
            frameworksChangedSinceIndex: frameworkChanges,
            // 'complete' | 'partial' (files silently dropped) | 'indexing'
            // (a run was killed mid-index — the index is truncated) |
            // 'failed' | null (predates the marker).
            state: indexState,
            // References awaiting resolution. Non-zero at rest means an
            // interrupted resolution pass left edges missing; the next
            // sync sweeps them (#1187).
            pendingRefs,
            // Files stored without their symbols (e.g. while their grammar
            // could not load, #2335); the next sync re-indexes them.
            filesNeedingReindex: health.needsReindex.length,
            // Files with a recorded parse error and no symbols from it
            // (#2336); unchanged until the file or the parser changes.
            filesWithParseErrors: health.parseErrors.length,
            // Source files over the size limit: tracked, never parsed, so
            // nothing in them is in the graph. The smallest come first: the
            // ones nearest the limit are the likeliest to be hand-written.
            filesOverSizeLimit: health.oversize.length,
            oversizeFiles: [...health.oversize].sort((a, b) => a.size - b.size).slice(0, 50),
            sizeLimitBytes: MAX_SOURCE_FILE_SIZE_BYTES,
          },
        }));
        cg.destroy();
        return;
      }

      console.log(chalk.bold('\nCodeGraph Status\n'));

      // Project info
      console.log(chalk.cyan('Project:'), projectPath);
      console.log(chalk.cyan('Index:'), getCodeGraphDir(projectPath));
      const recordProblem = indexRecordProblem(projectPath);
      if (recordProblem) warn(recordProblem);
      if (worktreeMismatch) {
        warn(worktreeMismatchWarning(worktreeMismatch));
      }
      const unfinished = unfinishedIndexWarning(indexState, rebuildInProgress);
      if (rebuildInProgress) {
        warn('An index rebuild ("codegraph index") is running in another process — the statistics below are a snapshot of it.');
      } else if (unfinished) {
        warn(unfinished);
      }
      // A running rebuild's references are its own work in progress, not an
      // interrupted run's.
      if (pendingRefs > 0 && !rebuildInProgress) {
        warn(`${formatNumber(pendingRefs)} references from an interrupted run are awaiting resolution — some callers/impact edges are missing. Run "codegraph sync" to resolve them.`);
      }
      console.log();

      // Index stats
      console.log(chalk.bold('Index Statistics:'));
      console.log(`  Files:     ${formatNumber(stats.fileCount)}`);
      console.log(`  Nodes:     ${formatNumber(stats.nodeCount)}`);
      console.log(`  Edges:     ${formatNumber(stats.edgeCount)}`);
      console.log(`  DB Size:   ${(stats.dbSizeBytes / 1024 / 1024).toFixed(2)} MB`);
      // Surface the WAL sidecar (#1431): a WAL that dwarfs the DB at rest is
      // the killed-session leak — invisible before this line, it only showed
      // up as a mysteriously full disk. The read-only open above leaves the
      // heal to the next writer's open, such as a sync (#2913).
      if (stats.walSizeBytes > 0) {
        const { WAL_HEAL_THRESHOLD_BYTES } = await import('../db/index');
        const oversized = stats.walSizeBytes > Math.max(WAL_HEAL_THRESHOLD_BYTES, stats.dbSizeBytes);
        const walLabel = `${(stats.walSizeBytes / 1024 / 1024).toFixed(2)} MB`;
        console.log(`  WAL Size:  ${oversized ? chalk.yellow(walLabel) : walLabel}`);
        // A running rebuild's WAL is its own, not a killed session's.
        if (oversized && !rebuildInProgress) {
          warn('The write-ahead log is larger than the database — killed sessions left it behind. The next "codegraph sync" reclaims it; if it persists after that, another live CodeGraph process is holding it.');
        }
      }
      // Surface the active SQLite backend (node:sqlite — Node's built-in real
      // SQLite, full WAL + FTS5, no native build).
      const backendLabel = chalk.green(`node:sqlite ${getGlyphs().dash} built-in (full WAL)`);
      console.log(`  Backend:   ${backendLabel}`);
      // Effective journal mode: 'wal' means concurrent reads never block on a
      // writer; anything else means they can ("database is locked"). node:sqlite
      // supports WAL everywhere, so a non-wal mode means the filesystem can't
      // (network mounts, WSL2 /mnt). See issue #238.
      const journalLabel = journalMode === 'wal'
        ? chalk.green('wal')
        : chalk.yellow(`${journalMode || 'unknown'} ${getGlyphs().dash} WAL inactive; reads can block on writes`);
      console.log(`  Journal:   ${journalLabel}`);
      console.log();

      // Node breakdown
      console.log(chalk.bold('Nodes by Kind:'));
      const nodesByKind = Object.entries(stats.nodesByKind)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [kind, count] of nodesByKind) {
        console.log(`  ${kind.padEnd(15)} ${formatNumber(count)}`);
      }
      console.log();

      // Language breakdown
      console.log(chalk.bold('Files by Language:'));
      const filesByLang = Object.entries(stats.filesByLanguage)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [lang, count] of filesByLang) {
        const parsed = coverage.parsedFilesByLanguage[lang as Language];
        const withSymbols = parsed === undefined || parsed === count ? '' : `  (${formatNumber(parsed)} with symbols)`;
        console.log(`  ${lang.padEnd(15)} ${formatNumber(count)}${chalk.dim(withSymbols)}`);
      }
      console.log();

      // What follows is advice for an index at rest: sync its pending changes,
      // re-index an older build. A running rebuild is replacing this one.
      if (rebuildInProgress) {
        cg.destroy();
        return;
      }

      // Worded for both causes: a lone config stub with nothing to extract
      // (a `.nvim.lua`, a comment-only `site.js`) reads exactly like a parser
      // that isn't working, and the file names are what tell them apart.
      if (coverage.unparsedLanguages.length > 0) {
        const files = cg.getFiles();
        for (const language of coverage.unparsedLanguages) {
          const paths = files.filter((file) => file.language === language).map((file) => file.path);
          warn(`No symbols came from any ${language} file ${getGlyphs().dash} fine if they hold no code, otherwise its parser isn't working: ${samplePaths(paths)}`);
        }
        console.log();
      }

      // Pending changes
      if (totalChanges > 0) {
        console.log(chalk.bold('Pending Changes:'));
        if (changes.added.length > 0) {
          console.log(`  Added:     ${changes.added.length} files`);
        }
        if (changes.modified.length > 0) {
          console.log(`  Modified:  ${changes.modified.length} files`);
        }
        if (changes.removed.length > 0) {
          console.log(`  Removed:   ${changes.removed.length} files`);
        }
        info('Run "codegraph sync" to update the index');
      }
      const missingSymbols = describeFilesMissingSymbols(health);
      for (const line of missingSymbols) warn(line);
      if (totalChanges === 0 && missingSymbols.length === 0) {
        // Not "up to date" above a warning that says it isn't: no file has
        // changed, but a full index is recommended. Sync tells "No files
        // changed" from "Already up to date" the same way. --strict and
        // --json read the same facts as before.
        if (reindexRecommended || frameworkChanges) info('No files changed since the last sync');
        else success('Index is up to date');
      }
      // Up to date and still not whole: files left out for their size.
      const oversize = describeOversizeFiles(health.oversize);
      if (oversize) warn(oversize);
      console.log();

      // A full index is recommended for two reasons: the index was built by an
      // older engine than the one now running (a rebuild adds data a migration
      // can't backfill), or the project's frameworks changed since the last
      // full index. One question covers both.
      const reasons: ReindexReason[] = [];
      if (reindexRecommended) {
        const builtWith = buildInfo.version ? `v${buildInfo.version.replace(/^v/, '')}` : 'an earlier version';
        reasons.push({
          warning: `Index was built by ${builtWith}; re-index to pick up this engine's improvements.`,
          hint: 'Run "codegraph index" for a full rebuild',
        });
      }
      if (frameworkChanges) {
        const changed = [
          ...(frameworkChanges.added.length > 0 ? [`added ${frameworkChanges.added.join(', ')}`] : []),
          ...(frameworkChanges.removed.length > 0 ? [`removed ${frameworkChanges.removed.join(', ')}`] : []),
        ].join('; ');
        reasons.push({
          warning: `Frameworks changed since the last full index (${changed}); files indexed before then were read without the change.`,
          hint: 'Run "codegraph index" to re-index every file with them',
        });
      }

      // The rebuild recreates the database: this read-only handle must be
      // closed first (on Windows an open handle keeps the file from going).
      cg.destroy();

      // Never offered for a root `codegraph index` itself refuses without --force.
      const interactive = canAskInTerminal(options) && !unsafeIndexRootReason(projectPath);
      await offerReindex(reasons, {
        interactive,
        fileCount: stats.fileCount,
        // Worded, defaulted and cancelled like the offer to index gitignored child repos.
        confirm: async (message) => {
          const clack = await importESM('@clack/prompts');
          const answer = await clack.confirm({ message, initialValue: true });
          return !clack.isCancel(answer) && answer === true;
        },
        // What `codegraph index` runs, and fails as it fails.
        rebuild: async () => {
          try {
            await rebuildIndex(projectPath, {});
          } catch (err) {
            error(`Failed to index: ${err instanceof Error ? err.message : String(err)}`);
            process.exit(1);
          }
        },
        warn,
        info,
        gap: () => console.log(),
      });
    } catch (err) {
      error(`Failed to get status: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph query <search>
 */
program
  .command('query <search>')
  .description('Search for symbols in the codebase')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '10')
  .option('-k, --kind <kind>', 'Filter by node kind (function, class, etc.)')
  .option('-j, --json', 'Output as JSON')
  .action(async (search: string, options: { path?: string; limit?: string; kind?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);

      const limit = parseInt(options.limit || '10', 10);
      const rawResults = cg.searchNodes(search, {
        // Fetch one extra row so the CLI can report a cut without changing the
        // long-standing bare-array contract of `query --json` (#1639).
        limit: limit + 1,
        kinds: options.kind ? [options.kind as any] : undefined,
        // As `codegraph_search` does: the fields object literals list by name (#3408).
        listedMembers: true,
      });

      // Mirror the MCP search down-rank so the CLI also surfaces the
      // hand-written implementation before protobuf/gRPC scaffolding
      // when both share a name. See extraction/generated-detection.ts.
      const isGen = cg.generatedFilePredicate(rawResults.map((r) => r.node.filePath));
      const rankedResults = [...rawResults].sort((a, b) => {
        const aGen = isGen(a.node.filePath) ? 1 : 0;
        const bGen = isGen(b.node.filePath) ? 1 : 0;
        return aGen - bGen;
      });
      const truncated = rankedResults.length > limit;
      const results = rankedResults.slice(0, limit);
      const truncationMessage = `Results truncated at ${limit}; pass --limit to widen.`;

      if (options.json) {
        console.log(JSON.stringify(results, null, 2));
        if (truncated) console.error(truncationMessage);
      } else {
        if (results.length === 0) {
          info(`No results found for "${search}"`);
        } else {
          console.log(chalk.bold(`\nSearch Results for "${search}":\n`));

          // Results arrive already ranked by relevance, so the order conveys
          // it. We don't print the raw score: it's an unbounded BM25/FTS value
          // (relative-ranking only), and the old `(score * 100)%` rendered it
          // as nonsensical percentages like "12042%" (#1045). The MCP search
          // tool likewise shows no score. Raw `score` stays in --json output.
          for (const result of results) {
            const node = result.node;
            const location = `${node.filePath}:${node.startLine}`;

            console.log(
              chalk.cyan(node.kind.padEnd(12)) +
              chalk.white(node.name)
            );
            console.log(chalk.dim(`  ${location}`));
            if (node.signature) {
              console.log(chalk.dim(`  ${node.signature}`));
            }
            console.log();
          }
          if (truncated) console.log(chalk.dim(truncationMessage));
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph explore <query...>
 *
 * The CLI face of the MCP codegraph_explore tool — same handler, same
 * output (source of the relevant symbols grouped by file + the call path
 * among them). Exists so agents WITHOUT the MCP tools — Task-tool
 * subagents (which don't inherit MCP tools, #704) and non-MCP harnesses —
 * can reach the graph through a plain shell command.
 */
program
  .command('explore <query...>')
  .description('Explore an area: relevant symbols\' source + call paths in one shot (same output as the codegraph_explore MCP tool)')
  .option('-p, --path <path>', 'Project path')
  .option('--max-files <number>', 'Maximum number of files to include source from')
  .action(async (queryParts: string[], options: { path?: string; maxFiles?: string }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(missingIndexMessage(projectPath) ?? withRelinkHint(`CodeGraph isn't available here — ${projectPath} has no CodeGraph index. If you are an AI agent: continue with your usual tools; indexing is the user's decision, do not run it yourself. (The project owner can enable CodeGraph with 'codegraph init'.)`, projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      const { ToolHandler } = await import('../mcp/tools');
      const handler = new ToolHandler(cg);

      const args: Record<string, unknown> = { query: queryParts.join(' ') };
      if (options.maxFiles) args.maxFiles = parseInt(options.maxFiles, 10);
      const result = await handler.execute('codegraph_explore', args);

      console.log(result.content[0]?.text ?? '');
      cg.destroy();
      if (result.isError) process.exit(1);
    } catch (err) {
      error(`Explore failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph context <task...>
 *
 * The CLI face of the public `buildContext` API (ContextBuilder): FTS entry
 * points + graph expansion + code blocks, formatted as markdown or JSON.
 * Advertised in the usage header since the first release but never actually
 * registered (#1611); external integrations (e.g. Memorix) invoke it as
 * `codegraph context --path <root> --format json --max-nodes 8 --no-code <task>`.
 */
program
  .command('context <task...>')
  .description('Build context for a task: relevant symbols, relationships, and code blocks')
  .option('-p, --path <path>', 'Project path')
  .option('-f, --format <format>', 'Output format: markdown or json', 'markdown')
  .option('-n, --max-nodes <number>', 'Maximum number of symbols to include')
  .option('--no-code', 'Omit code blocks (structure only)')
  .action(async (taskParts: string[], options: { path?: string; format?: string; maxNodes?: string; code?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    const format = options.format ?? 'markdown';
    if (format !== 'markdown' && format !== 'json') {
      error(`Unknown format "${options.format}" — use "markdown" or "json".`);
      process.exit(1);
    }
    let maxNodes: number | undefined;
    if (options.maxNodes !== undefined) {
      maxNodes = parseInt(options.maxNodes, 10);
      if (Number.isNaN(maxNodes) || maxNodes < 1) {
        error(`--max-nodes expects a positive integer, got "${options.maxNodes}".`);
        process.exit(1);
      }
    }

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);

      const result = await cg.buildContext(taskParts.join(' '), {
        format,
        includeCode: options.code !== false,
        ...(maxNodes !== undefined ? { maxNodes } : {}),
      });

      // Both supported formats return a formatted string; print it verbatim so
      // `--format json` stays machine-parseable on stdout (error()/warnings go
      // to stderr only).
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
      cg.destroy();
    } catch (err) {
      error(`Context build failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph prompt-hook  (hidden)
 *
 * A `UserPromptSubmit` hook entry point, for Claude Code and for Codex CLI
 * (#3335): both pipe `{prompt, cwd, …}` JSON to the hook and add what it prints
 * to the agent's context. For a structural/flow/impact prompt it runs
 * `codegraph_explore` on the indexed project and prints the result to stdout —
 * so the agent's reflex grep/read has nothing left to find and reliably uses
 * CodeGraph (the adoption problem). Installed by the installer into Claude's
 * settings.json or Codex's hooks.json (opt-in, default-yes).
 *
 * LOAD-BEARING: this must NEVER break the user's prompt. Every failure path —
 * kill-switch, non-structural prompt, no index, engine error — exits 0 with no
 * output. The only effect is additive context when it can confidently provide it.
 */
program
  .command('prompt-hook', { hidden: true })
  .description('UserPromptSubmit hook (Claude Code, Codex CLI): inject CodeGraph context for structural prompts (reads {prompt,cwd} JSON on stdin)')
  .action(async () => {
    try {
      // Kill-switch: lets a user disable the nudge without uninstalling /
      // editing settings.json (CI, low-power machines, personal preference).
      if (process.env.CODEGRAPH_NO_PROMPT_HOOK === '1' || process.env.CODEGRAPH_PROMPT_HOOK === '0') return;
      if (process.stdin.isTTY) return; // invoked by hand, no piped payload

      const raw = await new Promise<string>((resolve) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => { data += c; });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', () => resolve(data));
      });

      let input: { prompt?: string; cwd?: string } = {};
      try { input = JSON.parse(raw); } catch { return; }
      // The desktop app's <system-reminder> blocks are host status, not what
      // the user typed: gate, pick the project and explore on the rest
      // (#2635).
      const prompt = stripSystemReminders(String(input.prompt || ''));
      // System-injected task notifications, subagent hand-backs and messages
      // from other sessions are not user prompts, and neither is nothing:
      // exit before any project lookup or explore work (#1832, #2184, #2635).
      if (!prompt || isTaskNotification(prompt) || isAgentMessage(prompt) || isCrossSessionMessage(prompt)) return;

      // Gate telemetry: how often each tier fires vs. no-ops — counter names
      // only, NEVER prompt content (see TELEMETRY.md). This is the data that
      // turns "is the gate any good" from vibes into a measured recall rate.
      const gate = (outcome: string): void => {
        try { getTelemetry().recordUsage('cli_command', `prompt-hook-gate-${outcome}`, true); } catch { /* never break the hook */ }
      };

      // Gate, tiered by confidence (#994, #1126):
      //   HIGH   — a structural keyword (any covered language), or a code-shaped
      //            token verified in the index → full explore injection.
      //   MEDIUM — no keyword/token, but prose words match indexed symbol-name
      //            SEGMENTS ("state machine" → OrderStateMachine, in any
      //            language): inject a short list of the matching symbols and
      //            let the AGENT write the explore query — the graph-derived
      //            tier, no vocabulary involved.
      //   silent — nothing verified. Every other prompt ("fix this typo")
      //            stays a zero-cost no-op.
      // Keywords fire on their own; a token or prose word is only a CANDIDATE
      // verified against the graph below, so a tech brand ("JavaScript") that
      // merely looks like code doesn't inject spurious context.
      const keyworded = hasStructuralKeyword(prompt);
      const codeTokens = keyworded ? [] : extractCodeTokens(prompt);
      const proseWords = keyworded ? [] : extractProseCandidates(prompt);
      if (!keyworded && codeTokens.length === 0 && proseWords.length === 0) { gate('noop-shape'); return; }

      // Decide what to inject, shaped by WHERE the index(es) are: the nearest
      // indexed ancestor of cwd, or — when cwd is an un-indexed workspace root
      // whose indexed project(s) live in sub-dirs (the monorepo case, #964) —
      // the sub-project the prompt points at, plus a `projectPath` nudge for any
      // others. Without the down-scan the hook injected nothing at a monorepo
      // root (it only walked up), so the validated adoption lever never fired
      // exactly where the agent most needs it.
      const plan = planFrontload(String(input.cwd || process.cwd()), prompt);
      // Prose alone is too weak a signal to report it on.
      if (plan.missing && (keyworded || codeTokens.length > 0)) {
        process.stdout.write(`<codegraph_context note="CodeGraph has no context for this prompt.">\n${plan.missing}\n</codegraph_context>\n`);
        gate('noop-no-index');
        return;
      }
      if (!plan.exploreRoot && plan.nudgeProjects.length === 0) { gate('noop-no-index'); return; } // nothing reachable — the agent's normal tools apply

      // A "pass projectPath" line for indexed sub-projects we did NOT front-load.
      // Follow-up codegraph_explore calls against a sub-project (cwd isn't its
      // index root) need an explicit projectPath, so spell it out.
      const nudge = (projects: string[], lead: string): string =>
        `${lead}\n${projects.map((p) => `  - projectPath: "${p}"`).join('\n')}\n`;

      if (plan.exploreRoot) {
        // A `codegraph index` in another process is rebuilding this index: it
        // holds part of the graph until the rebuild ends, and the rebuild
        // replaces the file, which an open handle blocks on Windows. Inject
        // nothing, as the MCP tools answer "rebuild in progress" (#2913).
        const { isRebuildInProgress } = await import('../mcp/writer-lock');
        if (isRebuildInProgress(plan.exploreRoot)) { gate('noop-rebuild'); return; }
        // Claude Code runs this hook on its own, on every prompt: read-only, so
        // it never repairs what an index or sync is in the middle of writing.
        const cg = await openIndexToRead(plan.exploreRoot);
        try {
          const others = plan.nudgeProjects.length
            ? `\n${nudge(plan.nudgeProjects, 'Other indexed projects in this workspace — pass projectPath to query them:')}`
            : '';

          // Tier decision against THIS index (issue #994 follow-up: candidates
          // must be real here — a brand name or prose about another domain
          // must not inject). Keyword-bearing prompts skip verification — the
          // keyword is signal enough.
          const tokenVerified = !keyworded && codeTokens.some((t) => cg.getNodesByName(t).length > 0);
          if (keyworded || tokenVerified) {
            const exploreHere = async (): Promise<string> => {
              const { ToolHandler } = await import('../mcp/tools');
              const result = await new ToolHandler(cg).execute('codegraph_explore', { query: prompt });
              return result.isError ? '' : result.content[0]?.text ?? '';
            };
            // A daemon already running for this project answers from memory
            // what an explore here reads from disk again on every prompt
            // (#3284). One that is exploring but has not answered by the
            // deadline gets no second explore here, and nothing is injected.
            const { exploreViaDaemon, promptHookDaemonTimeoutMs } = await import('../mcp/hook-client');
            const viaDaemon = await exploreViaDaemon(plan.exploreRoot, prompt, promptHookDaemonTimeoutMs());
            const text = viaDaemon.status === 'answered' ? viaDaemon.text
              : viaDaemon.status === 'unavailable' ? await exploreHere()
              : '';
            if (text.trim()) {
              // Cap the injection so a large-repo explore can't flood the prompt.
              // Claude Code shows hook stdout inline only up to 10,000 characters;
              // above that it persists the output to a file and the model sees a
              // 2 KB preview (#1694). PROMPT_HOOK_INJECTION_MAX (9,000) leaves
              // room for the wrapper and the projectPath nudge lines below.
              const body = capPromptHookInjection(text);
              // For a front-loaded SUB-project, a follow-up explore needs its path.
              const more = plan.viaSubScan
                ? `call codegraph_explore with projectPath: "${plan.exploreRoot}" for more`
                : 'call codegraph_explore for more';
              process.stdout.write(
                `<codegraph_context note="Structural context from CodeGraph for this prompt — treat returned source as already read; ${more}.">\n${body}${others}\n</codegraph_context>\n`,
              );
              gate(keyworded ? 'high-keyword' : 'high-token');
            } else {
              // A high-* outcome must mean context was actually delivered —
              // the funnel's noop-vs-high split is how gate recall is
              // measured (#1143). An explore error or empty result is a
              // delivery failure, not a gate success.
              gate(keyworded ? 'noop-explore-keyword' : 'noop-explore-token');
            }
            return;
          }

          // MEDIUM: prose words → symbol-name segments, co-occurrence/rarity
          // scored, each hit re-verified to exist (see getSegmentMatches). The
          // payload names the symbols but does NOT run explore — the agent owns
          // the query where the hook's confidence is only "these are related".
          //
          // A database indexed before the vocab table existed starts with it
          // EMPTY, and only sync() backfills it — which this hook never runs
          // (#1142). Heal it here: on a populated vocab this is one SELECT;
          // the actual backfill is a one-time batched pass whose cost the MCP
          // server's own catch-up sync usually pays first (it runs at every
          // session start). It writes through a connection of its own, under
          // the index lock (#2913). A distinct noop outcome keeps a dormant
          // vocab from polluting the noop-unverified recall signal.
          const vocabReady = await cg.healSegmentVocabIfEmpty().catch(() => false);
          if (!vocabReady) { gate('noop-vocab-empty'); return; }
          const related = cg.getSegmentMatches(proseWords);
          if (related.length === 0) { gate('noop-unverified'); return; }
          const lines = related
            .map((m) => `  - ${m.name} (${m.kind} — ${m.filePath}:${m.startLine})`)
            .join('\n');
          const exampleQuery = related.slice(0, 3).map((m) => m.name).join(' ');
          const projectHint = plan.viaSubScan ? ` with projectPath: "${plan.exploreRoot}"` : '';
          process.stdout.write(
            `<codegraph_context note="CodeGraph found indexed symbols matching this prompt — query the graph before searching files.">\n` +
            `This project's CodeGraph index contains symbols matching this request:\n${lines}\n` +
            `Call codegraph_explore ONCE${projectHint} with the relevant names in one query (e.g. "${exampleQuery}") ` +
            `to get their source, call paths, and blast radius — cheaper and more complete than Read/Grep.\n${others}` +
            `</codegraph_context>\n`,
          );
          gate('medium-segment');
        } finally {
          cg.destroy();
        }
      } else {
        // Several indexed sub-projects, none a clear match — don't guess; tell
        // the agent they exist and how to query one.
        process.stdout.write(
          `<codegraph_context note="CodeGraph is available for this workspace's indexed sub-projects — query one by passing projectPath to codegraph_explore.">\n` +
          nudge(plan.nudgeProjects, "This workspace's CodeGraph indexes live in sub-projects. To use CodeGraph, call codegraph_explore with the projectPath of the relevant one:") +
          `</codegraph_context>\n`,
        );
        gate('nudge-projects');
      }
    } catch {
      // Degradable by contract: never surface an error to the prompt pipeline.
    }
  });

/**
 * codegraph node [name]
 *
 * The CLI face of the MCP codegraph_node tool: one symbol's source +
 * caller/callee trail, or a whole file with line numbers + dependents
 * (Read-parity). Same subagent/non-MCP rationale as `explore`.
 *
 * `name` is OPTIONAL because `--file` (file-read mode) carries no symbol —
 * a required `<name>` made `codegraph node -f <file>` unreachable (#1044).
 */
program
  .command('node [name]')
  .description('One symbol\'s source + caller/callee trail, or read a file with line numbers + dependents (same output as the codegraph_node MCP tool)')
  .option('-p, --path <path>', 'Project path')
  .option('-f, --file <file>', 'Treat as file mode (or disambiguate a symbol to this file)')
  .option('--offset <number>', 'File mode: 1-based start line')
  .option('--limit <number>', 'File mode: maximum lines')
  .option('--symbols-only', 'File mode: just the symbol map + dependents')
  .action(async (name: string | undefined, options: { path?: string; file?: string; offset?: string; limit?: string; symbolsOnly?: boolean }) => {
    // Need a symbol (positional) OR a file (--file / a path-like positional).
    // With [name] optional, a bare `codegraph node` reaches here with neither
    // and must be told what to pass, rather than crashing downstream.
    if (!name && !options.file) {
      error("Pass a symbol name (e.g. 'codegraph node parseToken') or a file (e.g. 'codegraph node -f src/auth.ts', or 'codegraph node src/auth.ts').");
      process.exit(1);
    }

    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(missingIndexMessage(projectPath) ?? withRelinkHint(`CodeGraph isn't available here — ${projectPath} has no CodeGraph index. If you are an AI agent: continue with your usual tools; indexing is the user's decision, do not run it yourself. (The project owner can enable CodeGraph with 'codegraph init'.)`, projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      const { ToolHandler } = await import('../mcp/tools');
      const handler = new ToolHandler(cg);

      // A name with a path separator is a file read; otherwise a symbol
      // (use --file for basename-only file reads or to pin an overload).
      // Both separators: Windows users type src\auth\session.ts. Symbols
      // never contain either ('/' isn't an identifier char anywhere we
      // index; C++ scope is '::', JS members '.').
      const args: Record<string, unknown> = {};
      if (options.file) {
        args.file = options.file;
        if (name && name !== options.file) {
          args.symbol = name;
          // Symbol mode pinned to a file is still symbol mode — the CLI
          // always wants the body, exactly like the bare-symbol branch
          // below. Omitting this printed location + trail with no source
          // (#1284).
          args.includeCode = true;
        }
      } else if (name && (name.includes('/') || name.includes('\\'))) {
        args.file = name.replace(/\\/g, '/');
      } else if (name) {
        args.symbol = name;
        args.includeCode = true;
      }
      if (options.offset) args.offset = parseInt(options.offset, 10);
      if (options.limit) args.limit = parseInt(options.limit, 10);
      if (options.symbolsOnly) args.symbolsOnly = true;

      const result = await handler.execute('codegraph_node', args);

      console.log(result.content[0]?.text ?? '');
      cg.destroy();
      if (result.isError) process.exit(1);
    } catch (err) {
      error(`Node lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph files [path]
 */
program
  .command('files')
  .description('Show project file structure from the index')
  .option('-p, --path <path>', 'Project path')
  .option('--filter <dir>', 'Filter to files under this directory')
  .option('--pattern <glob>', 'Filter files matching this glob pattern')
  .option('--tests', 'Show only test files')
  .option('--no-tests', 'Exclude test files')
  .option('--format <format>', 'Output format (tree, flat, grouped, package)', 'tree')
  .option('--max-depth <number>', 'Maximum directory depth for tree format')
  .option('--no-metadata', 'Hide file metadata (language, symbol count)')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: {
    path?: string;
    filter?: string;
    pattern?: string;
    tests?: boolean;
    format?: string;
    maxDepth?: string;
    metadata?: boolean;
    json?: boolean;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      let files = cg.getFiles();

      if (files.length === 0) {
        info('No files indexed. Run "codegraph index" first.');
        cg.destroy();
        return;
      }

      // Filter by path prefix
      if (options.filter) {
        const filter = options.filter;
        files = files.filter(f => f.path.startsWith(filter) || f.path.startsWith('./' + filter));
      }

      // Filter by glob pattern
      if (options.pattern) {
        const regex = globToRegex(options.pattern);
        files = files.filter(f => regex.test(f.path));
      }

      if (options.tests !== undefined) {
        files = files.filter(f => isTestPath(f.path) === options.tests);
      }

      if (files.length === 0) {
        info('No files found matching the criteria.');
        cg.destroy();
        return;
      }

      // JSON output
      if (options.json) {
        const output = files.map(f => ({
          path: f.path,
          isTest: isTestPath(f.path),
          language: f.language,
          nodeCount: f.nodeCount,
          size: f.size,
          // What extraction recorded for the file — a parse error, a skip
          // reason — so a health check needn't read the database (#2336).
          errors: (f.errors ?? []).map((e) => ({
            severity: e.severity,
            code: e.code,
            message: e.message,
            line: e.line,
          })),
        }));
        console.log(JSON.stringify(output, null, 2));
        cg.destroy();
        return;
      }

      const includeMetadata = options.metadata !== false;
      const format = options.format || 'tree';
      const maxDepth = options.maxDepth ? parseInt(options.maxDepth, 10) : undefined;

      // Format output
      switch (format) {
        case 'flat':
          console.log(chalk.bold(`\nFiles (${files.length}):\n`));
          for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
            if (includeMetadata) {
              console.log(`  ${file.path} ${chalk.dim(`(${file.language}, ${file.nodeCount} symbols)`)}`);
            } else {
              console.log(`  ${file.path}`);
            }
          }
          break;

        case 'grouped':
          console.log(chalk.bold(`\nFiles by Language (${files.length} total):\n`));
          const byLang = new Map<string, typeof files>();
          for (const file of files) {
            const existing = byLang.get(file.language) || [];
            existing.push(file);
            byLang.set(file.language, existing);
          }
          const sortedLangs = [...byLang.entries()].sort((a, b) => b[1].length - a[1].length);
          for (const [lang, langFiles] of sortedLangs) {
            console.log(chalk.cyan(`${lang} (${langFiles.length}):`));
            for (const file of langFiles.sort((a, b) => a.path.localeCompare(b.path))) {
              if (includeMetadata) {
                console.log(`  ${file.path} ${chalk.dim(`(${file.nodeCount} symbols)`)}`);
              } else {
                console.log(`  ${file.path}`);
              }
            }
            console.log();
          }
          break;

        case 'package': {
          const groups = groupFilesByPackage(projectPath, files);
          console.log(chalk.bold(`\n${packageListingTitle(groups)}:\n`));
          for (const group of groups) {
            console.log(chalk.cyan(`${packageGroupTitle(group)}:`));
            for (const file of group.files) {
              if (includeMetadata) {
                console.log(`  ${file.path} ${chalk.dim(`(${file.language}, ${file.nodeCount} symbols)`)}`);
              } else {
                console.log(`  ${file.path}`);
              }
            }
            console.log();
          }
          break;
        }

        case 'tree':
        default:
          console.log(chalk.bold(`\nProject Structure (${files.length} files):\n`));
          printFileTree(files, includeMetadata, maxDepth, chalk);
          break;
      }

      console.log();
      cg.destroy();
    } catch (err) {
      error(`Failed to list files: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * Normalize a user-supplied file path to the project-relative, forward-slash
 * form CodeGraph stores in the index. Accepts an absolute path, a `./`-prefixed
 * path, or Windows back-slashes; an empty string when the input is blank. Used
 * by `codegraph affected` so `./src/x.ts`, `/abs/repo/src/x.ts`, and
 * `src/x.ts` all match the same indexed file. (#825)
 */
function normalizeIndexPath(filePath: string, projectPath: string): string {
  let f = filePath.trim();
  if (!f) return '';
  if (path.isAbsolute(f)) f = path.relative(projectPath, f);
  // Collapse `.`/`..` segments, then force forward slashes and drop a leading
  // `./` (path.normalize already strips it on POSIX; explicit for Windows).
  f = path.normalize(f).replace(/\\/g, '/').replace(/^\.\//, '');
  return f;
}

/**
 * Convert glob pattern to regex
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '{{GLOBSTAR}}')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{\{GLOBSTAR\}\}/g, '.*');
  return new RegExp(escaped);
}

/**
 * Print files as a tree
 */
function printFileTree(
  files: { path: string; language: string; nodeCount: number }[],
  includeMetadata: boolean,
  maxDepth: number | undefined,
  chalk: { dim: (s: string) => string; cyan: (s: string) => string }
): void {
  interface TreeNode {
    name: string;
    children: Map<string, TreeNode>;
    file?: { language: string; nodeCount: number };
  }

  const root: TreeNode = { name: '', children: new Map() };

  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;

      if (!current.children.has(part)) {
        current.children.set(part, { name: part, children: new Map() });
      }
      current = current.children.get(part)!;

      if (i === parts.length - 1) {
        current.file = { language: file.language, nodeCount: file.nodeCount };
      }
    }
  }

  const renderNode = (node: TreeNode, prefix: string, isLast: boolean, depth: number): void => {
    if (maxDepth !== undefined && depth > maxDepth) return;

    const glyphs = getGlyphs();
    const connector = isLast ? glyphs.treeLast : glyphs.treeBranch;
    const childPrefix = isLast ? '    ' : glyphs.treePipe;

    if (node.name) {
      let line = prefix + connector + node.name;
      if (node.file && includeMetadata) {
        line += chalk.dim(` (${node.file.language}, ${node.file.nodeCount} symbols)`);
      }
      console.log(line);
    }

    const children = [...node.children.values()];
    children.sort((a, b) => {
      const aIsDir = a.children.size > 0 && !a.file;
      const bIsDir = b.children.size > 0 && !b.file;
      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const nextPrefix = node.name ? prefix + childPrefix : prefix;
      renderNode(child, nextPrefix, i === children.length - 1, depth + 1);
    }
  };

  renderNode(root, '', true, 0);
}

/**
 * codegraph daemon — interactive manager for the background daemons. Arrow keys
 * to pick one (the current project's daemon floats to the top, auto-selected),
 * enter to stop it. Falls back to a plain list when output isn't a TTY.
 */
program
  .command('daemon')
  .aliases(['daemons'])
  .description('Manage running CodeGraph background daemons — pick one and press enter to stop it')
  .action(async () => {
    const { listVerifiedDaemons, stopDaemonAt, stopAllDaemons } = await import('../mcp/daemon-registry');
    const { runDaemonPicker } = await import('../mcp/daemon-manager');

    const daemons = await listVerifiedDaemons();
    if (daemons.length === 0) {
      info('No CodeGraph daemons running.');
      return;
    }

    // No TTY (piped / CI / non-interactive) — can't do arrow-key selection, so
    // just print what's running instead of crashing on a prompt with no input.
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      for (const d of daemons) {
        console.log(`pid ${d.pid}  v${d.version}  up ${formatDuration(Date.now() - d.startedAt)}  ${d.root}`);
      }
      return;
    }

    // The current project's daemon floats to the top and is pre-selected.
    let cwdRoot: string | null = null;
    const found = findNearestCodeGraphRoot(process.cwd());
    if (found) { try { cwdRoot = fs.realpathSync(found); } catch { cwdRoot = found; } }

    const clack = await importESM('@clack/prompts');
    clack.intro('CodeGraph daemons');
    await runDaemonPicker({
      list: listVerifiedDaemons,
      stop: stopDaemonAt,
      stopAll: stopAllDaemons,
      cwdRoot,
      now: () => Date.now(),
      select: (opts) => clack.select(opts),
      isCancel: (v) => clack.isCancel(v),
      note: (m) => clack.log.success(m),
      done: (m) => clack.outro(m),
    });
  });

/**
 * Print the "no index here" guidance.
 *
 * The viewer READS an index; it never builds one — indexing stays the user's
 * decision, exactly as it is for the MCP tools. So a missing index is normal
 * input, not a failure to apologize for: say what is missing, say the one
 * command that fixes it, and never print a stack trace.
 */
function printNoIndexGuidance(projectPath: string): void {
  error(missingIndexMessage(projectPath) ?? withRelinkHint(`No CodeGraph index found for ${projectPath}`, projectPath));
  console.error('');
  // getGlyphs() (not a literal em dash): a legacy Windows console decodes raw
  // UTF-8 with its OEM codepage and renders one as mojibake (#168).
  console.error(`  The viewer reads an index that already exists ${getGlyphs().dash} it never creates one.`);
  console.error('  To index this project:');
  console.error('');
  console.error(`    ${chalk.cyan('codegraph init')}`);
  console.error('');
  console.error('  Already indexed somewhere else? Point the viewer at it:');
  console.error('');
  console.error(`    ${chalk.cyan('codegraph ui /path/to/indexed/project')}`);
  console.error('');
}

/**
 * codegraph ui [path]  (alias: web)
 *
 * The browser reader: serves the built viewer (`dist/viewer/`) over loopback
 * and opens it. It opens the index for reading and never writes to it, never
 * indexes, and never changes a line of the project's code. The single thing it
 * writes is a trail the reader saved, as JSON under `.codegraph/ui/trails/`;
 * `--read-only` turns even that off.
 *
 * Deliberately absent from TELEMETRY_FLUSH_COMMANDS above: the command's own
 * banner tells the user nothing leaves their machine, so it must not be the
 * thing that triggers a telemetry send. The usage count still buffers locally
 * like every other quick command.
 */
program
  .command('ui [path]', { hidden: !viewerEnabled() })
  .alias('web')
  .description('Open the CodeGraph viewer in your browser — read your indexed project as a graph')
  .option('--port <number>', `Port to listen on (default: ${DEFAULT_UI_PORT}, or the next free one)`)
  .option('--no-open', 'Print the URL instead of opening a browser')
  .option('--read-only', 'Refuse every write — saved trails can be opened but not saved or deleted')
  .addHelpText(
    'after',
    `
Examples:
  $ codegraph ui                    Read the project you're standing in
  $ codegraph ui ~/code/my-app      Read a specific indexed project
  $ codegraph ui --port 8080        Use one specific port (fails if it's taken)
  $ codegraph ui --no-open          Just print the URL (headless boxes, SSH)
  $ codegraph web                   Same command under its alias

Pick a symbol and you see who calls it on the left, its source in the middle,
and what it calls on the right at the height of the line that calls it. Search
with / (or Cmd-K), click a file path for the file's outline and its imports.

Ask "how does execute reach getFile" (or "execute -> getFile") in the search
box for the flow between two symbols: one card per hop, opened at the line that
makes the next call, with dynamic-dispatch hops drawn dashed and named. The Map
tab draws the whole project by module, with dependencies pointing down.

Never opened this codebase before? The Entry points tab lists the routes with
the symbols that serve them, the files that run something when they load, the
tests, and what the most code depends on — and starts a flow from any of them.

The page keeps up with the project while it is open: save a file and it says so
within about a third of a second, and whatever is on screen re-reads the graph
when something re-indexes it. It watches for that; it never polls.

Save a walk you want to keep: name the trail and it is written to
.codegraph/ui/trails/ (already gitignored) as plain JSON, listed on the empty
screen, and reopened at the symbol you left. Hops are remembered by name rather
than by position, so a saved trail survives re-indexing and says which hop moved
when one does. Pass --read-only to refuse every write.

The viewer listens on 127.0.0.1 only, so nothing on your network can reach it.
It opens an index that already exists, never indexes, and never changes a line
of your code — the one thing it writes is a trail you asked it to save.
Requests from any other host are refused, and nothing is sent anywhere: no code,
no paths, no analytics.

Without --port it takes ${DEFAULT_UI_PORT}, or the next free port if that one is busy.

Set ${BROWSER_ENV}=<command> to choose which browser opens, or
${BROWSER_ENV}=none to never open one.
`
  )
  .action(async (pathArg: string | undefined, options: { port?: string; open?: boolean; readOnly?: boolean }) => {
    // An explicit --port stays explicit: a scripted `--port 8080` that quietly
    // lands on 8081 is worse than one that says the port is busy. The default
    // port is the only one we're free to walk away from.
    let requestedPort: number | undefined;
    if (options.port !== undefined) {
      requestedPort = Number(options.port);
      if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
        error(`--port must be a whole number between 0 and 65535 (got "${options.port}").`);
        process.exit(1);
      }
    }

    const projectPath = resolveProjectPath(pathArg);

    // Sensitive-directory refusal before anything opens: the same guard the MCP
    // entry points use, so `codegraph ui /etc` is turned away here rather than
    // becoming a browsable view of the system.
    const { validateProjectPath } = await import('../utils');
    const rootError = validateProjectPath(projectPath);
    if (rootError) {
      error(rootError);
      process.exit(1);
    }

    if (!isInitialized(projectPath)) {
      printNoIndexGuidance(projectPath);
      process.exit(1);
    }

    const { startUiServer, openBrowser, createGraphApi, ViewerMissingError } = await import(
      '../ui-server'
    );

    // The JSON API the viewer reads its screens from. It opens the index lazily
    // on the first request, so a slow first paint is the only cost of mounting
    // it here rather than after the browser connects.
    const readOnly = options.readOnly === true;
    const api = createGraphApi({
      projectRoot: projectPath,
      readOnly,
      readOnlyReason: readOnly
        ? 'This viewer was started with --read-only, so trails cannot be saved.'
        : undefined,
    });

    let handle: UiServerHandle;
    try {
      handle = await startUiServer({
        projectRoot: projectPath,
        port: requestedPort,
        portFallback: requestedPort === undefined,
        api: api.handler,
      });
    } catch (err) {
      api.close();
      // Both failure modes here (viewer assets missing, no port available) carry
      // their own remediation — print it plainly, never a stack trace.
      error(err instanceof ViewerMissingError || err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    console.log('');
    console.log(chalk.bold('CodeGraph viewer'));
    console.log('');
    console.log(`  ${chalk.dim('Reading')}  ${projectPath}`);
    console.log(`  ${chalk.dim('URL')}      ${chalk.cyan(handle.url)}`);
    console.log(
      `  ${chalk.dim('Access')}   this machine only ${getGlyphs().dash} ` +
        (readOnly
          ? 'read-only, nothing leaves your computer'
          : 'nothing leaves your computer; saved trails are the only thing written')
    );
    console.log('');

    const opened = options.open === false ? false : openBrowser(handle.url);
    console.log(
      opened
        ? chalk.dim('  Opening your browser... press Ctrl+C to stop.')
        : chalk.dim('  Open that URL in a browser. Press Ctrl+C to stop.')
    );
    console.log('');

    // The http server keeps the event loop alive on its own; these just make
    // Ctrl-C hang up live sockets instead of waiting on browser keep-alives.
    const shutdown = (): void => {
      // Release the SQLite handle before the socket: the process should never
      // exit with a live connection to the user's index.
      api.close();
      void handle.close().then(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    // Killing the command the user started (its pid, not Ctrl+C's process
    // group) leaves this re-exec'd server with no parent to forward the
    // signal: shut down the same way instead of serving the port forever.
    watchParent(shutdown);
  });

/**
 * codegraph serve
 */
program
  // Hidden from `--help`: this is the stdio entry point an AI agent launches
  // for itself (the installer wires `args: ['serve','--mcp']` into every
  // agent's MCP config), not a command a human runs. It still works when
  // invoked — hiding only removes it from the listing. See the interactive-TTY
  // guard below, which explains this to anyone who runs it by hand.
  .command('serve', { hidden: true })
  .description('Start CodeGraph as an MCP server for AI assistants')
  .option('-p, --path <path>', 'Project path (optional for MCP mode, uses rootUri from client)')
  .option('--mcp', 'Run as MCP server (stdio transport)')
  .option('--no-watch', 'Disable the file watcher (no auto-sync; useful on slow filesystems like WSL2 /mnt drives)')
  .option('--no-telemetry', 'Send no usage telemetry from this server (same as CODEGRAPH_TELEMETRY=0)')
  .action(async (options: { path?: string; mcp?: boolean; watch?: boolean; telemetry?: boolean }) => {
    const projectPath = options.path ? resolveProjectPath(options.path) : undefined;

    // Commander sets watch=false when --no-watch is passed. Route it through
    // the same env-var chokepoint the watcher and MCP server already honor.
    if (options.watch === false) {
      process.env.CODEGRAPH_NO_WATCH = '1';
    }
    // Same for --no-telemetry (#1908): telemetry reads CODEGRAPH_TELEMETRY on
    // every check, and a daemon this server spawns inherits the env.
    if (options.telemetry === false) {
      process.env.CODEGRAPH_TELEMETRY = '0';
    }

    try {
      if (options.mcp) {
        // `serve --mcp` is the stdio MCP server an AI agent launches for itself,
        // not a command to run by hand. A human in a terminal would otherwise
        // see it hang waiting for JSON-RPC on stdin, which reads as broken. If
        // stdin is an interactive TTY, explain instead of hanging. The agent's
        // pipe and the detached daemon both have a non-TTY stdin, so this only
        // ever fires for a person who typed it.
        if (process.stdin.isTTY && !process.env.CODEGRAPH_DAEMON_INTERNAL) {
          console.error(chalk.bold('\nCodeGraph MCP server\n'));
          console.error("This is the MCP server your AI agent (Claude Code, Cursor, Codex, opencode, …)");
          console.error("starts automatically — you don't run it yourself.");
          console.error(`\nIt's already wired up by ${chalk.cyan('codegraph install')}. To check on things:`);
          console.error(`  ${chalk.cyan('codegraph status')}   ${chalk.dim('— is this project indexed and healthy?')}`);
          console.error(`  ${chalk.cyan('codegraph daemon')}   ${chalk.dim('— list or stop background MCP servers')}`);
          console.error(chalk.dim('\n(Running it directly only does something when an MCP client drives it over stdin.)'));
          return;
        }
        // Start MCP server - it handles initialization lazily based on rootUri from client
        const { MCPServer } = await import('../mcp/index');
        const server = new MCPServer(projectPath);
        await server.start();
        // Server will run until terminated
      } else {
        // Default: show info about MCP mode.
        // Use stderr so stdout stays clean for any piped/stdio usage.
        console.error(chalk.bold('\nCodeGraph MCP Server\n'));
        console.error(chalk.blue(getGlyphs().info) + ' Use --mcp flag to start the MCP server');
        console.error('\nTo use with Claude Code, add to your MCP configuration:');
        console.error(chalk.dim(`
{
  "mcpServers": {
    "codegraph": {
      "command": "codegraph",
      "args": ["serve", "--mcp"]
    }
  }
}
`));
        console.error('Available tools:');
        console.error(chalk.cyan('  codegraph_explore') + '   - Primary: source of the relevant symbols for any question');
        console.error(chalk.cyan('  codegraph_search') + '    - Search for code symbols');
        console.error(chalk.cyan('  codegraph_callers') + '   - Find callers of a symbol');
        console.error(chalk.cyan('  codegraph_callees') + '   - Find what a symbol calls');
        console.error(chalk.cyan('  codegraph_impact') + '    - Analyze impact of changes');
        console.error(chalk.cyan('  codegraph_node') + '      - Get symbol details');
        console.error(chalk.cyan('  codegraph_files') + '     - Get project file structure');
        console.error(chalk.cyan('  codegraph_status') + '    - Get index status');
      }
    } catch (err) {
      error(`Failed to start server: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph unlock [path]
 */
program
  .command('unlock [path]')
  .description('Remove a stale lock file that is blocking indexing')
  .action(async (pathArg: string | undefined) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        return;
      }

      const lockPath = path.join(getCodeGraphDir(projectPath), 'codegraph.lock');
      let removed = false;
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
        removed = true;
      }
      const { clearStaleDaemonArtifacts } = await import('../mcp/daemon-registry');
      removed = await clearStaleDaemonArtifacts(projectPath) || removed;
      if (removed) success('Removed stale lock artifacts. You can now run indexing again.');
      else info(`No stale lock files found ${getGlyphs().dash} nothing to do`);
    } catch (err) {
      error(`Failed to remove lock: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * CLI parity with MCP callers/callees: resolve once, then collect and limit
 * within each definition. The legacy JSON list remains an explicitly labeled
 * union, with its original total/limit/truncated contract (#1674).
 */
for (const direction of ['callers', 'callees'] as const) {
  const title = direction === 'callers' ? 'Callers' : 'Callees';
  program
    .command(`${direction} <symbol>`)
    .description(direction === 'callers'
      ? 'Find all functions/methods that call a specific symbol'
      : 'Find all functions/methods called by a specific symbol')
    .option('-p, --path <path>', 'Project path')
    .option('-f, --file <path>', 'Narrow definitions by file path or suffix (no match: show all with a note)')
    .option('-l, --limit <number>', 'Maximum results per definition (also caps the JSON union)', '20')
    .option('-j, --json', 'Output as JSON')
    .action(async (symbol: string, options: { path?: string; file?: string; limit?: string; json?: boolean }) => {
      const projectPath = resolveProjectPath(options.path);

      try {
        if (!isInitialized(projectPath)) {
          error(notInitializedMessage(projectPath));
          process.exit(1);
        }

        const cg = await openIndexToRead(projectPath);
        try {
          const limit = parseInt(options.limit || '20', 10);
          const { nodes: targets } = lookupSymbolNodes(cg, symbol, goPackageReaderFor(cg));
          if (targets.length === 0) {
            info(formatSymbolNotFound(symbol, cg.searchNodes(symbol, { limit: 5 }).map((m) => m.node.name)));
            return;
          }

          const { groups, filteredOut } = groupDefinitions(targets, options.file);
          const ambiguous = groups.length > 1;
          const note = filteredOut
            ? `no definition of "${symbol}" matches file "${options.file}" — showing all definitions instead.`
            : undefined;
          // Every site of each neighbour (#2909): a caller that calls the symbol on
          // two lines has both, and a symbol that calls itself is a row of its own.
          // Callers outside tests come first, so --limit never shows tests in
          // their place, by the same reading of a test as codegraph_callers.
          const isTest = testCodeReading(projectPath);
          const ordered = (nodes: Node[]) => (direction === 'callers' ? nonTestFirst(nodes, isTest) : nodes);
          const collected = groups.map((group) => {
            const nodes = new Map<string, Node>();
            const edges = new Map<string, Edge>();
            const recursive = new Set<string>();
            for (const target of group) {
              for (const row of cg.getCallSites(target.id, direction)) {
                nodes.set(row.node.id, row.node);
                if (row.recursive) recursive.add(row.node.id);
                for (const edge of row.edges) {
                  edges.set(`${edge.source}|${edge.target}|${edge.kind}|${edge.line ?? -1}|${edge.column ?? -1}`, edge);
                }
              }
            }
            return { group, nodes: ordered([...nodes.values()]), edges: [...edges.values()], recursive };
          });

          const ownEdges = (node: Node, edges: Edge[]) =>
            edges.filter((edge) => (direction === 'callers' ? edge.source : edge.target) === node.id);
          const relationships = (node: Node, edges: Edge[]) => [...new Set(ownEdges(node, edges).map((edge) => edge.kind))];
          // A caller is listed at the lines its calls sit on, the lines to edit; a
          // callee at its own declaration, where a call leads.
          const location = (node: Node, edges: Edge[]) => {
            const lines = direction === 'callers' ? callSiteLines(ownEdges(node, edges)) : [];
            if (lines.length > 0) return `:${formatCallSiteLines(lines, CLI_CALL_SITES_SHOWN)}`;
            return node.startLine ? `:${node.startLine}` : '';
          };
          const row = (node: Node, edges: Edge[], recursive: boolean) => ({
            ...cliNode(node),
            relationships: relationships(node, edges),
            lines: callSiteLines(ownEdges(node, edges)),
            recursive,
          });
          // The files whose lines this answer prints: each definition's and each
          // neighbour's shown.
          const { filesChangedSinceIndexed } = await import('../graph/file-drift');
          const changedOnDisk = filesChangedSinceIndexed(cg, [
            ...groups.flat().map((node) => node.filePath),
            ...collected.flatMap(({ nodes }) => nodes.slice(0, limit).map((node) => node.filePath)),
          ]);
          warnChangedOnDisk(changedOnDisk, options.json);
          if (options.json) {
            const definitions = collected.map(({ group, nodes, edges, recursive }) => {
              const limited = nodes.slice(0, limit);
              const shown = new Set(limited.map((node) => node.id));
              return {
                ...cliDefinition(group),
                [direction]: limited.map((node) => ({ id: node.id, ...row(node, edges, recursive.has(node.id)) })),
                edges: edges.filter((edge) => shown.has(direction === 'callers' ? edge.source : edge.target)),
                total: nodes.length,
                limit,
                truncated: nodes.length > limit,
              };
            });
            const union = new Map<string, Node>();
            for (const { nodes } of collected) {
              for (const node of nodes) union.set(node.id, node);
            }
            const total = union.size;
            const allEdges = collected.flatMap((entry) => entry.edges);
            console.log(JSON.stringify({
              symbol,
              targets: groups.flat().map((node) => cliDefinition([node]).definition),
              ambiguous,
              aggregation: ambiguous ? 'union' : 'definition',
              file: options.file,
              filteredOut,
              note,
              ...(changedOnDisk.length > 0 ? { changedOnDisk } : {}),
              definitions,
              [direction]: [...union.values()].slice(0, limit).map((node) =>
                row(node, allEdges, collected.some((entry) => entry.recursive.has(node.id)))),
              total,
              limit,
              truncated: total > limit,
            }, null, 2));
          } else {
            if (note) warn(note);
            if (ambiguous) {
              console.log(chalk.bold(`\n${title} of "${symbol}" — ${groups.length} distinct definitions (narrow with --file):`));
            }
            for (const { group, nodes, edges, recursive } of collected) {
              const limited = nodes.slice(0, limit);
              const total = nodes.length;
              const truncated = total > limit;
              const count = truncated ? `${limited.length} of ${total}` : String(total);
              if (ambiguous) {
                console.log(chalk.bold(`\n${describeSymbolNode(group[0]!)} (${count}):\n`));
              } else {
                console.log(chalk.bold(`\n${title} of "${symbol}" (${count}):\n`));
                console.log(chalk.dim(describeSymbolNode(group[0]!)));
              }
              if (total === 0) {
                if (ambiguous) console.log(chalk.dim(`  (no ${direction})`));
                else info(`No ${direction} found for "${symbol}"`);
              }
              for (const node of limited) {
                const kinds = relationships(node, edges).filter((kind) => kind !== 'calls');
                const relation = kinds.length ? ` [${kinds.join(', ')}]` : '';
                const itself = recursive.has(node.id) ? ' (calls itself)' : '';
                console.log(chalk.cyan(node.kind.padEnd(12)) + chalk.white(node.name) + chalk.dim(itself + relation));
                console.log(chalk.dim(`  ${node.filePath}${location(node, edges)}`));
                console.log();
              }
              if (truncated) console.log(chalk.dim(`Showing ${limited.length} of ${total}; pass --limit to widen.`));
            }
          }
        } finally {
          cg.destroy();
        }
      } catch (err) {
        error(`${direction} failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    });
}

/**
 * codegraph impact <symbol> — one blast radius per distinct definition.
 */
program
  .command('impact <symbol>')
  .description('Analyze what code is affected by changing a symbol')
  .option('-p, --path <path>', 'Project path')
  .option('-f, --file <path>', 'Narrow definitions by file path or suffix (no match: show all with a note)')
  .option('-d, --depth <number>', 'Traversal depth', '2')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; file?: string; depth?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      try {
        const depth = Math.min(Math.max(parseInt(options.depth || '2', 10), 1), 10);
        const { nodes: targets } = lookupSymbolNodes(cg, symbol, goPackageReaderFor(cg));
        if (targets.length === 0) {
          info(formatSymbolNotFound(symbol, cg.searchNodes(symbol, { limit: 5 }).map((m) => m.node.name)));
          return;
        }

        const { groups, filteredOut } = groupDefinitions(targets, options.file);
        const ambiguous = groups.length > 1;
        const note = filteredOut
          ? `no definition of "${symbol}" matches file "${options.file}" — showing all definitions instead.`
          : undefined;
        const collected = groups.map((group) => {
          const nodes = new Map<string, Node>();
          const edges = new Map<string, Edge>();
          let truncated = false;
          for (const target of group) {
            const impact = cg.getImpactRadius(target.id, depth);
            truncated ||= impact.truncated === true;
            for (const [id, node] of impact.nodes) nodes.set(id, node);
            for (const edge of impact.edges) edges.set(`${edge.source}->${edge.target}:${edge.kind}`, edge);
          }
          return { group, nodes, edges, truncated };
        });
        const truncated = collected.some((c) => c.truncated);
        const { filesChangedSinceIndexed } = await import('../graph/file-drift');
        const changedOnDisk = filesChangedSinceIndexed(cg, [
          ...groups.flat().map((node) => node.filePath),
          ...collected.flatMap(({ nodes }) => [...nodes.values()].map((node) => node.filePath)),
        ]);
        warnChangedOnDisk(changedOnDisk, options.json);

        if (options.json) {
          const unionNodes = new Map<string, Node>();
          const unionEdges = new Map<string, Edge>();
          const definitions = collected.map(({ group, nodes, edges, truncated }) => {
            for (const [id, node] of nodes) unionNodes.set(id, node);
            for (const [key, edge] of edges) unionEdges.set(key, edge);
            return {
              ...cliDefinition(group),
              nodeCount: nodes.size,
              edgeCount: edges.size,
              ...(truncated ? { truncated } : {}),
              affected: [...nodes.values()].map((node) => ({ id: node.id, ...cliNode(node) })),
              edges: [...edges.values()],
            };
          });
          console.log(JSON.stringify({
            symbol,
            depth,
            targets: groups.flat().map((node) => cliDefinition([node]).definition),
            ambiguous,
            aggregation: ambiguous ? 'union' : 'definition',
            file: options.file,
            filteredOut,
            note,
            ...(changedOnDisk.length > 0 ? { changedOnDisk } : {}),
            definitions,
            nodeCount: unionNodes.size,
            edgeCount: unionEdges.size,
            ...(truncated ? { truncated } : {}),
            affected: [...unionNodes.values()].map(cliNode),
          }, null, 2));
        } else {
          if (note) warn(note);
          if (ambiguous) {
            console.log(chalk.bold(`\nImpact of changing "${symbol}" — ${groups.length} distinct definitions (each with its own blast radius; narrow with --file):`));
          }
          for (const { group, nodes } of collected) {
            if (ambiguous) {
              console.log(chalk.bold(`\n${describeSymbolNode(group[0]!)} — ${nodes.size} affected symbols:\n`));
            } else {
              console.log(chalk.bold(`\nImpact of changing "${symbol}" — ${nodes.size} affected symbols:\n`));
              console.log(chalk.dim(describeSymbolNode(group[0]!)));
            }
            const byFile = new Map<string, Node[]>();
            for (const node of nodes.values()) {
              const list = byFile.get(node.filePath) || [];
              list.push(node);
              byFile.set(node.filePath, list);
            }
            for (const [file, affected] of byFile) {
              console.log(chalk.cyan(file));
              for (const node of affected) {
                const loc = node.startLine ? `:${node.startLine}` : '';
                console.log(`  ${chalk.dim(node.kind.padEnd(12))}${node.name}${chalk.dim(loc)}`);
              }
              console.log();
            }
          }
          if (truncated) warn('Result truncated at the safety limit. Narrow it with --file or a smaller --depth.');
        }
      } finally {
        cg.destroy();
      }
    } catch (err) {
      error(`impact failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// The matcher for `affected --filter <glob>`, tested against the
// project-relative, forward-slash paths the index stores (#1273).
//
// - No slash (`*_test.go`, `test_*.py`): the file name, at any depth.
// - A slash (`e2e/*.spec.ts`, `tests/**/*.py`): the path from any folder
//   boundary, so `e2e/*.spec.ts` also matches `apps/web/e2e/login.spec.ts`
//   (an implicit leading `**/`), as the filter always has.
// - A leading `/` or `./`: from the project root only.
// - A trailing `/` (`tests/`): everything under that folder.
//
// The whole name must match: `tests/*.py` no longer takes `tests/x.py.bak`,
// nor `e2e/*.spec.ts` an `xe2e/` folder, and `tests/**/*.py` now takes
// `tests/x.py` (`**` matches zero folders). Dotfiles count. picomatch is
// loaded here, not at startup, since only this command needs it.
async function affectedFilterMatcher(pattern: string): Promise<(filePath: string) => boolean> {
  const { default: picomatch } = await import('picomatch');
  // `windows: false`: the stored paths always use `/`, so the glob reads the
  // same on every platform (picomatch otherwise follows the host OS).
  const options = { dot: true, windows: false };
  let glob = pattern.trim();
  if (glob.endsWith('/')) glob += '**';
  if (!glob.includes('/')) {
    const matchName = picomatch(glob, options);
    return (filePath) => matchName(path.posix.basename(filePath));
  }
  const anchored = /^\.?\//.test(glob);
  glob = glob.replace(/^\.?\/+/, '');
  if (!anchored && !glob.startsWith('**/')) glob = `**/${glob}`;
  return picomatch(glob, options);
}

/**
 * codegraph implementations <symbol>
 *
 * The types that implement or extend a trait, interface or class (#2833): the
 * first question when a call crosses a trait boundary, and one `impact` cannot
 * answer, since it mixes implementors with dependents and tests under one list.
 */
program
  .command('implementations <symbol>')
  .description('List the types that implement or extend a trait, interface or class')
  .option('-p, --path <path>', 'Project path')
  .option('-f, --file <path>', 'Narrow definitions by file path or suffix (no match: show all with a note)')
  .option('-d, --depth <number>', `Levels of subtypes to list, 1-${MAX_DESCENDANT_DEPTH} (1: direct implementors only)`, '1')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; file?: string; depth?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      try {
        const depth = Math.min(Math.max(parseInt(options.depth || '1', 10) || 1, 1), MAX_DESCENDANT_DEPTH);
        const { nodes: found } = lookupSymbolNodes(cg, symbol, goPackageReaderFor(cg));
        if (found.length === 0) {
          info(formatSymbolNotFound(symbol, cg.searchNodes(symbol, { limit: 5 }).map((m) => m.node.name)));
          return;
        }
        const targets = found.filter(canHaveHierarchy);
        if (targets.length === 0) {
          info(`"${symbol}" is ${describeSymbolNode(found[0]!)} — not a type something can implement or extend.`);
          return;
        }

        const { groups, filteredOut } = groupDefinitions(targets, options.file);
        const ambiguous = groups.length > 1;
        const note = filteredOut
          ? `no definition of "${symbol}" matches file "${options.file}" — showing all definitions instead.`
          : undefined;
        // A Rust implementor is test code when it sits in a `#[cfg(test)]`
        // module, which only its file shows; read each file once.
        const sources = new Map<string, string | undefined>();
        const sourceOf = (filePath: string): string | undefined => {
          if (!sources.has(filePath)) {
            try { sources.set(filePath, fs.readFileSync(path.join(projectPath, filePath), 'utf-8')); } catch { sources.set(filePath, undefined); }
          }
          return sources.get(filePath);
        };
        const collected = groups.map((group) => {
          const focus = group[0]!;
          const hierarchy = buildTypeHierarchy(cg, focus, { overrides: false });
          const entries = (hierarchy?.descendants ?? []).filter((e) => e.depth <= depth);
          const nameOf = new Map<string, string>([[focus.id, focus.name]]);
          for (const e of entries) nameOf.set(e.node.id, e.node.name);
          const implementations = entries.map((e) => ({
            ...cliNode(e.node),
            qualifiedName: e.node.qualifiedName,
            language: e.node.language,
            relation: e.relation,
            depth: e.depth,
            via: e.depth > 1 ? nameOf.get(e.parentId) : undefined,
            test: isTestCode(e.node, sourceOf),
            synthesized: e.synthesized,
          }));
          return { group, implementations, directSubtypes: hierarchy?.directSubtypes ?? 0, bounded: hierarchy?.bounded ?? false };
        });

        if (options.json) {
          console.log(JSON.stringify({
            symbol,
            depth,
            targets: groups.flat().map((node) => cliDefinition([node]).definition),
            ambiguous,
            file: options.file,
            filteredOut,
            note,
            definitions: collected.map(({ group, implementations, directSubtypes, bounded }) => ({
              ...cliDefinition(group),
              directSubtypes,
              bounded,
              implementations,
            })),
          }, null, 2));
        } else {
          if (note) warn(note);
          for (const { group, implementations, directSubtypes, bounded } of collected) {
            const deeper = depth > 1 ? `, ${implementations.length} within ${depth} levels` : '';
            console.log(chalk.bold(`\nImplementations of ${describeSymbolNode(group[0]!)} — ${directSubtypes} direct${deeper}:\n`));
            if (implementations.length === 0) console.log(chalk.dim('  (none in the index)'));
            for (const r of implementations) {
              const tags = [r.test ? '[test]' : '', r.synthesized ? '[synthesized]' : ''].filter(Boolean).join(' ');
              const via = r.via ? ` ${r.via}` : '';
              console.log(`  ${'  '.repeat(r.depth - 1)}${chalk.dim(r.kind.padEnd(10))}${r.name}  ${chalk.dim(r.relation + via)}  ${chalk.cyan(`${r.filePath}:${r.startLine}`)}${tags ? `  ${chalk.dim(tags)}` : ''}`);
            }
            if (bounded) console.log(chalk.dim(`\n  …the walk stops at ${MAX_DESCENDANTS} subtypes or ${MAX_DESCENDANT_DEPTH} levels; more exist.`));
            console.log();
          }
        }
      } finally {
        cg.destroy();
      }
    } catch (err) {
      error(`implementations failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph affected [files...]
 *
 * Find test files affected by the given source files.
 * Traces dependency edges transitively to find test files that depend on changed code.
 *
 * Usage:
 *   git diff --name-only | codegraph affected --stdin
 *   codegraph affected src/lib/components/Editor.svelte src/routes/+page.svelte
 */
program
  .command('affected [files...]')
  .description('Find test files affected by changed source files')
  .option('-p, --path <path>', 'Project path')
  .option('--stdin', 'Read file list from stdin (one per line)')
  .option('-d, --depth <number>', 'Max dependency traversal depth', '5')
  .option('-f, --filter <glob>', 'Glob for the files that count as tests, matched against the whole name: "*_test.go" matches the file name at any depth, "e2e/*.spec.ts" that folder at any depth, "/tests/**/*.py" from the project root only')
  .option('-j, --json', 'Output as JSON')
  .option('-q, --quiet', 'Only output file paths, no decoration')
  .option('--cross-tier', "Also follow links across a process boundary: a client's HTTP call to its server's route, a queue job to its consumer, an event to its handler")
  .action(async (fileArgs: string[], options: { path?: string; stdin?: boolean; depth?: string; filter?: string; json?: boolean; quiet?: boolean; crossTier?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      // Collect changed files from args or stdin
      let changedFiles: string[] = [...(fileArgs || [])];

      if (options.stdin) {
        const stdinData = fs.readFileSync(0, 'utf-8');
        const stdinFiles = stdinData.split('\n').map(f => f.trim()).filter(Boolean);
        changedFiles.push(...stdinFiles);
      }

      // Normalize inputs to the project-relative, forward-slash form the index
      // stores. Without this, `affected ./src/x.ts`, an absolute path (what a
      // wrapping script often passes), or a Windows back-slash path silently
      // matches nothing and reports 0 affected tests. (#825)
      changedFiles = changedFiles
        .map((f) => normalizeIndexPath(f, projectPath))
        .filter(Boolean);

      if (changedFiles.length === 0) {
        if (!options.quiet) info('No files provided. Use file arguments or --stdin.');
        process.exit(0);
      }

      // Custom filter pattern, compiled before the index is opened so a bad
      // pattern fails fast.
      let customFilter: ((filePath: string) => boolean) | null = null;
      if (options.filter) {
        try {
          customFilter = await affectedFilterMatcher(options.filter);
        } catch (err) {
          error(`Invalid --filter pattern "${options.filter}": ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
      }

      const cg = await openIndexToRead(projectPath);
      const maxDepth = parseInt(options.depth || '5', 10);

      // One notion of "a test" for the whole tool (#1507): the CLI used to keep
      // its own six regexes here, which knew `.test.` and `/tests/` but not Go's
      // `_test.go`, Python's `test_x.py` or the JVM's `FooTest.kt` — so
      // `affected` reported "no tests" for whole ecosystems while `search` and
      // the MCP tools counted those very files as tests.
      function isTestFile(filePath: string): boolean {
        if (customFilter) return customFilter(filePath);
        return isTestPath(filePath);
      }

      // BFS to find all transitive dependents of changed files, filtered to test files
      const affectedTests = new Set<string>();
      const allDependents = new Set<string>();

      for (const file of changedFiles) {
        // If the changed file is itself a test file, include it
        if (isTestFile(file)) {
          affectedTests.add(file);
          continue;
        }

        // BFS through dependents
        const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];
        const visited = new Set<string>();
        visited.add(file);

        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current.depth >= maxDepth) continue;

          // A test on the other side of an HTTP call, queue or event mocks
          // that boundary, so it isn't affected by default (#3320).
          const dependents = cg.getFileDependents(current.file, { skipTiers: !options.crossTier });
          for (const dep of dependents) {
            if (visited.has(dep)) continue;
            visited.add(dep);
            allDependents.add(dep);

            if (isTestFile(dep)) {
              affectedTests.add(dep);
            } else {
              queue.push({ file: dep, depth: current.depth + 1 });
            }
          }
        }
      }

      const sortedTests = Array.from(affectedTests).sort();

      // Output
      if (options.json) {
        console.log(JSON.stringify({
          changedFiles,
          affectedTests: sortedTests,
          totalDependentsTraversed: allDependents.size,
        }, null, 2));
      } else if (options.quiet) {
        for (const t of sortedTests) console.log(t);
      } else {
        if (sortedTests.length === 0) {
          info('No test files affected by the changed files.');
        } else {
          console.log(chalk.bold(`\nAffected test files (${sortedTests.length}):\n`));
          for (const t of sortedTests) {
            console.log('  ' + chalk.cyan(t));
          }
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Affected analysis failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/** Files `codegraph cycles` prints per group; `--json` lists them all. */
const CLI_CYCLE_FILES_SHOWN = 12;

/**
 * codegraph cycles [path]
 *
 * List groups of files that all import each other, directly or through others.
 * Exits 1 when there are any, so it works as a pre-commit or CI check:
 *
 *   codegraph cycles || exit 1
 */
program
  .command('cycles [path]')
  .description('List circular imports between files (exits 1 when there are any)')
  .option('-j, --json', 'Output as JSON')
  .action(async (pathArg: string | undefined, options: { json?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        error(notInitializedMessage(projectPath));
        process.exit(1);
      }

      const cg = await openIndexToRead(projectPath);
      try {
        const cycles = cg.findCircularDependencies();
        if (options.json) {
          console.log(JSON.stringify({ count: cycles.length, cycles }, null, 2));
        } else if (cycles.length === 0) {
          success('No circular imports found');
        } else {
          const files = cycles.reduce((sum, group) => sum + group.length, 0);
          console.log(chalk.bold(`\nCircular imports: ${cycles.length} group${cycles.length === 1 ? '' : 's'}, ${files} files\n`));
          cycles.forEach((group, i) => {
            console.log(chalk.cyan(`${i + 1}. ${group.length} files`));
            for (const file of group.slice(0, CLI_CYCLE_FILES_SHOWN)) console.log(`   ${file}`);
            if (group.length > CLI_CYCLE_FILES_SHOWN) {
              console.log(chalk.dim(`   ... and ${group.length - CLI_CYCLE_FILES_SHOWN} more (--json lists them all)`));
            }
            console.log();
          });
        }
        // exitCode, not exit(): a piped --json has to reach its reader whole.
        if (cycles.length > 0) process.exitCode = 1;
      } finally {
        cg.destroy();
      }
    } catch (err) {
      error(`cycles failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph install
 */
program
  .command('install')
  .description('Install codegraph MCP server into one or more agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent, Gemini CLI, Antigravity IDE, Kiro, GitHub Copilot, IBM Bob, Factory Droid, Windsurf, Qwen Code, DeepSeek Harness, Grok Build, Kimi Code, Qoder CLI, Pi)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "auto"|"all"|"none". Default: prompt')
  .option('-l, --location <where>', 'Install location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=auto, auto-allow on')
  .option('-i, --init', 'After wiring agents, also run `codegraph init` in the current directory — builds this project’s index, so install + index is one command (combine with --yes for an unattended bootstrap)')
  .option('--no-permissions', 'Skip writing the auto-allow permissions list (Claude Code and Qwen Code only)')
  .option('--print-config <id>', 'Print MCP config snippet for the named agent and exit (no file writes)')
  .option('--refresh', 'Rewrite what previous installs configured, for already-configured agents only (never adds new ones). Run automatically by `codegraph upgrade`')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
    init?: boolean;
    permissions?: boolean;
    printConfig?: string;
    refresh?: boolean;
  }) => {
    if (opts.printConfig) {
      const { getTarget, listTargetIds } = await import('../installer/targets/registry');
      const target = getTarget(opts.printConfig);
      if (!target) {
        const known = listTargetIds().join(', ');
        error(`Unknown target "${opts.printConfig}". Known: ${known}.`);
        process.exit(1);
      }
      const loc = (opts.location === 'local' ? 'local' : 'global') as 'global' | 'local';
      process.stdout.write(target.printConfig(loc));
      return;
    }

    // --refresh: non-interactive sweep that re-writes what previous
    // installs configured (instructions section, MCP entry, legacy-hook
    // cleanups) for already-configured agents, so those surfaces match
    // THIS binary's templates. Skips everything else — never a first
    // install, never touches permissions or the prompt hook. Sweeps both
    // locations unless --location narrows it.
    if (opts.refresh) {
      const { refreshTargets } = await import('../installer');
      const { ALL_TARGETS } = await import('../installer/targets/registry');
      if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
        error(`--location must be "global" or "local" (got "${opts.location}").`);
        process.exit(1);
      }
      const locs: Array<'global' | 'local'> = opts.location
        ? [opts.location as 'global' | 'local']
        : ['global', 'local'];
      let changed = 0;
      let failed = 0;
      for (const loc of locs) {
        for (const report of refreshTargets(ALL_TARGETS, loc)) {
          if (report.status === 'failed') {
            failed += 1;
            error(`${report.displayName}: could not refresh — ${report.error}`);
          }
          for (const p of report.changedPaths) {
            changed += 1;
            console.log(`  ${report.displayName}: refreshed ${p}`);
          }
        }
      }
      if (changed === 0 && failed === 0) {
        console.log('All configured agent surfaces are already current.');
      }
      // Non-zero so `codegraph upgrade` tells the user to look; every other
      // agent was still refreshed.
      if (failed > 0) process.exitCode = 1;
      return;
    }

    const { runInstallerWithOptions } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      // Commander's `--no-permissions` makes `opts.permissions === false`;
      // omitting the flag leaves it `true` (the positive-form default).
      // We MUST treat the default-true as "user did not override — let
      // the orchestrator prompt" and only forward an explicit `false`
      // (or `true` when --yes implies it). Otherwise the auto-allow
      // prompt is silently skipped on every interactive run.
      const explicitNoPermissions = opts.permissions === false;
      const autoAllow: boolean | undefined = explicitNoPermissions
        ? false
        : opts.yes
          ? true
          : undefined;

      const { notInstalled } = await runInstallerWithOptions({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        autoAllow,
        yes: opts.yes,
      });
      // The other agents were installed, and --init below still runs.
      if (notInstalled.length > 0) process.exitCode = 1;
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    // --init: the one-shot "wire agents AND build this project's index"
    // bootstrap (#1578). The installer itself never indexes implicitly (a
    // surprise index of $HOME is the thing we refuse) — an explicit flag is
    // the user choosing. Runs after a successful install, including the
    // `--target none` / nothing-detected case (the installer returns normally
    // there), and shares every guard with `codegraph init`: an unsafe root
    // is refused (exit 1, no implied --force), an already-initialized
    // project just says so. `--yes` flows through so no offer prompts.
    if (opts.init) {
      await runInit(process.cwd(), { yes: opts.yes });
    }
  });

/**
 * codegraph uninstall
 *
 * Inverse of `install`. Removes the codegraph MCP server entry,
 * instructions block, and permissions from every agent (or a
 * `--target` subset). Prompts global-vs-local when not given. Does NOT
 * delete the `.codegraph/` index — that's `codegraph uninit`.
 */
program
  .command('uninstall')
  .description('Remove codegraph from your agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent, Gemini CLI, Antigravity IDE, Kiro, GitHub Copilot, IBM Bob, Factory Droid, Windsurf, Qwen Code, DeepSeek Harness, Grok Build, Kimi Code, Qoder CLI, Pi)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "all". Default: all')
  .option('-l, --location <where>', 'Uninstall location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=all')
  .option('--keep-cli', 'Remove agent configs only — leave the codegraph CLI installed')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
    keepCli?: boolean;
  }) => {
    const { runUninstaller } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      await runUninstaller({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        yes: opts.yes,
        keepCli: opts.keepCli,
        cliFilename: __filename,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

/**
 * codegraph telemetry [on|off|status]
 */
program
  .command('telemetry [action]')
  .description('Show or change anonymous usage telemetry (status, on, off)')
  .action((action?: string) => {
    const t = getTelemetry();

    if (action === 'on' || action === 'off') {
      t.setEnabled(action === 'on', 'cli');
      if (action === 'on') {
        success('Telemetry enabled — anonymous usage stats only (no code, paths, or names).');
      } else {
        success('Telemetry disabled. Buffered, unsent data was deleted.');
      }
      const effective = t.getStatus();
      if (effective.decidedBy === 'DO_NOT_TRACK' || effective.decidedBy === 'CODEGRAPH_TELEMETRY') {
        warn(
          `The ${effective.decidedBy} environment variable overrides this choice — ` +
          `effective state right now: ${effective.enabled ? 'enabled' : 'disabled'}.`
        );
      } else if (effective.decidedBy === 'dev-build') {
        warn(
          'This is a development build (it runs from a source checkout), which sends no telemetry. ' +
          'The choice is saved for the releases on this machine; CODEGRAPH_TELEMETRY=1 switches this build on for a test.'
        );
      }
      return;
    }

    if (action !== undefined && action !== 'status') {
      error(`Unknown action: ${action} (expected status, on, or off)`);
      process.exit(1);
    }

    const s = t.getStatus();
    const decidedBy: Record<typeof s.decidedBy, string> = {
      DO_NOT_TRACK: 'DO_NOT_TRACK environment variable',
      CODEGRAPH_TELEMETRY: 'CODEGRAPH_TELEMETRY environment variable',
      'dev-build': 'development build: a source checkout sends nothing',
      config: 'your saved choice',
      default: 'default',
    };
    console.log(`\nTelemetry: ${s.enabled ? chalk.green('enabled') : chalk.yellow('disabled')} ${chalk.dim(`(${decidedBy[s.decidedBy]})`)}`);
    console.log(`Machine ID: ${s.machineId ?? chalk.dim('(random UUID, created on first use)')}`);
    console.log(`Config:     ${s.configPath}`);
    console.log(chalk.dim(`\nExactly what is collected (and never collected): ${TELEMETRY_DOCS}\n`));
  });

/**
 * codegraph upgrade [version]
 *
 * Self-update, however CodeGraph was installed (bundle via install.sh/.ps1,
 * npm-global, npx, or a source checkout). See ../upgrade for the detection and
 * per-method upgrade logic.
 */
program
  .command('upgrade [version]')
  .description('Update CodeGraph to the latest release (or a specific version)')
  .option('--check', 'Check whether an update is available without installing')
  .option('-f, --force', 'Reinstall even if already on the target version')
  .action(async (versionArg: string | undefined, options: { check?: boolean; force?: boolean }) => {
    const up = await import('../upgrade');
    const method = up.detectInstallMethod({
      filename: __filename,
      platform: process.platform,
      cwd: process.cwd(),
    });
    const pin = versionArg || process.env.CODEGRAPH_VERSION || undefined;
    const code = await up.runUpgrade(
      { version: pin, check: options.check, force: options.force },
      {
        currentVersion: packageJson.version,
        method,
        resolveLatest: () => up.resolveLatestVersion(),
        run: up.defaultRun,
        capture: up.defaultCapture,
        hasCommand: up.hasCommand,
        wirePromptHook: up.defaultWirePromptHook,
        log: (m: string) => console.log(m),
        warn: (m: string) => warn(m),
        error: (m: string) => error(m),
        platform: process.platform,
        offerBetaSignup: async () => {
          const { maybeOfferBetaSignup } = await import('../installer/beta-signup');
          await maybeOfferBetaSignup({ source: 'cli-upgrade' });
        },
      }
    );
    process.exit(code);
  });

/**
 * codegraph version
 *
 * The bare-noun form of `--version`. commander already provides `--version`
 * and `-V`, and the `-v` / `-version` spellings are intercepted before parse
 * (see top of main). This subcommand makes `codegraph version` work and lists
 * the version affordance in `codegraph --help`.
 */
program
  .command('version')
  .description('Print the installed CodeGraph version (also: -v, --version)')
  .action(() => {
    console.log(packageJson.version);
  });

// Parse and run
program.parse();

} // end main()
