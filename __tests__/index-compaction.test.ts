/**
 * An index that has mostly emptied gives its free pages back to the file
 * system after the write that emptied it, without getting in anyone's way.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { getCodeGraphDir } from '../src/directory';
import { defaultLogger, setLogger } from '../src/errors';

const DUMP = path.join(__dirname, '..', 'scripts', 'dump-graph.mjs');

const dirs: string[] = [];
const open: Array<{ close(): void }> = [];
const children: ChildProcess[] = [];

function captureWarnings(): string[] {
  const warnings: string[] = [];
  setLogger({ ...defaultLogger, warn: (message) => { warnings.push(message); } });
  return warnings;
}

afterEach(async () => {
  setLogger(defaultLogger);
  for (const item of open.splice(0)) item.close();
  for (const child of children.splice(0)) await stop(child);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A module whose documentation is most of what the index stores for it. */
function moduleSource(tag: string): string {
  const doc = `${tag} handles one more record. `.repeat(60);
  const functions = Array.from(
    { length: 8 },
    (_, i) => `/** ${doc}${i} */\nexport function ${tag}Step${i}(raw: string) { return ${tag}Clean(raw); }`,
  );
  return [`export function ${tag}Clean(raw: string) { return raw.trim(); }`, ...functions, ''].join('\n');
}

const tags = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);

function project(names: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-compact-'));
  dirs.push(root);
  for (const name of names) fs.writeFileSync(path.join(root, `${name}.ts`), moduleSource(name));
  return root;
}

async function indexed(root: string): Promise<CodeGraph> {
  const cg = CodeGraph.initSync(root);
  open.push(cg);
  await cg.indexAll();
  return cg;
}

/** The connection the instance writes through, to inject what a test cannot arrange on disk. */
function connection(cg: CodeGraph): DatabaseConnection {
  const internals = cg as unknown as { db: DatabaseConnection };
  return internals.db;
}

