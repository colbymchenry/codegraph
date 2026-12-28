/**
 * Every node has a plain integer key, `nodes.num`, which the full-text index is
 * tied to and edges are stored by; `edges` stays readable with text IDs. An
 * index of an earlier release is converted without its graph, its search
 * answers or its walks changing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage } from '../src/db/synthesis-stage';
import type { Edge } from '../src/types';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion, runMigrations } from '../src/db/migrations';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { toPreviousReleaseLayout } from './previous-release-index';

const DUMP = path.resolve(__dirname, '../scripts/dump-graph.mjs');

const PROJECT: Record<string, string> = {
  // Deleted by some tests; its rows come first, so the rows after it leave a gap.
  'a-legacy.ts': `
/** Parses a user record the old way. */
export function parseUserLegacy(raw: string) { return raw.split(','); }
export function parseOrderLegacy(raw: string) { return raw.split(';'); }
`,
  'parser.ts': `
/** Parses a user record. */
export function parseUser(raw: string) { return normalize(raw); }
/** Parses an order for a user. */
export function parseOrder(raw: string) { return normalize(raw); }
export function normalize(raw: string) { return raw.trim(); }
`,
  'service.ts': `
import { parseUser, parseOrder } from './parser';
export class UserService {
  /** Loads one user. */
  load(raw: string) { return parseUser(raw); }
  orders(raw: string) { return parseOrder(raw); }
  missing() { return notDeclaredAnywhere(); }
}
`,
  'settings.ts': `
