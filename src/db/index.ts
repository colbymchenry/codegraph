/**
 * Database Layer
 *
 * Handles SQLite database initialization and connection management.
 */

import { SqliteDatabase, SqliteBackend, createDatabase, WRITER_GUARD } from './sqlite-adapter';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { SchemaVersion } from '../types';
import { runMigrations, getCurrentVersion, CONVERSION_VERSION, CURRENT_SCHEMA_VERSION } from './migrations';
import { convertIndexSync, disk } from './conversion';
import { getCodeGraphDir, inspectCodeGraphRemovalSchema, statInode } from '../directory';
import { loadNodeSqlite } from './node-sqlite';
import { toDatabaseOpenError } from './open-error';
import { logWarn } from '../errors';
import type { Worker } from 'worker_threads';

export { SqliteDatabase, SqliteBackend } from './sqlite-adapter';
export { DatabaseOpenError } from './open-error';
export { NodeSqliteUnavailableError } from './node-sqlite';

/** SQLite's memory-mapped window on the database file: 256 MB. */
const MMAP_SIZE_BYTES = 268435456;

/**
 * Apply connection-level PRAGMAs. Shared by `initialize` and `open` so the two
 * paths can't drift.
 *
 * `busy_timeout` is set FIRST, before any pragma that might touch the database
 * file (notably `journal_mode`). If another process holds a write lock at open
 * time, the later pragmas — and the connection's first query — then wait out
 * the lock instead of throwing "database is locked" immediately. See issue #238.
 *
 * The 5s window (was 120s) rides out a normal incremental sync; the old
 * 2-minute wait presented as a frozen, hung agent. With WAL, reads never block
 * on a writer, so this timeout only governs cross-process write contention
 * (e.g. the git-hook `codegraph sync` running while the MCP server writes).
 */
function configureConnection(db: SqliteDatabase, readOnly = false): void {
  db.pragma('busy_timeout = 5000');      // MUST be first — see above
  db.pragma('foreign_keys = ON');
  if (!readOnly) db.pragma('journal_mode = WAL');       // node:sqlite supports WAL on every platform
  db.pragma('synchronous = NORMAL');     // safe with WAL mode
  db.pragma('cache_size = -64000');      // 64 MB page cache
  db.pragma('temp_store = MEMORY');      // temp tables in memory
  db.pragma(`mmap_size = ${MMAP_SIZE_BYTES}`); // memory-mapped I/O
  // Without a journal_size_limit the -wal file never shrinks below its
  // high-water mark while a connection lives: checkpoints fold frames back but
  // leave the file at full size, so one giant deferred-sync WAL stays giant
  // forever. With the limit set, any checkpoint that resets the WAL truncates
  // the file back down. Killed-process leftovers are handled separately by
  // healOversizedWal() at open. (#1431)
  db.pragma(`journal_size_limit = ${WAL_HEAL_THRESHOLD_BYTES}`);
}

/**
 * Run the rest of an open on the connection `db`. Its first statements read
 * the file, so a database SQLite cannot use (locked, damaged, not a database,
 * an I/O error) fails here as well as when the connection is made. Such a
 * failure names SQLite's code and the path ({@link DatabaseOpenError}), and
 * leaves no connection open.
 */
function withOpenFailures<T>(db: SqliteDatabase, dbPath: string, finish: () => T): T {
  try {
    return finish();
  } catch (err) {
    try { db.close(); } catch { /* the open's failure is the one to report */ }
    throw toDatabaseOpenError(err, dbPath);
  }
}

/**
 * Older builds could leave just the version table and its first row. Match
 * that prefix before retrying so an unrelated SQLite database stays untouched.
 */
function assertInitializableSchema(db: SqliteDatabase, dbPath: string, schema: string): void {
  const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all();
  const hasApplicationMetadata =
    db.pragma('application_id', { simple: true }) !== 0 || db.pragma('user_version', { simple: true }) !== 0;
  if (!hasApplicationMetadata) {
    if (objects.length === 0) return;
    const versionTable = schema.match(/CREATE TABLE IF NOT EXISTS schema_versions\s*\([^;]+\);/i)?.[0];
    // A space between words is significant: INTEGERNOTNULL is a type
    // name, not an INTEGER column with a NOT NULL constraint.
    const normalize = (sql: string) => sql.replace(/[ \t\r\n\f]+/g, ' ')
      .replace(/ IF NOT EXISTS /i, ' ').replace(/ ?([(),]) ?/g, '$1').replace(/;$/, '').toLowerCase();
    if (objects.length === 1 && versionTable && typeof objects[0].sql === 'string' &&
        normalize(objects[0].sql) === normalize(versionTable)) {
      // Return only a flag so node:sqlite never has to convert an
      // unrecognized 64-bit version or timestamp to a JavaScript number.
      const versions = db.prepare(`
        SELECT version IS 1 AND description IS 'Initial schema'
          AND typeof(applied_at) = 'integer' AND applied_at BETWEEN 0 AND ? AS initial_seed
        FROM schema_versions
        LIMIT 2
      `).all(8_640_000_000_000_000); // Largest timestamp JavaScript Date supports.
      if (versions.length === 0 || (versions.length === 1 && versions[0].initial_seed === 1)) return;
    }
  }
  throw new Error(`Could not verify "${dbPath}" as an empty or interrupted CodeGraph database. Move it aside and run "codegraph init" again.`);
}

/**
 * WAL size past which `healOversizedWal` (run at every `open`) checkpoints and
 * truncates the file, and to which `journal_size_limit` clips the WAL after any
 * resetting checkpoint. A SIGKILL'd process (the #850 liveness watchdog, OOM,
 * crash) can leave an arbitrarily large WAL behind — a whole deferred-sync
 * run's worth (#1248) — and before #1431 no later session ever shrank it: the
 * file just grew, killed session after killed session, until the disk filled
 * (25.6 GB observed). 64 MB is far above anything a healthy open ever sees
 * (a clean close deletes the WAL) yet small enough to cap the leak.
 * Override with `CODEGRAPH_WAL_HEAL_MB` (also feeds `journal_size_limit`).
 */
export const WAL_HEAL_THRESHOLD_BYTES = resolveWalHealBytes(process.env.CODEGRAPH_WAL_HEAL_MB);

/** Resolve the heal threshold from the env override (MB); invalid ⇒ 64 MB. */
export function resolveWalHealBytes(envVal: string | undefined): number {
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n > 0) return Math.floor(n * 1024 * 1024);
  }
  return 64 * 1024 * 1024;
}

/** Share of a database's pages that must be free before it is compacted. */
const COMPACT_FREE_SHARE = 0.25;

/** How long after a failed compaction the next one is tried. */
const COMPACT_RETRY_MS = 60 * 60 * 1000;

/** Set once this process has said a disk is too full to compact. */
let toldNoRoomToCompact = false;

/**
 * The folder SQLite writes temporary files to, or null when there is none to
 * use: the first that can be written of `SQLITE_TMPDIR`, `TMPDIR`, `/var/tmp`,
 * `/usr/tmp` and `/tmp`; on Windows the user's temporary folder. A build or
 * program that moves it elsewhere is not seen.
 */
