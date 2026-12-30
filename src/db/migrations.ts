/**
 * Database Migrations
 *
 * Schema versioning and migration support.
 */

import { WRITER_GUARD, SqliteDatabase } from './sqlite-adapter';
import { referenceNameTail, MEMBER_TAIL_SQL, MODULE_PARKED_SQL } from './reference-tail';

/**
 * Current schema version
 */
export const CURRENT_SCHEMA_VERSION = 18;

/**
 * The version whose step rewrites the whole index. An index below it is
 * converted as conversion.ts describes, not in passing by whoever opens it.
 */
export const CONVERSION_VERSION = 18;

/**
 * Migration definition
 */
interface Migration {
  version: number;
  description: string;
  up: (db: SqliteDatabase, onStep?: (step: string) => void) => void;
  /**
   * Run with foreign keys off around the transaction: a step that drops a
   * table others refer to would otherwise cascade their rows away, and the
   * pragma does nothing inside a transaction. The step checks them itself.
   */
  foreignKeysOff?: boolean;
}

/** The table that holds the edges: `edges` became a view of `edge_rows` in version 18. */
function edgeTable(db: SqliteDatabase): 'edges' | 'edge_rows' {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edge_rows'").get() ? 'edge_rows' : 'edges';
}

/**
 * The table that holds the unresolved references: `unresolved_refs` became a view
 * of `unresolved_ref_rows` in version 18. A step replayed after that changes rows
 * there, and leaves its indexes to version 18, which creates every one.
 */
function refTable(db: SqliteDatabase): 'unresolved_refs' | 'unresolved_ref_rows' {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unresolved_ref_rows'").get()
    ? 'unresolved_ref_rows'
    : 'unresolved_refs';
}

/**
 * Dropping a table drops its planner statistics, and a plan change would
 * reorder answers that have no ORDER BY. Reads those of `table`; the returned
 * function writes them back under the name the rows are kept in afterwards.
 */
function savePlannerStats(db: SqliteDatabase, table: string): (into: string, keep?: (index: string) => boolean) => void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get()) return () => {};
  const stats = db.prepare('SELECT idx, stat FROM sqlite_stat1 WHERE tbl = ?').all(table) as Array<{ idx: string | null; stat: string }>;
  return (into, keep) => {
    const insert = db.prepare('INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)');
    for (const row of stats) {
      if (row.idx === null || !keep || keep(row.idx)) insert.run(into, row.idx, row.stat);
    }
  };
}

