import type { Edge } from '../types';
import { createDatabase, rollback, type SqliteDatabase, type SqliteStatement } from './sqlite-adapter';
import { QueryBuilder } from './queries';
import { createYielder } from '../resolution/cooperative-yield';

// Ownership is independent of provenance: Go method containment is structural.
export const SYNTHESIZED_EDGE = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL";

/**
 * Keeps what the passes write in the stage's overlay, by text id, until
 * publish. An end that is no node is left for publish to fail on.
 */
class StagedQueries extends QueryBuilder {
  private readonly staged: SqliteStatement;

  constructor(private readonly stageDb: SqliteDatabase) {
    super(stageDb);
    // Not again what the index holds as an edge no synthesizer owns.
    this.staged = stageDb.prepare(`
      INSERT OR IGNORE INTO synthesis_edges (source, target, kind, metadata, line, col, provenance)
      SELECT @source, @target, @kind, @metadata, @line, @col, @provenance
      WHERE NOT EXISTS (
        SELECT 1 FROM main.edge_rows
        WHERE source = (SELECT num FROM main.nodes WHERE id = @source)
          AND target = (SELECT num FROM main.nodes WHERE id = @target)
          AND kind = @kind AND IFNULL(line, -1) = IFNULL(@line, -1) AND IFNULL(col, -1) = IFNULL(@col, -1)
          AND NOT COALESCE((${SYNTHESIZED_EDGE}), 0)
      )
    `);
  }

  override insertEdge(edge: Edge): void {
    this.staged.run({
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      metadata: edge.metadata ? JSON.stringify(edge.metadata) : null,
      line: edge.line ?? null,
      col: edge.column ?? null,
      provenance: edge.provenance ?? null,
    });
  }

  override insertEdges(edges: Edge[]): void {
    if (edges.length === 0) return;
    this.stageDb.transaction(() => {
      const known = this.getExistingNodeIds(edges.flatMap((edge) => [edge.source, edge.target]));
      for (const edge of edges) {
        if (known.has(edge.source) && known.has(edge.target)) this.insertEdge(edge);
      }
    })();
  }
}

/**
 * A private edge overlay: passes see base edges plus their new Go prerequisites.
 * The overlay holds text ids; a temp `edge_rows` view shows it with the index's
 * edges, by node number, which is what the engine reads.
 */
export class SynthesisStage {
  readonly db: SqliteDatabase;
  readonly queries: QueryBuilder;

  constructor(dbPath: string) {
    this.db = createDatabase(dbPath).db;
    try {
      this.db.pragma('busy_timeout = 5000');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('wal_autocheckpoint = 0');
      this.db.exec(`
        CREATE TEMP TABLE synthesis_inputs (file_path TEXT PRIMARY KEY);
        CREATE TEMP TABLE synthesis_edges (
          id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT,
          metadata TEXT, line INTEGER, col INTEGER, provenance TEXT
        );
        CREATE UNIQUE INDEX temp.synthesis_identity ON synthesis_edges
          (source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
        CREATE INDEX temp.synthesis_source ON synthesis_edges(source, kind);
        CREATE INDEX temp.synthesis_target ON synthesis_edges(target, kind);
        CREATE TEMP VIEW edge_rows AS
          SELECT * FROM main.edge_rows WHERE NOT COALESCE((${SYNTHESIZED_EDGE}), 0)
          UNION ALL
          SELECT o.id, s.num, t.num, o.kind, o.metadata, o.line, o.col, o.provenance
          FROM synthesis_edges o JOIN main.nodes s ON s.id = o.source JOIN main.nodes t ON t.id = o.target;
      `);
      this.queries = new StagedQueries(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  async publish(backpressure?: () => Promise<void> | null): Promise<void> {
    await backpressure?.();
    const yieldToLoop = createYielder();
    // Keep the replacement atomic for other connections. Yield between bounded
    // writes, but checkpoint only OUTSIDE this transaction (uncommitted frames
    // cannot be folded). Pass execution/staging above never writes the main WAL.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // The table, not the view: a delete through a view counts no changes.
      const remove = this.db.prepare(`DELETE FROM main.edge_rows WHERE id IN (
        SELECT id FROM main.edge_rows WHERE ${SYNTHESIZED_EDGE} LIMIT 2000
      )`);
      while (remove.run().changes > 0) await yieldToLoop();
      // `OR IGNORE` would drop the NULL of a missing end without a word.
      if (this.db.prepare(`SELECT 1 FROM synthesis_edges o
        WHERE NOT EXISTS (SELECT 1 FROM main.nodes WHERE id = o.source)
           OR NOT EXISTS (SELECT 1 FROM main.nodes WHERE id = o.target) LIMIT 1`).get()) {
        throw new Error('FOREIGN KEY constraint failed');
      }
      const insert = this.db.prepare(`INSERT OR IGNORE INTO main.edge_rows
        (source, target, kind, metadata, line, col, provenance)
        SELECT s.num, t.num, o.kind, o.metadata, o.line, o.col, o.provenance
        FROM synthesis_edges o CROSS JOIN main.nodes s ON s.id = o.source CROSS JOIN main.nodes t ON t.id = o.target
        WHERE o.id > ? AND o.id <= ? ORDER BY o.id`);
      const max = this.db.prepare('SELECT MAX(id) AS id FROM synthesis_edges').get()?.id ?? 0;
      for (let i = 0; i < max; i += 2000) {
        insert.run(i, i + 2000);
        await yieldToLoop();
      }
      // Only indexed files: an input names a file the passes read, but a lazy
      // value's module can resolve to a workspace package's directory
      // (`import('icons')`), and a file can leave the index while the passes
      // run. Either broke the foreign key into files(path) and rolled the whole
      // sync back (#2565).
      this.db.exec(`DELETE FROM main.synthesis_inputs;
        INSERT INTO main.synthesis_inputs (file_path)
          SELECT file_path FROM temp.synthesis_inputs WHERE file_path IN (SELECT path FROM main.files)`);
      this.db.exec('COMMIT');
    } catch (error) {
      rollback(this.db);
      throw error;
    }
    await backpressure?.();
  }

  close(): void {
    this.db.close();
  }
}
