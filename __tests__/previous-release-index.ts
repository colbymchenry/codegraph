/**
 * Turns an index this build made into the layout the last release wrote, or an
 * older one, so a test can convert it: the last release's own schema.sql (a
 * verbatim copy in fixtures/), filled with the index's rows, less what later
 * schema versions added.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';

const SCHEMA = path.join(__dirname, 'fixtures', 'schema-v17.sql');
const VERSION = 17 as const;

/** Every table the last release has rows in, in an order that keeps references whole. */
const TABLES = [
  'nodes', 'edges', 'files', 'unresolved_refs', 'object_members',
  'synthesis_inputs', 'project_metadata', 'name_segment_vocab',
];

/** What the schema versions after 15 and after 7 added, undone newest first (see migrations.ts). */
const AFTER_15 = `
  DROP TRIGGER object_members_ai; DROP TRIGGER object_members_ad;
  DROP TABLE object_members_fts; DROP TABLE object_members;
  DROP INDEX idx_unresolved_failed_module_member;
`;
const AFTER_7 = `
  ${AFTER_15}
  DROP INDEX idx_unresolved_failed_module_name;
  DROP INDEX idx_unresolved_failed_import_tail; DROP INDEX idx_unresolved_failed_import_name;
  DROP INDEX idx_edges_synthesis_site; DROP TABLE synthesis_inputs;
  DROP INDEX idx_nodes_kind; CREATE INDEX idx_nodes_kind ON nodes(kind);
  DROP INDEX idx_files_generated; ALTER TABLE files DROP COLUMN generated;
  -- Before version 8 a resolution pass deleted what it could not resolve.
  DELETE FROM unresolved_refs WHERE status = 'failed';
  DROP INDEX idx_unresolved_status; DROP INDEX idx_unresolved_failed_tail;
  ALTER TABLE unresolved_refs DROP COLUMN status; ALTER TABLE unresolved_refs DROP COLUMN name_tail;
`;
/** Schema 4 is 0.7.6 to 0.9.9, the oldest any release wrote. */
const AFTER_4 = `
  ${AFTER_7}
  DROP TABLE name_segment_vocab; DROP INDEX idx_edges_identity; ALTER TABLE nodes DROP COLUMN return_type;
`;
const UNDO = { 15: AFTER_15, 7: AFTER_7, 4: AFTER_4 } as const;

/**
 * Rewrite the index at `dbPath`, which no connection may hold open, in the
 * layout of schema version `version`.
 */
export function toPreviousReleaseLayout(dbPath: string, version: 17 | 15 | 7 | 4 = VERSION): void {
  const old = `${dbPath}.previous`;
  const { db } = createDatabase(old);
  try {
    db.pragma('foreign_keys = OFF');
    db.pragma('journal_mode = WAL');
    db.exec(fs.readFileSync(SCHEMA, 'utf-8'));
    db.prepare('ATTACH DATABASE ? AS current').run(dbPath);
    // Selecting `edges` and `unresolved_refs` reads the current layout's views, with their text ids.
    for (const table of TABLES) {
      const columns = (db.prepare(`SELECT name FROM pragma_table_info('${table}', 'main')`).all() as Array<{ name: string }>)
        .map((column) => column.name)
        .join(', ');
      // The last release has no node numbers: a node's number is its row id there.
      const [into, from] = table === 'nodes' ? [`rowid, ${columns}`, `num, ${columns}`] : [columns, columns];
      db.exec(`INSERT INTO main.${table} (${into}) SELECT ${from} FROM current.${table}`);
    }
    db.exec(`
      DELETE FROM main.schema_versions;
      INSERT INTO main.schema_versions SELECT * FROM current.schema_versions WHERE version < ${VERSION};
      INSERT OR IGNORE INTO main.schema_versions VALUES (${VERSION}, 0, 'last release');
      DELETE FROM main.sqlite_sequence;
      INSERT INTO main.sqlite_sequence
        SELECT CASE name WHEN 'edge_rows' THEN 'edges' WHEN 'unresolved_ref_rows' THEN 'unresolved_refs' ELSE name END, seq FROM current.sqlite_sequence;
    `);
    // Planner statistics decide the order of answers that have no ORDER BY.
    if (db.prepare("SELECT 1 FROM current.sqlite_master WHERE name = 'sqlite_stat1'").get()) {
      db.exec(`ANALYZE main.sqlite_schema;
        ANALYZE main.schema_versions;
        DELETE FROM main.sqlite_stat1;
        INSERT INTO main.sqlite_stat1
          SELECT CASE tbl WHEN 'edge_rows' THEN 'edges' WHEN 'unresolved_ref_rows' THEN 'unresolved_refs' ELSE tbl END, idx, stat
          FROM current.sqlite_stat1 WHERE tbl NOT IN ('ref_names', 'ref_paths');`);
    }
    db.exec('DETACH DATABASE current');
    if (version !== VERSION) {
      db.exec(UNDO[version]);
      db.prepare('DELETE FROM schema_versions WHERE version >= ?').run(version);
      db.prepare('INSERT INTO schema_versions VALUES (?, 0, ?)').run(version, 'an older release');
    }
  } finally {
    db.close();
  }
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  fs.renameSync(old, dbPath);
}