/** Whether this SQLite can read the full-text table `name`: it is there, and FTS5 is. */
function hasTextTable(db: SqliteDatabase, name: 'nodes_fts' | 'object_members_fts'): boolean {
  try {
    db.exec(`SELECT * FROM ${name} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Version 18: the indexes on `files` and the member lists' triggers, which an
 * index of the last release can lack after a killed bulk load, or after a
 * SQLite without FTS5 converted it. Keep in lockstep with schema.sql.
 */
function completeSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_files_language ON files(language);
    CREATE INDEX IF NOT EXISTS idx_files_modified_at ON files(modified_at);
    CREATE INDEX IF NOT EXISTS idx_files_generated ON files(path) WHERE generated = 1;
  `);
  if (!hasTextTable(db, 'object_members_fts')) return;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS object_members_ai AFTER INSERT ON object_members BEGIN
      INSERT INTO object_members_fts(rowid, names) VALUES (NEW.id, NEW.names);
    END;
    CREATE TRIGGER IF NOT EXISTS object_members_ad AFTER DELETE ON object_members BEGIN
      INSERT INTO object_members_fts(object_members_fts, rowid, names) VALUES ('delete', OLD.id, OLD.names);
    END;
  `);
}

/**
 * Version 18: give every node the integer key `num`, taken from its row id so
 * that nodes_fts, which is tied to the row id, and every unordered scan keep
 * their order. Rebuilds `nodes` with its indexes and triggers. Runs inside a
 * transaction with foreign keys off (see {@link runMigrations}), and does not
 * need nodes_fts, which a SQLite without FTS5 lacks. Keep the definitions in
 * lockstep with schema.sql.
 */
function addNodeNumbers(db: SqliteDatabase): boolean {
  // DROP TABLE nodes would cascade every edge, reference and member list away.
  if (db.pragma('foreign_keys', { simple: true }) !== 0) {
    throw new Error('Rebuilding nodes needs foreign keys off');
  }

  // Triggers already missing (an interrupted bulk load) mean nodes_fts is
  // stale, and recreating them here hides that from healBulkNodeLoad.
  const fts = hasTextTable(db, 'nodes_fts');
  const stale = fts && (db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('nodes_ai','nodes_ad','nodes_au')")
    .get() as { n: number }).n < 3;

  const converted = db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'num'").get() !== undefined;
  if (!converted) {
    const restoreStats = savePlannerStats(db, 'nodes');
    const columns = `id, kind, name, qualified_name, file_path, language,
      start_line, end_line, start_column, end_column, docstring, signature, visibility,
      is_exported, is_async, is_static, is_abstract, decorators, type_parameters, return_type, updated_at`;
    // ALTER TABLE ... RENAME reads every trigger again, and one that writes an
    // FTS5 table this SQLite has no module for fails it. The member lists'
    // triggers are the only such ones left once `nodes` is dropped;
    // DatabaseConnection.open restores them on a SQLite with FTS5.
    if (!hasTextTable(db, 'object_members_fts')) {
      db.exec('DROP TRIGGER IF EXISTS object_members_ai; DROP TRIGGER IF EXISTS object_members_ad');
    }

    db.exec(`
      CREATE TABLE nodes_numbered (
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        qualified_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        language TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        start_column INTEGER NOT NULL,
        end_column INTEGER NOT NULL,
        docstring TEXT,
        signature TEXT,
        visibility TEXT,
        is_exported INTEGER DEFAULT 0,
        is_async INTEGER DEFAULT 0,
        is_static INTEGER DEFAULT 0,
        is_abstract INTEGER DEFAULT 0,
        decorators TEXT,
        type_parameters TEXT,
        return_type TEXT,
        updated_at INTEGER NOT NULL,
        num INTEGER PRIMARY KEY
      );
      INSERT INTO nodes_numbered (${columns}, num) SELECT ${columns}, rowid FROM nodes;
      DROP TABLE nodes;
      ALTER TABLE nodes_numbered RENAME TO nodes;
    `);
    restoreStats('nodes');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind, file_path, start_line, id);
    CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
    CREATE INDEX IF NOT EXISTS idx_nodes_qualified_name ON nodes(qualified_name);
    CREATE INDEX IF NOT EXISTS idx_nodes_file_path ON nodes(file_path);
    CREATE INDEX IF NOT EXISTS idx_nodes_language ON nodes(language);
    CREATE INDEX IF NOT EXISTS idx_nodes_lower_name ON nodes(lower(name));
  `);
  emptyIndex(db, 'idx_nodes_file_line', 'nodes(file_path, start_line) WHERE 0');
  if (fts) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
        INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
        VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
      END;
      CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
        INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
        VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
      END;
      CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
        INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
        VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
        INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
        VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
      END;
    `);
    if (stale) db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')");
  }
  return !converted;
}

/**
 * Version 18, after the nodes have numbers: move the edges to `edge_rows`,
 * whose ends are those numbers, and put the `edges` view and its triggers in
 * their place. Edge ids and the next one are kept. Returns whether anything
 * was converted; creates whatever index, view or trigger is missing either
 * way. Keep the definitions in lockstep with schema.sql.
 */
function numberEdges(db: SqliteDatabase): boolean {
  const converted = edgeTable(db) === 'edge_rows';
  if (!converted) {
    const restoreStats = savePlannerStats(db, 'edges');
    // The join drops an edge with an end that is not there, which the foreign
    // keys rule out. CROSS JOIN keeps the edges read in id order.
    db.exec(`
      CREATE TABLE edge_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source INTEGER NOT NULL,
        target INTEGER NOT NULL,
        kind TEXT NOT NULL,
        metadata TEXT,
        line INTEGER,
        col INTEGER,
        provenance TEXT DEFAULT NULL,
        FOREIGN KEY (source) REFERENCES nodes(num) ON DELETE CASCADE,
        FOREIGN KEY (target) REFERENCES nodes(num) ON DELETE CASCADE
      );
      INSERT INTO edge_rows (id, source, target, kind, metadata, line, col, provenance)
        SELECT e.id, s.num, t.num, e.kind, e.metadata, e.line, e.col, e.provenance
        FROM edges e CROSS JOIN nodes s ON s.id = e.source CROSS JOIN nodes t ON t.id = e.target
        ORDER BY e.id;
      DELETE FROM sqlite_sequence WHERE name = 'edge_rows';
      UPDATE sqlite_sequence SET name = 'edge_rows' WHERE name = 'edges';
      DROP TABLE edges;
    `);
    restoreStats('edge_rows');
  }

  emptyIndex(db, 'idx_edges_provenance', 'edge_rows(provenance) WHERE provenance IS NOT NULL');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_edges_kind ON edge_rows(kind);
    CREATE INDEX IF NOT EXISTS idx_edges_source_kind ON edge_rows(source, kind);
    CREATE INDEX IF NOT EXISTS idx_edges_target_kind ON edge_rows(target, kind);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
      ON edge_rows(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
    CREATE INDEX IF NOT EXISTS idx_edges_synthesis_site ON edge_rows(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
      WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL;

    CREATE VIEW IF NOT EXISTS edges AS
      SELECT e.id AS id, s.id AS source, t.id AS target, e.kind AS kind, e.metadata AS metadata,
             e.line AS line, e.col AS col, e.provenance AS provenance
      FROM edge_rows e JOIN nodes s ON s.num = e.source JOIN nodes t ON t.num = e.target;
    CREATE TRIGGER IF NOT EXISTS edges_insert INSTEAD OF INSERT ON edges BEGIN
      SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
    END;
    CREATE TRIGGER IF NOT EXISTS edges_delete INSTEAD OF DELETE ON edges BEGIN
      SELECT ${WRITER_GUARD}() WHERE 0;
      DELETE FROM edge_rows WHERE id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS edges_update INSTEAD OF UPDATE ON edges BEGIN
      SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
    END;
  `);
  return !converted;
}