export const SETTINGS = {
  userTimeout: 30,
  userRetries: 3,
  orderLimit: 10,
  invoiceGraceDays: 14,
  sessionIdleMinutes: 30,
  uploadWindowSeconds: 60,
  renderBudgetMillis: 16,
  cartEmptyNotice: 'Your cart is empty',
};
`,
};

const QUERIES = ['parse', 'user', 'order', 'normalize', 'userRetries', 'loads'];

const dirs: string[] = [];
const open: CodeGraph[] = [];

afterEach(() => {
  delete process.env.CODEGRAPH_KERNEL;
  for (const cg of open.splice(0)) cg.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string> = PROJECT): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-numbers-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return root;
}

async function indexed(root: string): Promise<CodeGraph> {
  const cg = CodeGraph.initSync(root);
  open.push(cg);
  await cg.indexAll();
  return cg;
}

function close(cg: CodeGraph): void {
  open.splice(open.indexOf(cg), 1);
  cg.close();
}

function answers(cg: CodeGraph): Record<string, string[]> {
  return Object.fromEntries(QUERIES.map((q) => [q, cg.searchNodes(q).map((r) => r.node.id)]));
}

function dump(root: string): string {
  return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', DUMP, root], { encoding: 'utf8' });
}

function withDatabase<T>(root: string, fn: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(getDatabasePath(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Each node's key, by text ID: `num`, or the row id in the last release's layout. */
function keys(root: string, column: 'num' | 'rowid'): Array<[string, number]> {
  return withDatabase(root, (db) =>
    (db.prepare(`SELECT id, ${column} AS key FROM nodes ORDER BY id`).all() as Array<{ id: string; key: number }>)
      .map((row) => [row.id, row.key]));
}

function count(db: SqliteDatabase, sql: string): number {
  return (db.prepare(sql).get() as { n: number }).n;
}

describe('an index whose record of the indexed commit a failed write of an older version blanked', () => {
  it('still reports a deleted file as removed', async () => {
    const root = project();
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, '.gitignore'), '.codegraph/\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const cg = await indexed(root);
    withDatabase(root, (db) => db.exec(`UPDATE project_metadata SET value = '' WHERE key IN ('indexed_at_commit', 'indexed_dirty_paths')`));
    fs.rmSync(path.join(root, 'a-legacy.ts'));

    expect(cg.getChangedFiles()).toEqual({ added: [], modified: [], removed: ['a-legacy.ts'] });
  });
});

describe('node numbers', () => {
  it('converts an index of the last release to the same graph and the same search answers', async () => {
    const root = project();
    const cg = await indexed(root);
    fs.rmSync(path.join(root, 'a-legacy.ts'));
    await cg.sync();
    const searched = answers(cg);
    close(cg);
    expect(searched.userRetries).not.toHaveLength(0);
    const dumped = dump(root);
    toPreviousReleaseLayout(getDatabasePath(root));
    const rowids = keys(root, 'rowid');
    expect(withDatabase(root, getCurrentVersion)).toBe(17);
    expect(dump(root)).toBe(dumped);

    const converted = CodeGraph.openSync(root);
    open.push(converted);
    expect(answers(converted)).toEqual(searched);
    expect(dump(root)).toBe(dumped);
    expect(keys(root, 'num')).toEqual(rowids);
    expect(withDatabase(root, getCurrentVersion)).toBe(CURRENT_SCHEMA_VERSION);

    const fresh = project(Object.fromEntries(Object.entries(PROJECT).filter(([name]) => name !== 'a-legacy.ts')));
    const rebuilt = await indexed(fresh);
    expect(answers(converted)).toEqual(answers(rebuilt));
    expect(dump(root)).toBe(dump(fresh));

    // Replaying the step on an index that already has numbers changes nothing.
    close(converted);
    withDatabase(root, (db) => {
      db.exec('DELETE FROM schema_versions WHERE version >= 18');
      runMigrations(db, 17);
    });
    expect(keys(root, 'num')).toEqual(rowids);
    expect(dump(root)).toBe(dumped);
  });

  it('restores the node indexes and search triggers an interrupted bulk load had dropped', async () => {
    const root = project();
    const cg = await indexed(root);
    close(cg);
    const dbPath = getDatabasePath(root);
    const indexNames = "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('nodes', 'edges', 'edge_rows') ORDER BY name";
    const freshIndexes = withDatabase(root, (db) => db.prepare(indexNames).all());
    toPreviousReleaseLayout(dbPath);

    withDatabase(root, (db) => {
      for (const { name } of db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('nodes', 'edges') AND sql IS NOT NULL"
      ).all() as Array<{ name: string }>) db.exec(`DROP INDEX ${name}`);
      db.exec('DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au');
      db.exec(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
        VALUES ('function:unsearched', 'function', 'writtenWithoutTriggers', 'writtenWithoutTriggers', 'parser.ts', 'typescript', 1, 1, 0, 1, 0)`);

      runMigrations(db, 17);

      expect(db.prepare(indexNames).all()).toEqual(freshIndexes);
      const found = "SELECT count(*) AS n FROM nodes_fts WHERE nodes_fts MATCH ?";
      expect((db.prepare(found).get('writtenWithoutTriggers') as { n: number }).n).toBe(1);
      db.exec("UPDATE nodes SET name = 'renamedAfterwards' WHERE id = 'function:unsearched'");
      expect((db.prepare(found).get('renamedAfterwards') as { n: number }).n).toBe(1);
    });
  });

  it('converts an index that has no full-text table', async () => {
    const root = project();
    close(await indexed(root));
    toPreviousReleaseLayout(getDatabasePath(root));

    withDatabase(root, (db) => {
      db.exec('DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au; DROP TABLE nodes_fts');
      const rows = () => ['nodes', 'edges', 'unresolved_refs', 'object_members']
        .map((table) => count(db, `SELECT count(*) AS n FROM ${table}`));
      const before = rows();
      expect(before).not.toContain(0);

      runMigrations(db, 17);

      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      expect(rows()).toEqual(before);
      expect(count(db, 'SELECT count(num) AS n FROM nodes')).toBe(before[0]);
    });
  });

  it('keeps every number and search answer through optimize()', async () => {
    const root = project();
    const cg = await indexed(root);
    fs.rmSync(path.join(root, 'a-legacy.ts'));
    await cg.sync();
    const searched = answers(cg);
    const numbers = keys(root, 'num');

    cg.optimize();

    expect(keys(root, 'num')).toEqual(numbers);
    expect(answers(cg)).toEqual(searched);
  });

  it('numbers the nodes a sync and the wasm parser write, with the same graph as a full rebuild', async () => {
    const root = project();
    const cg = await indexed(root);
    const edited = PROJECT['parser.ts']! + 'export function parseInvoice(raw: string) { return normalize(raw); }\n';
    fs.writeFileSync(path.join(root, 'parser.ts'), edited);
    await cg.sync();

    process.env.CODEGRAPH_KERNEL = '0';
    const fresh = project({ ...PROJECT, 'parser.ts': edited });
    await indexed(fresh);

    for (const dir of [root, fresh]) {
      withDatabase(dir, (db) => {
        expect(count(db, 'SELECT count(num) AS n FROM nodes')).toBe(count(db, 'SELECT count(*) AS n FROM nodes'));
      });
    }
    expect(dump(root)).toBe(dump(fresh));
  });
});

const WALKED = ['normalize', 'parseUser', 'parseOrder', 'load', 'UserService'];

