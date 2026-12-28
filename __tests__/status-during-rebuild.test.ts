/**
 * `codegraph status` while another process rebuilds the index (#2913).
 *
 * Status opened the database read-write, and the open ran the writer's
 * repairs: during a rebuild's bulk load it recreated the secondary edge
 * indexes the indexer had dropped, so the indexer's next edge write failed
 * with SQLITE_BUSY_SNAPSHOT ("database is locked"). Status now opens read-only
 * and leaves the dropped indexes alone, and it says that a rebuild is running.
 *
 * The CLI runs against the built binary, as the issue's reproduction did.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { CodeGraph } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { terminateOnceStarted, workerStarted } from '../src/worker-teardown';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const FRESHNESS_WORKER = path.resolve(__dirname, '../dist/mcp/index-freshness-worker.js');
const DIST_INDEX = path.resolve(__dirname, '../dist/index.js');

type FreshnessBarrier = 'before open' | 'after open' | 'before publishing';

/** Observe the built worker, pausing a real measurement when a rebuild must take over. */
async function readMcpCounts(
  root: string,
  transition?: { at: FreshnessBarrier; rebuild?: () => void },
): Promise<unknown> {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = transition ? new Worker(`
    const { parentPort, workerData } = require('worker_threads');
    const cg = require(workerData.index).default;
    const pause = at => {
      if (workerData.at !== at) return;
      parentPort.postMessage({ type: 'barrier', at });
      if (Atomics.wait(workerData.gate, 0, 0, 15_000) === 'timed-out') {
        throw new Error('The rebuild did not reach the barrier');
      }
    };
    const open = cg.openSync;
    cg.openSync = function (...args) {
      pause('before open');
      const graph = open.apply(this, args);
      pause('after open');
      return graph;
    };
    const close = cg.prototype.close;
    cg.prototype.close = function (...args) {
      close.apply(this, args);
      pause('before publishing');
    };
    require(workerData.file);
  `, {
    eval: true,
    workerData: { root, at: transition.at, gate, index: DIST_INDEX, file: FRESHNESS_WORKER },
  }) : new Worker(FRESHNESS_WORKER, { workerData: { root } });
  const loaded = workerStarted(worker);
  const messages: Array<{ type: string; at?: FreshnessBarrier; counts?: unknown }> = [];
  let transitionError: unknown;
  worker.on('message', message => {
    messages.push(message);
    if (message.type === 'barrier' && transition) {
      try {
        transition.rebuild?.();
      } catch (error) {
        transitionError = error;
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
      }
    }
  });
  const exited = once(worker, 'exit');
  let timer: NodeJS.Timeout | undefined;
  try {
    const [code] = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The freshness worker did not exit')), 10_000);
      }),
    ]);
    if (transitionError) throw transitionError;
    expect(code).toBe(0);
    expect(messages.map(message => message.type)).toEqual(
      transition?.rebuild ? ['loaded', 'barrier', 'counts'] : ['loaded', 'counts'],
    );
    if (transition?.rebuild) expect(messages[1]?.at).toBe(transition.at);
    return messages.at(-1)?.counts;
  } finally {
    clearTimeout(timer);
    if (worker.threadId !== -1) await terminateOnceStarted(worker, loaded);
  }
}

function schema(conn: DatabaseConnection): unknown[] {
  return conn.getDb().prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
}

