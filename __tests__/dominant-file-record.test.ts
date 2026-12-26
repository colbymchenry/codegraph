/**
 * What explore no longer repeats on a large index (#3837).
 *
 * The dominant file is a self-join over every edge, and each new process ran it
 * again on an index that had not changed. A writer now records it in the
 * database, and triggers remove the record with any write it is computed from.
 * One explore call also read the graph's counts twice, and the name scan read a
 * table row for every node it matched against.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';
import { QueryBuilder, DOMINANT_FILE_SQL } from '../src/db/queries';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';

/** A file whose functions call each other in a chain: `n` in-file call edges. */
function chain(prefix: string, n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    const next = i + 1 < n ? `${prefix}${i + 1}();` : '';
    lines.push(`export function ${prefix}${i}(): void { ${next} }`);
  }
  return lines.join('\n') + '\n';
}

const RECORD = "SELECT value FROM project_metadata WHERE key = 'dominant_file'";

let dir: string | undefined;
const open: CodeGraph[] = [];

afterEach(() => {
  for (const cg of open.splice(0)) cg.close();
  vi.restoreAllMocks();
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  dir = undefined;
});

async function indexed(): Promise<CodeGraph> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-3837-'));
  fs.mkdirSync(path.join(dir, 'core'));
  fs.mkdirSync(path.join(dir, 'ext'));
  fs.writeFileSync(path.join(dir, 'core', 'engine.ts'), chain('engineStep', 40));
  fs.writeFileSync(path.join(dir, 'ext', 'plugin.ts'), chain('pluginStep', 5));
  const cg = await CodeGraph.init(dir, { index: true });
  open.push(cg);
  return cg;
}

const queriesOf = (cg: CodeGraph) => (cg as unknown as { queries: QueryBuilder }).queries;
const dbOf = (cg: CodeGraph) => (cg as unknown as { db: DatabaseConnection }).db.getDb();
const record = (cg: CodeGraph) => {
  const row = dbOf(cg).prepare(RECORD).get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as { engine: string; value: { filePath: string } | null }) : undefined;
};
const spyCompute = (cg: CodeGraph) =>
  vi.spyOn(queriesOf(cg) as unknown as { computeDominantFile: () => unknown }, 'computeDominantFile');