function idOf(cg: CodeGraph, name: string): string {
  return cg.searchNodes(name).find((r) => r.node.name === name)!.node.id;
}

/** Callers, callees and impact of each symbol, in the order they are answered. */
function walks(cg: CodeGraph): unknown {
  const edge = (e: Edge) => `${e.source} ${e.kind} ${e.target} ${e.line}:${e.column}`;
  return WALKED.map((name) => {
    const id = idOf(cg, name);
    const impact = cg.getImpactRadius(id, 3);
    return {
      name,
      callers: cg.getCallers(id).map((c) => `${c.node.id} | ${edge(c.edge)}`),
      callees: cg.getCallees(id).map((c) => `${c.node.id} | ${edge(c.edge)}`),
      impact: [...impact.nodes.keys(), ...impact.edges.map(edge)],
    };
  });
}

function edgeRows(root: string): unknown[] {
  return withDatabase(root, (db) =>
    db.prepare('SELECT id, source, target, kind, metadata, line, col, provenance FROM edges ORDER BY id').all());
}

/** A writer's own view of an index that was built and closed. */
async function withQueries(root: string, fn: (queries: QueryBuilder, connection: DatabaseConnection) => unknown): Promise<void> {
  const connection = DatabaseConnection.open(getDatabasePath(root));
  try {
    await fn(new QueryBuilder(connection.getDb()), connection);
  } finally {
    connection.close();
  }
}

/** The edges the `edges` view holds for `where`, in the order `orderBy` puts its text ids. */
function viewed(root: string, where: string, orderBy: string, ...params: string[]): string[] {
  return withDatabase(root, (db) =>
    (db.prepare(`SELECT source, target, kind, line, col FROM edges WHERE ${where} ORDER BY ${orderBy}`).all(...params) as
      Array<{ source: string; target: string; kind: string; line: number | null; col: number | null }>)
      .map((e) => `${e.source} ${e.kind} ${e.target} ${e.line}:${e.col}`));
}

const shownEdges = (edges: Edge[]) =>
  edges.map((e) => `${e.source} ${e.kind} ${e.target} ${e.line ?? null}:${e.column ?? null}`);

