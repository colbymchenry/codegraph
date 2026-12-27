/**
 * Directory Management
 *
 * Manages the .codegraph/ directory structure for CodeGraph data.
 */

import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isWslWindowsDrive } from './sync/watch-policy';
import {
  INDEX_MARKER_FILENAME,
  INDEX_MARKER_TMP,
  indexRecordFile,
  indexRecordsDir,
  listIndexRecords,
  makeIndexFolder,
  markerText,
  readIndexRecord,
  type IndexRecordEntry,
} from './index-records';
import { readRegularFileSync } from './file-limits';
import { loadNodeSqlite } from './db/node-sqlite';
import { sensitiveDirectoryRefusal } from './utils';

/** The default per-project data directory name. */
export const DEFAULT_CODEGRAPH_DIR = '.codegraph';

/**
 * The data directory name WSL gives a fresh project on a Windows drive, so it
 * never shares one index with CodeGraph on Windows (issue #995). Indexing and
 * watching skip every `.codegraph-*` sibling on both sides (#636).
 */
export const WSL_CODEGRAPH_DIR = '.codegraph-wsl';

let warnedBadDirName = false;

/**
 * Resolve the per-project data directory name, honoring the `CODEGRAPH_DIR`
 * environment override (default `.codegraph`). The override is a single path
 * segment that lives in the project root.
 *
 * Why this exists: two environments that share one working tree must NOT share
 * one `.codegraph/` — most concretely Windows-native and WSL (issue #636). The
 * daemon lockfile (`.codegraph/daemon.pid`) records a platform-specific pid and
 * socket path (a Windows named pipe vs a WSL Unix socket), and SQLite file
 * locking across the WSL2 ↔ Windows filesystem boundary is unreliable, so two
 * daemons sharing one index risks corruption. Setting `CODEGRAPH_DIR=.codegraph-win`
 * on one side gives each environment its own index in the same tree.
 *
 * Read live (not captured at load) so it is both process-accurate and testable.
 * An override that isn't a plain directory name — empty, containing a path
 * separator, `.`, `..`/traversal, or absolute — is ignored (we keep the
 * default) rather than risk writing the index outside the project or into the
 * project root itself; we warn once to stderr so the misconfiguration is seen.
 */
export function codeGraphDirName(): string {
  const raw = process.env.CODEGRAPH_DIR?.trim();
  if (!raw) return DEFAULT_CODEGRAPH_DIR;
  const invalid =
    raw === '.' ||
    raw.includes('..') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    path.isAbsolute(raw);
  if (invalid) {
    if (!warnedBadDirName) {
      warnedBadDirName = true;
      // stderr only — stdout is the MCP protocol channel.
      console.warn(
        `[codegraph] Ignoring invalid CODEGRAPH_DIR="${raw}" — it must be a plain ` +
          `directory name (no path separators, no "..", not absolute). Using "${DEFAULT_CODEGRAPH_DIR}".`
      );
    }
    return DEFAULT_CODEGRAPH_DIR;
  }
  return raw;
}

/**
 * CodeGraph directory name — a load-time snapshot of {@link codeGraphDirName}.
 * A running process's environment is fixed, so this equals the live value;
 * it's kept as a stable string export for backward compatibility. Internal code
 * resolves the name through {@link codeGraphDirName} / {@link getCodeGraphDir}
 * so the `CODEGRAPH_DIR` override always applies.
 */
export const CODEGRAPH_DIR = codeGraphDirName();

/**
 * Is `name` (a single path segment) a CodeGraph data directory? Matches the
 * default `.codegraph`, the active `CODEGRAPH_DIR` override, and any
 * `.codegraph-*` sibling. File-watching and the indexer skip ALL of these, so
 * when two environments share one working tree (Windows + WSL, issue #636)
 * neither indexes or watches the other's index directory.
 */
export function isCodeGraphDataDir(name: string): boolean {
  return (
    name === DEFAULT_CODEGRAPH_DIR ||
    name === codeGraphDirName() ||
    name.startsWith(DEFAULT_CODEGRAPH_DIR + '-')
  );
}

/**
 * The data directory name for one project: {@link codeGraphDirName}, except
 * for a project on a Windows drive under WSL (`/mnt/c/...`) with no
 * `CODEGRAPH_DIR` set. Windows-native CodeGraph opens `.codegraph` in that
 * same tree, and SQLite's locking doesn't hold across the 9p/DrvFs bridge, so
 * the two sharing one index fails with "disk I/O error" (issue #995). There:
 *
 *   1. `.codegraph-wsl/` exists → it. Once WSL has its own index it keeps it,
 *      even after Windows builds a `.codegraph` beside it.
 *   2. `.codegraph/codegraph.db` exists → `.codegraph`. An index built before
 *      this default is kept rather than silently rebuilt somewhere else.
 *   3. neither → `.codegraph-wsl`, so a fresh WSL index never shares.
 *
 * Every other host keeps the plain name without a stat: the WSL check is
 * cached per process.
 */
export function codeGraphDirNameFor(projectRoot: string): string {
  if (process.env.CODEGRAPH_DIR?.trim() || !isWslWindowsDrive(projectRoot)) return codeGraphDirName();
  try {
    if (fs.statSync(path.join(projectRoot, WSL_CODEGRAPH_DIR)).isDirectory()) return WSL_CODEGRAPH_DIR;
  } catch {
    // absent — fall through
  }
  if (fs.existsSync(path.join(projectRoot, DEFAULT_CODEGRAPH_DIR, 'codegraph.db'))) return DEFAULT_CODEGRAPH_DIR;
  return WSL_CODEGRAPH_DIR;
}

/**
 * The folder inside the project that `codegraph move` takes an index to or
 * clears its own leftovers from. On a Windows drive under WSL it is never
 * `.codegraph`, whatever `CODEGRAPH_DIR` says: Windows CodeGraph uses that one
 * (#995).
 */
export function insideIndexDir(projectRoot: string): string {
  const name = codeGraphDirName();
  return path.join(projectRoot, isWindowsSharedDir(projectRoot, name) ? WSL_CODEGRAPH_DIR : name);
}

/** Does `CODEGRAPH_DIR` (or an unusable value of it) name the folder Windows CodeGraph uses here? */
export function choosesWindowsSharedDir(projectRoot: string): boolean {
  return Boolean(process.env.CODEGRAPH_DIR?.trim()) && isWindowsSharedDir(projectRoot, codeGraphDirName());
}

/** How many folders, from the start folder up, the relink hint takes a name from. */
const RELINK_HINT_DEPTH = 6;

/**
 * For a project with no index: the external indexes of a project of the same
 * name whose root is gone, which is what a moved or renamed project leaves
 * behind, each with the command that connects it. Null when there are none.
 * From a subfolder the name is found on the way up, as far as the repository.
 */
export function relinkHint(projectRoot: string): string | null {
  if (!fs.existsSync(indexRecordsDir())) return null;
  const orphans = listIndexRecords().flatMap(({ record }) =>
    record && !fs.existsSync(record.root) && fs.existsSync(path.join(record.folder, 'codegraph.db'))
      ? [record]
      : []
  );
  if (orphans.length === 0) return null;
  let dir = path.resolve(projectRoot);
  for (let depth = 0; depth < RELINK_HINT_DEPTH; depth++) {
    const root = indexRecordRoot(dir);
    const name = path.basename(root);
    const lines = orphans
      .filter((record) => record.root !== root && path.basename(record.root) === name)
      .map(
        (record) =>
          `An external index of a project named "${name}" that is no longer at ${record.root} exists. ` +
          `If that project is now this one, connect it with: codegraph relink "${record.root}" "${dir}"`
      );
    if (lines.length > 0) return lines.join('\n');
    const parent = path.dirname(dir);
    if (parent === dir || fs.existsSync(path.join(dir, '.git'))) break;
    dir = parent;
  }
  return null;
}

/** `message`, followed by {@link relinkHint} when there is one. */
export function withRelinkHint(message: string, projectRoot: string): string {
  const hint = relinkHint(projectRoot);
  return hint ? `${message}\n${hint}` : message;
}

/**
 * The form of a project root that index records are kept under:
 * {@link canonicalProjectRoot}, also lowercased on a Windows drive under WSL,
 * where realpath keeps the caller's casing (#1057).
 */
export function indexRecordRoot(projectRoot: string): string {
  const canonical = canonicalProjectRoot(projectRoot);
  return isWslWindowsDrive(canonical) ? canonical.toLowerCase() : canonical;
}

/** {@link isWslWindowsDrive} of the folder itself, not of a link that leads to it. */
function onWslWindowsDrive(projectRoot: string): boolean {
  return isWslWindowsDrive(canonicalProjectRoot(projectRoot));
}

/**
 * The project's record of an external index, if it has one. With no records
 * folder on disk (nobody opted in) nothing is resolved or read.
 */
export function findIndexRecord(projectRoot: string): IndexRecordEntry | null {
  const dir = indexRecordsDir();
  if (!fs.existsSync(dir)) return null;
  return readIndexRecord(indexRecordRoot(projectRoot), dir);
}

/** What `status` says about a record, or the records folder, that can't be used. */
export function indexRecordProblemMessage(projectRoot: string): string | null {
  const entry = findIndexRecord(projectRoot);
  if (entry?.problem === undefined) return null;
  return entry.file === indexRecordsDir()
    ? entry.problem
    : `Ignoring the unusable index record ${entry.file}: ${entry.problem}`;
}