function sqliteTempDir(): string | null {
  if (process.platform === 'win32') return os.tmpdir();
  for (const dir of [process.env.SQLITE_TMPDIR, process.env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp']) {
    if (!dir) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
      return dir;
    } catch { /* SQLite passes over it too */ }
  }
  return null;
}

/** What a worker's statements came to. */
interface WorkerResult {
  failed: { message: string; errcode: number } | null;
  row?: Record<string, number>;
}

/** How to bring back one index a bulk load dropped. */
interface IndexRestore {
  name: string;
  /** Returns a row once the index of schema.sql is there. */
  done: string;
  /** Replaces whatever is under its name with that index. */
  sql: string;
  /** An index of no rows that keeps the name on its table meanwhile. */
  placeholder: string;
}

function readSchema(): string {
  return fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
}

/**
 * {@link IndexRestore} for each of `names`, their definitions taken from
 * schema.sql so they cannot drift from it.
 */
function indexRestores(names: readonly string[]): IndexRestore[] {
  const schema = readSchema();
  return names.map((name) => {
    const ddl = schema.match(new RegExp(`CREATE (?:UNIQUE )?INDEX IF NOT EXISTS ${name}\\s+ON (\\w+)\\b[^;]*;`));
    if (!ddl) throw new Error(`schema.sql: index ${name} not found`);
    // An index of no rows is its own definition, and nothing stands for it.
    const empty = /WHERE 0;$/.test(ddl[0]);
    return {
      name,
      done: `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = '${name}'${empty ? '' : " AND sql NOT LIKE '%WHERE 0'"}`,
      sql: `DROP INDEX IF EXISTS ${name}; ${ddl[0]}`,
      placeholder: `CREATE INDEX ${name} ON ${ddl[1]}(${PLACEHOLDER_COLUMNS[ddl[1]!]}) WHERE 0;`,
    };
  });
}

/** A column of each table a bulk load drops indexes from. */
const PLACEHOLDER_COLUMNS: Record<string, string> = {
  nodes: 'kind',
  edge_rows: 'kind',
  unresolved_ref_rows: 'line',
  files: 'language',
};

/**
 * Database connection wrapper with lifecycle management
 */
export class DatabaseConnection {
  private db: SqliteDatabase;
  private dbPath: string;
  private backend: SqliteBackend;
  /**
   * `dev:ino` of the DB file at the moment we opened it (or null when the
   * platform/filesystem reports no usable inode). Lets us notice when the file
   * we hold open has been unlinked and REPLACED by a new file at the same path
   * — a git worktree removed and re-added, or `.codegraph/` deleted and
   * re-`init`ed under a long-lived server — at which point our fd reads a now
   * dead inode forever (#925). See `isReplacedOnDisk`.
   */
  private openedInode: string | null;

  /**
   * Whether FTS5 is available in this Node.js build. When false, search
   * falls back to LIKE + fuzzy matching (#1532).
   */
  readonly fts5Available: boolean;

  private constructor(db: SqliteDatabase, dbPath: string, backend: SqliteBackend, fts5Available: boolean, readonly readOnly = false) {
    this.db = db;
    this.dbPath = dbPath;
    this.backend = backend;
    this.fts5Available = fts5Available;
    this.openedInode = statInode(dbPath);
  }

  /**
   * Initialize a new database at the given path
   */
  static initialize(dbPath: string): DatabaseConnection {
    // Ensure parent directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const { db, backend } = createDatabase(dbPath);
    return withOpenFailures(db, dbPath, () => DatabaseConnection.initializeOn(db, backend, dbPath));
  }

  /** The rest of {@link initialize}: configure the connection and create the schema. */
  private static initializeOn(db: SqliteDatabase, backend: SqliteBackend, dbPath: string): DatabaseConnection {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');
    db.pragma('busy_timeout = 5000');
    // Check before configuring WAL so an unrelated database keeps its journal
    // mode, and a failed switch to WAL leaves no schema behind.
    assertInitializableSchema(db, dbPath, schema);
    configureConnection(db);
    // Recheck under the write lock in case another connection changed the
    // database while the connection was being configured.
    const fts5Available = db.transaction(() => {
      assertInitializableSchema(db, dbPath, schema);
      return DatabaseConnection.applyInitialSchema(db, schema);
    }, { immediate: true })();
    return new DatabaseConnection(db, dbPath, backend, fts5Available);
  }

  private static applyInitialSchema(db: SqliteDatabase, schema: string): boolean {
    // Split out FTS5 so CodeGraph still works on builds without it (#1532).
    const FTS5_MARKER = '-- Full-text search index on node names, docstrings, and signatures';
    const ftsIdx = schema.indexOf(FTS5_MARKER);
    let fts5Available = true;

    if (ftsIdx >= 0) {
      const preFts = schema.slice(0, ftsIdx);
      // FTS ends after the update trigger; required tables and indexes follow
      // it in schema.sql and must still be created when FTS5 is unavailable.
      const ftsSection = schema.slice(ftsIdx).match(
        /^[\s\S]*?CREATE TRIGGER IF NOT EXISTS nodes_au\b[\s\S]*?END;/
      )?.[0];
      if (!ftsSection) throw new Error('schema.sql: FTS5 update trigger not found');
      // Execute everything before FTS5 first
      db.exec(preFts);
      // Try FTS5; if it fails, skip it and continue with LIKE-only search
      try {
        db.exec(ftsSection);
      } catch (err: any) {
        fts5Available = false;
        const msg = err?.message ?? String(err);
        console.warn(
          `[codegraph] FTS5 not available in this Node.js build (${msg}). ` +
          `Search will fall back to LIKE + fuzzy matching. ` +
          `For full-text search, use a Node.js build with FTS5 enabled.`
        );
      }
      db.exec(schema.slice(ftsIdx + ftsSection.length));
    } else {
      db.exec(schema);
    }

    // Record current schema version so migrations aren't re-applied on open
    const currentVersion = getCurrentVersion(db);
    if (currentVersion < CURRENT_SCHEMA_VERSION) {
      db.prepare(
        'INSERT OR IGNORE INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)'
      ).run(CURRENT_SCHEMA_VERSION, Date.now(), 'Initial schema includes all migrations');
    }

    return fts5Available;
  }