describe('edges read by node number', () => {
  it('lists edges, file dependencies and counts in the order of their text ids, not of their numbers', async () => {
    // A file that reaches into many others, one call each.
    const reached = Array.from({ length: 8 }, (_, i) => i);
    const root = project({
      ...PROJECT,
      ...Object.fromEntries(reached.map((i) => [`dep${i}.ts`, `export function dep${i}() { return ${i}; }\n`])),
      // No imports: an import's edge to `file:…` would list the files by path.
      'hub.ts': `export function hub() { return ${reached.map((i) => `dep${i}()`).join(' + ')}; }\n`,
    });
    const cg = await indexed(root);
    const ids = withDatabase(root, (db) =>
      (db.prepare('SELECT id FROM nodes ORDER BY num').all() as Array<{ id: string }>).map((row) => row.id));
    const list = JSON.stringify(ids);
    // The numbers of this project's nodes are not in the order of their ids, so the two orders differ.
    expect([...ids].sort()).not.toEqual(ids);
    const inList = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;

    for (const kinds of [undefined, ['calls'], ['calls', 'contains']] as const) {
      const ofKind = kinds ? ` AND kind IN (${kinds.map((k) => `'${k}'`).join(',')})` : '';
      const wanted = kinds && [...kinds];
      expect(shownEdges(cg.getOutgoingEdgesFrom(ids, wanted)))
        .toEqual(viewed(root, inList('source') + ofKind, 'source, kind, id', list));
      expect(shownEdges(cg.getIncomingEdgesTo(ids, wanted)))
        .toEqual(viewed(root, inList('target') + ofKind, 'target, kind, id', list));
    }
    for (const id of ids) {
      expect(shownEdges(cg.getOutgoingEdges(id))).toEqual(viewed(root, 'source = ?', 'kind, target, line, col', id));
      expect(shownEdges(cg.getIncomingEdges(id))).toEqual(viewed(root, 'target = ?', 'kind, source, line, col', id));
    }

    // Its dependencies are listed as the edges out of its nodes first name them: node by node, then by target id.
    const reachedFiles = withDatabase(root, (db) => (db.prepare(
      `SELECT t.file_path AS file FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE s.file_path = 'hub.ts' AND e.kind != 'contains' AND t.file_path != 'hub.ts' ORDER BY s.num, t.id`
    ).all() as Array<{ file: string }>).map((row) => row.file));
    expect(new Set(reachedFiles).size).toBe(reached.length);
    expect(cg.getFileDependencies('hub.ts')).toEqual([...new Set(reachedFiles)]);

    withDatabase(root, (db) => {
      expect(cg.getTopDependedOn(100)).toEqual(db.prepare(
        `SELECT target AS nodeId, COUNT(DISTINCT source) AS dependents FROM edges
          WHERE kind != 'contains' AND source != target GROUP BY target ORDER BY dependents DESC, target`
      ).all());
      expect(cg.getStats().edgeCount).toBe(count(db, 'SELECT count(*) AS n FROM edges'));
      expect(cg.getStats().edgesByKind).toEqual(Object.fromEntries(
        (db.prepare('SELECT kind, count(*) AS n FROM edges GROUP BY kind').all() as Array<{ kind: string; n: number }>)
          .map((row) => [row.kind, row.n])));
    });

    close(cg);
    await withQueries(root, (queries) => {
      expect(shownEdges(queries.findEdgesBetweenNodes(ids)))
        .toEqual(viewed(root, `${inList('source')} AND ${inList('target')}`, 'target, kind, id', list, list));
    });
  });

  it('answers the walks of call chains in the order it always has', async () => {
    const cg = await indexed(project());
    const named = (name: string) => {
      const id = idOf(cg, name);
      const impact = cg.getImpactRadius(id, 3);
      return {
        callers: cg.getCallers(id).map((c) => c.node.name),
        callees: cg.getCallees(id).map((c) => c.node.name),
        impact: [...impact.nodes.values()].map((n) => n.name),
      };
    };
    expect(Object.fromEntries(WALKED.map((name) => [name, named(name)]))).toEqual({
      normalize: {
        callers: ['parseOrder', 'parseUser'],
        callees: [],
        impact: ['normalize', 'parseOrder', 'orders', 'service.ts', 'parseUser', 'load'],
      },
      parseUser: { callers: ['load', 'service.ts'], callees: ['normalize'], impact: ['parseUser', 'load', 'service.ts'] },
      parseOrder: { callers: ['orders', 'service.ts'], callees: ['normalize'], impact: ['parseOrder', 'orders', 'service.ts'] },
      load: { callers: [], callees: ['parseUser'], impact: ['load'] },
      UserService: { callers: [], callees: [], impact: ['UserService', 'load', 'missing', 'orders'] },
    });
  });
});