/** A zero-byte `codegraph.db` is a stray file, not an index (#1895). */
export function holdsDatabase(dir: string): boolean {
  try {
    return (fs.statSync(path.join(dir, 'codegraph.db'), { throwIfNoEntry: false })?.size ?? 0) > 0;
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/**
 * Does a record win over an index in the project's folder `name`? On a Windows
 * drive under WSL it does over `.codegraph`, which Windows CodeGraph uses (#995).
 */
export function recordWinsOver(projectRoot: string, name: string): boolean {
  return !process.env.CODEGRAPH_DIR?.trim() && isWindowsSharedDir(projectRoot, name);
}

/**
 * Is the project's folder `name` the one CodeGraph on Windows uses, seen from
 * WSL? However it was chosen; DrvFs ignores casing.
 */
export function isWindowsSharedDir(projectRoot: string, name: string): boolean {
  return name.toLowerCase() === DEFAULT_CODEGRAPH_DIR && onWslWindowsDrive(projectRoot);
}

/** A folder a record names, as last looked at. `database`: it holds a non-empty `codegraph.db`. */
export type FolderState =
  | { kind: 'missing'; folder: string }
  | { kind: 'file'; folder: string }
  /** It can't be looked into: a dead mount, no permission. */
  | { kind: 'unreachable'; folder: string; why: string }
  /**
   * `usable`: the marker names the project. `foreign`: a marker that does not,
   * or a database without one. `empty`: neither marker nor database.
   */
  | { kind: 'usable' | 'foreign' | 'empty'; folder: string; database: boolean };

/** What a project's record says, and what is in the folder it names. */
export type RecordState = { kind: 'none' } | { kind: 'unreadable'; file: string; problem: string } | FolderState;

/** Look into a folder recorded, or about to be, for the project. */
export function classifyFolder(folder: string, projectRoot: string): FolderState {
  try {
    const stat = fs.statSync(folder, { throwIfNoEntry: false });
    if (!stat) return { kind: 'missing', folder };
    if (!stat.isDirectory()) return { kind: 'file', folder };
    // A dead mount may still answer the `stat`.
    fs.readdirSync(folder);
    // Listing is not enough: the database and the marker say what it holds.
    const database = (fs.statSync(path.join(folder, 'codegraph.db'), { throwIfNoEntry: false })?.size ?? 0) > 0;
    const marker = path.join(folder, INDEX_MARKER_FILENAME);
    const marked = fs.statSync(marker, { throwIfNoEntry: false });
    if (marked?.isFile()) fs.accessSync(marker, fs.constants.R_OK);
    const kind = markerNames(folder, indexRecordRoot(projectRoot)) ? 'usable' : marked || database ? 'foreign' : 'empty';
    return { kind, folder, database };
  } catch (err) {
    return { kind: 'unreachable', folder, why: (err as NodeJS.ErrnoException).code ?? String(err) };
  }
}

export function classifyRecord(projectRoot: string): RecordState {
  const entry = findIndexRecord(projectRoot);
  if (!entry) return { kind: 'none' };
  return entry.record
    ? classifyFolder(entry.record.folder, projectRoot)
    : { kind: 'unreadable', file: entry.file, problem: entry.problem };
}

/** What to say about a record, or the records folder, that can't be read. */
export function unreadableRecordMessage(projectRoot: string, { file, problem }: { file: string; problem: string }): string {
  return file === indexRecordsDir()
    ? problem
    : `The index record ${file} of ${projectRoot} can't be read (${problem}), so CodeGraph can't tell where its index is.`;
}

/** Why a command that changes something stops at an unreadable record, and the way out. */
export function unreadableRecordRefusal(
  projectRoot: string,
  record: { file: string; problem: string },
  unchanged: string
): string {
  // The records folder holds every project's record: never say to delete it.
  return record.file === indexRecordsDir()
    ? `${record.problem}. ${unchanged} Restore access to it, then run the command again.`
    : `${unreadableRecordMessage(projectRoot, record)} ${unchanged} Repair or delete it, then run the command again.`;
}

/** What to say about a recorded folder that can't be used, with the ways out. */
export function folderProblemMessage(
  projectRoot: string,
  state: Extract<FolderState, { kind: 'file' | 'unreachable' }>
): string {
  const record = indexRecordFile(indexRecordRoot(projectRoot));
  const [what, way] = state.kind === 'file'
    ? ['is a file, not a folder', 'Move it away']
    : [`can't be examined (${state.why}; its drive or share may not be reachable)`, 'Mount it or restore access to it'];
  return `${projectRoot} is registered with an index in ${state.folder}, which ${what}. ` +
    `${way}, or delete ${record} to drop the registration.`;
}

/** Where a project's data is, and its record when that can't be read. */
interface DataLocation {
  dir: string;
  external: boolean;
  unreadable?: { file: string; problem: string };
}

/**
 * Where a project's data lives: the folder inside the project if it holds
 * `codegraph.db`, else the folder its record names, else the folder inside.
 * A record applies only while the project root is a folder: with the root gone,
 * a `sync` of it would otherwise empty the external index.
 * A record can also win over the folder inside: {@link recordWinsOver}.
 */
export function locateDataDir(projectRoot: string): DataLocation {
  const name = codeGraphDirNameFor(projectRoot);
  const inside = path.join(projectRoot, name);
  const insideWins = (): boolean => holdsDatabase(inside) && !recordWinsOver(projectRoot, name);
  // No records folder: nobody opted in, and the answer costs no other stat.
  const entry = fs.existsSync(indexRecordsDir()) && !insideWins() ? findIndexRecord(projectRoot) : null;
  if (!entry || !isDirectory(projectRoot)) return { dir: inside, external: false };
  if (entry.record) return { dir: entry.record.folder, external: true };
  // Where a record wins over `.codegraph`, one that can't be read does too.
  const dir = entry.file === indexRecordsDir() ? inside : insideIndexDir(projectRoot);
  return { dir, external: false, unreadable: entry };
}

/**
 * Get the .codegraph directory path for a project
 */
export function getCodeGraphDir(projectRoot: string): string {
  return locateDataDir(projectRoot).dir;
}

/**
 * What to say when the project's record, or the external folder it names, keeps
 * its index from being found: else null. Nothing falls back to the project or
 * to one above: the index may be on a drive that is not mounted.
 */
export function missingIndexMessage(projectRoot: string): string | null {
  const location = locateDataDir(projectRoot);
  if (!location.external && !location.unreadable) return null;
  return hasIndexIn(location.dir) ? null : unavailableMessage(projectRoot, location);
}

/** {@link missingIndexMessage} for a location already known to hold no index. */
function unavailableMessage(projectRoot: string, { dir, external, unreadable }: DataLocation): string | null {
  if (unreadable) {
    // An unreadable records folder says nothing about this project in particular.
    if (unreadable.file === indexRecordsDir()) return null;
    return `${unreadableRecordMessage(projectRoot, unreadable)} Nothing is answered for it, ` +
      'not even from a project above. Repair the file, or delete it to drop the registration.';
  }
  if (!external) return null;
  const state = classifyFolder(dir, projectRoot);
  if (state.kind === 'file' || state.kind === 'unreachable') return folderProblemMessage(projectRoot, state);
  if (state.kind !== 'missing') return null;
  return (
    `The index of ${projectRoot} is registered in ${dir}, but that folder is missing. ` +
    `Mount its drive if it is on one, or run "codegraph init" in ${projectRoot} to create it there again. ` +
    `If it is gone for good, "codegraph uninit" in ${projectRoot} removes the registration.`
  );
}

/**
 * Check if a project has been initialized with CodeGraph.
 *
 * Requires `.codegraph/codegraph.db` to exist AND to carry the codegraph
 * schema. A file that merely exists — empty, or a SQLite database with no
 * tables, as an interrupted `init` or a stray `touch` leaves behind — used to
 * count as initialized, so one such file in an ANCESTOR directory (worst
 * case: `$HOME`) captured the upward resolution of every project beneath it
 * and made their real indexes unreachable (#1895).
 *
 * The probe is cheap and gated, for hot callers (the prompt hook, MCP root
 * resolution on every call). Where nothing is indexed it costs two existence
 * checks, of the records folder and of the data folder. On an index it costs
 * four, the last a `stat` of the database whose size and mtime memoize a
 * read-only SQLite open with a single `sqlite_master` lookup, so an unchanged
 * db is never reopened. A user with an external index also pays for resolving
 * the record. A database that cannot be inspected counts as initialized (see
 * probeSchema) — only a proven-absent schema, or a file SQLite refuses as not
 * a database, says no.
 */
export function isInitialized(projectRoot: string): boolean {
  return hasIndexIn(getCodeGraphDir(projectRoot));
}

/** One lookup of where the data is, for the walks that ask both questions. */
function probeProject(projectRoot: string): { initialized: boolean; missing: string | null } {
  const location = locateDataDir(projectRoot);
  if (hasIndexIn(location.dir)) return { initialized: true, missing: null };
  return { initialized: false, missing: unavailableMessage(projectRoot, location) };
}

function hasIndexIn(codegraphDir: string): boolean {
  if (!fs.existsSync(codegraphDir) || !fs.statSync(codegraphDir).isDirectory()) {
    return false;
  }
  // Must have codegraph.db, not just .codegraph folder
  const dbPath = path.join(codegraphDir, 'codegraph.db');
  let st: fs.Stats;
  try {
    st = fs.statSync(dbPath);
  } catch {
    return false;
  }
  return hasCodeGraphSchema(dbPath, st);
}

/** Is `file` a database with the codegraph schema (see {@link isInitialized})? */
export function isCodeGraphDatabase(file: string): boolean {
  try {
    return hasCodeGraphSchema(file, fs.statSync(file));
  } catch {
    return false;
  }
}

/**
 * `codegraph.db` exists at `projectRoot` but does not carry the schema, and
 * `init` can add it in place: an empty file, or a SQLite database without the
 * codegraph tables (#1895). A file that is not SQLite at all is NOT this case —
 * see {@link hasForeignDbFile}.
 */
export function hasSchemalessDb(projectRoot: string): boolean {
  const dbPath = path.join(getCodeGraphDir(projectRoot), 'codegraph.db');
  let st: fs.Stats;
  try { st = fs.statSync(dbPath); } catch { return false; }
  if (!st.isFile() || isInitialized(projectRoot)) return false;
  return st.size === 0 || probeSchema(dbPath) === 'no-schema';
}

/**
 * `codegraph.db` exists at `projectRoot` and is not a SQLite database (no
 * header magic): SQLite refuses to open it, so `init` cannot rebuild it in
 * place. The caller must say so rather than promise a repair; nothing here
 * deletes the file.
 */
export function hasForeignDbFile(projectRoot: string): boolean {
  const dbPath = path.join(getCodeGraphDir(projectRoot), 'codegraph.db');
  let st: fs.Stats;
  try { st = fs.statSync(dbPath); } catch { return false; }
  return st.isFile() && st.size > 0 && probeSchema(dbPath) === 'not-sqlite';
}

/** A SQLite file header is 100 bytes; anything shorter cannot hold a schema. */
const SQLITE_HEADER_SIZE = 100;
/** SQLITE_NOTADB: SQLite read the file and it is not a database. */
const SQLITE_NOTADB = 26;
const schemaProbeCache = new Map<string, { mtimeMs: number; size: number; ok: boolean }>();

function hasCodeGraphSchema(dbPath: string, st: fs.Stats): boolean {
  if (!st.isFile() || st.size < SQLITE_HEADER_SIZE) return false;
  const cached = schemaProbeCache.get(dbPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.ok;
  const probe = probeSchema(dbPath);
  const ok = probe === 'schema' || probe === 'unknown';
  schemaProbeCache.set(dbPath, { mtimeMs: st.mtimeMs, size: st.size, ok });
  return ok;
}

/**
 * Inspect the schema before removing a candidate. Always read it fresh to see
 * changes even when size and mtime match. The caller supplies a fresh stat.
 */
export function inspectCodeGraphRemovalSchema(dbPath: string, st: fs.BigIntStats): ReturnType<typeof probeSchema> {
  return st.isFile() && st.size >= SQLITE_HEADER_SIZE ? probeSchema(dbPath, true) : 'no-schema';
}

/**
 * What `codegraph.db` holds, asked of SQLite itself through a read-only
 * connection: the codegraph schema, a database without it, not a database at
 * all (SQLITE_NOTADB), or `unknown` — locked, busy, a WAL db in a directory we
 * cannot create `-shm` in (read-only checkout, mount, another user's tree),
 * disk I/O. Callers treat `unknown` as initialized: the pre-existing behaviour
 * for a database we cannot inspect. Removal also distinguishes `unverified`,
 * where a `nodes` table exists but the core schema does not match.
 *
 * The file is never read through a descriptor of our own, not even for its
 * 16-byte header. Closing ANY descriptor on a database file drops every POSIX
 * lock this process holds on it, including those of a connection it already
 * has open (sqlite.org/howtocorrupt.html §2.2.1) — and the MCP server resolves
 * projects through isInitialized on every call while it holds the index as
 * its writer. SQLite's own connections share one lock table per file, so a
 * second connection opened and closed here leaves the first one's locks alone.
 */
function probeSchema(dbPath: string, forRemoval = false): 'schema' | 'no-schema' | 'not-sqlite' | 'unknown' | 'unverified' {
  let db: any = null;
  try {
    // A runtime without node:sqlite can't inspect the file: `unknown`, so the
    // command goes on to open it and reports why that is impossible.
    const { DatabaseSync } = loadNodeSqlite();
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").get();
    if (row === undefined) return 'no-schema';
    if (forRemoval) {
      // Legacy core columns identify the index without relying on migrations,
      // FTS, or indexes that temporarily disappear during bulk loading.
      const missing = db.prepare(`
        WITH required(table_name, column_name) AS (VALUES
          ('schema_versions', 'version'), ('schema_versions', 'applied_at'),
          ('nodes', 'id'), ('nodes', 'qualified_name'), ('nodes', 'file_path'), ('nodes', 'start_line'),
          ('files', 'path'), ('files', 'content_hash'), ('files', 'indexed_at'),
          ('edges', 'source'), ('edges', 'target'), ('edges', 'kind'),
          ('unresolved_refs', 'from_node_id'), ('unresolved_refs', 'reference_name'),
          ('unresolved_refs', 'reference_kind')
        )
        SELECT table_name, column_name FROM required
        EXCEPT
        SELECT schema.name, column_info.name
        FROM sqlite_master AS schema
        JOIN pragma_table_info(schema.name, 'main') AS column_info
        WHERE schema.type = 'table' AND schema.rootpage > 0
          AND schema.name IN (SELECT table_name FROM required)
        LIMIT 1
      `).get();
      if (missing !== undefined) return 'unverified';
    }
    return 'schema';
  } catch (error) {
    return (error as { errcode?: number })?.errcode === SQLITE_NOTADB ? 'not-sqlite' : 'unknown';
  } finally {
    // Never hold the handle: Windows file locking would block the owner.
    try { db?.close(); } catch { /* already closed */ }
  }
}

/**
 * Find the nearest parent directory containing .codegraph/
 *
 * Walks up from the given path to find a CodeGraph-initialized project,
 * similar to how git finds .git/ directories.
 *
 * @param startPath - Directory to start searching from
 * @returns The project root containing .codegraph/, or null if not found
 */
/**
 * Reason a directory is unsafe to use as an index ROOT, or null when it's fine.
 *
 * Indexing your home directory or a filesystem root drags in caches, `Library`,
 * every other project, etc. — a multi-GB index, constant file-watcher churn, and
 * (pre-1.0 on macOS) a file-descriptor blowup that exhausted `kern.maxfiles` and
 * took unrelated apps / the whole machine down (#845). The classic trigger:
 * running the installer or `codegraph init` from `$HOME`, which auto-indexes the
 * current directory. These are never intended project roots, so the installer
 * and `init`/`index` refuse them (overridable with `--force`).
 *
 * Pure-ish (reads only `os.homedir()` + realpath) so it's easy to unit-test.
 * The returned string is a human phrase that slots into "… looks like {reason}".
 */
export function unsafeIndexRootReason(projectRoot: string): string | null {
  const resolve = (p: string): string => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  const resolved = resolve(projectRoot);

  // Filesystem root: `/` on POSIX, a drive root like `C:\` on Windows.
  if (path.parse(resolved).root === resolved) {
    return 'the filesystem root';
  }

  const home = resolve(os.homedir());
  // Case-insensitive on macOS/Windows (case-preserving but case-insensitive FS).
  const norm = (p: string): string =>
    process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
  const r = norm(resolved);
  const h = norm(home);

  if (r === h) {
    return 'your home directory';
  }
  // An ancestor of home (e.g. `/Users`, `/home`) — even broader than home.
  if (h.startsWith(r + path.sep)) {
    return 'a parent of your home directory';
  }
  return null;
}

/**
 * `dev:ino` for a path, or null if it can't be stat'd or the platform doesn't
 * report a usable inode. Read as bigints: WSL DrvFs (`/mnt/c`) reports inodes
 * above 2^53, where a plain number rounds nearby inodes onto one value. Windows
 * st_ino is unreliable across handle reopens, so we deliberately return null
 * there — the deleted-but-open-inode hazard this guards (#925) is a POSIX
 * file-semantics issue that doesn't arise on Windows (an open file can't be
 * unlinked).
 */
export function statInode(p: string): string | null {
  if (process.platform === 'win32') return null;
  try {
    const s = fs.statSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

/**
 * Canonicalize a project root for IDENTITY: hashing it into a rendezvous key
 * (the daemon's named pipe / tmpdir socket, a registry record). Not for display
 * — the caller-visible root keeps its own spelling.
 *
 * The contract is that two spellings of ONE directory yield ONE string, because
 * a client that derives a different key silently fails to meet the daemon that
 * is already running: it probes a socket nobody bound, spawns a redundant
 * daemon, and that daemon dies on the lock the first one holds, so the session
 * degrades to a single-process engine. `path.resolve` alone does NOT satisfy
 * that contract — NTFS is case-insensitive, so `d:\work\codegraph` and
 * `D:\work\codegraph` name one directory but two strings, and non-native
 * `fs.realpathSync` keeps whichever casing the caller passed (only `.native`
 * asks the filesystem for the on-disk name — the same reason
 * {@link isSameIndexRoot} uses it). Both spellings really do occur: a
 * cwd-derived root is the on-disk case, while a client-supplied
 * `rootUri`/`workspaceFolders` path arrives as `file:///d%3A/…`.
 *
 * The Windows lowercase is belt-and-braces on top of the native realpath — NTFS
 * can't hold two directories differing only by case, and it also absorbs a
 * `\\?\`-prefixed native result diverging from a plain one.
 */
export function canonicalProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // ENOENT/EACCES/ELOOP — the root is normally there (`.codegraph/` lives in
    // it), so this is a fallback rather than a path we expect to take.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Whether two resolved index roots are one index spelled two ways — a symlinked
 * checkout, or a case-variant on a case-insensitive mount (macOS, NTFS, WSL
 * DrvFs `/mnt/c`), where `realpathSync` keeps the caller's casing (#1057).
 * Compares the identity of both data directories as they are NOW, so an inode
 * reused after a delete can't match: the deleted root no longer stats. Windows
 * has no usable inode, so it compares the on-disk-cased native realpaths.
 */
export function isSameIndexRoot(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform === 'win32') {
    try {
      return fs.realpathSync.native(getCodeGraphDir(a)) === fs.realpathSync.native(getCodeGraphDir(b));
    } catch {
      return false;
    }
  }
  const id = statInode(getCodeGraphDir(a));
  return id !== null && id === statInode(getCodeGraphDir(b));
}

export function findNearestCodeGraphRoot(startPath: string): string | null {
  return findNearestIndex(startPath).root;
}

/**
 * The nearest project at or above `startPath`: its root, or, when its index
 * can't be found (see {@link missingIndexMessage}), `missing` with what to
 * say. A project above that one never answers for it.
 */
export function findNearestIndex(startPath: string): { root: string | null; missing: string | null } {
  let current = path.resolve(startPath);
  for (;;) {
    const { initialized, missing } = probeProject(current);
    if (initialized) return { root: current, missing: null };
    if (missing) return { root: null, missing };
    const parent = path.dirname(current);
    if (parent === current) return { root: null, missing: null };
    current = parent;
  }
}

/** Heavy/irrelevant directory names the sub-project scan never descends into. */
const SUBPROJECT_SCAN_SKIP = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target',
  'vendor', 'bin', 'obj', '.next', '.nuxt', '.svelte-kit', '.cache', 'coverage',
  '.venv', 'venv', '__pycache__', '.turbo', '.idea', '.vscode', 'tmp', 'temp',
]);

/** Manifests that mark a directory as a project/workspace root. The down-scan
 *  is gated on one of these so a non-project cwd (e.g. `$HOME`) is a cheap
 *  no-op instead of a deep filesystem crawl. */
const WORKSPACE_ROOT_MANIFESTS = [
  'package.json', 'pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json',
  'go.work', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'settings.gradle', 'pyproject.toml', 'composer.json', 'Gemfile', 'rush.json',
  'WORKSPACE', 'WORKSPACE.bazel',
];

function looksLikeProjectRoot(dir: string): boolean {
  return WORKSPACE_ROOT_MANIFESTS.some((m) => fs.existsSync(path.join(dir, m)));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Indexed sub-project roots beneath `root` (bounded breadth-first scan). For
 * the monorepo case behind #964: the index lives in a CHILD
 * (`packages/x/.codegraph/`), not at the workspace root the agent's cwd points
 * at. Descent stops at the first indexed directory on a branch (a project's
 * own sub-dirs aren't separate projects) and is bounded by depth + count so it
 * never turns into a full-tree crawl on a large repo.
 */
export function findIndexedSubprojectRoots(
  root: string,
  opts: { maxDepth?: number; max?: number } = {},
): string[] {
  return scanSubprojects(root, opts).map((s) => s.root);
}

/** A project below the folder searched; `missing` when its index can't be found. */
interface Subproject {
  root: string;
  missing: string | null;
}

/**
 * {@link findIndexedSubprojectRoots} with the reason each unavailable project
 * is one. Such a project is still there: it is neither skipped, which would
 * hand its place to a sibling, nor descended into.
 */
function scanSubprojects(root: string, opts: { maxDepth?: number; max?: number } = {}): Subproject[] {
  // A stray workspace manifest must not enable scanning home or broader roots (#1454).
  if (unsafeIndexRootReason(root) !== null) return [];
  const maxDepth = opts.maxDepth ?? 4;
  const max = opts.max ?? 64;
  const out: Subproject[] = [];
  const walk = (dir: string, depth: number): void => {
    if (out.length >= max || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= max) return;
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.') || SUBPROJECT_SCAN_SKIP.has(e.name)) continue;
      const child = path.join(dir, e.name);
      const { initialized, missing } = probeProject(child);
      // Don't descend into an indexed project.
      if (initialized || missing) { out.push({ root: child, missing }); continue; }
      walk(child, depth + 1);
    }
  };
  walk(root, 1);
  return out;
}

/** Result of {@link resolveServerRoot}. */
export interface ServerRootResolution {
  /** The project root to serve as the default, or null when none resolved. */
  root: string | null;
  /** True when `root` was adopted from the down-scan rather than the up-walk. */
  viaSubScan: boolean;
  /**
   * Indexed sub-projects the down-scan saw when it ran but could NOT adopt
   * (zero or several candidates). Empty when the up-walk resolved or the scan
   * was skipped. Callers surface these so "no default project" errors can say
   * what IS reachable (#1607).
   */
  candidates: string[];
  /**
   * Why the root that was found is not served: it, or the path the search
   * started from, is a sensitive folder (`~/.ssh`, `~/.config`, `/etc`, …),
   * refused as a tool call's `projectPath` is. `root` is then null.
   */
  refusal: string | null;
  /** What to say when the nearest project's index can't be found (see
   *  {@link missingIndexMessage}): no other project is adopted in its place. */
  missing?: string;
}

/**
 * Whether `base` is a plausible workspace root for the sub-project down-scan.
 * Mirrors `planFrontload`'s manifest gate, widened to accept a bare `.git`
 * entry — the #1606 shape is a workspace container holding only agent config
 * and a `.git`, with every build manifest living in the indexed children. The
 * user's home directory and the filesystem root are never eligible: a stray
 * manifest there must not turn server startup into a scan that could adopt an
 * unrelated project (#1454 documents that failure mode for the prompt-hook).
 */
function eligibleForSubprojectScan(base: string): boolean {
  if (base === path.parse(base).root) return false;
  let home: string | null = null;
  try { home = os.homedir(); } catch { home = null; }
  if (home && (base === home || base === path.resolve(home))) return false;
  if (looksLikeProjectRoot(base)) return true;
  return fs.existsSync(path.join(base, '.git'));
}

/**
 * Resolve the project root an MCP server should serve as its DEFAULT project
 * (#1606). Up-walk first (`findNearestCodeGraphRoot` — the common case, and
 * cheap). When nothing is indexed at or above `searchFrom`, run the bounded
 * sub-project down-scan `planFrontload` already uses, behind the workspace
 * gate above: EXACTLY ONE indexed sub-project is unambiguous and is adopted
 * as the root; zero or several yield no root, with the candidates carried so
 * the caller can name them instead of failing silently (#1607).
 *
 * `opts.subprojectScan: false` skips the down-scan entirely (the per-tool-call
 * retry path throttles it; the up-walk always runs).
 *
 * The default project gets the sensitive-folder refusal a tool call's
 * `projectPath` gets: on the path searched from when it exists, and on the
 * root the search lands on. A refused root resolves to null, with the reason
 * in `refusal`: the server has no default project, so nothing there is opened,
 * watched or synced. Sub-projects below a refused path aren't listed either;
 * a tool call would refuse them.
 */
export function resolveServerRoot(
  searchFrom: string,
  opts: { subprojectScan?: boolean } = {},
): ServerRootResolution {
  const found = findServerRoot(searchFrom, opts);
  if (!found.root && found.candidates.length === 0) return found;
  const startRefusal = fs.existsSync(searchFrom) ? sensitiveDirectoryRefusal(searchFrom) : null;
  if (!found.root) return startRefusal ? { ...found, candidates: [] } : found;
  const refusal = startRefusal ?? sensitiveDirectoryRefusal(found.root);
  return refusal ? { root: null, viaSubScan: false, candidates: [], refusal } : found;
}

/** {@link resolveServerRoot} before the sensitive-folder refusal. */
function findServerRoot(searchFrom: string, opts: { subprojectScan?: boolean }): ServerRootResolution {
  const none: ServerRootResolution = { root: null, viaSubScan: false, candidates: [], refusal: null };
  const up = findNearestIndex(searchFrom);
  if (up.root) return { root: up.root, viaSubScan: false, candidates: [], refusal: null };
  if (up.missing) return { ...none, missing: up.missing };
  if (opts.subprojectScan === false) return none;
  const base = path.resolve(searchFrom);
  if (!eligibleForSubprojectScan(base)) return none;
  const found = scanSubprojects(base);
  const subs = found.filter((s) => !s.missing).map((s) => s.root);
  const missing = found.flatMap((s) => s.missing ?? []).join('\n');
  if (missing) return { ...none, candidates: subs, missing };
  if (subs.length === 1) return { root: subs[0]!, viaSubScan: true, candidates: subs, refusal: null };
  return { ...none, candidates: subs };
}

/**
 * Unicode-aware word-boundary emulation for the keyword lists below. JS's `\b`
 * is ASCII-only — it fires only at `[A-Za-z0-9_]` edges — so it can never bound
 * a keyword whose first or last character is accented or non-Latin: `/\boù\b/`
 * NEVER matches "où est …" (ù isn't an ASCII word char, so no boundary exists
 * next to it). That is the #994 CJK mechanism resurfaced for Latin scripts and
 * Cyrillic (#1126). A lookaround — "not flanked by a letter, digit, or
 * underscore" — is the script-independent equivalent.
 */
const NOT_WORD_BEFORE = /(?<![\p{L}\p{N}_])/u.source;
const NOT_WORD_AFTER = /(?![\p{L}\p{N}_])/u.source;

/**
 * Structural keywords matched as EXACT words (boundary on both sides): short
 * or ambiguous tokens where prefix matching would false-positive ("flow" in
 * "flower", "path" in "pathological"). Grouped by language; a term appears once
 * even when several languages share it. Ambiguous everyday words like PT/ES
 * "como" and DE "wie" are excluded: the hook instead requires another strong
 * keyword, a verified code token, or indexed prose segments (#1654).
 */
const STRUCTURAL_WORDS = [
  // English — the pre-#1126 list minus what moved to STRUCTURAL_STEMS: the
  // bare-stem entries never matched their own derived forms (`\barchitect\b`
  // can't match "architecture"), and "what calls" is subsumed by the "call" stem.
  'how', 'where', 'tracing', 'flows?', 'paths?', 'reach(?:es|ed)?', 'wired?', 'breaks?', 'why does',
  // French (où=where, flux=flow, chemin=path, casse=breaks)
  'comment', 'où', 'flux', 'chemins?', 'casse',
  // Spanish (cómo=how, dónde/donde=where, flujo=flow, ruta/camino=path,
  // rompe=breaks, llaman / quién llama = call(s) — bare "llama" is excluded:
  // it's also the animal/model name in English prompts)
  'cómo', 'dónde', 'donde', 'flujos?', 'rutas?', 'caminos?', 'rompe', 'llaman', 'quién llama', 'quien llama',
  // Portuguese (onde=where, fluxo=flow, caminho=path)
  'onde', 'fluxos?', 'caminhos?',
  // German (wo/woher/wohin=where, Pfad=path, Fluss/Ablauf=flow,
  // bricht/kaputt=breaks, ruft=calls, hängt=depends — "hängt … von X ab"
  // splits the separable verb "abhängen", so the "abhäng" stem can't catch it)
  'wo', 'woher', 'wohin', 'pfade?', 'fluss', 'ablauf', 'bricht', 'kaputt', 'ruft', 'hängt',
  // Italian (dove=where, flusso=flow, percorso/i=path)
  'dove', 'flusso', 'percors[oi]',
  // Russian (как=how, где=where, путь/пути=path, работает=works)
  'как', 'где', 'путь', 'пути', 'работает',
  // Ukrainian (як=how, де=where, потік=flow — обліque cases reuse the RU
  // "поток" stem; працює=works)
  'як', 'де', 'потік', 'працює',
  // Dutch (hoe=how, waar=where, roept=calls, werkt=works, aangeroepen=called —
  // the ge- participle escapes the "aanroep" stem)
  'hoe', 'waar', 'roept', 'werkt', 'aangeroepen',
  // Polish + Czech (jak=how — shared; gdzie/kde=where, cesta=path)
  'jak', 'gdzie', 'kde', 'cesta',
  // Romanian (cum=how, unde=where; flux is shared with French)
  'cum', 'unde',
  // Hungarian (hogyan=how, hol=where)
  'hogyan', 'hol',
  // Turkish (nasıl=how, mimari=architecture, takip=trace/follow)
  'nasıl', 'mimari', 'takip',
  // Indonesian/Malay (bagaimana=how, di mana/dimana=where, alur=flow, jalur=path)
  'bagaimana', 'di mana', 'dimana', 'alur', 'jalur',
  // Vietnamese — spaced Latin with heavy diacritics, the exact class ASCII `\b`
  // breaks (làm sao/thế nào=how, ở đâu=where, gọi=call, phụ thuộc=depend,
  // ảnh hưởng=affect, kiến trúc=architecture, cấu trúc=structure, luồng=flow,
  // đường dẫn=path, hoạt động=works, giải thích=explain, theo dõi=trace)
  'làm sao', 'thế nào', 'ở đâu', 'gọi', 'phụ thuộc', 'ảnh hưởng', 'kiến trúc',
  'cấu trúc', 'luồng', 'đường dẫn', 'hoạt động', 'giải thích', 'theo dõi',
  // Swedish / Danish / Norwegian (hur/hvordan=how, hvor=where, beror=depends,
  // flöde=flow)
  'hur', 'hvordan', 'hvor', 'beror', 'flöde',
  // Finnish (miten=how, missä=where, toimii=works)
  'miten', 'missä', 'toimii',
  // Greek (πώς=how, πού=where — accented forms only: unaccented πως/που are
  // ubiquitous conjunctions; καλεί=calls, δομή=structure, ροή=flow)
  'πώς', 'πού', 'καλεί', 'δομή', 'ροή',
  // Hindi (कैसे=how, कहाँ/कहां=where, कॉल=call, निर्भर=depends,
  // संरचना=structure, प्रवाह=flow)
  'कैसे', 'कहाँ', 'कहां', 'कॉल', 'निर्भर', 'संरचना', 'प्रवाह',
];

/**
 * Structural keyword STEMS matched as word PREFIXES (boundary on the left
 * only), so derived forms match without enumerating each: "architect" fires on
 * architecture/architectural, "depend" on depends/dependency/dependencies,
 * "вызыва" on вызывает/вызывается. Mid-word occurrences stay excluded —
 * "restructure"/"independent" don't fire — so precision stays close to the
 * exact-word class. Add a stem only when every plausible completion is still a
 * structural word; a stem with ordinary-English completions must instead
 * enumerate its structural suffixes and re-assert the right boundary (see the
 * four bounded English entries below, #1138).
 */
const STRUCTURAL_STEMS = [
  // English + the Latin-script languages that share the spelling (French
  // architecture/structure/trace/impact, Spanish depende/implementa/impacto, …).
  // call/trace/affect/connect are NOT safe as open prefixes — callus,
  // calligraphy, Connecticut, connective, affectionate, Tracey are ordinary
  // words that would false-fire the full-explore tier (#1138) — so they carry
  // an enumerated suffix set + right boundary. "tracing" lives in
  // STRUCTURAL_WORDS (the e is dropped, so no trace-prefix form matches it).
  'architect', 'structur', 'depend', 'implement', 'impact', 'explain',
  `call(?:s|ing|ed|ers?|backs?|able|sites?)?${NOT_WORD_AFTER}`,
  `trace(?:s|d|rs?)?${NOT_WORD_AFTER}`,
  `affect(?:s|ed|ing)?${NOT_WORD_AFTER}`,
  `connect(?:s|ed|ing|ions?|ors?|ivity)?${NOT_WORD_AFTER}`,
  // French (appel(le)=call, dépend=depends, implément(e)=implement,
  // connex(ion)=connection, expliqu(e)=explain, fonctionn(e/ement)=works)
  'appel', 'dépend', 'implément', 'connex', 'expliqu', 'fonctionn',
  // Spanish (llamad(a)=call, afect(a)=affect, conect(a)/conexi(ón)=connect,
  // arquitec(tura)=architecture, estructur(a)=structure, funcion(a)=works,
  // traza(r)=trace, explica=explain)
  'llamad', 'afect', 'conect', 'conexi', 'arquitec', 'estructur', 'funcion', 'traza', 'explica',
  // Portuguese (chama(da)=call, afeta=affect, arquitet(ura)=architecture,
  // estrutur(a)=structure, quebra(do)=breaks)
  'chama', 'afeta', 'arquitet', 'estrutur', 'quebra',
  // German (abhäng(t)=depend, Auswirkung=impact, beeinfluss(t)=affect,
  // verbind(et)=connect, Architektur, Struktur, funktionier(t)=works,
  // Aufruf/aufgerufen=call, erklär(t)=explain, verfolg(en)=trace)
  'abhäng', 'auswirkung', 'beeinfluss', 'verbind', 'architekt', 'struktur', 'funktionier', 'aufruf', 'aufgerufen', 'erklär', 'verfolg',
  // Italian (chiam(a/ata)=call, dipend(e/enza)=depend, impatt(o)=impact,
  // connett(e)/conness(ione)=connect, architett(ura), struttur(a),
  // funzion(a/amento)=works, tracci(a)=trace, spiega(mi)=explain)
  'chiam', 'dipend', 'impatt', 'connett', 'conness', 'architett', 'struttur', 'funzion', 'tracci', 'spiega',
  // Russian (вызыва(ет)=calls, завис(ит)=depends, влия(ет)=affects,
  // реализ(ация)=implementation, структур(а), архитектур(а),
  // трассир(овка)=trace, лома(ет)=breaks, объясн(и)=explain, поток=flow)
  'вызыва', 'завис', 'влия', 'реализ', 'структур', 'архитектур', 'трассир', 'лома', 'объясн', 'поток',
  // Ukrainian — і/и spellings diverge from Russian (виклика(є)=calls,
  // залеж(ить)=depends, вплива(є)=affects, архітектур(а), реаліз(ація),
  // поясн(и)=explain, шлях(у)=path; структур(а) is shared with Russian)
  'виклика', 'залеж', 'вплива', 'архітектур', 'реаліз', 'поясн', 'шлях',
  // Dutch (aanroep(en)=call, afhankelijk(heid)=depends, beïnvloed(t)=affects,
  // structuur — "structur" can't reach the uu; uitleg(gen)=explain)
  'aanroep', 'afhankelijk', 'beïnvloed', 'structuur', 'uitleg',
  // Polish (wywoł(uje)=calls, zależ(y)=depends, wpływ(a)=affects/impact,
  // przepływ=flow, ścieżk(a)=path, działa(nie)=works, wyjaśni(j)=explain,
  // śledz(enie)=trace; architektura/struktura fire via the German stems)
  'wywoł', 'zależ', 'wpływ', 'przepływ', 'ścieżk', 'działa', 'wyjaśni', 'śledz',
  // Czech (volá(ní)=calls, závis(í)=depends, ovlivň(uje)=affects,
  // funguj(e)=works, vysvětl(i)=explain)
  'volá', 'závis', 'ovlivň', 'funguj', 'vysvětl',
  // Romanian (apel(ează)=calls, depind(e)=depends — i not e, so "depend" misses
  // it; arhitectur(a) — no c; funcțion(ează)=works, explică=explain)
  'apel', 'depind', 'arhitectur', 'funcțion', 'explică',
  // Hungarian (hív(ja)=calls, függ(őség)=depends, működ(ik)=works,
  // struktúr(a) — ú escapes "struktur"; magyaráz(d)=explain;
  // architektúra fires via the German stem)
  'hív', 'függ', 'működ', 'struktúr', 'magyaráz',
  // Turkish — agglutinative, so stems beat exact words (nere(de/ye/den)=where,
  // çağır/çağrı=call, bağıml(ı)=depends, bağlant(ı)=connection, akış(ı)=flow,
  // etkile(r)/etkisi=affects/impact)
  'nere', 'çağır', 'çağrı', 'bağıml', 'bağlant', 'akış', 'etkile', 'etkisi',
  // Indonesian/Malay — me-/di-/ber- prefixes block a bare stem, so affixed
  // forms are listed too (panggil(an)/memanggil/dipanggil=call,
  // bergantung/tergantung=depends, pengaruh/mempengaruhi/memengaruhi=affect,
  // arsitektur=architecture, fungsi/berfungsi=works,
  // jelaskan/menjelaskan=explain)
  'panggil', 'memanggil', 'dipanggil', 'bergantung', 'tergantung', 'pengaruh',
  'mempengaruhi', 'memengaruhi', 'arsitektur', 'fungsi', 'berfungsi', 'jelaskan', 'menjelaskan',
  // Swedish / Danish / Norwegian (anrop(ar)=calls, påverk(ar)/påvirk(er)=affects,
  // afhæng(er)/avheng(er)=depends, förklar(a)/forklar=explain,
  // arkitektur — k not ch; funger(ar/er)=works)
  'anrop', 'påverk', 'påvirk', 'afhæng', 'avheng', 'förklar', 'forklar', 'arkitektur', 'funger',
  // Finnish (kutsu(u)=calls, riippu(u)=depends, arkkitehtuur(i),
  // rakente(en)=structure, selit(ä)=explain)
  'kutsu', 'riippu', 'arkkitehtuur', 'rakente', 'selit',
  // Greek — accented and unaccented stem spellings both occur
  // (εξαρτ(άται)=depends, επηρε(άζει)=affects, αρχιτεκτονικ(ή),
  // διαδρομ(ή)=path, εξηγ/εξήγ(ησε)=explain)
  'εξαρτ', 'επηρε', 'αρχιτεκτονικ', 'διαδρομ', 'εξηγ', 'εξήγ',
  // Hindi (समझा(ओ/इए)=explain, आर्किटेक्चर=architecture)
  'समझा', 'आर्किटेक्चर',
];

const STRUCTURAL_WORDS_RE = new RegExp(`${NOT_WORD_BEFORE}(?:${STRUCTURAL_WORDS.join('|')})${NOT_WORD_AFTER}`, 'iu');
const STRUCTURAL_STEMS_RE = new RegExp(`${NOT_WORD_BEFORE}(?:${STRUCTURAL_STEMS.join('|')})`, 'iu');

/**
 * Structural keywords matched as bare SUBSTRINGS, for languages where a
 * boundary can't be relied on: scripts with no word separators (Chinese —
 * simplified AND traditional; the original #994 set was simplified-only —
 * Japanese, Thai), Korean (spaced, but particles attach directly to the noun:
 * 구조가/구조를), and Arabic / Farsi / Hebrew (spaced, but proclitics attach to
 * the word: وكيف "and-how", והמבנה "and-the-structure"). JS's `\b` can never
 * fire between Han characters, which was issue #994: the English-only gate
 * silently no-op'd every Chinese prompt, so non-English users got no front-load
 * nudge and no error to explain why. The sets mirror the English intent
 * (如何/怎么/怎麼/どうやって/どのように/어떻게/كيف/چگونه/چطور/איך/อย่างไร/ยังไง=how,
 * 在哪/哪里/哪裡/어디/أين/كجا/איפה/ที่ไหน=where, 流程/流向/流れ/흐름/تدفق/זרימה=flow,
 * 路径/路徑/経路/경로/مسار/مسیر/נתיב/เส้นทาง=path,
 * 调用/調用/呼び出/호출/يستدعي/استدعاء/فراخوان/קורא/เรียกใช้=call,
 * 依赖/依賴/依存/의존/يعتمد/تعتمد/وابسته/תלוי/ขึ้นอยู่กับ=depend,
 * 影响/影響/영향/يؤثر/تأثير/تأثیر/משפיע/ผลกระทบ=impact/affect,
 * 实现/實現/実装/구현=implement,
 * 架构/架構/アーキテクチャ/아키텍처/معماري/معماری/ארכיטקטור/สถาปัตยกรรม=architecture,
 * 结构/結構/構造/구조/بنية/هيكل/ساختار/מבנה/โครงสร้าง=structure,
 * 追踪/跟踪/追蹤/追跡/トレース/추적/تتبع/ติดตาม=trace,
 * يعمل/تعمل/ทำงาน=works) plus structural-overview words with no single clean
 * English equivalent (介绍/介紹/解析/分析/原理/机制/機制/仕組み/説明/설명/動作/동작/작동/
 * اشرح/شرح/توضیح/הסבר/อธิบาย=explain).
 *
 * KNOWN, ACCEPTED false-positive class (#1140): substring matching cannot see
 * homograph compounds — Korean 구조 (structure) also fires inside 구조대
 * (rescue squad). Verified unfixable at this layer: ICU word segmentation
 * (Intl.Segmenter) returns 구조대 and the particle form 구조가 (which the gate
 * MUST keep matching) as equally opaque single segments, and a 구조대 denylist
 * would break 구조대로 ("according to the structure" — 구조 + the 대로
 * particle), a legitimate structural prompt. The miss rate this design avoids
 * (silently no-op'ing every prompt in these languages, #994) outweighs the
 * occasional off-domain fire.
 */
const STRUCTURAL_UNSEGMENTED = /如何|怎么|怎麼|在哪|哪里|哪裡|追踪|跟踪|追蹤|追跡|トレース|流程|流向|流れ|路径|路徑|経路|调用|調用|呼び出|依赖|依賴|依存|影响|影響|实现|實現|実装|架构|架構|アーキテクチャ|结构|結構|構造|介绍|介紹|解析|分析|原理|机制|機制|仕組み|説明|動作|どうやって|どのように|어떻게|어디|호출|흐름|경로|의존|영향|구현|구조|아키텍처|추적|동작|작동|설명|كيف|أين|اين|يستدعي|استدعاء|يعتمد|تعتمد|يؤثر|تأثير|معماري|بنية|هيكل|تدفق|مسار|تتبع|يعمل|تعمل|اشرح|شرح|چگونه|چطور|کجا|فراخوان|وابسته|تأثیر|معماری|ساختار|مسیر|توضیح|איך|איפה|קורא|תלוי|משפיע|ארכיטקטור|מבנה|זרימה|נתיב|הסבר|อย่างไร|ยังไง|ที่ไหน|เรียกใช้|ขึ้นอยู่กับ|ผลกระทบ|สถาปัตยกรรม|โครงสร้าง|เส้นทาง|ติดตาม|ทำงาน|อธิบาย/;

/** Doc/data/asset file extensions — a `name.ext` of this kind is a file
 *  reference, not a code symbol, so it must not trip the member-access signal. */
const DOC_DATA_EXT = /\.(md|markdown|txt|rst|json|ya?ml|toml|lock|csv|tsv|log|ini|cfg|conf|env|xml|html?|png|jpe?g|gif|svg|pdf)$/i;

/**
 * Does `prompt` contain an explicit structural keyword? A keyword is a strong,
 * self-contained signal, so the front-load hook fires on it directly — no graph
 * check needed. (A *code-token* match, by contrast, is only a candidate the
 * hook verifies against the graph first; see {@link extractCodeTokens}.)
 * Coverage is multilingual (#994, #1126): the ~29 languages with the largest
 * developer populations, across Latin, Cyrillic, Greek, CJK, Hangul, Arabic,
 * Hebrew, Thai, and Devanagari scripts. Languages beyond the keyword table
 * still fire through the language-agnostic code-token path.
 */
export function hasStructuralKeyword(prompt: string): boolean {
  return (
    !!prompt &&
    (STRUCTURAL_WORDS_RE.test(prompt) || STRUCTURAL_STEMS_RE.test(prompt) || STRUCTURAL_UNSEGMENTED.test(prompt))
  );
}

/**
 * Identifier-shaped tokens in `prompt` — camelCase / PascalCase-with-inner-cap,
 * snake_case, a `name(` call, or the two sides of an `a.b` member access. Naming
 * a symbol is a code question whatever the surrounding human language, and these
 * shapes almost never occur in ordinary prose, so they catch the common
 * "<symbol> 的调用链?" / "where is <symbol> 定義" prompts no keyword list would.
 *
 * These are *candidates*, not a verdict: a tech brand like `JavaScript` or
 * `GitHub` is identifier-shaped too, so the front-load hook checks each token
 * against the actual index ({@link getNodesByName}) and only fires when one is a
 * real symbol here — otherwise a brand-name prompt would inject ~16KB of
 * low-relevance context (issue #994 follow-up). A doc/data filename ("README.md")
 * is excluded from the member-access form since it's a file reference, not a symbol.
 */
export function extractCodeTokens(prompt: string): string[] {
  if (!prompt) return [];
  const out = new Set<string>();
  // camelCase / PascalCase-with-inner-cap (getUserId, parseToken, UserService) or
  // snake_case (article_publish, get_user) — a whole identifier run that has an
  // inner lower→upper transition or an underscore flanked by alphanumerics.
  for (const m of prompt.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const w = m[0];
    if (/[a-z][A-Z]/.test(w) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(w)) out.add(w);
  }
  // call form: an identifier directly before '(' — parseToken(, render(). No
  // whitespace before '(' so prose like "the function (entry point)" doesn't trip it.
  for (const m of prompt.matchAll(/([A-Za-z_$][\w$]*)\(/g)) out.add(m[1]!);
  // member access on identifiers (user.login) — but not a doc/data filename.
  for (const m of prompt.matchAll(/([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g)) {
    if (!DOC_DATA_EXT.test(m[0])) { out.add(m[1]!); out.add(m[2]!); }
  }
  return [...out];
}

/**
 * Cheap, graph-free candidate gate for the front-load hook: could `prompt` be a
 * structural / flow / impact / "where-how" question worth front-loading context
 * for? True on an explicit keyword in any covered language (#994, #1126) OR an
 * identifier-shaped token. A keyword is sufficient to fire on its own; a
 * token-only match is only a candidate the hook then verifies against the graph
 * (a brand name like `JavaScript` is token-shaped but isn't a symbol). Every
 * non-candidate prompt ("fix this typo", in any language) stays a zero-cost no-op.
 */
export function isStructuralPrompt(prompt: string): boolean {
  return hasStructuralKeyword(prompt) || extractCodeTokens(prompt).length > 0;
}

/**
 * Claude Code persists `UserPromptSubmit` hook stdout above this many
 * characters to a file and shows the model a ~2 KB preview instead (#1694).
 * Measured on Claude Code 2.1.261; documented in the hooks reference as a
 * 10,000-character cap on hook output strings.
 */
export const CLAUDE_CODE_INLINE_HOOK_OUTPUT_LIMIT = 10_000;

/**
 * Max characters of explore text injected by `codegraph prompt-hook` before
 * truncation. Must stay under {@link CLAUDE_CODE_INLINE_HOOK_OUTPUT_LIMIT} so
 * the host delivers the payload inline. 9,000 leaves ~1k for the
 * `<codegraph_context>` wrapper and the `projectPath` nudge lines appended
 * after the cap is applied.
 */
export const PROMPT_HOOK_INJECTION_MAX = 9_000;

/**
 * Cap explore text for the prompt-hook injection, preserving the existing
 * "call codegraph_explore for the rest" notice when truncated.
 */
export function capPromptHookInjection(text: string, max = PROMPT_HOOK_INJECTION_MAX): string {
  return text.length > max
    ? `${text.slice(0, max)}\n…(truncated; call codegraph_explore for the rest)`
    : text;
}

/**
 * What the front-load hook should do for a prompt issued from a directory.
 */
export interface FrontloadPlan {
  /** Open + explore this project and inject its source as context. `null` when
   *  there's no single project to front-load (none indexed, or several indexed
   *  sub-projects with no clear match — see {@link nudgeProjects}). */
  exploreRoot: string | null;
  /** Indexed sub-projects to surface in a "pass `projectPath`" nudge: the rest
   *  of a monorepo's indexed projects alongside `exploreRoot`, or — when no one
   *  project clearly matches — the full list (with `exploreRoot` null). */
  nudgeProjects: string[];
  /** True when the plan came from scanning DOWN into sub-projects (cwd itself
   *  is not under any index) — the monorepo case, where a follow-up
   *  `codegraph_explore` needs an explicit `projectPath`. */
  viaSubScan: boolean;
  /** What to say instead when the nearest project's index can't be found. */
  missing?: string;
}

/**
 * Decide what the front-load hook injects for a `prompt` issued from `cwd`,
 * shaped by where the `.codegraph/` index(es) actually are:
 *   1. **cwd (or an ancestor) is indexed** → front-load that project. The
 *      normal single-project / nested-file case.
 *   2. **cwd isn't indexed but looks like a workspace root** → the indexes live
 *      in sub-projects (the monorepo case behind #964). One indexed
 *      sub-project → front-load it; several → front-load the one the prompt
 *      names (by relative path like `packages/api`, or package directory name)
 *      and nudge about the rest; several with no match → nudge the full list so
 *      the agent passes `projectPath`, rather than guessing wrong.
 *   3. **nothing indexed reachable** → do nothing (the agent's own tools apply).
 * A project on the way up whose external index folder is missing ends the walk:
 * the plan carries `missing` and names no project to explore.
 */
export function planFrontload(cwd: string, prompt: string): FrontloadPlan {
  const none: FrontloadPlan = { exploreRoot: null, nudgeProjects: [], viaSubScan: false };

  // 1. up-walk — nearest indexed ancestor (incl. cwd). Cheap; covers the common
  //    single-project case without a down-scan.
  let dir = path.resolve(cwd);
  for (let i = 0; i < 6; i++) {
    const { initialized, missing } = probeProject(dir);
    if (initialized) return { exploreRoot: dir, nudgeProjects: [], viaSubScan: false };
    if (missing) return { ...none, missing };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. down-scan — only from something that looks like a workspace root, so a
  //    non-project cwd (e.g. $HOME) is a cheap no-op, not a deep crawl.
  const base = path.resolve(cwd);
  if (!looksLikeProjectRoot(base)) return none;
  const found = scanSubprojects(base);
  if (found.length === 0) return none;
  const unavailable = found.flatMap((s) => s.missing ?? []).join('\n');
  const subs = found.map((s) => s.root);
  if (subs.length === 1) {
    return unavailable ? { ...none, missing: unavailable } : { exploreRoot: subs[0]!, nudgeProjects: [], viaSubScan: true };
  }

  // Several indexed sub-projects — pick the one the prompt points at, if any.
  const p = prompt.toLowerCase();
  let best: { root: string; score: number; relLen: number } | null = null;
  for (const s of subs) {
    const rel = path.relative(base, s);
    const relLc = rel.split(path.sep).join('/').toLowerCase();
    const name = path.basename(s).toLowerCase();
    let score = 0;
    if (relLc && p.includes(relLc)) score = 10;                         // "packages/api"
    else if (name.length >= 3 && new RegExp(`\\b${escapeRegExp(name)}\\b`).test(p)) score = 5; // "api"
    if (score > 0 && (!best || score > best.score || (score === best.score && rel.length < best.relLen))) {
      best = { root: s, score, relLen: rel.length };
    }
  }
  if (best) {
    const named = found.find((s) => s.root === best!.root)!;
    if (named.missing) return { ...none, missing: named.missing };
    const others = found.filter((s) => s !== named && !s.missing).map((s) => s.root);
    return { exploreRoot: named.root, nudgeProjects: others, viaSubScan: true };
  }
  // None is named: an unavailable one may be the project meant.
  if (unavailable) return { ...none, missing: unavailable };
  // No clear match — nudge the full list rather than front-load a guess.
  return { exploreRoot: null, nudgeProjects: subs, viaSubScan: true };
}

/**
 * Contents of `.codegraph/.gitignore`. A single wildcard ignore keeps every
 * transient file in the index dir — the database, `daemon.pid`, the socket,
 * logs, cache, and anything future versions add — out of git, without having
 * to enumerate each name (issues #788, #492, #484). Older versions wrote an
 * explicit allowlist that never listed `daemon.pid` or the socket, so those
 * runtime files were silently committed.
 */
const GITIGNORE_CONTENT = `# CodeGraph data files — local to each machine, not for committing.
# Ignore everything in .codegraph/ except this file itself, so transient
# files (the database, daemon.pid, sockets, logs) never show up in git.
*
!.gitignore
`;

/** Header line that prefixes every .gitignore CodeGraph has auto-generated. */
const GITIGNORE_MARKER = '# CodeGraph data files';

/**
 * Is `content` a stale CodeGraph-generated `.gitignore` that should be
 * regenerated in place? True when it carries our header but predates the
 * wildcard ignore (it has no bare `*` line) — i.e. one of the old explicit
 * allowlists (`*.db`, `cache/`, `.dirty`, …) that never ignored `daemon.pid`
 * or the socket (issue #788). A file WITHOUT our header is user-authored and
 * is left untouched; one that already has the wildcard is current. Matching
 * on the header (not a byte-exact list of past defaults) heals every old
 * variant — v0.7.x through 0.9.9 — and is idempotent once upgraded.
 */
function isStaleDefaultGitignore(content: string): boolean {
  if (!content.trimStart().startsWith(GITIGNORE_MARKER)) return false;
  return !content.split('\n').some((line) => line.trim() === '*');
}

/**
 * Write `.codegraph/.gitignore` if it's absent, or upgrade a stale
 * CodeGraph-generated default in place; a user-customized file is left alone.
 * Best effort. Report failure only if the file still could not be created.
 * `text` is written in place of the default; `onCreated` is told of a file this
 * call made.
 */
export function ensureGitignore(gitignorePath: string, text?: string, onCreated?: () => void): boolean {
  let created = false;
  try {
    updateGitignore(
      gitignorePath,
      text === undefined || isStaleDefaultGitignore(text) ? GITIGNORE_CONTENT : text,
      (existing) => existing === undefined || isStaleDefaultGitignore(existing) ? undefined : 'unchanged',
      (complete) => {
        if (!complete) created = true;
        onCreated?.();
      },
    );
    return true;
  } catch {
    if (created) return false; // Our own creation failed even if it left a file behind.
    // A competing open may have already created the file, even with a mode
    // that prevents us from reading it. Failed upgrades are non-fatal too.
    try {
      return fs.lstatSync(gitignorePath, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true; // An inaccessible ignore file does not prove the entry is missing.
    }
  }
}

/**
 * The local-only `.codegraph/.gitignore` (#910): the wildcard alone, which
 * ignores this file too, so nothing of CodeGraph's shows in `git status` and
 * nothing asks to be committed. It carries no header, so `ensureGitignore`
 * treats it as the user's own and leaves it alone from then on.
 */
const LOCAL_ONLY_GITIGNORE_CONTENT = '*\n';

/** What `makeGitignoreLocalOnly` did. */
export type LocalOnlyGitignoreResult =
  /** The file is local-only now. */
  | 'written'
  /** It already was. */
  | 'unchanged'
  /** It holds rules CodeGraph didn't write, so it was left alone. */
  | 'customized'
  /** The ignore file is a symlink or hard link. Left alone. */
  | 'linked'
  /** Git tracks the path, so local-only conversion was skipped. */
  | 'tracked';

/** Return false if another creator already opened this pathname. */
function createGitignoreExclusively(file: string, text: string, onCreated?: (fd: number) => void): boolean {
  let writer: number;
  try {
    writer = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }

  try {
    onCreated?.(writer);
    fs.writeFileSync(writer, text, 'utf-8');
  } catch (error) {
    try { fs.closeSync(writer); } catch { /* Preserve the write error. */ }
    throw error;
  }
  fs.closeSync(writer);
  return true;
}

/**
 * On Windows an exclusive open can follow a dangling symlink. Publish a
 * complete file with a hard link, which fails if the destination entry exists.
 */
function createGitignore(file: string, text: string, onCreated?: (complete: boolean) => void): boolean {
  const opened = (): void => onCreated?.(false);
  if (process.platform !== 'win32') return createGitignoreExclusively(file, text, opened);

  const staged = path.join(path.dirname(file), '.gitignore-new-' + randomBytes(16).toString('hex'));
  let owned: fs.BigIntStats | undefined;
  const matchesStaged = (candidate: string, requireUnlinked = false): boolean => {
    const entry = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    return !!owned && !!entry && entry.isFile() && (!requireUnlinked || entry.nlink === 1n) &&
      entry.dev === owned.dev && entry.ino === owned.ino;
  };
  let failed = false;
  try {
    if (fs.lstatSync(staged, { throwIfNoEntry: false }) ||
        !createGitignoreExclusively(staged, text, (fd) => {
          owned = fs.fstatSync(fd, { bigint: true });
          if (!matchesStaged(staged, true)) throw new Error(`Cannot safely prepare the temporary ignore file: ${staged}`);
        })) {
      throw new Error(`The temporary ignore file already exists: ${staged}`);
    }
    if (!matchesStaged(staged, true)) throw new Error(`Cannot safely publish the temporary ignore file: ${staged}`);
    try {
      fs.linkSync(staged, file);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EEXIST') return false;
      // libuv reports a FAT or exFAT drive as EISDIR.
      if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EISDIR') throw error;
      if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
      // On filesystems without hard links, Windows has no no-follow exclusive
      // open. This fallback requires fresh absence but cannot rule out a link
      // arriving between that check and the open.
      return createGitignoreExclusively(file, text, opened);
    }
    // Publication is path-based. Refuse success if the source was swapped
    // between its identity check and linkSync.
    if (!matchesStaged(file)) throw new Error(`Cannot safely publish the ignore file: ${file}`);
    onCreated?.(true);
    return true;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (owned) {
        if (!matchesStaged(staged)) throw new Error(`Cannot safely clean up the temporary ignore file: ${staged}`);
        fs.unlinkSync(staged);
      }
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

/**
 * Create only on absence, then inspect a competing creator's entry without
 * rewriting it. Pin the existing inode while checking a separate write handle
 * and check the pathname too, including on Windows where O_NOFOLLOW is absent.
 * The checks precede truncation: they cannot lock out later renames or edits.
 */
function updateGitignore(
  file: string,
  text: string,
  keep: (existing: string | undefined) => Exclude<LocalOnlyGitignoreResult, 'written'> | undefined,
  onCreated?: (complete: boolean) => void,
): LocalOnlyGitignoreResult {
  let entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  let appeared = false;
  if (!entry) {
    const reason = keep(undefined);
    if (reason) return reason;
    if (createGitignore(file, text, onCreated)) return 'written';
    appeared = true;
    entry = fs.lstatSync(file, { bigint: true });
  }
  if (entry.isSymbolicLink()) return 'linked';
  if (!entry.isFile()) throw new Error(`Not a regular file: ${file}`);
  if (entry.nlink > 1n) return 'linked';

  const { dev, ino } = entry;
  const sameFile = (stat: fs.BigIntStats) =>
    stat.isFile() && stat.nlink === 1n && stat.dev === dev && stat.ino === ino;
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const flags = noFollow | (fs.constants.O_NONBLOCK ?? 0);
  const reader = fs.openSync(file, fs.constants.O_RDONLY | flags);
  try {
    if (!sameFile(fs.fstatSync(reader, { bigint: true })) ||
        (!noFollow && !sameFile(fs.lstatSync(file, { bigint: true })))) {
      throw new Error(`Cannot safely read ${file}`);
    }
    const reason = keep(fs.readFileSync(reader, 'utf-8'));
    if (reason) return reason;
    if (appeared) throw new Error(`Ignore file appeared during creation: ${file}`);

    const writer = fs.openSync(file, fs.constants.O_WRONLY | flags);
    try {
      if (!sameFile(fs.fstatSync(writer, { bigint: true })) || !sameFile(fs.lstatSync(file, { bigint: true }))) {
        throw new Error(`Cannot safely replace ${file}`);
      }
      fs.ftruncateSync(writer, 0);
      fs.writeFileSync(writer, text, 'utf-8');
      return 'written';
    } finally {
      fs.closeSync(writer);
    }
  } finally {
    fs.closeSync(reader);
  }
}

/** Whether Git tracks the ignore path, including a missing working-tree file. */
function isTrackedByGit(file: string): boolean {
  try {
    const matches = execFileSync('git', ['ls-files', '-z', '--', path.basename(file)], {
      cwd: path.dirname(file),
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 10_000,
    });
    return matches.length > 0;
  } catch (error) {
    // No Git installed and no repository are both supported. Propagate other
    // failures, such as timeouts or EMFILE, rather than treating them as untracked.
    const failure = error as NodeJS.ErrnoException & { status?: number; stderr?: Buffer };
    if (failure.code === 'ENOENT') return false;
    if (failure.status === 128 && failure.stderr?.toString().startsWith('fatal: not a git repository (or any ')) {
      return false;
    }
    throw error;
  }
}

/**
 * Make `.codegraph/.gitignore` local-only for `codegraph init --local-only`.
 * Preserve linked files, the user's rules and paths tracked by Git.
 */
export function makeGitignoreLocalOnly(projectRoot: string): LocalOnlyGitignoreResult {
  const gitignorePath = path.join(getCodeGraphDir(projectRoot), '.gitignore');
  return updateGitignore(gitignorePath, LOCAL_ONLY_GITIGNORE_CONTENT, (content) => {
    if (content !== undefined) {
      const existing = content.replace(/\r\n/g, '\n');
      if (existing === LOCAL_ONLY_GITIGNORE_CONTENT) return 'unchanged';
      if (existing !== GITIGNORE_CONTENT && !isStaleDefaultGitignore(existing)) return 'customized';
    }
    return isTrackedByGit(gitignorePath) ? 'tracked' : undefined;
  });
}

/**
 * Create the .codegraph directory structure
 * Note: Only throws if codegraph.db already exists, not just if .codegraph/ exists.
 */
export function createDirectory(projectRoot: string): void {
  // Only throw if CodeGraph is actually initialized (db with a schema).
  // .codegraph/ folder alone — or a schema-less codegraph.db left by an
  // interrupted init (#1895) — is fine: initialize() adds the schema to it.
  if (isInitialized(projectRoot)) {
    throw new Error(`CodeGraph already initialized in ${projectRoot}`);
  }

  prepareDataDirectory(projectRoot);
}

/**
 * Make the project's data folder and its `.gitignore`, indexed or not.
 */
export function prepareDataDirectory(projectRoot: string): void {
  const { dir, external } = locateDataDir(projectRoot);

  // Create main directory (if it doesn't exist)
  if (external) makeRecordedFolder(projectRoot, dir);
  else fs.mkdirSync(dir, { recursive: true });

  // Write .gitignore inside .codegraph (create if absent, upgrade a stale
  // pre-wildcard default left by an older version — issue #788).
  ensureGitignore(path.join(dir, '.gitignore'));
}

/** {@link makeIndexFolder} for a folder on record: one that can't be looked into refuses with the way out. */
export function makeRecordedFolder(projectRoot: string, folder: string): void {
  const state = classifyFolder(folder, projectRoot);
  if (state.kind === 'file' || state.kind === 'unreachable') {
    throw new Error(`${folderProblemMessage(projectRoot, state)} Nothing was changed.`);
  }
  makeIndexFolder(folder, indexRecordRoot(projectRoot));
}

/**
 * Every file CodeGraph creates in a data folder, as paths relative to it: exact
 * names, and the shapes of its pid-named temp files. `uninit` removes these and
 * nothing else, so a new file kind goes here or is left behind. Keep the
 * patterns narrow: for a project at `$HOME` the data folder is `~/.codegraph`,
 * which also holds `daemon.key`, `daemons/`, `indexes/` and the installs.
 */
export const CODEGRAPH_FILES: readonly (string | RegExp)[] = [
  '.gitignore',
  // What `createGitignore` stages on Windows, left if it is killed while doing so.
  /^\.gitignore-new-[0-9a-f]{32}$/,
  '.dirty',
  'codegraph.db',
  'codegraph.db-wal',
  'codegraph.db-shm',
  'codegraph.db-journal',
  /^codegraph\.lock(\.break){0,3}(\.\d+\.\d+\.tmp)?$/,
  /^(writer|rebuild)\.pid(\.\d+(\.ready|\.swap)?\.tmp)?$/,
  /^(writer|rebuild)\.pid(\.break){1,4}(\.\d+\.\d+\.tmp)?$/,
  /^daemon\.pid(\.\d+\.(tmp|bound))?$/,
  'daemon.sock',
  'daemon.log',
  'errors.log',
  INDEX_MARKER_FILENAME,
  INDEX_MARKER_TMP,
  // A copy `codegraph move` has not renamed into place yet.
  /^(codegraph\.db|ui\/trails\/[a-z0-9][a-z0-9-]{0,79}\.json)\.move\.tmp$/,
  /^ui\/trails\/[a-z0-9][a-z0-9-]{0,79}\.json(\.\d+\.[0-9a-f-]{36}\.tmp)?$/,
];

export function isCodeGraphFile(relativePath: string): boolean {
  return CODEGRAPH_FILES.some((f) => (typeof f === 'string' ? f === relativePath : f.test(relativePath)));
}

/** What `uninit` did to a data folder. */
export interface RemovedIndex {
  /** The data folder. */
  dir: string;
  external: boolean;
  /** It was a symlink: only the link is gone. */
  link: boolean;
  /** Entries CodeGraph did not create, which keep the folder. */
  remaining: string[];
  /** CodeGraph's per-user files, which share the folder of a project at `$HOME`. */
  userState: string[];
  /** The folder could not be found: only the record that named it is gone. */
  missing?: boolean;
  /** Why the folder was left as it is. */
  notEmptied?: string;
  /** Its record stays, though the folder is not provably this project's. */
  stillRegistered?: boolean;
  /** CodeGraph's files are gone, but the folder itself could not be removed. */
  warning?: string;
}

/** What `uninit` has to remove: see {@link removalPlan}. */
export interface RemovalPlan {
  /** The data folder inside the project, when `uninit` removes from it. */
  inside: string | null;
  /** The external folder on record, whether or not an index inside hides it. */
  external: FolderState | null;
}

/** Does the folder's marker say it holds the index of the project at `root`? */
export function markerNames(folder: string, root: string): boolean {
  try {
    return readRegularFileSync(path.join(folder, INDEX_MARKER_FILENAME), 'utf-8').replace(/\r?\n$/, '') === root;
  } catch {
    return false;
  }
}

/**
 * Has `uninit` anything to do here: an index, or what an interrupted run left
 * of an external one, whose marker still proves it is this project's.
 */
export function hasRemovableIndex(projectRoot: string): boolean {
  if (isInitialized(projectRoot)) return true;
  const { dir, external } = locateDataDir(projectRoot);
  return external && classifyFolder(dir, projectRoot).kind === 'usable';
}

/**
 * The data folder inside a project whose index is outside it, when a move that
 * did not finish left CodeGraph's files there, or the folder itself. A
 * `.gitignore` alone is not one: it is meant to be committed. Nor is a folder
 * with a database, which is an index. None is looked for while `CODEGRAPH_DIR`
 * names the folder Windows CodeGraph uses here.
 */
export function hasMoveLeftovers(projectRoot: string, ignore: string[] = []): string | null {
  if (choosesWindowsSharedDir(projectRoot)) return null;
  const dir = insideIndexDir(projectRoot);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  // Unlike holdsDatabase, this throws when the database can't be looked at.
  if (fs.statSync(path.join(dir, 'codegraph.db'), { throwIfNoEntry: false })?.size) return null;
  // An empty folder is CodeGraph's only by its name.
  const named = path.basename(dir).startsWith(DEFAULT_CODEGRAPH_DIR);
  if (named && fs.readdirSync(dir).every((name) => ignore.includes(name))) return dir;
  return scanDataFolder(dir, false).files.some((file) => file !== '.gitignore' && !ignore.includes(file)) ? dir : null;
}

/** Every folder `uninit` would act on, for asking before it does. */
export function removalPlan(projectRoot: string): RemovalPlan {
  const location = locateDataDir(projectRoot);
  const record = isDirectory(projectRoot) ? classifyRecord(projectRoot) : null;
  const external = record && 'folder' in record ? record : null;
  let inside: string | null = null;
  if (!location.external) inside = hasRemovableIndex(projectRoot) ? location.dir : null;
  else if (external && 'database' in external) inside = hasMoveLeftovers(projectRoot);
  return { inside, external };
}

/**
 * Is there nothing of an index in the recorded folder to remove: it is gone, or
 * holds neither this project's marker nor a database?
 */
export function holdsNothingOf(folder: string, projectRoot: string): boolean {
  const state = classifyFolder(folder, projectRoot);
  if (state.kind === 'unreachable') {
    throw new Error(`${folderProblemMessage(projectRoot, state)} Nothing was removed.`);
  }
  return state.kind === 'missing' || state.kind === 'file' || (state.kind !== 'usable' && !state.database);
}

/**
 * A folder `uninit` does not empty when an index inside the project hides it:
 * not this project's, and not emptied by a move that was killed before its
 * record went.
 */
export function isKeptFolder(state: FolderState): boolean {
  return state.kind === 'foreign' || (state.kind === 'empty' && fs.readdirSync(state.folder).length > 0);
}

/**
 * Remove just the record of an external index, touching nothing in its folder,
 * and return that folder. Refused while the folder holds something of an index.
 */
export function removeLoneIndexRecord(projectRoot: string): string {
  const { external } = locateDataDir(projectRoot);
  const record = external ? findIndexRecord(projectRoot)?.record : undefined;
  if (!record) {
    throw new Error(`${projectRoot} has no external index on record to drop. Nothing was removed.`);
  }
  assertOwnRecord(projectRoot);
  if (!holdsNothingOf(record.folder, projectRoot)) {
    throw new Error(`${record.folder} holds an index, so its record stays. Nothing was removed.`);
  }
  removeIndexRecord(projectRoot, record.folder);
  return record.folder;
}

/** Throws when the record filed for this project names another one. */
function assertOwnRecord(projectRoot: string): void {
  const record = findIndexRecord(projectRoot)?.record;
  const root = indexRecordRoot(projectRoot);
  if (record && record.root !== root) {
    throw new Error(
      `The index record ${indexRecordFile(root)} names another project, ${record.root}. Nothing was removed.`
    );
  }
}

/** Why `uninit` and `move` must not empty an external folder whose marker does not name the project. */
export function foreignFolderReason(folder: string, projectRoot: string): string {
  const root = indexRecordRoot(projectRoot);
  return `The ${INDEX_MARKER_FILENAME} file in ${folder} is missing or does not name ${root}, so it may not be ` +
    `this project's index. If it is, ${markerText(folder, root)}. ` +
    `If it is not, delete ${indexRecordFile(root)} to drop the registration.`;
}

/** A database that has a `nodes` table without being CodeGraph's: nothing of it is removed. */
export class UninitVerificationError extends Error {}

/**
 * Throws when the database in `dir`, about to be removed, is another program's
 * or cannot be read to tell. A folder without one passes.
 */
export function assertVerifiedDatabase(dir: string): void {
  const database = path.join(dir, 'codegraph.db');
  const stat = fs.statSync(database, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  const schema = inspectCodeGraphRemovalSchema(database, stat);
  if (schema === 'unknown') throw new Error(`Could not inspect ${database}. Check access and retry.`);
  if (schema === 'unverified') {
    throw new UninitVerificationError(`Could not verify ${database} as a CodeGraph index. Removal cancelled.`);
  }
}

/**
 * Throws unless the project has an index `uninit` may remove. A data folder
 * path that is a file, or a folder without CodeGraph's database, is the user's.
 * An external folder is removed from only when its marker names this project,
 * with or without the database. A record that can't be read stops it too,
 * whatever is inside the project.
 */
export function assertRemovableIndex(projectRoot: string): void {
  const { dir, external } = locateDataDir(projectRoot);
  const record: RecordState = isDirectory(projectRoot) ? classifyRecord(projectRoot) : { kind: 'none' };
  if (record.kind === 'unreadable') {
    throw new Error(unreadableRecordRefusal(projectRoot, record, 'Nothing was removed.'));
  }
  // A file where the folder should be stops it behind an index inside as well.
  if (record.kind === 'file' || (external && record.kind === 'unreachable')) {
    throw new Error(`${folderProblemMessage(projectRoot, record)} Nothing was removed.`);
  }
  if (fs.statSync(dir, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${dir} is a file, not a CodeGraph data folder. Nothing was removed.`);
  }
  if (isDirectory(projectRoot)) assertOwnRecord(projectRoot);
  if (external && isDirectory(dir)) {
    if (record.kind !== 'usable') throw new Error(`${foreignFolderReason(dir, projectRoot)} Nothing was removed.`);
  } else if (!isInitialized(projectRoot)) {
    throw new Error(missingIndexMessage(projectRoot) ?? `No CodeGraph index in ${dir}. Nothing was removed.`);
  }
  assertVerifiedDatabase(dir);
}

/** Is this `.gitignore` one CodeGraph writes? Anything else is the user's. */
export function isCodeGraphGitignore(file: string): boolean {
  const content = readRegularFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
  return content === GITIGNORE_CONTENT || content === LOCAL_ONLY_GITIGNORE_CONTENT || isStaleDefaultGitignore(content);
}

/**
 * The database goes first, then the locks that keep others off, and the marker
 * last: it proves an external folder is ours to a run after an interrupted one.
 */
function removalRank(relativePath: string): number {
  if (relativePath === 'codegraph.db') return 0;
  if (relativePath.startsWith('codegraph.lock')) return 2;
  if (relativePath.startsWith('writer.pid')) return 3;
  if (relativePath.startsWith('rebuild.pid')) return 4;
  if (relativePath === INDEX_MARKER_FILENAME) return 5;
  return 1;
}

/** Remove a file or a link; `rmSync` asks what a link points to first. */
function unlinkIfThere(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Names that any program might give a file of its own. */
const GENERIC_NAMES = /^(\.dirty|daemon\.log|errors\.log)$/;

/** Is this trail file one the viewer wrote? The shape `writeStoredTrail` gives it. */
function isWrittenTrail(file: string, id: string): boolean {
  try {
    const trail = JSON.parse(readRegularFileSync(file, 'utf-8'));
    return trail?.version === 1 && trail.id === id && typeof trail.name === 'string' && Array.isArray(trail.hops);
  } catch {
    return false;
  }
}

/**
 * Is the file at `relative` CodeGraph's to delete? A folder CodeGraph owns is
 * an external one (it has the marker) or one named `.codegraph*`. Any other is
 * a `CODEGRAPH_DIR` that may have held the user's files before: there a name is
 * not enough, so saved trails are read and generically named files stay.
 */
export function mayRemove(dir: string, relative: string, entry: fs.Dirent, external: boolean): boolean {
  if (!isCodeGraphFile(relative)) return false;
  // Only an external folder gets a marker from CodeGraph.
  if (relative === INDEX_MARKER_FILENAME || INDEX_MARKER_TMP.test(relative)) return external;
  if (relative === '.gitignore') {
    try {
      return entry.isFile() && isCodeGraphGitignore(path.join(dir, relative));
    } catch {
      return false;
    }
  }
  if (external || path.basename(dir).startsWith(DEFAULT_CODEGRAPH_DIR)) return true;
  if (GENERIC_NAMES.test(relative)) return false;
  const trail = /^ui\/trails\/([^/]+)\.json$/.exec(relative);
  return !trail || isWrittenTrail(path.join(dir, relative), trail[1]!);
}

/** `rmdir` that leaves a folder with something in it. True once it is gone. */
export function removeFolderIfEmpty(dir: string): boolean {
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    if (code !== 'ENOENT') throw err;
  }
  return true;
}

/** What is in a data folder: CodeGraph's files and own folders, and what else. */
function scanDataFolder(
  dir: string,
  external: boolean,
  keepLinked = false
): { files: string[]; folders: string[]; remaining: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  const remaining: string[] = [];

  const scan = (prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      // The folders CodeGraph makes inside a data folder.
      if (entry.isDirectory() && (relative === 'ui' || relative === 'ui/trails')) {
        folders.push(relative);
        scan(relative);
      } else if (
        !entry.isDirectory() && mayRemove(dir, relative, entry, external) &&
        !(keepLinked && relative === '.gitignore' &&
          (fs.lstatSync(path.join(dir, relative), { throwIfNoEntry: false })?.nlink ?? 0) > 1)
      ) {
        files.push(relative);
      } else {
        remaining.push(relative);
      }
    }
  };
  scan('');
  return { files, folders, remaining };
}

/**
 * Remove CodeGraph's files under `dir`, then each folder of its own that ends
 * up empty. Symlinks are never followed, and a file another process already
 * removed is not an error. `beforeMarker` runs once the rest is gone and the
 * locks and marker are still there. With `keepLinked` a `.gitignore` that has
 * another hard link stays, as a symlink does. With `held` the lock files of a
 * removal are left to their holder. Returns what stays.
 */
export function removeCodeGraphFiles(
  dir: string,
  external: boolean,
  beforeMarker?: () => void,
  keepLinked?: boolean,
  held?: boolean
): string[] {
  const scanned = scanDataFolder(dir, external, keepLinked);
  const { folders, remaining } = scanned;
  // On a case-insensitive filesystem a lock may be listed under another casing.
  const files = held
    ? scanned.files.filter((file) => !/^(codegraph\.lock|rebuild\.pid)$/i.test(file))
    : scanned.files;
  files.sort((a, b) => removalRank(a) - removalRank(b));
  const later = files.findIndex((file) => removalRank(file) >= 2);
  const first = later === -1 ? files.length : later;
  for (const file of files.slice(0, first)) unlinkIfThere(path.join(dir, file));
  beforeMarker?.();
  for (const file of files.slice(first)) unlinkIfThere(path.join(dir, file));

  // Deepest first. A kept folder is named only when nothing under it already is.
  for (const folder of folders.reverse()) {
    try {
      if (!removeFolderIfEmpty(path.join(dir, folder)) && !remaining.some((r) => r.startsWith(`${folder}/`))) {
        remaining.push(folder);
      }
    } catch {
      // Empty but stuck: it keeps the data folder, whose removal reports it.
    }
  }
  return remaining.sort();
}

/** Remove the project's record, if it still is its own and still names `folder`. */
export function removeIndexRecord(projectRoot: string, folder: string): void {
  const entry = findIndexRecord(projectRoot);
  if (entry?.record?.folder === folder && entry.record.root === indexRecordRoot(projectRoot)) {
    fs.rmSync(entry.file, { force: true });
  }
}

/** What CodeGraph keeps per user in `~/.codegraph`: see CODEGRAPH_FILES. */
const PER_USER_STATE =
  /^(beta-signup\.json|current|daemon\.key|daemons|indexes|telemetry\.json|telemetry-queue(\.sending\.\d+)?\.jsonl|update-check\.json|versions)$/;

export function isPerUserDir(dir: string): boolean {
  // `indexRecordsDir` answers without a home too, unlike `os.homedir()`.
  return canonicalProjectRoot(dir) === canonicalProjectRoot(path.dirname(indexRecordsDir()));
}

/**
 * Remove the project's data folder: CodeGraph's own files, the record of an
 * external index while the project is still held, then the folder if that
 * emptied it. `location` is what {@link locateDataDir} said while the database
 * was still there. The caller has checked {@link assertRemovableIndex} and
 * holds the folder; `release` lets go, keeping its lock files until then, before
 * the folder is removed: what a new `init` puts there by then keeps the folder.
 */
export function removeDirectory(
  projectRoot: string,
  location: { dir: string; external: boolean },
  release: () => void
): RemovedIndex {
  const { dir, external } = location;
  const link = fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  const dropRecord = external ? () => removeIndexRecord(projectRoot, dir) : undefined;
  let kept: string[] = [];
  let warning: string | undefined;
  if (link) {
    dropRecord?.();
    // The target may be shared, and is the user's to remove.
    unlinkIfThere(dir);
    release();
  } else {
    kept = removeCodeGraphFiles(dir, external, dropRecord, false, true);
    release();
    // The index is gone by now, so a folder that stays is no failure of the removal.
    try {
      if (!removeFolderIfEmpty(dir) && kept.length === 0) warning = `Could not remove the folder ${dir}: it is not empty`;
    } catch (err) {
      warning = `Could not remove the folder ${dir}: ${(err as Error).message}`;
    }
  }
  const perUser = kept.length > 0 && isPerUserDir(dir);
  const userState = perUser ? kept.filter((name) => PER_USER_STATE.test(name)) : [];
  const remaining = kept.filter((name) => !userState.includes(name));
  return { dir, external, link, remaining, userState, ...(warning ? { warning } : {}) };
}

/**
 * Get all files in the .codegraph directory
 */
export function listDirectoryContents(projectRoot: string): string[] {
  const codegraphDir = getCodeGraphDir(projectRoot);

  if (!fs.existsSync(codegraphDir)) {
    return [];
  }

  const files: string[] = [];

  function walkDir(dir: string, prefix: string = ''): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

      // Skip symlinks to prevent following links outside .codegraph
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        walkDir(path.join(dir, entry.name), relativePath);
      } else {
        files.push(relativePath);
      }
    }
  }

  walkDir(codegraphDir);
  return files;
}

/** Total bytes of the files under `dir`, symlinks not followed. */
export function folderSize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += folderSize(full);
      else if (!entry.isSymbolicLink()) total += fs.statSync(full).size;
    } catch {
      // A lock or temp file that went since the listing, or a folder that
      // can't be read: not counted.
    }
  }
  return total;
}

/**
 * Get the total size of the .codegraph directory in bytes
 */
export function getDirectorySize(projectRoot: string): number {
  const codegraphDir = getCodeGraphDir(projectRoot);
  return fs.existsSync(codegraphDir) ? folderSize(codegraphDir) : 0;
}

/**
 * Ensure a subdirectory exists within .codegraph
 */
export function ensureSubdirectory(projectRoot: string, subdirName: string): string {
  if (subdirName.includes('..') || subdirName.includes(path.sep) || subdirName.includes('/')) {
    throw new Error(`Invalid subdirectory name: ${subdirName}`);
  }

  const subdirPath = path.join(getCodeGraphDir(projectRoot), subdirName);

  if (!fs.existsSync(subdirPath)) {
    fs.mkdirSync(subdirPath, { recursive: true });
  }

  return subdirPath;
}

/**
 * Check if the .codegraph directory has valid structure
 */
export function validateDirectory(projectRoot: string, options: { repairGitignore?: boolean } = {}): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const codegraphDir = getCodeGraphDir(projectRoot);

  if (!fs.existsSync(codegraphDir)) {
    errors.push('CodeGraph directory does not exist');
    return { valid: false, errors };
  }

  if (!fs.statSync(codegraphDir).isDirectory()) {
    errors.push('.codegraph exists but is not a directory');
    return { valid: false, errors };
  }

  // Auto-repair / upgrade .gitignore (non-critical file). A missing one is
  // recreated; a stale pre-wildcard default that never ignored daemon.pid is
  // regenerated in place (issue #788); a user-authored file is left alone.
  const gitignorePath = path.join(codegraphDir, '.gitignore');
  if (options.repairGitignore !== false && !ensureGitignore(gitignorePath)) {
    // Only a missing-and-uncreatable file is surfaced; a failed in-place
    // upgrade of an existing file is non-fatal — the index still works.
    errors.push('.gitignore missing in .codegraph directory and could not be created');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Claude Code injects `<task-notification>…</task-notification>` blocks as
 * `user` messages when a background agent finishes, and UserPromptSubmit
 * hooks receive them exactly like typed prompts (#1832). The whole prompt
 * must be that single envelope; a user question that merely mentions the
 * marker is still a prompt.
 */
export function isTaskNotification(prompt: string): boolean {
  return /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/.test(prompt);
}

/**
 * Claude Code hands a subagent's report back to the parent session as a
 * `<agent-message from="…">…</agent-message>` prompt, which UserPromptSubmit
 * hooks also receive (#2184). Same rule as {@link isTaskNotification}: only a
 * prompt that is entirely that envelope is skipped.
 */
export function isAgentMessage(prompt: string): boolean {
  return /^\s*<agent-message(?:\s[^>]*)?>[\s\S]*<\/agent-message>\s*$/.test(prompt);
}

/**
 * A message another local Claude Code session sends to this one arrives as a
 * `<cross-session-message from="…">…</cross-session-message>` prompt, which
 * UserPromptSubmit hooks also receive (#2635). Same rule as
 * {@link isTaskNotification}: only a prompt that is entirely that envelope is
 * skipped.
 */
export function isCrossSessionMessage(prompt: string): boolean {
  return /^\s*<cross-session-message(?:\s[^>]*)?>[\s\S]*<\/cross-session-message>\s*$/.test(prompt);
}

const SYSTEM_REMINDER_CLOSE = '</system-reminder>';
/** One complete reminder block. The attribute run stops at `<`, so a tag left
 *  open in pasted text can't make the scan quadratic. */
const SYSTEM_REMINDER_BLOCK = /<system-reminder(?:\s[^<>]*)?>[\s\S]*?<\/system-reminder>/g;

/**
 * The prompt the user typed, without the `<system-reminder>…</system-reminder>`
 * blocks Claude Code's desktop app puts in front of it, such as which other
 * local sessions are linked. UserPromptSubmit hooks receive them as
 * part of the prompt (#2635), but they are the host's status, not the user's
 * words: gated and explored on, they made every turn, a bare "yes" included,
 * inject context about the reminder, and they hid a task notification, a
 * subagent hand-back or a cross-session message behind them from
 * {@link isTaskNotification}, {@link isAgentMessage} and
 * {@link isCrossSessionMessage}. Every complete block is removed and the rest
 * trimmed; a `<system-reminder>` the user only mentions, with no closing tag,
 * stays.
 */
export function stripSystemReminders(prompt: string): string {
  // Only the text up to the last closing tag can hold a complete block, and
  // bounding the scan there keeps an unclosed tag from rescanning the tail.
  const end = prompt.lastIndexOf(SYSTEM_REMINDER_CLOSE);
  if (end < 0) return prompt.trim();
  const head = prompt.slice(0, end + SYSTEM_REMINDER_CLOSE.length);
  return (head.replace(SYSTEM_REMINDER_BLOCK, '\n') + prompt.slice(head.length)).trim();
}