function runStatus(cwd: string, json: boolean): string {
  return execFileSync(process.execPath, [BIN, 'status', ...(json ? ['--json'] : [])], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function statusJson(cwd: string): Record<string, unknown> {
  const line = runStatus(cwd, true).trim().split('\n').filter(Boolean).pop()!;
  return JSON.parse(line);
}

/** The secondary indexes on `edges`, the ones a bulk edge load drops. */
function edgeIndexes(conn: DatabaseConnection): string[] {
  return (conn.getDb().prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' AND sql IS NOT NULL"
  ).all() as Array<{ name: string }>).map((r) => r.name).sort();
}

describe('codegraph status during an index rebuild (#2913)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-status-rebuild-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a() { return b(); }\nexport function b() { return 1; }\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    dbPath = path.join(dir, '.codegraph', 'codegraph.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Both locks name this process, as `codegraph index` writes them. */
  function holdRebuildLocks(pid: number): void {
    const lock = JSON.stringify({ pid, mode: 'rebuild', startedAt: Date.now(), ready: false });
    fs.writeFileSync(path.join(dir, '.codegraph', 'rebuild.pid'), lock);
    fs.writeFileSync(path.join(dir, '.codegraph', 'writer.pid'), lock);
  }

  it('leaves the indexes a bulk load dropped alone, so the writer goes on writing', async () => {
    const writer = DatabaseConnection.open(dbPath);
    try {
      const complete = edgeIndexes(writer);
      writer.beginBulkEdgeLoad();
      const dropped = edgeIndexes(writer);
      expect(dropped.length).toBeLessThan(complete.length);
      holdRebuildLocks(process.pid);

      const status = statusJson(dir);
      expect(status.initialized).toBe(true);
      expect(status.nodeCount).toBeGreaterThan(0);
      expect(status.rebuildInProgress).toBe(true);
      // Status repaired nothing: the bulk load's indexes are still down.
      expect(edgeIndexes(writer)).toEqual(dropped);

      // The indexer's next edge write, as it happens after status returned.
      const ids = (writer.getDb().prepare('SELECT id FROM nodes WHERE kind = ? ORDER BY start_line').all('function') as Array<{ id: string }>).map((r) => r.id);
      expect(ids.length).toBe(2);
      const queries = new QueryBuilder(writer.getDb());
      expect(() => queries.insertEdges([{ source: ids[0]!, target: ids[1]!, kind: 'references' }])).not.toThrow();
      await writer.endBulkEdgeLoad();
      expect(edgeIndexes(writer)).toEqual(complete);
    } finally {
      writer.close();
    }
  });

  it('a read-write open still recreates them: the repair stays with the writer', () => {
    const writer = DatabaseConnection.open(dbPath);
    try {
      const complete = edgeIndexes(writer);
      writer.beginBulkEdgeLoad();
      expect(edgeIndexes(writer).length).toBeLessThan(complete.length);
      const other = DatabaseConnection.open(dbPath);
      other.close();
      expect(edgeIndexes(writer)).toEqual(complete);
    } finally {
      writer.close();
    }
  });

  it('says a rebuild is running, and not when its lock belongs to a dead process', () => {
    holdRebuildLocks(process.pid);
    expect(runStatus(dir, false)).toContain('An index rebuild ("codegraph index") is running in another process');

    // A pid no process has: the lock is stale, not a rebuild.
    holdRebuildLocks(2_147_483_000);
    expect(statusJson(dir).rebuildInProgress).toBe(false);
    expect(runStatus(dir, false)).not.toContain('is running in another process');
  });

  it('reports a project with no rebuild as before', () => {
    const status = statusJson(dir);
    expect(status.rebuildInProgress).toBe(false);
    expect(status.nodeCount).toBeGreaterThan(0);
    expect(runStatus(dir, false)).toContain('Index Statistics');
  });

  it('runs inside the writer\'s edge transaction without failing its insert', () => {
    // The issue's interleaving: the writer reads its endpoints inside the
    // transaction, status runs in another process, then the writer inserts.
    // Read-write, status recreated the dropped indexes in between and the
    // insert failed with SQLITE_BUSY_SNAPSHOT (517), "database is locked".
    const writer = DatabaseConnection.open(dbPath);
    try {
      writer.beginBulkEdgeLoad();
      holdRebuildLocks(process.pid);
      const db = writer.getDb();
      const ids = (db.prepare('SELECT id FROM nodes WHERE kind = ? ORDER BY start_line').all('function') as Array<{ id: string }>).map((r) => r.id);
      const edgeCount = (): number => (db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
      const before = edgeCount();
      const queries = new QueryBuilder(db);
      // The endpoint read is private; hook it as the issue's reproduction did.
      const hooked = queries as unknown as { getExistingNodeIds: (ids: readonly string[]) => Set<string> };
      const readEndpoints = hooked.getExistingNodeIds.bind(queries);
      let status: Record<string, unknown> | undefined;
      hooked.getExistingNodeIds = (endpointIds) => {
        const existing = readEndpoints(endpointIds);
        status = statusJson(dir);
        return existing;
      };
      expect(() => queries.insertEdges([{ source: ids[0]!, target: ids[1]!, kind: 'references' }])).not.toThrow();
      expect(status?.rebuildInProgress).toBe(true);
      expect(edgeCount()).toBe(before + 1);
    } finally {
      writer.close();
    }
  });

  it('gives no advice meant for an index at rest while a rebuild runs', () => {
    // Mid-rebuild, pending references are the run's own work and the version
    // stamps are not written yet: "run sync" or "re-index" would be advice
    // against the rebuild itself.
    const conn = DatabaseConnection.open(dbPath);
    try {
      const db = conn.getDb();
      const from = (db.prepare("SELECT id FROM nodes WHERE kind = 'function' LIMIT 1").get() as { id: string }).id;
      db.prepare(
        "INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES (?, 'later', 'calls', 1, 0, 'a.ts', 'typescript')"
      ).run(from);
      db.exec("DELETE FROM project_metadata WHERE key IN ('indexed_with_version', 'indexed_with_extraction_version')");
    } finally {
      conn.close();
    }

    holdRebuildLocks(process.pid);
    const during = runStatus(dir, false);
    expect(during).toContain('is running in another process');
    expect(during).toContain('Index Statistics');
    expect(during).not.toContain('from an interrupted run');
    expect(during).not.toContain('Run "codegraph');

    // The same index at rest, its rebuild lock left by a dead process.
    holdRebuildLocks(2_147_483_000);
    const atRest = runStatus(dir, false);
    expect(atRest).toContain('1 references from an interrupted run are awaiting resolution');
    expect(atRest).toContain('re-index to pick up');
  });

  describe('MCP freshness worker', () => {
    function startRebuild(writer: DatabaseConnection, locks: Array<'writer.pid' | 'rebuild.pid'>): unknown[] {
      for (const lock of locks) {
        expect(tryAcquireWriterLock(dir, 'rebuild', lock).kind).toBe('acquired');
      }
      writer.beginBulkEdgeLoad();
      return schema(writer);
    }

    it.each(['rebuild.pid', 'writer.pid'] as const)(
      'leaves an active bulk load alone when it sees %s',
      async (lock) => {
        const writer = DatabaseConnection.open(dbPath);
        try {
          const complete = schema(writer);
          const during = startRebuild(writer, [lock]);
          expect(during.length).toBeLessThan(complete.length);
          const lockPath = path.join(dir, '.codegraph', lock);
          const marker = fs.readFileSync(lockPath, 'utf8');
          const ignore = path.join(dir, '.codegraph', '.gitignore');
          fs.unlinkSync(ignore);

          const counts = await readMcpCounts(dir, { at: 'before open' });
          expect(schema(writer)).toEqual(during);
          expect(fs.existsSync(ignore)).toBe(false);
          expect(fs.readFileSync(lockPath, 'utf8')).toBe(marker);
          expect(counts).toBeNull();

          const ids = writer.getDb().prepare("SELECT id FROM nodes WHERE kind = 'function' ORDER BY start_line").all() as Array<{ id: string }>;
          expect(ids).toHaveLength(2);
          new QueryBuilder(writer.getDb()).insertEdges([{ source: ids[0]!.id, target: ids[1]!.id, kind: 'references' }]);
          await writer.endBulkEdgeLoad();
          expect(schema(writer)).toEqual(complete);
        } finally {
          writer.close();
        }
      },
    );

    it.each(['before open', 'after open', 'before publishing'] as const)(
      'discards counts when a rebuild starts %s',
      async (at) => {
        const writer = DatabaseConnection.open(dbPath);
        try {
          const complete = schema(writer);
          const ignore = path.join(dir, '.codegraph', '.gitignore');
          let during: unknown[] | undefined;
          const counts = await readMcpCounts(dir, {
            at,
            rebuild: () => {
              fs.rmSync(ignore);
              during = startRebuild(writer, ['rebuild.pid', 'writer.pid']);
            },
          });
          expect(during?.length).toBeLessThan(complete.length);
          expect(schema(writer)).toEqual(during);
          expect(fs.existsSync(ignore)).toBe(false);
          expect(counts).toBeNull();
          await writer.endBulkEdgeLoad();
          expect(schema(writer)).toEqual(complete);
        } finally {
          writer.close();
        }
      },
    );

    it('does not recover an interrupted bulk load or repair a missing ignore file while idle', async () => {
      const writer = DatabaseConnection.open(dbPath);
      let during: unknown[];
      try {
        const complete = schema(writer);
        writer.beginBulkNodeLoad();
        writer.beginBulkEdgeLoad();
        during = schema(writer);
        expect(during.length).toBeLessThan(complete.length);
      } finally {
        writer.close();
      }
      const ignore = path.join(dir, '.codegraph', '.gitignore');
      fs.unlinkSync(ignore);

      expect(await readMcpCounts(dir)).toEqual({ added: 0, modified: 0, removed: 0 });
      const observed = DatabaseConnection.open(dbPath, { readOnly: true });
      try {
        expect(schema(observed)).toEqual(during);
        expect(fs.existsSync(ignore)).toBe(false);
      } finally {
        observed.close();
      }
    });

    it('reports unknown when the files table is missing and leaves the partial schema alone', async () => {
      const writer = DatabaseConnection.open(dbPath);
      try {
        writer.beginBulkEdgeLoad();
        const db = writer.getDb();
        db.exec('PRAGMA foreign_keys = OFF; DROP TABLE files');
        const during = schema(writer);
        expect(await readMcpCounts(dir)).toBeNull();
        expect(schema(writer)).toEqual(during);
      } finally {
        writer.close();
      }
    });

    it.each([
      ['rebuild.pid', '{"pid":'],
      ['writer.pid', ''],
      ['writer.pid', JSON.stringify({ pid: process.pid, mode: 'direct' })],
      ['rebuild.pid', '{"pid":0,"mode":"rebuild","startedAt":1}'],
      ['writer.pid', '{"pid":-1,"mode":"rebuild","startedAt":1}'],
      ['rebuild.pid', '{"pid":1.5,"mode":"rebuild","startedAt":1}'],
      ['writer.pid', JSON.stringify({ pid: process.pid, mode: 'direct', startedAt: 1 }) + ' '.repeat(8192)],
    ])('quickly reports unknown for an invalid %s record (%#)', async (lock, marker) => {
      const lockPath = path.join(dir, '.codegraph', lock);
      fs.writeFileSync(lockPath, marker);
      expect(await readMcpCounts(dir)).toBeNull();
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(marker);
    });

    it.runIf(process.platform !== 'win32').each(['rebuild.pid', 'writer.pid'])(
      'quickly reports unknown for a FIFO at %s',
      (lock) => {
        const fifo = path.join(dir, '.codegraph', lock);
        execFileSync('mkfifo', [fifo]);
        // A regressed thread would block inside open(), beyond the reach of
        // Worker.terminate(). Bound it with a separate process instead.
        const script = `
          const { Worker } = require('worker_threads');
          const [file, root] = process.argv.slice(1);
          const worker = new Worker(file, { workerData: { root } });
          const messages = [];
          worker.on('message', message => messages.push(message));
          worker.on('exit', code => console.log(JSON.stringify({ code, messages })));
        `;
        const result = execFileSync(process.execPath, ['-e', script, FRESHNESS_WORKER, dir], {
          encoding: 'utf8',
          timeout: 10_000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(JSON.parse(result)).toEqual({
          code: 0,
          messages: [{ type: 'loaded' }, { type: 'counts', counts: null }],
        });
        expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
      },
    );

    it('matches CLI status for a committed edit, an addition and a removal when idle', async () => {
      const env = { ...process.env };
      delete env.GIT_AUTHOR_EMAIL;
      delete env.GIT_COMMITTER_EMAIL;
      const git = (...args: string[]) => execFileSync('git', [
        '-c', 'user.name=CodeGraph Test', '-c', 'user.email=', ...args,
      ], { cwd: dir, env, stdio: 'pipe' });
      git('init', '-q');
      fs.writeFileSync(path.join(dir, 'remove.ts'), 'export const remove = 1;\n');
      git('add', 'a.ts', 'remove.ts');
      git('commit', '-qm', 'baseline');
      const cg = CodeGraph.openSync(dir);
      try {
        await cg.indexAll();
      } finally {
        cg.close();
      }

      fs.appendFileSync(path.join(dir, 'a.ts'), 'export const changed = 1;\n');
      git('add', 'a.ts');
      git('commit', '-qm', 'edit');
      fs.unlinkSync(path.join(dir, 'remove.ts'));
      fs.writeFileSync(path.join(dir, 'added.ts'), 'export const added = 1;\n');
      fs.writeFileSync(path.join(dir, '.codegraph', 'rebuild.pid'),
        JSON.stringify({ pid: 2_147_483_000, mode: 'rebuild', startedAt: 1, ready: false }));
      expect(tryAcquireWriterLock(dir, 'direct').kind).toBe('acquired');

      const cli = statusJson(dir).pendingChanges;
      expect(cli).toEqual({ added: 1, modified: 1, removed: 1 });
      expect(await readMcpCounts(dir)).toEqual(cli);
    });
  });
});

describe('codegraph status on an index an older release built (#2913)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-status-legacy-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a() { return b(); }\nexport function b() { return 1; }\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    dbPath = path.join(dir, '.codegraph', 'codegraph.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads one from before schema v8 as it is, without upgrading it', () => {
    // Up to 1.4.0 a reference carried no status: the v8 migration marks every
    // row pending. Status opens read-only, so it reads the index unmigrated.
    const conn = DatabaseConnection.open(dbPath);
    try {
      const db = conn.getDb();
      const from = (db.prepare("SELECT id FROM nodes WHERE kind = 'function' LIMIT 1").get() as { id: string }).id;
      const onStatus = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'unresolved_refs' AND (sql LIKE '%status%' OR sql LIKE '%name_tail%')"
      ).all() as Array<{ name: string }>;
      for (const { name } of onStatus) db.exec(`DROP INDEX ${name}`);
      db.exec('ALTER TABLE unresolved_refs DROP COLUMN status');
      db.exec('ALTER TABLE unresolved_refs DROP COLUMN name_tail');
      // A reference an interrupted run left behind.
      db.prepare(
        "INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language) VALUES (?, 'missing', 'calls', 1, 0, 'a.ts', 'typescript')"
      ).run(from);
      db.exec("DELETE FROM schema_versions; INSERT INTO schema_versions (version, applied_at, description) VALUES (7, 0, 'legacy')");
    } finally {
      conn.close();
    }

    const status = statusJson(dir);
    expect(status.nodeCount).toBeGreaterThan(0);
    expect((status.index as { pendingRefs: number }).pendingRefs).toBe(1);
    expect(runStatus(dir, false)).toContain('1 references from an interrupted run are awaiting resolution');

    const after = DatabaseConnection.open(dbPath, { readOnly: true });
    try {
      expect(after.getSchemaVersion()?.version).toBe(7);
    } finally {
      after.close();
    }
  });

  it('names only the full rebuild when an older engine built it', () => {
    const conn = DatabaseConnection.open(dbPath);
    try {
      conn.getDb().exec("UPDATE project_metadata SET value = '1' WHERE key = 'indexed_with_extraction_version'");
    } finally {
      conn.close();
    }

    // sync leaves unchanged files as the older engine read them.
    const out = runStatus(dir, false);
    expect(out).toContain('re-index to pick up');
    expect(out).toContain('Run "codegraph index" for a full rebuild');
    expect(out).not.toContain('codegraph sync');
  });
});