describe('edges stored by node number', () => {
  it('answers callers, callees and impact the same on a converted and on a fresh index', async () => {
    const root = project();
    const cg = await indexed(root);
    fs.rmSync(path.join(root, 'a-legacy.ts'));
    await cg.sync();
    const before = walks(cg);
    close(cg);
    const rows = edgeRows(root);
    toPreviousReleaseLayout(getDatabasePath(root));

    const converted = CodeGraph.openSync(root);
    open.push(converted);
    const older = new DatabaseSync(getDatabasePath(root));
    try {
      for (const table of ['nodes', 'files', 'unresolved_refs', 'edges']) {
        expect(() => older.exec(`DELETE FROM ${table}`), table).toThrow(/no such function/);
      }
    } finally {
      older.close();
    }
    expect(walks(converted)).toEqual(before);
    expect(edgeRows(root)).toEqual(rows);

    const fresh = project(Object.fromEntries(Object.entries(PROJECT).filter(([name]) => name !== 'a-legacy.ts')));
    const rebuilt = await indexed(fresh);
    expect(walks(converted)).toEqual(walks(rebuilt));
    expect(dump(root)).toBe(dump(fresh));

    close(converted);
    withDatabase(root, (db) => {
      db.exec('DELETE FROM schema_versions WHERE version >= 18');
      runMigrations(db, 17);
    });
    expect(edgeRows(root)).toEqual(rows);
  });

  it('gives no new edge the id of one removed before the conversion', async () => {
    const root = project();
    close(await indexed(root));
    const highest = withDatabase(root, (db) => {
      const { id } = db.prepare('SELECT MAX(id) AS id FROM edges').get() as { id: number };
      db.prepare('DELETE FROM edges WHERE id = ?').run(id);
      return id;
    });
    toPreviousReleaseLayout(getDatabasePath(root));

    const cg = CodeGraph.openSync(root);
    open.push(cg);
    const source = idOf(cg, 'normalize');
    const target = idOf(cg, 'load');
    close(cg);
    await withQueries(root, (queries) => {
      queries.insertEdge({ source, target, kind: 'references', line: 1 });
      expect(queries.getMaxEdgeId()).toBe(highest + 1);
    });
  });

  it('ignores a duplicate edge and one to a missing node, but insertEdge fails for the missing node', async () => {
    const root = project();
    const cg = await indexed(root);
    const source = idOf(cg, 'normalize');
    const target = idOf(cg, 'load');
    close(cg);

    await withQueries(root, (queries) => {
      const edge: Edge = { source, target, kind: 'references', line: 1 };
      const outgoing = () => queries.getOutgoingEdges(source, ['references']).map((e) => e.target);
      queries.insertEdges([edge, edge]);
      queries.insertEdge(edge);
      expect(outgoing()).toEqual([target]);

      queries.insertEdges([{ ...edge, target: 'function:missing' }, { ...edge, source: 'function:missing' }]);
      expect(outgoing()).toEqual([target]);
      expect(() => queries.insertEdge({ ...edge, target: 'function:missing' })).toThrow(/FOREIGN KEY/);
      expect(() => queries.insertEdge({ ...edge, source: 'function:missing' })).toThrow(/FOREIGN KEY/);
      expect(outgoing()).toEqual([target]);
    });
  });

  it('says how many edges it deleted by id', async () => {
    const root = project();
    close(await indexed(root));

    await withQueries(root, (queries, connection) => {
      const ids = (connection.getDb().prepare('SELECT id FROM edges ORDER BY id LIMIT 2').all() as Array<{ id: number }>)
        .map((row) => row.id);
      const total = queries.getStats().edgeCount;
      expect(queries.deleteEdgesByIds(ids)).toBe(2);
      expect(queries.getStats().edgeCount).toBe(total - 2);
    });
  });

  it('removes the edges of a function a sync no longer finds', async () => {
    const root = project();
    const cg = await indexed(root);
    const normalize = idOf(cg, 'normalize');
    expect(cg.getCallers(normalize).map((c) => c.node.name)).toContain('parseOrder');
    const edited = PROJECT['parser.ts']!.replace(/^export function parseOrder.*$/m, '');
    fs.writeFileSync(path.join(root, 'parser.ts'), edited);
    await cg.sync();

    expect(cg.getCallers(idOf(cg, 'normalize')).map((c) => c.node.name)).toEqual(['parseUser']);
    const fresh = project({ ...PROJECT, 'parser.ts': edited });
    await indexed(fresh);
    expect(dump(root)).toBe(dump(fresh));
    withDatabase(root, (db) => expect(db.pragma('foreign_key_check')).toBeFalsy());
  });

  it('publishes staged synthesis over more old edges than one delete batch holds', async () => {
    const root = project();
    const cg = await indexed(root);
    const source = idOf(cg, 'normalize');
    const target = idOf(cg, 'load');
    close(cg);
    const synthesized = (line: number): Edge =>
      ({ source, target, kind: 'calls', line, provenance: 'heuristic', metadata: { synthesizedBy: 'test' } });
    const lines = (queries: QueryBuilder) => queries.getOutgoingEdges(source, ['calls']).map((e) => e.line);

    await withQueries(root, async (queries, connection) => {
      queries.insertEdges(Array.from({ length: 4100 }, (_, i) => synthesized(i + 100)));
      const stage = new SynthesisStage(connection.getPath());
      try {
        stage.queries.insertEdge(synthesized(1));
        expect(lines(stage.queries)).toEqual([1]);
        expect(lines(queries)).toHaveLength(4100);
        await stage.publish();
      } finally {
        stage.close();
      }
      expect(lines(queries)).toEqual([1]);

      const broken = new SynthesisStage(connection.getPath());
      try {
        broken.queries.insertEdge({ ...synthesized(2), target: 'function:missing' });
        await expect(broken.publish()).rejects.toThrow(/FOREIGN KEY/);
      } finally {
        broken.close();
      }
      expect(lines(queries)).toEqual([1]);
    });
  });
});

const NEWER = /written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index"/;

