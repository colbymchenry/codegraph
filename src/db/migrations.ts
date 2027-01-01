/**
 * Database Migrations
 *
 * Schema versioning and migration support.
 */

import { SqliteDatabase } from './sqlite-adapter';
import { referenceNameTail, MEMBER_TAIL_SQL, MODULE_PARKED_SQL } from './reference-tail';

/**
 * Current schema version
 */
export const CURRENT_SCHEMA_VERSION = 18;

/**
 * Migration definition
 */
interface Migration {
  version: number;
  description: string;
  up: (db: SqliteDatabase) => void;
}

/**
 * All migrations in order
 *
 * Note: Version 1 is the initial schema, handled by schema.sql
 * Future migrations go here.
 */
const migrations: Migration[] = [
  {
    version: 2,
    description: 'Add project metadata, provenance tracking, and unresolved ref context',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        ALTER TABLE unresolved_refs ADD COLUMN file_path TEXT NOT NULL DEFAULT '';
        ALTER TABLE unresolved_refs ADD COLUMN language TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE edges ADD COLUMN provenance TEXT DEFAULT NULL;
        CREATE INDEX IF NOT EXISTS idx_unresolved_file_path ON unresolved_refs(file_path);
        CREATE INDEX IF NOT EXISTS idx_edges_provenance ON edges(provenance);
      `);
    },
  },
  {
    version: 3,
    description: 'Add lower(name) expression index for memory-efficient case-insensitive lookups',
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_nodes_lower_name ON nodes(lower(name));
      `);
    },
  },
  {
    version: 4,
    description:
      'Drop redundant idx_edges_source / idx_edges_target (covered by source_kind / target_kind composites)',
    up: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_edges_source;
        DROP INDEX IF EXISTS idx_edges_target;
      `);
    },
  },
  {
    version: 5,
    description:
      'Add nodes.return_type — normalized return/result type for receiver-type inference (C++ singletons/factories, #645)',
    up: (db) => {
      db.exec(`
        ALTER TABLE nodes ADD COLUMN return_type TEXT;
      `);
    },
  },
  {
    version: 6,
    description:
      'Dedup duplicate edge rows and add a UNIQUE identity index so INSERT OR IGNORE actually dedups (#1034)',
    up: (db) => {
      // `insertEdge` has always used `INSERT OR IGNORE`, but the edges table had
      // no UNIQUE constraint, so nothing conflicted and byte-identical rows
      // accumulated whenever two passes emitted the same edge. Collapse each
      // identity group to its lowest id, then add the constraint that makes
      // `OR IGNORE` keep its promise. IFNULL folds nullable line/col so
      // coordinate-less edges dedup too (SQLite treats each NULL as distinct) —
      // and it MUST match the GROUP BY exactly, or the index creation would
      // fail on a pair the DELETE left behind. Idempotent: the index is
      // `IF NOT EXISTS` and the DELETE is a no-op once the table is unique.
      db.exec(`
        DELETE FROM edges
        WHERE id NOT IN (
          SELECT MIN(id) FROM edges
          GROUP BY source, target, kind, IFNULL(line, -1), IFNULL(col, -1)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
          ON edges(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
      `);
    },
  },
  {
    version: 7,
    description:
      'Add name_segment_vocab — prose-word → symbol-name lookup for the prompt hook’s graph-derived gate',
    up: (db) => {
      // DDL only — instant on any size database (the row-churn hazards of #1067
      // don't apply). The table starts EMPTY on migrated databases; `sync`
      // detects that over a populated graph and backfills batched+yielding
      // (CodeGraph.rebuildNameSegmentVocab), and a full index into a fresh
      // database fills it from scratch. Keep the definition in lockstep with
      // schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS name_segment_vocab (
          segment TEXT NOT NULL,
          name TEXT NOT NULL,
          PRIMARY KEY (segment, name)
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 8,
    description:
      'Track attempted-but-unresolvable refs as status=failed so sync can retry them when a changed file adds a matching symbol (#1240)',
    up: (db) => {
      // DDL only — instant on any size database. No backfill needed: rows are
      // only ever queried by name_tail once they carry status='failed', and
      // both fields are written together by markReferencesFailed. Legacy rows
      // (all 'pending' after this migration) are orphans from interrupted runs
      // that the #1187 sweep grinds down on the next sync, marking survivors
      // failed with their tails as it goes. The tail index is partial: on a
      // healthy index the pending set is empty and the failed set is the only
      // population worth indexing. Keep the definitions in lockstep with
      // schema.sql. ALTER TABLE has no IF NOT EXISTS, so guard each column for
      // idempotency — a database created from current schema.sql already has
      // both (matters when migrations are re-run from an older recorded
      // version, as the v6 regression test does).
      const cols = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<{ name: string }>;
      const hasColumn = (name: string) => cols.some((c) => c.name === name);
      if (!hasColumn('status')) {
        db.exec("ALTER TABLE unresolved_refs ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
      }
      if (!hasColumn('name_tail')) {
        db.exec("ALTER TABLE unresolved_refs ADD COLUMN name_tail TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_status ON unresolved_refs(status);
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON unresolved_refs(name_tail) WHERE status = 'failed';
      `);
    },
  },
  {
    version: 9,
    description:
      'Add files.generated — index-time content-header generated-file detection for ranking (#1500)',
    up: (db) => {
      // DDL only — instant on any size database, and NO backfill: the flag is
      // derived from file CONTENT, which this migration has no access to (the
      // files table stores a hash, not the bytes). Migrated rows therefore stay
      // 0 until the next full index re-extracts them, and every reader unions
      // the flag with the path-only check, so an un-backfilled database keeps
      // exactly the pre-#1500 behavior instead of regressing. `sync` heals it
      // file-by-file as files change. This is why the CHANGELOG entry says a
      // re-index is required to pick up the new detection.
      //
      // ALTER TABLE has no IF NOT EXISTS, so guard for idempotency — a database
      // created from current schema.sql already has the column (matters when
      // migrations are re-run from an older recorded version, as the v6
      // regression test does). Keep in lockstep with schema.sql.
      const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'generated')) {
        db.exec('ALTER TABLE files ADD COLUMN generated INTEGER NOT NULL DEFAULT 0');
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_files_generated ON files(path) WHERE generated = 1'
      );
    },
  },
  {
    version: 10,
    description: 'Track synthesis inputs and stabilize synthesis traversal for incremental refresh (#1988)',
    up: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_nodes_kind;
        CREATE INDEX idx_nodes_kind ON nodes(kind, file_path, start_line, id);
        CREATE TABLE IF NOT EXISTS synthesis_inputs (
          file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_edges_synthesis_site ON edges(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
          WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL;
        UPDATE edges SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.synthesizedBy', 'go-method-contains')
          WHERE kind = 'contains' AND provenance IS NULL AND EXISTS (
            SELECT 1 FROM nodes s JOIN nodes t ON t.id = edges.target
            WHERE s.id = edges.source AND s.language = 'go' AND t.language = 'go'
              AND s.kind IN ('struct', 'class', 'interface', 'enum', 'type_alias') AND t.kind = 'method'
              AND s.file_path != t.file_path
          );
        INSERT OR REPLACE INTO project_metadata(key, value, updated_at)
          VALUES ('synthesis_pending', '1', 0);
      `);
    },
  },
  {
    version: 11,
    description: 'Guard synthesis metadata lookups against malformed JSON',
    up: (db) => {
      // Existing v10 indexes keep their old expression under IF NOT EXISTS.
      // Rebuild transactionally; the guarded v10 definition also lets older
      // databases containing malformed metadata reach this migration safely.
      db.exec(`
        DROP INDEX IF EXISTS idx_edges_synthesis_site;
        CREATE INDEX idx_edges_synthesis_site
          ON edges(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
          WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL;
      `);
    },
  },
  {
    version: 12,
    description: 'Retry a failed import when sync adds the file it names: path tails and failed-import indexes',
    up: (db) => {
      // Partial over failed imports, so both stay small. Keep the definitions
      // in lockstep with schema.sql.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON unresolved_refs(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON unresolved_refs(reference_kind, reference_name) WHERE status = 'failed' AND reference_kind = 'imports';
      `);
      // A path import parked before this version carries its dotted tail —
      // the extension or a path fragment — which no file's keys match.
      // Rewrite it to the path tail a failed import is parked under now.
      // Idempotent: a rewritten tail rewrites to itself.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare("SELECT id, reference_name FROM unresolved_refs WHERE status = 'failed' AND reference_kind = 'imports' AND reference_name LIKE '%/%'")
        .all() as Array<{ id: number; reference_name: string }>;
      for (const row of rows) update.run(referenceNameTail(row.reference_name, 'imports'), row.id);
    },
  },
  {
    version: 13,
    description: 'Retry a failed path reference when sync adds the file it names: file-name tails',
    up: (db) => {
      // A path reference parked before this version — a Liquid
      // `snippets/price.liquid` — carries its extension as its tail, which no
      // node is named. Rewrite it to the file name a failed path reference is
      // parked under now. Idempotent: a rewritten tail rewrites to itself.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare("SELECT id, reference_name, name_tail FROM unresolved_refs WHERE status = 'failed' AND reference_kind = 'references' AND reference_name LIKE '%/%.%'")
        .all() as Array<{ id: number; reference_name: string; name_tail: string }>;
      for (const row of rows) {
        const tail = referenceNameTail(row.reference_name, 'references');
        if (tail !== row.name_tail) update.run(tail, row.id);
      }
    },
  },
  {
    version: 14,
    description: 'Retry a failed route module reference when sync adds or changes its file: module tails',
    up: (db) => {
      // A route's reference to the module it lazily loads, parked before this
      // version — React Router's `lazy-import:./pages/Team`, Vue Router's and
      // Angular's `import:./home/home.component#HomeComponent`, each also
      // behind `layout:` — carries a fragment of its path as its tail
      // ('/pages/Team', 'component#HomeComponent'), which no file's keys
      // match. Rewrite it to the module tail it is parked under now.
      // Idempotent: a rewritten tail rewrites to itself.
      //
      // Each prefix is a range of idx_unresolved_name. The `+` keeps the
      // planner off idx_unresolved_status, which it otherwise picks although
      // 'failed' is nearly every row: on vscode's index that read 830K rows,
      // about a second, to select none.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare(`SELECT id, reference_name, reference_kind, name_tail FROM unresolved_refs
          WHERE (reference_name GLOB 'lazy-import:*' OR reference_name GLOB 'import:*' OR reference_name GLOB 'layout:*')
            AND +status = 'failed' AND +reference_kind IN ('references', 'calls')`)
        .all() as Array<{ id: number; reference_name: string; reference_kind: string; name_tail: string }>;
      for (const row of rows) {
        const tail = referenceNameTail(row.reference_name, row.reference_kind);
        if (tail !== row.name_tail) update.run(tail, row.id);
      }
    },
  },
  {
    version: 15,
    description: 'Retry a failed reference through an import binding by its whole name: module-tail name index',
    up: (db) => {
      // A failed reference through an import binding the module declares
      // under another name is parked under the module's key from this
      // version on, and still looked up by its whole name. Rows parked before
      // keep the tail their name gives, which the name lookup already finds;
      // a re-index parks them under their modules. Keep the definition in
      // lockstep with schema.sql.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON unresolved_refs(status, reference_name) WHERE status = 'failed' AND name_tail GLOB 'module:*';
      `);
    },
  },
  {
    version: 16,
    description: 'Retry a failed member reference through an import binding by its member: module-tail member index',
    up: (db) => {
      // A failed member reference through an import binding (`store.get`) is
      // parked under the module's key from this version on, and still looked
      // up by its member, the tail its name gives. Rows parked before keep
      // that tail, which the tail lookup already finds; a re-index parks
      // them under their modules. Keep the definition in lockstep with
      // schema.sql: the expression is MEMBER_TAIL_SQL.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON unresolved_refs(status, ${MEMBER_TAIL_SQL}) WHERE ${MODULE_PARKED_SQL};
      `);
    },
  },
  {
    version: 17,
    description: 'Add object_members: the names of object-literal members that have no node, for search by name (#3408)',
    up: (db) => {
      // DDL only, instant on a database of any size. The table starts EMPTY on
      // a migrated database: its rows are written with the nodes they belong
      // to, so a full index fills it and a sync fills it for the files it
      // re-reads. Until then a search finds what it found before. Keep the
      // definitions in lockstep with schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS object_members (
          id INTEGER PRIMARY KEY,
          owner TEXT NOT NULL UNIQUE,
          lines TEXT NOT NULL,
          names TEXT NOT NULL,
          FOREIGN KEY (owner) REFERENCES nodes(id) ON DELETE CASCADE
        );
      `);
      // The text index over it, where this build of SQLite has FTS5 (#1532).
      // Without it the names are stored and no search reads them.
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS object_members_fts USING fts5(
            names,
            content='object_members',
            content_rowid='id',
            detail=none,
            columnsize=0
          );
          CREATE TRIGGER IF NOT EXISTS object_members_ai AFTER INSERT ON object_members BEGIN
            INSERT INTO object_members_fts(rowid, names) VALUES (NEW.id, NEW.names);
          END;
          CREATE TRIGGER IF NOT EXISTS object_members_ad AFTER DELETE ON object_members BEGIN
            INSERT INTO object_members_fts(object_members_fts, rowid, names) VALUES ('delete', OLD.id, OLD.names);
          END;
        `);
      } catch {
        // No FTS5 in this build.
      }
    },
  },
  {
    version: 18,
    description: 'Add symbol_keys: a stable key and a text hash for every symbol',
    up: (db) => {
      // DDL only, instant on a database of any size. A key is worked out of the
      // file's text, which a migration doesn't have: the columns stay NULL, and
      // the view leaves those symbols out, until the next sync or index fills
      // them in (ExtractionOrchestrator.backfillSymbolKeys, which the metadata row asks for).
      // Keep the definitions in lockstep with schema.sql.
      const cols = db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>;
      for (const [name, type] of [['key_name', 'TEXT'], ['key_ordinal', 'INTEGER'], ['source_hash', 'TEXT']] as const) {
        if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${type}`);
      }
      db.exec(`
        CREATE VIEW IF NOT EXISTS symbol_keys AS
        SELECT
            id AS node_id,
            file_path,
            file_path || '#' || kind || ':' || COALESCE(key_name, qualified_name)
                || CASE WHEN key_ordinal > 1 THEN '~' || key_ordinal ELSE '' END AS stable_key,
            key_ordinal,
            NULLIF(source_hash, '') AS source_hash
        FROM nodes
        WHERE source_hash IS NOT NULL;
        INSERT OR REPLACE INTO project_metadata(key, value, updated_at) VALUES ('symbol_keys_pending', '1', 0);
      `);
      // The text index takes no part in filling them in: its trigger fires only
      // for the columns it indexes. Absent during a bulk load, whose end creates
      // it from schema.sql, and in a build without FTS5 (#1532).
      const trigger = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'nodes_au'").get();
      if (trigger) {
        db.exec(`
          DROP TRIGGER nodes_au;
          CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE OF id, name, qualified_name, docstring, signature ON nodes BEGIN
            INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
            VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
            INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
            VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
          END;
        `);
      }
    },
  },
];