describe('the dominant file a writer records (#3837)', () => {
  it('is what a new process reads, without the self-join', async () => {
    const writer = await indexed();
    expect(record(writer)?.value?.filePath).toBe('core/engine.ts');

    for (const readOnly of [false, true]) {
      const reader = await CodeGraph.open(dir!, { readOnly });
      open.push(reader);
      const compute = spyCompute(reader);
      expect(queriesOf(reader).getDominantFile()).toEqual(record(writer)!.value);
      expect(compute).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['an edge added', "INSERT INTO edges(source, target, kind) SELECT source, target, 'references' FROM edges LIMIT 1"],
    ['an edge removed', 'DELETE FROM edges WHERE id = (SELECT min(id) FROM edges)'],
    ['an edge moved', "UPDATE edges SET target = source WHERE id = (SELECT max(id) FROM edges WHERE kind = 'calls')"],
    ['a node removed', "DELETE FROM nodes WHERE name = 'engineStep3'"],
    ['a node moved', "UPDATE nodes SET file_path = 'ext/plugin.ts' WHERE name = 'engineStep3'"],
    ['a file found to be generated', "UPDATE files SET generated = 1 WHERE path = 'core/engine.ts'"],
    ['a file removed', "DELETE FROM files WHERE path = 'ext/plugin.ts'"],
  ])('goes with %s, by any connection', async (_what, sql) => {
    const cg = await indexed();
    expect(record(cg)).toBeDefined();
    // Another process's connection, knowing nothing of the record.
    const { db } = createDatabase(getDatabasePath(dir!));
    try {
      db.pragma('foreign_keys = ON');
      db.exec(sql);
    } finally {
      db.close();
    }
    expect(record(cg)).toBeUndefined();
  });

  it('is recorded again by the sync that changed the graph', async () => {
    const cg = await indexed();
    fs.writeFileSync(path.join(dir!, 'ext', 'plugin.ts'), chain('pluginStep', 120));
    await cg.sync();
    expect(record(cg)?.value?.filePath).toBe('ext/plugin.ts');
  });

  it('is not used when another release recorded it, and is replaced by the next sync', async () => {
    const cg = await indexed();
    const current = record(cg)!;
    dbOf(cg).prepare("UPDATE project_metadata SET value = ? WHERE key = 'dominant_file'")
      .run(JSON.stringify({ engine: '0.0.1', value: { filePath: 'ext/plugin.ts', edgeCount: 999, nextEdgeCount: 0 } }));
    const compute = spyCompute(cg);
    expect(queriesOf(cg).getDominantFile()?.filePath).toBe('core/engine.ts');
    expect(compute).toHaveBeenCalledTimes(1);
    await cg.sync();
    expect(record(cg)).toEqual(current);
  });

  it('is not recorded when the graph changed while it was read', async () => {
    const cg = await indexed();
    const db = dbOf(cg);
    db.exec("DELETE FROM project_metadata WHERE key = 'dominant_file'");
    const other = createDatabase(getDatabasePath(dir!)).db;
    try {
      await queriesOf(cg).refreshDominantFile(async () => {
        const rows = db.prepare(DOMINANT_FILE_SQL).all() as Array<{ file_path: string; edge_count: number }>;
        other.exec('DELETE FROM edges WHERE id = (SELECT min(id) FROM edges)');
        return rows;
      });
    } finally {
      other.close();
    }
    expect(record(cg)).toBeUndefined();
  });

  it('comes to a database from before it on the first write, and a read writes nothing', async () => {
    const first = await indexed();
    const expected = queriesOf(first).getDominantFile();
    // As the previous release left it: the narrow kind index, no triggers, no record.
    const db = dbOf(first);
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'dominant_file_%'").all() as Array<{ name: string }>;
    expect(triggers).toHaveLength(8);
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
    db.exec(`
      DELETE FROM project_metadata WHERE key = 'dominant_file';
      DELETE FROM schema_versions WHERE version >= 18;
      INSERT OR IGNORE INTO schema_versions(version, applied_at, description) VALUES (17, 0, 'legacy fixture');
      DROP INDEX idx_nodes_kind;
      CREATE INDEX idx_nodes_kind ON nodes(kind, file_path, start_line, id);
    `);
    open.splice(0).forEach((cg) => cg.close());

    const reader = await CodeGraph.open(dir!, { readOnly: true });
    open.push(reader);
    expect(queriesOf(reader).getDominantFile()).toEqual(expected);
    expect(record(reader)).toBeUndefined();
    expect(reader.searchNodes('gineStep1').length).toBeGreaterThan(0);

    const writer = await CodeGraph.open(dir!);
    open.push(writer);
    expect(nameScanPlan(writer)).toMatch(/USING COVERING INDEX idx_nodes_kind \(kind=\?\)/);
    await writer.sync(); // nothing to change: it only records
    expect(record(writer)?.value).toEqual(expected);
  });
});

/** The plan of the statement that loads the name index. */
function nameScanPlan(cg: CodeGraph): string {
  const rows = dbOf(cg)
    .prepare("EXPLAIN QUERY PLAN SELECT rowid AS rowid, kind, name FROM nodes WHERE kind IN ('function','method') ORDER BY kind, file_path, start_line, id")
    .all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

describe('the name scan (#3837)', () => {
  it('is read from the kind index alone, in the order it was', async () => {
    const cg = await indexed();
    expect(nameScanPlan(cg)).toMatch(/USING COVERING INDEX idx_nodes_kind \(kind=\?\)/);
    expect(nameScanPlan(cg)).not.toContain('TEMP B-TREE');
  });
});

describe('one explore call (#3837)', () => {
  it('counts the graph once', async () => {
    const cg = await indexed();
    const stats = cg.getStats();
    // A project large enough for the answer to end with the call-count note.
    const counts = vi.spyOn(cg, 'getStats').mockReturnValue({ ...stats, fileCount: 6000 });
    const result = await new ToolHandler(cg).execute('codegraph_explore', { query: 'how does the engine step run' });
    expect(result.content[0]!.text).toContain('Exploration guidance');
    expect(counts).toHaveBeenCalledTimes(1);
  });
});