/**
 * Create the partial index `name` of `definition` in place of any other index of
 * that name: the converted tables had their whole-table forms.
 */
function emptyIndex(db: SqliteDatabase, name: string, definition: string): void {
  const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as
    { sql: string } | undefined;
  if (found && !/\bWHERE\b/i.test(found.sql)) db.exec(`DROP INDEX ${name}`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
}

/**
 * (Re)create the `unresolved_refs` view and its triggers over
 * `unresolved_ref_rows`. Keep in lockstep with schema.sql.
 */
function createReferenceView(db: SqliteDatabase): void {
  db.exec(`
    DROP VIEW IF EXISTS unresolved_refs;
    CREATE VIEW unresolved_refs AS
      SELECT r.id AS id, n.id AS from_node_id, rn.reference_name AS reference_name, r.reference_kind AS reference_kind,
             r.line AS line, r.col AS col, r.candidates AS candidates, rp.path AS file_path, r.language AS language,
             r.status AS status, r.name_tail AS name_tail
      FROM unresolved_ref_rows r JOIN nodes n ON n.num = r.from_node
      JOIN ref_names rn ON rn.id = r.name_id JOIN ref_paths rp ON rp.id = r.file_id;
    CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_insert INSTEAD OF INSERT ON unresolved_refs BEGIN
      SELECT ${WRITER_GUARD}() WHERE 0;
      SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
    END;
    CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_update INSTEAD OF UPDATE ON unresolved_refs BEGIN
      SELECT ${WRITER_GUARD}() WHERE 0;
      SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
    END;
    CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_delete INSTEAD OF DELETE ON unresolved_refs BEGIN
      SELECT ${WRITER_GUARD}() WHERE 0;
      DELETE FROM unresolved_ref_rows WHERE id = OLD.id;
    END;
  `);
}

/**
 * Version 18, after the nodes have numbers: move the unresolved references to
 * `unresolved_ref_rows`, which holds the node's number and the ids of a name and
 * a file path stored once, and put the `unresolved_refs` view and its triggers in
 * their place. Row ids and the next one are kept. Returns whether anything was
 * converted; creates whatever index, view or trigger is missing either way. Keep
 * the definitions in lockstep with schema.sql.
 */
function numberReferences(db: SqliteDatabase): boolean {
  const converted = refTable(db) === 'unresolved_ref_rows';
  if (!converted) {
    const restoreStats = savePlannerStats(db, 'unresolved_refs');
    // The join drops a row whose node is not there, which the foreign keys rule
    // out. CROSS JOIN keeps the rows read in id order.
    db.exec(`
      CREATE TABLE ref_names (id INTEGER PRIMARY KEY, reference_name TEXT NOT NULL UNIQUE);
      CREATE TABLE ref_paths (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
      CREATE TABLE unresolved_ref_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_node INTEGER NOT NULL,
        name_id INTEGER NOT NULL,
        reference_kind TEXT NOT NULL,
        line INTEGER NOT NULL,
        col INTEGER NOT NULL,
        candidates TEXT,
        file_id INTEGER NOT NULL,
        language TEXT NOT NULL DEFAULT 'unknown',
        status TEXT NOT NULL DEFAULT 'pending',
        name_tail TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (from_node) REFERENCES nodes(num) ON DELETE CASCADE
      );
      INSERT INTO ref_names (reference_name) SELECT DISTINCT reference_name FROM unresolved_refs ORDER BY reference_name;
      INSERT INTO ref_paths (path) SELECT DISTINCT file_path FROM unresolved_refs ORDER BY file_path;
      INSERT INTO unresolved_ref_rows
          (id, from_node, name_id, reference_kind, line, col, candidates, file_id, language, status, name_tail)
        SELECT u.id, n.num, rn.id, u.reference_kind, u.line, u.col, u.candidates, rp.id, u.language, u.status, u.name_tail
        FROM unresolved_refs u CROSS JOIN nodes n ON n.id = u.from_node_id
        CROSS JOIN ref_names rn ON rn.reference_name = u.reference_name CROSS JOIN ref_paths rp ON rp.path = u.file_path
        ORDER BY u.id;
      DELETE FROM sqlite_sequence WHERE name = 'unresolved_ref_rows';
      UPDATE sqlite_sequence SET name = 'unresolved_ref_rows' WHERE name = 'unresolved_refs';
      DROP TABLE unresolved_refs;
    `);
    // The statistics of the indexes that hold what they did before.
    restoreStats('unresolved_ref_rows', (index) =>
      !['idx_unresolved_from_name', 'idx_unresolved_status', 'idx_unresolved_failed_module_member'].includes(index));
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_unresolved_from_node ON unresolved_ref_rows(from_node);
    CREATE INDEX IF NOT EXISTS idx_unresolved_name ON unresolved_ref_rows(name_id);
    CREATE INDEX IF NOT EXISTS idx_unresolved_file_path ON unresolved_ref_rows(file_id);
    CREATE INDEX IF NOT EXISTS idx_unresolved_from_name ON unresolved_ref_rows(from_node, name_id) WHERE 0;
    CREATE INDEX IF NOT EXISTS idx_unresolved_status ON unresolved_ref_rows(status) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON unresolved_ref_rows(name_tail) WHERE status = 'failed';
    CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON unresolved_ref_rows(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
    CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON unresolved_ref_rows(reference_kind, name_id) WHERE status = 'failed' AND reference_kind = 'imports';
    CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON unresolved_ref_rows(status, name_id) WHERE ${MODULE_PARKED_SQL};
    CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON ref_names(${MEMBER_TAIL_SQL});
  `);
  createReferenceView(db);
  return !converted;
}

/**
 * Version 18: a version that does not register {@link WRITER_GUARD} cannot
 * write the index. Keep in lockstep with schema.sql.
 */
function guardWrites(db: SqliteDatabase): void {
  for (const table of ['nodes', 'files']) {
    for (const write of ['insert', 'update', 'delete']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_writer_${write} BEFORE ${write.toUpperCase()} ON ${table}
        WHEN 0 BEGIN SELECT ${WRITER_GUARD}(); END`);
    }
  }
}