/**
 * Get the current schema version from the database
 */
export function getCurrentVersion(db: SqliteDatabase): number {
  try {
    const row = db
      .prepare('SELECT MAX(version) as version FROM schema_versions')
      .get() as { version: number | null } | undefined;
    return row?.version ?? 0;
  } catch {
    // Table doesn't exist yet
    return 0;
  }
}

/**
 * Record a migration as applied
 */
function recordMigration(db: SqliteDatabase, version: number, description: string): void {
  db.prepare(
    'INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)'
  ).run(version, Date.now(), description);
}

/**
 * Run all pending migrations
 *
 * Another process may be opening the same index right now and running them
 * too (#2980), so `fromVersion`, read before, can be out of date by the time a
 * migration runs. Each one runs in a transaction that takes the write lock up
 * front, waiting out a process already migrating, and reads the version again
 * there, skipping a migration that process has applied. Before, the second
 * process applied it again and its open failed: recording the version broke
 * the version's uniqueness, or a migration that reads first got SQLITE_BUSY.
 * `fromVersion` stays a floor: a database built from schema.sql records only
 * v1 and the current version, and a rewound one replays what is above it.
 */
export function runMigrations(db: SqliteDatabase, fromVersion: number): void {
  const pending = migrations.filter((m) => m.version > fromVersion);

  if (pending.length === 0) {
    return;
  }

  // Sort by version
  pending.sort((a, b) => a.version - b.version);

  // Run each migration in a transaction
  for (const migration of pending) {
    db.transaction(() => {
      if (Math.max(fromVersion, getCurrentVersion(db)) >= migration.version) return;
      migration.up(db);
      recordMigration(db, migration.version, migration.description);
    }, { immediate: true })();
  }
}

/**
 * Check if the database needs migration
 */
export function needsMigration(db: SqliteDatabase): boolean {
  const current = getCurrentVersion(db);
  return current < CURRENT_SCHEMA_VERSION;
}

/**
 * Get list of pending migrations
 */
export function getPendingMigrations(db: SqliteDatabase): Migration[] {
  const current = getCurrentVersion(db);
  return migrations
    .filter((m) => m.version > current)
    .sort((a, b) => a.version - b.version);
}

/**
 * Get migration history from database
 */
export function getMigrationHistory(
  db: SqliteDatabase
): Array<{ version: number; appliedAt: number; description: string | null }> {
  const rows = db
    .prepare('SELECT version, applied_at, description FROM schema_versions ORDER BY version')
    .all() as Array<{ version: number; applied_at: number; description: string | null }>;

  return rows.map((row) => ({
    version: row.version,
    appliedAt: row.applied_at,
    description: row.description,
  }));
}