  /**
   * Open an existing database.
   *
   * `deferIndexRecovery` leaves the secondary indexes an interrupted bulk load
   * dropped for {@link recoverIndexesOffThread} instead of rebuilding them
   * here. Rebuilding one scans and sorts its whole table: on a large index
   * that is minutes of synchronous work, and on a watched event loop the
   * liveness watchdog kills the process before the index commits, every time
   * it starts (#1887). Reads stay correct meanwhile, only slower.
   */
  static open(dbPath: string, options: { readOnly?: boolean; deferIndexRecovery?: boolean } = {}): DatabaseConnection {
    if (!fs.existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath}`);
    }

    const { db, backend } = createDatabase(dbPath, options);
    return withOpenFailures(db, dbPath, () => DatabaseConnection.openOn(db, backend, dbPath, options));
  }

  /** The rest of {@link open}: configure the connection, then migrate and repair a writable one. */
  private static openOn(
    db: SqliteDatabase,
    backend: SqliteBackend,
    dbPath: string,
    options: { readOnly?: boolean; deferIndexRecovery?: boolean },
  ): DatabaseConnection {
    configureConnection(db, options.readOnly);

    // Detect FTS5 availability for search fallback (#1532)
    let fts5Available = true;
    try {
      db.exec("SELECT * FROM nodes_fts LIMIT 0");
    } catch {
      fts5Available = false;
    }

    // Check and run migrations if needed
    const conn = new DatabaseConnection(db, dbPath, backend, fts5Available, options.readOnly);
    // A concurrent reader must leave migrations, bulk-load repair, and WAL
    // maintenance to the writer, including when versions differ (#1963).
    if (options.readOnly) return conn;
    const currentVersion = getCurrentVersion(db);

    if (currentVersion > 0 && currentVersion < CONVERSION_VERSION) {
      // CodeGraph.open and the servers have converted it off this thread
      // already; a synchronous open does it here, under the same rules.
      convertIndexSync(dbPath, db);
    } else if (currentVersion < CURRENT_SCHEMA_VERSION) {
      runMigrations(db, currentVersion);
    }

    // Self-heal a bulk-load window that never closed (crash between
    // beginBulkNodeLoad and endBulkNodeLoad): the FTS triggers are missing and
    // nodes_fts is stale. Rebuild + recreate so search stays in sync.
    conn.healBulkNodeLoad();
    conn.healMemberSearch();
    if (options.deferIndexRecovery) conn.deferredIndexes = conn.missingBulkSecondaryIndexes();
    else conn.healBulkSecondaryIndexes();

    // Self-heal a killed session's leftover oversized WAL (#1431) — one
    // statSync when healthy, off-thread checkpoint+truncate when not.
    void conn.healOversizedWal();

    return conn;
  }

  /**
   * FTS maintenance triggers dropped/recreated around a bulk load.
   * Names must match schema.sql.
   */
  private static readonly FTS_TRIGGER_NAMES = ['nodes_ai', 'nodes_ad', 'nodes_au'] as const;

  /**
   * Enter bulk-load mode: drop the per-row FTS sync triggers so mass node
   * inserts skip per-row tokenization. MUST be paired with endBulkNodeLoad()
   * (use try/finally); a crash inside the window is healed on the next open().
   * The window is DB-wide (triggers are schema objects), which is safe because
   * endBulkNodeLoad() rebuilds nodes_fts from the nodes table wholesale — any
   * row written by anyone during the window is captured by the rebuild.
   */
  beginBulkNodeLoad(): void {
    if (!this.fts5Available) return;
    for (const t of DatabaseConnection.FTS_TRIGGER_NAMES) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${t}`);
    }
  }

  /**
   * Leave bulk-load mode: rebuild the whole FTS index from the nodes table in
   * one pass (far cheaper than per-row trigger firings), then recreate the
   * triggers by re-running schema.sql (idempotent — everything in it is
   * IF NOT EXISTS).
   */
  endBulkNodeLoad(): void {
    if (!this.fts5Available) return;
    this.db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    this.recreateFtsTriggers();
  }

  /**
   * NON-UNIQUE secondary indexes maintained per-row during the parse phase's
   * bulk inserts — the store-architecture arc's first lever (plan §4d: dubbo's
   * parse-loop wall is 94% store-writer busy, and the #1320 post-mortem showed
   * statement batching and sorted inserts are ~zero on this path because
   * B-TREE MAINTENANCE is the floor). A fresh init writes every row of
   * nodes/unresolved_ref_rows/files exactly once and reads none of them until
   * resolution, so the parse window can drop all of these and rebuild each in
   * one table scan afterwards — the same measured trade as the resolution
   * phase's edge-index window (2.8s → 1.1s inserting, ~0.3s recreating).
   * Primary keys and UNIQUE constraints stay (upserts and OR-IGNORE dedup
   * conflict on them).
   */
  private static readonly BULK_PARSE_INDEX_NAMES = [
    'idx_nodes_kind',
    'idx_nodes_name',
    'idx_nodes_qualified_name',
    'idx_nodes_file_path',
    'idx_nodes_language',
    'idx_nodes_lower_name',
    'idx_unresolved_from_node',
    'idx_unresolved_name',
    'idx_unresolved_file_path',
    'idx_unresolved_status',
    'idx_unresolved_failed_tail',
    'idx_files_language',
    'idx_files_modified_at',
  ] as const;

  /**
   * Enter bulk-parse-load mode (FRESH-INIT ONLY — the caller gates on a fresh
   * DB, because an incremental index deletes per-file rows mid-phase and needs
   * the file_path indexes): drop every parse-lane secondary index, including
   * the four non-unique edge indexes (parse inserts contains-edges too; the
   * UNIQUE identity index stays for INSERT OR IGNORE dedup, and its `source`
   * prefix keeps source-keyed reads indexed, as in the edge window). MUST be
   * paired with endBulkParseLoad(); a crash inside the window is healed on the
   * next DatabaseConnection open (schema.sql re-applies CREATE INDEX IF NOT
   * EXISTS).
   */
  beginBulkParseLoad(): void {
    this.dropForBulkLoad(DatabaseConnection.BULK_PARSE_INDEX_NAMES);
    this.beginBulkEdgeLoad();
  }

  /**
   * Leave bulk-parse-load mode: recreate everything the window dropped, one
   * table scan per index, with a yield between statements (same
   * liveness-watchdog rationale as endBulkEdgeLoad — at kernel scale each
   * build is a long synchronous scan). The edge indexes are rebuilt here too,
   * so paths that never enter the resolution phase's own bulk-edge window
   * (small runs) are left with a complete schema; the batched resolver's
   * beginBulkEdgeLoad simply re-drops them (DROP IF EXISTS — idempotent).
   */
  async endBulkParseLoad(): Promise<void> {
    for (const restore of indexRestores(DatabaseConnection.BULK_PARSE_INDEX_NAMES)) {
      this.restoreIndex(restore);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await this.endBulkEdgeLoad();
  }

  /**
   * unresolved_ref_rows secondary indexes NOT read by the batched resolution
   * loop. The loop pages pending refs by keyset (`status='pending' AND id>?`
   * — the status index + PK), deletes resolved rows by id, and parks failures
   * with a status UPDATE; every other ref index serves SYNC-time paths
   * (per-file re-index deletes, name-keyed retry, failed-tail heal). Each
   * per-batch DELETE maintains all of them — the biggest single main-thread
   * stage on the dubbo profile (deletes 1.2s of a 5.4s resolution phase) —
   * so the batched loop drops them and rebuilds at the end, where the table
   * holds only the surviving FAILED refs (resolved rows are gone), making
   * the recreate near-free.
   */
  private static readonly BULK_REF_INDEX_NAMES = [
    'idx_unresolved_from_node',
    'idx_unresolved_name',
    'idx_unresolved_file_path',
    'idx_unresolved_failed_tail',
  ] as const;

  /**
   * Indexes of no rows, kept for their names (see schema.sql). No bulk window
   * drops one, but they are restored like the others: a version of the last
   * release drops them by name for a bulk load, cannot create them again here,
   * and fails to open an index without them.
   */
  private static readonly EMPTY_INDEX_NAMES = [
    'idx_nodes_file_line',
    'idx_unresolved_from_name',
  ] as const;

  /**
   * Enter bulk-ref mode for the batched resolution loop — see
   * BULK_REF_INDEX_NAMES. MUST be paired with endBulkRefLoad(); a crash
   * inside the window heals on the next open (schema.sql re-applies
   * CREATE INDEX IF NOT EXISTS).
   */
  beginBulkRefLoad(): void {
    this.dropForBulkLoad(DatabaseConnection.BULK_REF_INDEX_NAMES);
  }

  /** Leave bulk-ref mode: recreate each index in one scan (yield between). */
  async endBulkRefLoad(): Promise<void> {
    for (const restore of indexRestores(DatabaseConnection.BULK_REF_INDEX_NAMES)) {
      this.restoreIndex(restore);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Names of the NON-UNIQUE edge indexes dropped for a bulk edge load.
   * idx_edges_identity deliberately stays: INSERT OR IGNORE's dedup conflicts
   * on it (#1034), and its leftmost column is `source`, so the source-keyed
   * reads resolution makes mid-window (supertype walks over
   * `implements`/`extends`) keep an index via its prefix — verified with
   * EXPLAIN QUERY PLAN. Target-keyed and kind-keyed reads (traversal,
   * synthesis) happen only after endBulkEdgeLoad().
   */
  private static readonly BULK_EDGE_INDEX_NAMES = [
    'idx_edges_kind',
    'idx_edges_source_kind',
    'idx_edges_target_kind',
    'idx_edges_provenance',
    'idx_edges_synthesis_site',
  ] as const;

  /**
   * Enter bulk-edge-load mode: drop the non-unique edge indexes so the mass
   * INSERT OR IGNORE stream pays one B-tree (the identity index) instead of
   * five — measured 2.8s → 1.1s inserting a 224k-edge resolution set, with
   * recreation costing ~0.3s. MUST be paired with endBulkEdgeLoad(); a crash
   * inside the window is healed on the next DatabaseConnection open (schema.sql
   * re-applies CREATE INDEX IF NOT EXISTS).
   */
  beginBulkEdgeLoad(): void {
    this.dropForBulkLoad(DatabaseConnection.BULK_EDGE_INDEX_NAMES);
  }

  /**
   * Leave bulk-edge-load mode: recreate the dropped indexes in one pass each
   * over the (now fully loaded) edges table — far cheaper than maintaining
   * them per-insert. DDL is extracted from schema.sql so it cannot drift.
   *
   * Async with a yield BETWEEN the four CREATE INDEX statements: each build is
   * a synchronous scan of the whole edges table (~20s apiece at Linux-kernel
   * scale, 79s total measured), and running them back-to-back is a single
   * event-loop stall longer than the #850 liveness watchdog's 60s window — a
   * daemon-triggered re-index would be SIGKILLed right after doing the work.
   * One yield per statement keeps every stall to a single index build, which
   * stays inside the window.
   */
  async endBulkEdgeLoad(options: { deferSynthesisSite?: boolean } = {}): Promise<void> {
    const names = DatabaseConnection.BULK_EDGE_INDEX_NAMES.filter(
      (name) => !(options.deferSynthesisSite && name === DatabaseConnection.SYNTHESIS_SITE_INDEX));
    for (const restore of indexRestores(names)) {
      this.restoreIndex(restore);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /**
   * The sync-only synthesis-site index (#1988), which endBulkEdgeLoad can
   * leave for later. Its partial predicate runs json_valid over the metadata of
   * every edge — ~1.5M rows, several seconds on vscode — while nothing before
   * the end of an index reads it, so the resolver builds it while the pool is
   * busy with synthesis rather than on the critical path. Idempotent.
   */
  createSynthesisSiteIndex(): void {
    for (const restore of indexRestores([DatabaseConnection.SYNTHESIS_SITE_INDEX])) this.restoreIndex(restore);
  }

  private static readonly SYNTHESIS_SITE_INDEX = 'idx_edges_synthesis_site';

  /** Recreate the FTS triggers + rebuild if a bulk-load window never closed. */
  private healBulkNodeLoad(): void {
    if (!this.fts5Available) return;
    const row = this.db
      .prepare(
        `SELECT count(*) AS c FROM sqlite_master WHERE type = 'trigger' AND name IN ('nodes_ai','nodes_ad','nodes_au')`
      )
      .get() as { c: number } | undefined;
    if ((row?.c ?? 0) >= DatabaseConnection.FTS_TRIGGER_NAMES.length) return;
    this.endBulkNodeLoad();
  }

  /**
   * Drop the named indexes for a bulk load, leaving an index of no rows under
   * each name. A version of the last release that opens the index for writing
   * creates every index it misses, and fails on the names it knows on tables
   * that are views here.
   */
  private dropForBulkLoad(names: readonly string[]): void {
    this.db.transaction(() => {
      for (const { name, placeholder } of indexRestores(names)) {
        this.db.exec(`DROP INDEX IF EXISTS ${name}; ${placeholder}`);
      }
    }, { immediate: true })();
  }

  /** Put the index of `restore` in place of its placeholder, or create it if missing. */
  private restoreIndex(restore: IndexRestore): void {
    this.db.transaction(() => {
      if (!this.db.prepare(restore.done).get()) this.db.exec(restore.sql);
    }, { immediate: true })();
  }

  /**
   * Restore the member lists' triggers where they are missing though the text
   * index is there: a SQLite without FTS5 drops them to convert an index (see
   * migrations.ts), and writes no search words meanwhile.
   */
  private healMemberSearch(): void {
    if (!this.fts5Available) return;
    const found = this.db
      .prepare(
        `SELECT count(*) AS c FROM sqlite_master
          WHERE name IN ('object_members_fts', 'object_members_ai', 'object_members_ad')`
      )
      .get() as { c: number };
    // 0: an index built without FTS5 has no text index to keep.
    if (found.c === 0 || found.c === 3) return;
    const schema = readSchema();
    this.db.transaction(() => {
      this.db.exec(`INSERT INTO object_members_fts(object_members_fts) VALUES('rebuild')`);
      for (const ddl of schema.match(/CREATE TRIGGER IF NOT EXISTS object_members_a[id]\b[\s\S]*?END;/g) ?? []) {
        this.db.exec(ddl);
      }
    }, { immediate: true })();
  }

  /** Recreate every secondary index a killed bulk parse/ref/edge window may leave dropped. */
  private healBulkSecondaryIndexes(): void {
    for (const restore of this.missingBulkSecondaryIndexes()) this.restoreIndex(restore);
  }

  /**
   * How to recreate every secondary index a killed bulk parse/ref/edge window
   * may leave dropped; empty, after one count, when none is missing.
   */
  private missingBulkSecondaryIndexes(): IndexRestore[] {
    const names = [...new Set<string>([
      ...DatabaseConnection.BULK_PARSE_INDEX_NAMES,
      ...DatabaseConnection.BULK_REF_INDEX_NAMES,
      ...DatabaseConnection.BULK_EDGE_INDEX_NAMES,
      ...DatabaseConnection.EMPTY_INDEX_NAMES,
    ])];
    const placeholders = names.map(() => '?').join(',');
    // A name of no rows stands for a dropped index, but for those kept that way.
    const row = this.db
      .prepare(
        `SELECT count(*) AS c FROM sqlite_master WHERE type = 'index' AND name IN (${placeholders})
          AND (sql NOT LIKE '%WHERE 0' OR name IN (${DatabaseConnection.EMPTY_INDEX_NAMES.map(() => '?').join(',')}))`
      )
      .get(...names, ...DatabaseConnection.EMPTY_INDEX_NAMES) as { c: number } | undefined;
    if ((row?.c ?? 0) >= names.length) return [];
    return indexRestores(names);
  }

  /** Indexes {@link open} left for {@link recoverIndexesOffThread}. */
  private deferredIndexes: IndexRestore[] = [];
  private indexRecovery: Promise<void> | null = null;

  /** Whether {@link open} left dropped secondary indexes for {@link recoverIndexesOffThread}. */
  hasDeferredIndexRecovery(): boolean {
    return this.deferredIndexes.length > 0;
  }

  /**
   * Recreate the secondary indexes {@link open} deferred, on a worker thread
   * with its own connection, so this thread's event loop, and the #850
   * liveness watchdog's heartbeat, keep turning however long the rebuild takes
   * (#1887). Each index commits on its own, so an interrupted recovery keeps
   * what it finished. Not best-effort like {@link runMaintenance}: rejects when
   * a statement fails, and the next call tries again. Single-flight; resolves
   * at once when nothing was deferred.
   */
  recoverIndexesOffThread(): Promise<void> {
    if (this.deferredIndexes.length === 0) return Promise.resolve();
    this.indexRecovery ??= this.runRecoveryOffThread(this.deferredIndexes)
      .then(() => { this.deferredIndexes = []; })
      .finally(() => { this.indexRecovery = null; });
    return this.indexRecovery;
  }

  private async runRecoveryOffThread(restores: IndexRestore[]): Promise<void> {
    let WorkerCtor: typeof import('node:worker_threads').Worker;
    try {
      WorkerCtor = (await import('node:worker_threads')).Worker;
    } catch {
      // No worker threads in this runtime: recover here, as open() would have.
      for (const restore of restores) this.restoreIndex(restore);
      return;
    }
    const { failed } = await this.execOnWorker(WorkerCtor, ['PRAGMA busy_timeout = 30000', ...restores]);
    if (failed) throw new Error(`Could not restore the indexes of ${this.dbPath}: ${failed.message}`);
  }

  /**
   * Run `statements` in order on a worker thread with its own connection,
   * stopping at the first that fails. A restore runs in a transaction of its
   * own, and only while its index is still missing. `query` is read after
   * them, and its first row handed back. SQLite's default temp storage there,
   * not this connection's MEMORY: a big sort or copy spills to disk instead of
   * growing the heap. The worker collects its garbage before it ends, so it
   * exits with no marking in flight (worker-teardown.ts), and nothing
   * terminates it.
   */
  private execOnWorker(
    WorkerCtor: typeof Worker,
    statements: Array<string | IndexRestore>,
    query?: string,
  ): Promise<WorkerResult> {
    const workerSource = `
      const { workerData, parentPort } = require('node:worker_threads');
      let failed = null;
      let row;
      try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(workerData.dbPath);
        try {
          db.function(${JSON.stringify(WRITER_GUARD)}, () => null);
          for (const statement of workerData.statements) {
            if (typeof statement === 'string') {
              db.exec(statement);
              continue;
            }
            db.exec('BEGIN IMMEDIATE');
            if (!db.prepare(statement.done).get()) db.exec(statement.sql);
            db.exec('COMMIT');
          }
          if (workerData.query) row = db.prepare(workerData.query).get();
        } finally {
          db.close();
        }
      } catch (e) {
        failed = { message: String((e && e.message) || e), errcode: (e && e.errcode) || 0 };
      }
      try {
        const v8 = require('v8');
        v8.setFlagsFromString('--expose-gc');
        const gc = require('vm').runInNewContext('gc');
        v8.setFlagsFromString('--no-expose-gc');
        gc();
      } catch {}
      parentPort.postMessage({ failed, row });
    `;
    return new Promise((resolve, reject) => {
      let settled = false;
      const worker = new WorkerCtor(workerSource, { eval: true, workerData: { dbPath: this.dbPath, statements, query } });
      worker.once('message', (result: WorkerResult) => {
        settled = true;
        resolve(result);
      });
      worker.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      worker.once('exit', (code) => {
        if (settled) return;
        settled = true;
        reject(new Error(`The worker on ${this.dbPath} stopped early (worker exit ${code}).`));
      });
    });
  }

  /**
   * Recreate the FTS sync triggers from schema.sql — extracted from the file
   * rather than duplicated here so the DDL cannot drift from the schema.
   * (Re-execing the whole schema is not an option: it contains data INSERTs
   * that are not idempotent, e.g. schema_versions.)
   */
  private recreateFtsTriggers(): void {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');
    const triggerDdls = schema.match(
      /CREATE TRIGGER IF NOT EXISTS nodes_a[idu]\b[\s\S]*?END;/g
    );
    if (!triggerDdls || triggerDdls.length !== DatabaseConnection.FTS_TRIGGER_NAMES.length) {
      throw new Error(
        `schema.sql: expected ${DatabaseConnection.FTS_TRIGGER_NAMES.length} nodes FTS triggers, found ${triggerDdls?.length ?? 0}`
      );
    }
    for (const ddl of triggerDdls) {
      this.db.exec(ddl);
    }
  }

  /**
   * Get the underlying database instance
   */
  getDb(): SqliteDatabase {
    return this.db;
  }

  /**
   * Get the SQLite backend serving this connection. Per-instance so
   * MCP cross-project queries report the right backend even when
   * multiple project DBs are open in the same process.
   */
  getBackend(): SqliteBackend {
    return this.backend;
  }

  /**
   * Get database file path
   */
  getPath(): string {
    return this.dbPath;
  }

  /**
   * The journal mode actually in effect (e.g. 'wal', 'delete').
   *
   * SQLite silently keeps the prior mode if WAL can't be enabled — e.g. on
   * filesystems without shared-memory support (some network/virtualized mounts,
   * WSL2 /mnt). So the effective mode can differ
   * from what `configureConnection` requested. Surfaced in `codegraph status` so
   * a "database is locked" report is triageable: 'wal' ⇒ readers never block on a
   * writer; anything else ⇒ they can. See issue #238.
   */
  getJournalMode(): string {
    const raw = this.db.pragma('journal_mode');
    const row = Array.isArray(raw) ? raw[0] : raw;
    const mode = row && typeof row === 'object'
      ? (row as Record<string, unknown>).journal_mode
      : row;
    return String(mode ?? '').toLowerCase();
  }

  /**
   * Get current schema version
   */
  getSchemaVersion(): SchemaVersion | null {
    const row = this.db
      .prepare('SELECT version, applied_at, description FROM schema_versions ORDER BY version DESC LIMIT 1')
      .get() as { version: number; applied_at: number; description: string | null } | undefined;

    if (!row) return null;

    return {
      version: row.version,
      appliedAt: row.applied_at,
      description: row.description ?? undefined,
    };
  }

  /**
   * Execute a function within a transaction
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Get database file size in bytes
   */
  getSize(): number {
    const stats = fs.statSync(this.dbPath);
    return stats.size;
  }

  /**
   * Size of the `-wal` sidecar file in bytes. 0 when it doesn't exist (non-WAL
   * journal mode, in-memory DB, or no write since the last checkpoint+reset).
   */
  getWalSizeBytes(): number {
    if (!this.dbPath || this.dbPath === ':memory:') return 0;
    try {
      return fs.statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }

  /** Size of the main DB file in bytes (0 for in-memory/unknown) — the WAL
   * valve scales its fold caps with it (resolveWalValveMb). */
  getDbFileSizeBytes(): number {
    if (!this.dbPath || this.dbPath === ':memory:') return 0;
    try {
      return fs.statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }

  /** Current `wal_autocheckpoint` interval in pages (0 = disabled). */
  getWalAutocheckpoint(): number {
    const v = this.db.pragma('wal_autocheckpoint', { simple: true });
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * Set the connection's `wal_autocheckpoint` interval (pages; 0 disables).
   * Bulk indexing defers checkpoints entirely (#1231): the default 1000-page
   * auto-checkpoint re-writes hot B-tree/FTS pages into the main DB file over
   * and over — measured at ~95% of ALL disk I/O during a bulk index, and the
   * difference between 45s and 19+ minutes on HDD-class storage. During
   * deferral a {@link WalCheckpointValve} bounds WAL growth off-thread.
   */
  setWalAutocheckpoint(pages: number): void {
    this.db.pragma(`wal_autocheckpoint = ${Math.max(0, Math.floor(pages))}`);
  }

  /**
   * `PRAGMA wal_checkpoint(PASSIVE)` on a worker thread with its own
   * connection. PASSIVE never blocks the writer, and running it off-thread
   * means the main thread — and the #850 watchdog heartbeat — keep turning
   * even when the backfill is minutes of I/O on slow storage (a synchronous
   * checkpoint that exceeds the watchdog's 60s window gets a healthy index
   * SIGKILLed — observed in the #1231 repro).
   *
   * Returns SQLite's checkpoint result row — `log === checkpointed` with
   * `busy === 0` means the ENTIRE WAL was backfilled, so the writer's next
   * commit restarts the WAL from the top and the file stops growing. The
   * WAL valve needs that signal because a WAL file's SIZE never shrinks:
   * after the first wrap, raw file size says nothing about the un-backfilled
   * backlog. Best-effort: returns null on any failure (including worker
   * threads being unavailable — a potentially minutes-long checkpoint must
   * never run inline on the main thread).
   */
  async checkpointWalPassive(): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    return this.checkpointWal('PASSIVE');
  }

  /**
   * `PRAGMA wal_checkpoint(TRUNCATE)` — same off-thread pattern as PASSIVE,
   * but on success the WAL FILE is chopped to zero. A completed passive
   * backfill bounds the un-checkpointed backlog, yet the FILE only stops
   * growing when a commit finds ZERO readers holding WAL marks — rare while
   * pool workers cycle, so at kernel scale a fully-backfilled WAL still
   * accreted the phase's whole write volume on disk (§7a.1: 22GB). The valve
   * calls this exactly at a parked barrier (writer parked, pool drained,
   * backfill complete) where the no-reader condition is guaranteed rather
   * than lucky. The worker sets a short busy_timeout so a racing reader
   * degrades this to a no-op (busy=1) instead of a stall.
   */
  async checkpointWalTruncate(): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    return this.checkpointWal('TRUNCATE');
  }

  /**
   * Shrink a leftover oversized WAL (#1431). A SIGKILL'd session — the #850
   * liveness watchdog, OOM, a crash — leaves its WAL on disk, the next session
   * appends to the same file, and (pre-#1431) nothing ever truncated it:
   * PASSIVE checkpoints fold frames but keep the file at its high-water mark,
   * and the one shrinking path (a clean last-connection close) is exactly what
   * the killed world never takes. Unbounded growth until the disk fills.
   *
   * Called fire-and-forget from every `open()`: cost is one statSync when the
   * WAL is small (the overwhelmingly common case). Past the threshold it runs
   * the off-thread PASSIVE fold then TRUNCATE — both on worker connections
   * with a busy_timeout, so a racing writer degrades this to a no-op that the
   * next open retries rather than a stall.
   */
  async healOversizedWal(): Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> {
    const beforeBytes = this.getWalSizeBytes();
    if (beforeBytes <= WAL_HEAL_THRESHOLD_BYTES) {
      return { healed: false, beforeBytes, afterBytes: beforeBytes };
    }
    // Single-flight: open() fires this fire-and-forget and callers may also
    // invoke it explicitly. Two concurrent passes DEFEAT each other — each
    // checkpoint worker sees the other as a busy reader and no-ops — so share
    // one in-flight pass instead of racing.
    this.walHeal ??= this.runWalHeal(beforeBytes).finally(() => { this.walHeal = null; });
    return this.walHeal;
  }

  private walHeal: Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> | null = null;

  private async runWalHeal(beforeBytes: number): Promise<{ healed: boolean; beforeBytes: number; afterBytes: number }> {
    // A racing reader/writer (another session healing the same file, a query
    // pool warming up) degrades a checkpoint pass to a busy no-op — retry a
    // few times before leaving the rest to the next open.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
      await this.checkpointWalPassive();
      await this.checkpointWalTruncate();
      if (this.getWalSizeBytes() <= WAL_HEAL_THRESHOLD_BYTES) break;
    }
    const afterBytes = this.getWalSizeBytes();
    if (process.env.CODEGRAPH_WAL_VALVE_DEBUG) {
      console.error(`[wal-heal] oversized WAL at open: ${Math.round(beforeBytes / (1024 * 1024))}MB -> ${Math.round(afterBytes / (1024 * 1024))}MB`);
    }
    return { healed: afterBytes < beforeBytes, beforeBytes, afterBytes };
  }

  private async checkpointWal(mode: 'PASSIVE' | 'TRUNCATE'): Promise<{ busy: number; log: number; checkpointed: number } | null> {
    if (!this.dbPath || this.dbPath === ':memory:') {
      try {
        const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as Record<string, number> | undefined;
        return row ? { busy: Number(row.busy), log: Number(row.log), checkpointed: Number(row.checkpointed) } : null;
      } catch {
        return null;
      }
    }
    try {
      const { Worker } = await import('node:worker_threads');
      const workerSource = `
        const { workerData, parentPort } = require('node:worker_threads');
        let row = null;
        let err = null;
        try {
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(workerData.dbPath);
          const mode = workerData.mode === 'TRUNCATE' ? 'TRUNCATE' : 'PASSIVE';
          try {
            if (mode === 'TRUNCATE') db.exec('PRAGMA busy_timeout = 2000');
            row = db.prepare('PRAGMA wal_checkpoint(' + mode + ')').get();
          } catch (e) { err = String(e && e.message || e); }
          try { db.close(); } catch {}
        } catch (e) { err = err || String(e && e.message || e); }
        parentPort.postMessage({ row, err });
      `;
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (row?: Record<string, number> | null): void => {
          if (settled) return;
          settled = true;
          resolve(row ? { busy: Number(row.busy), log: Number(row.log), checkpointed: Number(row.checkpointed) } : null);
        };
        try {
          const worker = new Worker(workerSource, { eval: true, workerData: { dbPath: this.dbPath, mode } });
          worker.once('message', (m: { row?: Record<string, number> | null; err?: string | null }) => {
            if (m?.err && process.env.CODEGRAPH_WAL_VALVE_DEBUG) {
              console.error(`[wal-valve] checkpoint worker (${mode}): ${m.err}`);
            }
            void worker.terminate();
            finish(m?.row ?? null);
          });
          worker.once('error', () => { void worker.terminate(); finish(null); });
          worker.once('exit', () => finish(null));
        } catch {
          finish(null);
        }
      });
    } catch {
      return null;
    }
  }

  /**
   * Optimize database (vacuum and analyze)
   */
  optimize(): void {
    this.db.exec('VACUUM');
    this.db.exec('ANALYZE');
  }

  /** Bytes an unprivileged process can still write to the file system holding `dir`. Tests replace it. */
  diskFreeBytes = (dir: string): number => disk.freeBytes(dir);

  /** When a compaction that failed may be tried again (ms since the epoch). */
  private compactionRetryAt = 0;

  /**
   * Give free pages back to the file system once more than
   * {@link COMPACT_FREE_SHARE} of the file is free: `VACUUM`, then a truncating
   * checkpoint, since in WAL mode the new image goes through the WAL and the
   * file shrinks only when it is folded back. Call it where nothing else of
   * this process writes.
   *
   * Runs on a worker with its own connection, so this thread keeps answering
   * and the watchdog keeps hearing from it. Never waits for another writer and
   * never rejects: a later call does what this one could not, and after a
   * failure only once {@link COMPACT_RETRY_MS} has passed. Skipped outside WAL
   * mode, where a `VACUUM` would lock readers out while it commits, and when
   * the disk lacks the room ({@link lacksRoomToCompact}). Resolves to whether
   * the file was compacted: false too when a reader kept the checkpoint from
   * truncating it, which leaves that to a later checkpoint.
   *
   * On Windows a mapped file cannot be truncated. Only this connection's
   * mapping is dropped here, so while query workers or other processes map the
   * file it may keep its size. Not tried there.
   */
  async compactIfSparse(): Promise<boolean> {
    try {
      if (this.dbPath === ':memory:' || Date.now() < this.compactionRetryAt || this.getJournalMode() !== 'wal') return false;
      const free = Number(this.db.pragma('freelist_count', { simple: true }));
      const pages = Number(this.db.pragma('page_count', { simple: true }));
      if (free <= pages * COMPACT_FREE_SHARE) return false;
      if (this.lacksRoomToCompact((pages - free) * Number(this.db.pragma('page_size', { simple: true })))) return false;
      const threads = await import('node:worker_threads');
      this.db.pragma('mmap_size = 0');
      try {
        const { failed, row } = await this.execOnWorker(threads.Worker, [
          'PRAGMA busy_timeout = 0',
          'VACUUM',
          // A reader still on the old pages gets a moment to finish.
          'PRAGMA busy_timeout = 2000',
        ], 'PRAGMA wal_checkpoint(TRUNCATE)');
        if (!failed) return row?.busy === 0;
        // SQLITE_BUSY: someone else is writing. That is a skip, not a failure.
        if ((failed.errcode & 0xff) !== 5) this.compactionFailed(failed.message);
        return false;
      } finally {
        if (this.db.open) this.db.pragma(`mmap_size = ${MMAP_SIZE_BYTES}`);
      }
    } catch (err) {
      this.compactionFailed(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private compactionFailed(message: string): void {
    this.compactionRetryAt = Date.now() + COMPACT_RETRY_MS;
    logWarn(`Could not compact ${this.dbPath}: ${message}`);
  }

  /**
   * Whether the disk lacks room to `VACUUM` `live` bytes of pages, saying so
   * the first time in this process. In WAL mode the new image is written twice,
   * to a temporary database and then to the WAL: the database's file system
   * needs twice the live pages, or once when the temporary folder is on
   * another, which then needs them once too.
   */
  private lacksRoomToCompact(live: number): boolean {
    const home = path.dirname(this.dbPath);
    const temp = sqliteTempDir();
    const needs: Array<[string, number]> = temp !== null && fs.statSync(temp).dev !== fs.statSync(home).dev
      ? [[home, live], [temp, live]]
      : [[home, 2 * live]];
    for (const [dir, needed] of needs) {
      const free = this.diskFreeBytes(dir);
      if (free >= needed) continue;
      if (!toldNoRoomToCompact) {
        toldNoRoomToCompact = true;
        logWarn(`Not compacting ${this.dbPath}: ${dir} needs ${needed} bytes free and has ${free}.`);
      }
      return true;
    }
    return false;
  }

  /**
   * Lightweight maintenance to run after bulk writes (indexAll, sync).
   * Two operations:
   *
   *   - `PRAGMA optimize` — incremental ANALYZE; SQLite only re-analyzes
   *     tables whose row counts changed materially since the last
   *     ANALYZE. Without it, the query planner has no statistics on the
   *     freshly-bulk-loaded tables and can pick suboptimal indexes.
   *
   *   - `PRAGMA wal_checkpoint(PASSIVE)` — fold pending WAL pages back
   *     into the main database file so the WAL file doesn't grow
   *     unboundedly between automatic checkpoints (auto-fires at 1000
   *     pages by default; large indexAll runs blow past that).
   *
   * Runs on a WORKER THREAD with its own connection: on a multi-GB index
   * these pragmas are minutes of synchronous IO (a 95k-file kernel index
   * left a 593MB WAL whose checkpoint alone blew the #850 watchdog's 60s
   * window and got a COMPLETED index SIGKILLed at the finish line). WAL
   * checkpointing from a second connection is standard SQLite; `PRAGMA
   * optimize` persists its statistics in sqlite_stat tables, so the main
   * connection benefits the same. The main thread just awaits a message,
   * so the event loop — and the watchdog heartbeat — keep turning.
   *
   * Everything is silently swallowed on failure — best-effort
   * optimization, never load-bearing for correctness. If worker threads
   * are unavailable, falls back to a bounded in-line `PRAGMA optimize`
   * and SKIPS the checkpoint (the final close() checkpoints after the
   * CLI has already disarmed its watchdog).
   */
  async runMaintenance(): Promise<void> {
    // In-memory / test databases: nothing worth a worker round-trip.
    if (!this.dbPath || this.dbPath === ':memory:') {
      try { this.db.exec('PRAGMA optimize'); } catch { /* ignore */ }
      try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
      return;
    }
    await this.runPragmasOffThread(
      ['PRAGMA analysis_limit=1000', 'PRAGMA optimize', 'PRAGMA wal_checkpoint(PASSIVE)'],
      // Worker threads unavailable — bounded in-line fallback, no checkpoint.
      ['PRAGMA analysis_limit=1000', 'PRAGMA optimize']
    );
  }

  /**
   * Run pragmas on a worker thread against its own connection to this DB
   * (shared machinery for {@link runMaintenance} and
   * {@link checkpointWalPassive}). Each pragma is individually best-effort;
   * the whole call is best-effort. `inlineFallback` (if any) runs on THIS
   * connection only when worker threads are unavailable — keep it to pragmas
   * that are safe to run synchronously on the main thread.
   */
  private async runPragmasOffThread(pragmas: string[], inlineFallback: string[] = []): Promise<void> {
    try {
      const { Worker } = await import('node:worker_threads');
      const workerSource = `
        const { workerData, parentPort } = require('node:worker_threads');
        try {
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(workerData.dbPath);
          for (const p of workerData.pragmas) { try { db.exec(p); } catch {} }
          try { db.close(); } catch {}
        } catch {}
        parentPort.postMessage('done');
      `;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (!settled) { settled = true; resolve(); }
        };
        try {
          const worker = new Worker(workerSource, { eval: true, workerData: { dbPath: this.dbPath, pragmas } });
          worker.once('message', () => { void worker.terminate(); finish(); });
          worker.once('error', () => { void worker.terminate(); finish(); });
          worker.once('exit', finish);
        } catch {
          finish();
        }
      });
    } catch {
      for (const p of inlineFallback) {
        try { this.db.exec(p); } catch { /* ignore */ }
      }
    }
  }

  /**
   * Give back what this connection holds only to read faster: its page cache,
   * and the file mapping, whose touched pages count toward the process until
   * they are unmapped. The next reads fill both again. It stays the same
   * connection, so its prepared statements stay, and so do the answers
   * remembered against its change stamp.
   */
  releaseMemory(): void {
    this.db.exec('PRAGMA shrink_memory');
    this.db.pragma('mmap_size = 0');
    this.db.pragma(`mmap_size = ${MMAP_SIZE_BYTES}`);
  }

  /**
   * Close the database connection
   */
  close(): void {
    this.db.close();
  }

  /**
   * Check if the database connection is open
   */
  isOpen(): boolean {
    return this.db.open;
  }

  /**
   * True when the DB file at our path has been REPLACED on disk since we opened
   * it — a different inode now lives at the same path, so the fd we still hold
   * points at a now-unlinked inode that can never receive new writes (#925).
   * The trigger is removing and recreating `.codegraph/` at the same path under
   * a long-lived process (`git worktree remove` + re-add, or `rm -rf
   * .codegraph` + `codegraph init`). Returns false when the inode is unchanged,
   * when the file is momentarily absent (mid-recreate — nothing to reopen onto
   * yet), or when the platform doesn't report a usable inode (Windows can't
   * unlink an open file and its st_ino is unreliable, so this never fires there).
   */
  isReplacedOnDisk(): boolean {
    if (this.openedInode === null) return false;
    const current = statInode(this.dbPath);
    return current !== null && current !== this.openedInode;
  }
}

/**
 * Default database filename
 */
export const DATABASE_FILENAME = 'codegraph.db';

/**
 * SQLite's sidecar files in WAL mode — the write-ahead log and its shared-memory
 * index. They sit beside the main DB file and are removed alongside it when the
 * database is discarded (see `removeDatabaseFiles`).
 */
const WAL_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

/**
 * Get the default database path for a project
 */
export function getDatabasePath(projectRoot: string): string {
  return path.join(getCodeGraphDir(projectRoot), DATABASE_FILENAME);
}

function assertSameDatabase(dbPath: string, expected: fs.BigIntStats): void {
  const current = fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false });
  if (!current?.isFile() || current.dev !== expected.dev || current.ino !== expected.ino ||
      current.birthtimeNs !== expected.birthtimeNs) {
    throw new Error(`The database at ${dbPath} changed during rebuild verification.`);
  }
}

function assertDatabaseCanBeReplaced(dbPath: string, expected: fs.BigIntStats): void {
  assertSameDatabase(dbPath, expected);
  fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
  if (inspectCodeGraphRemovalSchema(dbPath, expected) !== 'schema') {
    throw new Error(`Could not verify ${dbPath} as a CodeGraph database.`);
  }
  assertSameDatabase(dbPath, expected);

  // Use SQLite's own locking on the existing file. A read-only connection
  // can see a WAL database's schema even while another connection is writing.
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set('mode', 'rw');
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(uri.href);
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    db.close();
  }
  // Close the SQLite handle before unlinking so it cannot block Windows.
  assertSameDatabase(dbPath, expected);
  fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
}

/**
 * Delete a database file and its WAL sidecars (`-wal`/`-shm`).
 *
 * This is how a FULL re-index discards an existing database — rather than
 * opening the old graph and DELETE-ing every row. On a large or pre-fix
 * poisoned index (e.g. an old graph that scanned an ignored gitlink corpus into
 * ~1.6M nodes with a multi-GB WAL, #1065) the per-row `nodes_fts` delete-trigger
 * churn blocks the main thread long enough to trip the #850 liveness watchdog
 * before indexing even starts, so the rebuild could never recover the bad state
 * (#1067). Unlinking is O(1) regardless of DB size and also reclaims the disk
 * the bloated WAL would otherwise keep.
 *
 * POSIX removes the directory entry even while another process (a daemon/MCP
 * server) still holds the file open; that holder heals via `reopenIfReplaced`
 * (#925). On Windows a live holder can make the unlink fail with EBUSY/EPERM —
 * that is thrown for the caller to surface ("stop the other process and retry").
 * The `-wal`/`-shm` sidecars are best-effort: SQLite recreates them on the next
 * open, so a leftover sidecar is harmless.
 *
 * `heldRetryMs`, on Windows only, keeps trying the main file for that long
 * while a holder still has it open (EBUSY/EPERM/EACCES). `codegraph index`
 * passes it: a server that holds the project only to read it (another
 * session's in-process fallback) has no writer lock for the rebuild to wait
 * on, and closes the database within about a second of seeing the rebuild.
 *
 * With `verifyReplacement`, require the original CodeGraph database and a
 * successful SQLite write-lock probe before each unlink attempt.
 */
export function removeDatabaseFiles(
  dbPath: string,
  opts: { heldRetryMs?: number; verifyReplacement?: boolean } = {},
): void {
  // Remove the WAL sidecars only after the main DB's removal succeeds.
  const expected = opts.verifyReplacement ? fs.statSync(dbPath, { bigint: true }) : undefined;
  const deadline = Date.now() + (process.platform === 'win32' ? opts.heldRetryMs ?? 0 : 0);
  for (;;) {
    if (expected) assertDatabaseCanBeReplaced(dbPath, expected);
    try {
      fs.rmSync(dbPath, { force: !expected });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(code) || Date.now() >= deadline) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  for (const suffix of WAL_SIDECAR_SUFFIXES) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      // A sidecar still held/locked is harmless — SQLite rebuilds it on open.
    }
  }
}