describe('writes by an older version', () => {
  it('fail at their first statement on the nodes, files, unresolved references and edges', async () => {
    const root = project();
    close(await indexed(root));
    const tables = ['nodes', 'files', 'unresolved_refs', 'edge_rows'];
    const contents = () => withDatabase(root, (db) => tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
    const before = contents();
    expect(before.every((rows) => rows.length > 0)).toBe(true);

    // A plain connection, as an older version opens one: it has no function of this version's.
    const older = new DatabaseSync(getDatabasePath(root));
    try {
      const attempts = [
        ...['nodes', 'files', 'unresolved_refs'].flatMap((table) => [
          `INSERT INTO ${table} DEFAULT VALUES`,
          `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} LIMIT 1`,
          // `unresolved_refs` is a view, which has no row id.
          table === 'unresolved_refs' ? `UPDATE ${table} SET line = line` : `UPDATE ${table} SET rowid = rowid`,
          `DELETE FROM ${table}`,
        ]),
        // Its edge deletes go through the view.
        'DELETE FROM edges',
      ];
      for (const sql of attempts) {
        expect(() => older.exec(sql), sql)
          .toThrow('no such function: this_index_needs_a_newer_codegraph_update_or_run_codegraph_index');
      }
      // It still reads.
      expect(older.prepare('SELECT count(*) AS n FROM edges').get()).toEqual({ n: before[3]!.length });
    } finally {
      older.close();
    }
    expect(contents()).toEqual(before);
  });
});

describe('the edges view is read-only', () => {
  it('refuses an insert and an update, which an older version makes, and still deletes', async () => {
    const root = project();
    close(await indexed(root));
    const rows = edgeRows(root);

    withDatabase(root, (db) => {
      const { id, source, target } = db.prepare('SELECT id, source, target FROM edges ORDER BY id LIMIT 1').get() as
        { id: number; source: string; target: string };
      expect(() => db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run(source, target, 'calls'))
        .toThrow(NEWER);
      expect(() => db.prepare('INSERT OR IGNORE INTO edges (source, target, kind) VALUES (?, ?, ?)').run(source, target, 'calls'))
        .toThrow(NEWER);
      expect(() => db.prepare('UPDATE edges SET line = 1 WHERE id = ?').run(id)).toThrow(NEWER);
      expect(edgeRows(root)).toEqual(rows);

      db.prepare('DELETE FROM edges WHERE id = ?').run(id);
    });
    expect(edgeRows(root)).toEqual(rows.slice(1));
  });

  it('indexes, syncs and synthesizes without writing through it', async () => {
    const files: Record<string, string> = {
      ...PROJECT,
      'bus.ts': `
export class Bus {
  handlers: Record<string, Array<() => void>> = {};
  on(event: string, fn: () => void) { (this.handlers[event] ||= []).push(fn); }
  emit(event: string) { for (const fn of this.handlers[event] ?? []) fn(); }
}
export const bus = new Bus();
`,
      'listener.ts': `
import { bus } from './bus';
export function onSaved() { return 1; }
export function listen() { bus.on('record-saved', onSaved); }
`,
      'saver.ts': `
import { bus } from './bus';
export function save() { bus.emit('record-saved'); }
`,
    };
    const root = project(files);
    const cg = await indexed(root);
    const synthesized = () => withDatabase(root, (db) =>
      count(db, `SELECT count(*) AS n FROM edges WHERE provenance = 'heuristic'`));
    expect(synthesized()).toBeGreaterThan(0);

    const edited = PROJECT['parser.ts']! + 'export function parseAll(raw: string) { return parseUser(raw); }\n';
    fs.writeFileSync(path.join(root, 'parser.ts'), edited);
    fs.writeFileSync(path.join(root, 'added.ts'), `import { parseOrder } from './parser';\nexport function added() { return parseOrder('a'); }\n`);
    fs.rmSync(path.join(root, 'a-legacy.ts'));
    fs.renameSync(path.join(root, 'saver.ts'), path.join(root, 'writer.ts'));
    await cg.sync();

    expect(synthesized()).toBeGreaterThan(0);
    const { 'a-legacy.ts': _legacy, 'saver.ts': saver, ...kept } = files;
    const fresh = project({ ...kept, 'parser.ts': edited, 'writer.ts': saver!, 'added.ts': fs.readFileSync(path.join(root, 'added.ts'), 'utf8') });
    await indexed(fresh);
    expect(dump(root)).toBe(dump(fresh));
  });

  it('stores the rest of a file whose bundle has an edge to a node that is not there', async () => {
    const root = project();
    const cg = await indexed(root);
    const source = idOf(cg, 'normalize');
    const target = idOf(cg, 'load');
    close(cg);

    await withQueries(root, (queries) => {
      const edge: Edge = { source, target, kind: 'references', line: 1 };
      queries.storeFileBundle({
        nodes: [],
        edges: [{ ...edge, target: 'function:missing' }, edge, { ...edge, source: 'function:missing' }],
        refs: [],
        file: { path: 'extra.ts', contentHash: 'x', language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: 0 },
      });
      expect(queries.getOutgoingEdges(source, ['references']).map((e) => e.target)).toEqual([target]);
      expect(queries.getFileByPath('extra.ts')).toBeTruthy();
    });
  });
});

/** Every table, index, view and trigger of the index: its definition and, for a table or view, its columns and keys. */
function layout(root: string): Record<string, unknown> {
  return withDatabase(root, (db) => Object.fromEntries(
    (db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      ORDER BY type, name`).all() as Array<{ type: string; name: string; sql: string }>).map(({ type, name, sql }) => [
      `${type} ${name}`,
      {
        // The same statement however it was laid out, commented and quoted.
        sql: sql.replace(/--[^\n]*/g, '').replace(/"/g, '').replace(/\s+/g, ' ').replace(/ ?([(),;]) ?/g, '$1').trim(),
        ...(type === 'table' || type === 'view' ? {
          columns: db.prepare('SELECT * FROM pragma_table_info(?)').all(name),
          foreignKeys: db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(name),
        } : {}),
      },
    ])));
}

/** A new index with nothing in it. */
function emptyIndexRoot(): string {
  const root = project({});
  fs.mkdirSync(path.dirname(getDatabasePath(root)), { recursive: true });
  DatabaseConnection.initialize(getDatabasePath(root)).close();
  return root;
}

describe('an index of an earlier release, converted', () => {
  it.each([17, 15, 7, 4] as const)('from schema %i has the graph and the schema of a fresh index', async (version) => {
    const root = project();
    close(await indexed(root));
    // Before version 8 an index held no failed reference: a resolution pass deleted it.
    const held = (dumped: string) => version < 8
      ? dumped.split('\n').filter((line) => !line.startsWith('== refs') && !line.includes('"status":"failed"')).join('\n')
      : dumped;
    const fresh = held(dump(root));
    toPreviousReleaseLayout(getDatabasePath(root), version);
    expect(withDatabase(root, getCurrentVersion)).toBe(version);

    CodeGraph.openSync(root).close();

    const converted = dump(root);
    expect(version < 8 ? held(converted) : converted).toBe(fresh);
    expect(layout(root)).toEqual(layout(emptyIndexRoot()));
  });

  it('does not take an index whose version it cannot read for one without a version', () => {
    const root = emptyIndexRoot();
    withDatabase(root, (db) => db.pragma('journal_mode = DELETE'));
    withDatabase(root, (holder) => {
      holder.exec('BEGIN EXCLUSIVE');
      withDatabase(root, (db) => {
        db.pragma('busy_timeout = 0');
        expect(() => getCurrentVersion(db)).toThrow(/locked/);
      });
      holder.exec('ROLLBACK');
    });
  });

  it('gets the index its member lookups need when version 18 runs again without it', () => {
    const root = emptyIndexRoot();
    withDatabase(root, (db) => {
      db.exec('DROP INDEX idx_unresolved_failed_module_member; DELETE FROM schema_versions WHERE version >= 18');
      runMigrations(db, 17);
    });
    expect(layout(root)).toHaveProperty(['index idx_unresolved_failed_module_member']);
  });

  it('converts on a SQLite without FTS5, and one with it then restores the member search', async () => {
    const root = project();
    close(await indexed(root));
    toPreviousReleaseLayout(getDatabasePath(root));
    // What a SQLite that lacks the module makes of the two text tables.
    const textTables = (from: string, to: string) => {
      // Newer Node refuses to write sqlite_master on a defensive connection.
      const raw = new DatabaseSync(getDatabasePath(root), { defensive: false } as object);
      try {
        raw.exec('PRAGMA writable_schema = ON');
        raw.prepare(`UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE name IN ('nodes_fts', 'object_members_fts')`)
          .run(from, to);
      } finally {
        raw.close();
      }
    };
    textTables('USING fts5', 'USING nofts5');

    withDatabase(root, (db) => {
      expect(() => db.exec('SELECT * FROM object_members_fts LIMIT 0')).toThrow(/no such module/);
      runMigrations(db, 17);
      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      // A list written meanwhile, whose words the text index has not seen.
      db.exec(`UPDATE object_members SET names = names || ' writtenWithoutFts'`);
    });
    textTables('USING nofts5', 'USING fts5');

    DatabaseConnection.open(getDatabasePath(root)).close();

    expect(layout(root)).toEqual(layout(emptyIndexRoot()));
    withDatabase(root, (db) => {
      expect(count(db, `SELECT count(*) AS n FROM object_members_fts WHERE object_members_fts MATCH 'writtenWithoutFts'`)).toBe(1);
    });
  });
});

/** The names the last release creates an index under when one is missing. */
const RELEASED_INDEXES = [
  'idx_nodes_kind', 'idx_nodes_name', 'idx_nodes_qualified_name', 'idx_nodes_file_path', 'idx_nodes_language',
  'idx_nodes_file_line', 'idx_nodes_lower_name', 'idx_unresolved_from_node', 'idx_unresolved_name',
  'idx_unresolved_file_path', 'idx_unresolved_from_name', 'idx_unresolved_status', 'idx_unresolved_failed_tail',
  'idx_files_language', 'idx_files_modified_at', 'idx_edges_kind', 'idx_edges_source_kind', 'idx_edges_target_kind',
  'idx_edges_provenance', 'idx_edges_synthesis_site',
];

/** Those of the last release's index names that no table of the index holds. */
function unnamed(db: SqliteDatabase): string[] {
  const held = new Set((db.prepare(
    `SELECT i.name FROM sqlite_master i JOIN sqlite_master t ON t.name = i.tbl_name AND t.type = 'table' WHERE i.type = 'index'`
  ).all() as Array<{ name: string }>).map((row) => row.name));
  return RELEASED_INDEXES.filter((name) => !held.has(name));
}

describe('a bulk load', () => {
  it('keeps every index name of the last release on a table, and restores each index', async () => {
    const root = emptyIndexRoot();
    const whole = layout(root);
    const connection = DatabaseConnection.open(getDatabasePath(root));
    try {
      const db = connection.getDb();
      connection.beginBulkParseLoad();
      connection.beginBulkRefLoad();
      expect(unnamed(db)).toEqual([]);
      expect(layout(root)).not.toEqual(whole);
      await connection.endBulkRefLoad();
      await connection.endBulkParseLoad();
      expect(layout(root)).toEqual(whole);

      connection.beginBulkEdgeLoad();
      expect(unnamed(db)).toEqual([]);
      await connection.endBulkEdgeLoad({ deferSynthesisSite: true });
      connection.createSynthesisSiteIndex();
      expect(layout(root)).toEqual(whole);
    } finally {
      connection.close();
    }
  });

  it.each([false, true])('that was killed is repaired by the next open (deferred: %s)', async (deferIndexRecovery) => {
    const root = emptyIndexRoot();
    const whole = layout(root);
    const killed = DatabaseConnection.open(getDatabasePath(root));
    killed.beginBulkParseLoad();
    killed.beginBulkRefLoad();
    killed.close();

    const next = DatabaseConnection.open(getDatabasePath(root), { deferIndexRecovery });
    try {
      expect(next.hasDeferredIndexRecovery()).toBe(deferIndexRecovery);
      expect(unnamed(next.getDb())).toEqual([]);
      await next.recoverIndexesOffThread();
      expect(layout(root)).toEqual(whole);
    } finally {
      next.close();
    }
  });
});

describe('the routes a project serves', () => {
  it('lists the handlers of one route line in the order the last release did', async () => {
    const root = emptyIndexRoot();
    // Written last id first, so numbers run against text ids.
    const node = (id: string, kind: 'route' | 'function', line: number) => ({
      id, kind, name: id, qualifiedName: id, filePath: 'app.ts', language: 'typescript' as const,
      startLine: line, endLine: line, startColumn: 0, endColumn: 1, updatedAt: 0,
    });
    await withQueries(root, (queries) => {
      queries.insertNodes([node('function:c', 'function', 3), node('function:b', 'function', 4), node('function:a', 'function', 5),
        node('route:b', 'route', 1), node('route:a', 'route', 1)]);
      for (const source of ['route:b', 'route:a']) {
        queries.insertEdges(['function:c', 'function:b', 'function:a'].map((target): Edge => ({ source, target, kind: 'calls', line: 1 })));
      }
      const listed = (perRoute: boolean) => queries.getRoutingManifest(40, perRoute)!.entries.map((e) => `${e.routeId} ${e.handler}`);
      // With a limit per route: by route id, then handler id.
      expect(listed(true)).toEqual([
        'route:a function:a', 'route:a function:b', 'route:a function:c',
        'route:b function:a', 'route:b function:b', 'route:b function:c',
      ]);
      // Without: the edges of one kind in the order they were written.
      expect(listed(false)).toEqual([
        'route:b function:c', 'route:b function:b', 'route:b function:a',
        'route:a function:c', 'route:a function:b', 'route:a function:a',
      ]);
    });
  });
});