function withDatabase<T>(dbPath: string, fn: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const pragma = (db: SqliteDatabase, name: string): number => Number(db.pragma(name, { simple: true }));

function freeShare(dbPath: string): number {
  return withDatabase(dbPath, (db) => pragma(db, 'freelist_count') / pragma(db, 'page_count'));
}

/** Leave `share` of the file's pages free, starting from a file with none. */
function emptyOut(dbPath: string, share: number): void {
  withDatabase(dbPath, (db) => {
    db.exec('VACUUM');
    const bytes = Math.ceil((pragma(db, 'page_count') * share) / (1 - share)) * pragma(db, 'page_size');
    db.exec('CREATE TABLE filler(x BLOB)');
    db.prepare('INSERT INTO filler VALUES (zeroblob(?))').run(bytes);
    db.exec('DROP TABLE filler');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  });
}

function dump(root: string): string {
  return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', DUMP, root], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function answers(cg: CodeGraph): Record<string, string[]> {
  const queries = ['keep00', 'keep07Step3', 'keep11Clean', 'handles record', 'drop00Step1', 'Step'];
  return Object.fromEntries(queries.map((q) => [q, cg.searchNodes(q).map((r) => r.node.id)]));
}

async function liveProcess(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(child);
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
}

describe('compacting an index that has mostly emptied', { timeout: 60_000 }, () => {
  it('shrinks the file after a sync that removed half the files, with the graph of a fresh index', async () => {
    const kept = tags('keep', 12);
    const dropped = tags('drop', 12);
    const root = project([...kept, ...dropped]);
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    const before = fs.statSync(dbPath).size;

    for (const name of dropped) fs.rmSync(path.join(root, `${name}.ts`));
    await cg.sync();

    expect(freeShare(dbPath)).toBeLessThan(0.05);
    expect(fs.statSync(dbPath).size).toBeLessThan(before * 0.8);
    expect(cg.getStats().fileCount).toBe(kept.length);
    const fresh = await indexed(project(kept));
    expect(answers(cg)).toEqual(answers(fresh));
    expect(answers(cg).keep07Step3).not.toHaveLength(0);
    expect(dump(root)).toBe(dump(fresh.getProjectRoot()));
  });

  const writes: Array<[string, (cg: CodeGraph) => Promise<unknown>]> = [
    ['a sync with nothing to do', (cg) => cg.sync()],
    ['an index over an unchanged project', (cg) => cg.indexAll()],
    ['a synthesis a sync put off', (cg) => {
      const internals = cg as unknown as {
        queries: { setMetadata(key: string, value: string): void };
        runDeferredSynthesis(): Promise<void>;
      };
      internals.queries.setMetadata('synthesis_pending', '1');
      return internals.runDeferredSynthesis();
    }],
  ];

  it.each(writes)('compacts after %s when more than a quarter is free', async (_name, write) => {
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const before = fs.statSync(dbPath).size;

    await write(cg);

    expect(freeShare(dbPath)).toBeLessThan(0.05);
    expect(fs.statSync(dbPath).size).toBeLessThan(before * 0.75);
  });

  it('leaves the file alone when less than a quarter is free', async () => {
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.2);
    const before = fs.statSync(dbPath);

    await cg.sync();

    expect(freeShare(dbPath)).toBeGreaterThan(0.1);
    expect(fs.statSync(dbPath).size).toBeGreaterThanOrEqual(before.size);
  });

  it.each(['writer.pid', 'rebuild.pid'])(
    'waits for a later sync while another process holds %s',
    async (slot) => {
      const root = project(tags('keep', 4));
      const cg = await indexed(root);
      const dbPath = getDatabasePath(root);
      emptyOut(dbPath, 0.4);
      const other = await liveProcess();
      fs.writeFileSync(
        path.join(getCodeGraphDir(root), slot),
        JSON.stringify({ pid: other.pid, mode: 'daemon', startedAt: Date.now() }),
      );

      await cg.sync();
      expect(freeShare(dbPath)).toBeGreaterThan(0.25);

      await stop(other);
      await cg.sync();
      expect(freeShare(dbPath)).toBeLessThan(0.05);
    },
  );

  it('quietly skips a database another connection is writing', async () => {
    const warnings = captureWarnings();
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const writer = createDatabase(dbPath).db;
    open.push(writer);
    writer.exec('BEGIN IMMEDIATE');

    await expect(connection(cg).compactIfSparse()).resolves.toBe(false);

    writer.exec('ROLLBACK');
    expect(warnings).toEqual([]);
    expect(freeShare(dbPath)).toBeGreaterThan(0.25);
  });

  /** The bytes the pages in use take: what `VACUUM` writes twice over in WAL mode. */
  const liveBytes = (dbPath: string): number => withDatabase(dbPath, (db) =>
    (pragma(db, 'page_count') - pragma(db, 'freelist_count')) * pragma(db, 'page_size'));

  it('skips, saying so once, when the disk has less free than VACUUM can use', async () => {
    const warnings = captureWarnings();
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const needed = 2 * liveBytes(dbPath);
    let free = needed - 1;
    connection(cg).diskFreeBytes = (dir) => dir === path.dirname(dbPath) ? free : Number.MAX_SAFE_INTEGER;

    await expect(connection(cg).compactIfSparse()).resolves.toBe(false);
    await expect(connection(cg).compactIfSparse()).resolves.toBe(false);
    expect(freeShare(dbPath)).toBeGreaterThan(0.25);
    expect(warnings).toEqual([expect.stringContaining(`needs ${needed} bytes free and has ${needed - 1}`)]);

    free = needed;
    await expect(connection(cg).compactIfSparse()).resolves.toBe(true);
  });

  const otherFileSystem = process.platform === 'linux' && fs.existsSync('/dev/shm')
    && fs.statSync('/dev/shm').dev !== fs.statSync(os.tmpdir()).dev;

  it.runIf(otherFileSystem)('asks the folder SQLite writes temporary files to when it is another file system', async () => {
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const asked: string[] = [];
    connection(cg).diskFreeBytes = (dir) => {
      asked.push(dir);
      return dir === '/dev/shm' ? 0 : Number.MAX_SAFE_INTEGER;
    };
    const before = process.env.SQLITE_TMPDIR;
    process.env.SQLITE_TMPDIR = '/dev/shm';
    try {
      await expect(connection(cg).compactIfSparse()).resolves.toBe(false);
    } finally {
      if (before === undefined) delete process.env.SQLITE_TMPDIR;
      else process.env.SQLITE_TMPDIR = before;
    }
    expect(asked).toEqual([path.dirname(dbPath), '/dev/shm']);
  });

  it.runIf(otherFileSystem)('needs one copy on each disk when temporary files go to another', async () => {
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const live = liveBytes(dbPath);
    connection(cg).diskFreeBytes = (dir) => dir === path.dirname(dbPath) ? live : Number.MAX_SAFE_INTEGER;
    const before = process.env.SQLITE_TMPDIR;
    process.env.SQLITE_TMPDIR = '/dev/shm';
    try {
      await expect(connection(cg).compactIfSparse()).resolves.toBe(true);
    } finally {
      if (before === undefined) delete process.env.SQLITE_TMPDIR;
      else process.env.SQLITE_TMPDIR = before;
    }
  });

  it('does not try again at once after a compaction failed', async () => {
    const warnings = captureWarnings();
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    let asked = 0;
    connection(cg).diskFreeBytes = () => {
      asked++;
      throw new Error('no such file system');
    };

    await cg.sync();
    await cg.sync();
    expect(asked).toBe(1);
    expect(warnings).toHaveLength(1);

    const later = Date.now() + 2 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      connection(cg).diskFreeBytes = () => Number.MAX_SAFE_INTEGER;
      await expect(connection(cg).compactIfSparse()).resolves.toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not say it compacted while a reader keeps the file from being truncated', async () => {
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    const before = fs.statSync(dbPath).size;
    const reader = createDatabase(dbPath).db;
    open.push(reader);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM nodes').get();

    await expect(connection(cg).compactIfSparse()).resolves.toBe(false);
    expect(fs.statSync(dbPath).size).toBeGreaterThanOrEqual(before);

    reader.exec('COMMIT');
    reader.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(fs.statSync(dbPath).size).toBeLessThan(before * 0.75);
  });

  it('only warns when it fails, leaving the sync it runs after successful', async () => {
    const warnings = captureWarnings();
    const root = project(tags('keep', 4));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    emptyOut(dbPath, 0.4);
    connection(cg).diskFreeBytes = () => {
      throw new Error('no such file system');
    };
    fs.writeFileSync(path.join(root, 'added.ts'), moduleSource('added'));

    await expect(cg.sync()).resolves.toMatchObject({ filesAdded: 1 });

    expect(cg.searchNodes('addedStep3')).not.toHaveLength(0);
    expect(warnings).toContainEqual(expect.stringContaining('no such file system'));
  });

  it('answers queries while it runs, holding the locks of the sync', async () => {
    const root = project(tags('keep', 12));
    const cg = await indexed(root);
    const dbPath = getDatabasePath(root);
    const step = cg.searchNodes('keep07Clean')[0]!.node.id;
    const expected = { search: answers(cg), callers: cg.getCallers(step).map((c) => c.node.id).sort() };
    expect(expected.callers).not.toHaveLength(0);
    emptyOut(dbPath, 0.6);

    const db = connection(cg);
    const compact = db.compactIfSparse.bind(db);
    const during: Array<typeof expected & { indexing: boolean; locked: boolean }> = [];
    let compacted: boolean | undefined;
    db.compactIfSparse = async () => {
      let settled = false;
      const running = compact().finally(() => { settled = true; });
      do {
        during.push({
          search: answers(cg),
          callers: cg.getCallers(step).map((c) => c.node.id).sort(),
          indexing: cg.isIndexing(),
          locked: fs.existsSync(path.join(getCodeGraphDir(root), 'codegraph.lock')),
        });
        await new Promise((resolve) => setImmediate(resolve));
      } while (!settled);
      compacted = await running;
      return compacted;
    };

    await cg.sync();

    expect(compacted).toBe(true);
    expect(during.length).toBeGreaterThan(1);
    for (const answer of during) expect(answer).toEqual({ ...expected, indexing: true, locked: true });
  });

  it('keeps the event loop turning, so the watchdog keeps hearing from the process', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-compact-large-'));
    dirs.push(root);
    const dbPath = path.join(root, 'codegraph.db');
    const db = DatabaseConnection.initialize(dbPath);
    open.push(db);
    db.getDb().exec('CREATE TABLE ballast(x BLOB); CREATE TABLE filler(x BLOB)');
    db.getDb().exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64)
      INSERT INTO ballast SELECT zeroblob(1048576) FROM n;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64)
      INSERT INTO filler SELECT zeroblob(1048576) FROM n;
      DROP TABLE filler;
    `);

    let ticks = 0;
    // A real timer: whether the real event loop turns is what is asked.
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      await expect(db.compactIfSparse()).resolves.toBe(true);
    } finally {
      clearInterval(timer);
    }

    expect(ticks).toBeGreaterThan(5);
    expect(fs.statSync(dbPath).size).toBeLessThan(80 * 1024 * 1024);
  });
});