/**
 * Version 18: an index of the last release, stored by node number. Runs inside
 * a transaction with foreign keys off (see {@link runMigrations}).
 */
function storeByNumber(db: SqliteDatabase, onStep?: (step: string) => void): void {
  const nodes = addNodeNumbers(db);
  onStep?.('nodes');
  const edges = numberEdges(db);
  onStep?.('edges');
  const refs = numberReferences(db);
  onStep?.('references');
  completeSchema(db);
  guardWrites(db);
  // Reload the restored statistics on this connection.
  db.exec('ANALYZE sqlite_schema');

  if (nodes || edges || refs) {
    const broken = db.pragma('foreign_key_check');
    if (broken) throw new Error(`Numbering the nodes left a broken reference: ${JSON.stringify(broken)}`);
  }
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
        DELETE FROM ${edgeTable(db)}
        WHERE id NOT IN (
          SELECT MIN(id) FROM ${edgeTable(db)}
          GROUP BY source, target, kind, IFNULL(line, -1), IFNULL(col, -1)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
          ON ${edgeTable(db)}(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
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
      const table = refTable(db);
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      const hasColumn = (name: string) => cols.some((c) => c.name === name);
      if (!hasColumn('status')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'`);
      }
      if (!hasColumn('name_tail')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN name_tail TEXT NOT NULL DEFAULT ''`);
      }
      // A view lists its columns when it is made.
      if (table === 'unresolved_ref_rows') createReferenceView(db);
      if (table === 'unresolved_refs') {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_unresolved_status ON unresolved_refs(status);
          CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON unresolved_refs(name_tail) WHERE status = 'failed';
        `);
      }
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
      const edges = edgeTable(db);
      // What an edge holds of its ends: a node's number, or before version 18 its id.
      const end = edges === 'edge_rows' ? 'num' : 'id';
      db.exec(`
        DROP INDEX IF EXISTS idx_nodes_kind;
        CREATE INDEX idx_nodes_kind ON nodes(kind, file_path, start_line, id);
        CREATE TABLE IF NOT EXISTS synthesis_inputs (
          file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_edges_synthesis_site ON ${edges}(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
          WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL;
        UPDATE ${edges} SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.synthesizedBy', 'go-method-contains')
          WHERE kind = 'contains' AND provenance IS NULL AND EXISTS (
            SELECT 1 FROM nodes s JOIN nodes t ON t.${end} = ${edges}.target
            WHERE s.${end} = ${edges}.source AND s.language = 'go' AND t.language = 'go'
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
          ON ${edgeTable(db)}(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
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
      const table = refTable(db);
      if (table === 'unresolved_refs') {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON unresolved_refs(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
          CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON unresolved_refs(reference_kind, reference_name) WHERE status = 'failed' AND reference_kind = 'imports';
        `);
      }
      // A path import parked before this version carries its dotted tail —
      // the extension or a path fragment — which no file's keys match.
      // Rewrite it to the path tail a failed import is parked under now.
      // Idempotent: a rewritten tail rewrites to itself.
      const update = db.prepare(`UPDATE ${table} SET name_tail = ? WHERE id = ?`);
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
      const update = db.prepare(`UPDATE ${refTable(db)} SET name_tail = ? WHERE id = ?`);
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
      const update = db.prepare(`UPDATE ${refTable(db)} SET name_tail = ? WHERE id = ?`);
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
      if (refTable(db) === 'unresolved_refs') {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON unresolved_refs(status, reference_name) WHERE status = 'failed' AND name_tail GLOB 'module:*';
        `);
      }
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
      // schema.sql, where version 18 moves it: the expression is MEMBER_TAIL_SQL.
      db.exec(refTable(db) === 'unresolved_refs'
        ? `CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON unresolved_refs(status, ${MEMBER_TAIL_SQL}) WHERE ${MODULE_PARKED_SQL}`
        : `CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON ref_names(${MEMBER_TAIL_SQL})`);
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
    description: 'Give every node an integer key, nodes.num, and store edges and unresolved references by it',
    up: storeByNumber,
    foreignKeysOff: true,
  },
];

/**
 * Get the current schema version from the database, 0 for one that records
 * none. A read that fails otherwise (a busy database) throws: 0 would send an
 * index that needs converting past the conversion's lock and disk check.
 */
export function getCurrentVersion(db: SqliteDatabase): number {
  try {
    const row = db
      .prepare('SELECT MAX(version) as version FROM schema_versions')
      .get() as { version: number | null } | undefined;
    return row?.version ?? 0;
  } catch (error) {
    if (error instanceof Error && error.message.includes('no such table: schema_versions')) return 0;
    throw error;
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
 * `onStep` hears, inside the transaction, what a long step has done.
 * `fromVersion` stays a floor: a database built from schema.sql records only
 * v1 and the current version, and a rewound one replays what is above it.
 */
export function runMigrations(db: SqliteDatabase, fromVersion: number, onStep?: (step: string) => void): void {
  const pending = migrations.filter((m) => m.version > fromVersion);

  if (pending.length === 0) {
    return;
  }

  // Sort by version
  pending.sort((a, b) => a.version - b.version);

  // Run each migration in a transaction
  for (const migration of pending) {
    const apply = db.transaction(() => {
      if (Math.max(fromVersion, getCurrentVersion(db)) >= migration.version) return;
      migration.up(db, onStep);
      recordMigration(db, migration.version, migration.description);
    }, { immediate: true });
    if (!migration.foreignKeysOff) {
      apply();
      continue;
    }
    const enforced = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      apply();
    } finally {
      db.pragma(`foreign_keys = ${enforced}`);
    }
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
