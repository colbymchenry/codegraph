/**
 * A schema-less `codegraph.db` does not make a project initialized (#1895).
 *
 * `isInitialized()` used to accept any existing `.codegraph/codegraph.db`, so
 * an empty or table-less file in an ANCESTOR directory (an interrupted `init`,
 * a stray `touch`, a never-populated `$HOME/.codegraph/`) captured the upward
 * resolution of every project beneath it: the CLI and the MCP server operated
 * on the broken file instead of the project's own index, or instead of the
 * "not initialized" guidance. An initialized project is now one whose db
 * carries the codegraph schema.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';
import { removeDatabaseFiles } from '../src/db';
import { isInitialized, findNearestCodeGraphRoot, resolveServerRoot, planFrontload, hasSchemalessDb, hasForeignDbFile, getCodeGraphDir } from '../src/directory';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { ToolHandler } from '../src/mcp/tools';

// A configurable `fs`, so a test can watch which files the probe opens.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

function run(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 45_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    env: {
      ...process.env,
      CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_QUERY_POOL_SIZE: '0',
      CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_WATCHDOG: '1', NO_COLOR: '1',
      CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1',
    },
  });
  if (r.error) throw r.error;
  if (r.signal) throw new Error(`CodeGraph exited with ${r.signal}\n${r.stdout ?? ''}${r.stderr ?? ''}`);
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

/** A `.codegraph/codegraph.db` that exists but is not a codegraph index. */
function plantBrokenDb(dir: string, kind: 'empty' | 'no-tables' | 'garbage'): string {
  const cgDir = path.join(dir, '.codegraph');
  fs.mkdirSync(cgDir, { recursive: true });
  const dbPath = path.join(cgDir, 'codegraph.db');
  if (kind === 'empty') {
    fs.writeFileSync(dbPath, '');
  } else if (kind === 'garbage') {
    fs.writeFileSync(dbPath, 'x'.repeat(4096));
  } else {
    // A valid SQLite file with zero tables — what an interrupted init leaves.
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE t(x); DROP TABLE t;');
    db.close();
  }
  return dbPath;
}

async function indexProject(dir: string): Promise<void> {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.py'), 'def alpha(x):\n    return beta(x) + 1\n\ndef beta(x):\n    return x * 2\n');
  const cg = CodeGraph.initSync(dir);
  try {
    await cg.indexAll();
  } finally {
    cg.close();
  }
}

describe('a schema-less codegraph.db is not an initialized project (#1895)', () => {
  let tmp: string;
  let parent: string;
  let child: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-1895-')));
    parent = path.join(tmp, 'parent');
    child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['empty', 'no-tables', 'garbage'] as const)('isInitialized() rejects a %s codegraph.db', (kind) => {
    plantBrokenDb(parent, kind);
    expect(isInitialized(parent)).toBe(false);
    expect(findNearestCodeGraphRoot(child)).toBeNull();
    expect(resolveServerRoot(child).root).toBeNull();
    expect(planFrontload(child, 'how does alpha call beta').exploreRoot).toBeNull();
  });

  // Root ignores mode bits and Windows has no chmod-based directory permissions.
  const canDenyWrite = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.runIf(canDenyWrite)('fails OPEN: a WAL db in a directory we cannot open read-only is still initialized', async () => {
    // SQLite needs to create `-shm` to open a WAL database; with the directory
    // non-writable the read-only open throws. That is a database we cannot
    // inspect, not a schema-less one — it must keep resolving (#1913 review).
    await indexProject(parent);
    const src = path.join(parent, '.codegraph', 'codegraph.db');
    const other = path.join(tmp, 'other');
    fs.mkdirSync(path.join(other, '.codegraph'), { recursive: true });
    fs.copyFileSync(src, path.join(other, '.codegraph', 'codegraph.db'));
    const dir = path.join(other, '.codegraph');
    fs.chmodSync(dir, 0o555);
    try {
      expect(isInitialized(other)).toBe(true);
      expect(findNearestCodeGraphRoot(path.join(other, 'sub'))).toBe(other);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it('never opens the database through a descriptor of its own while this process holds it', async () => {
    // Closing any descriptor on a database file drops every POSIX lock the
    // process holds on it, including an open connection's (the MCP server
    // resolves projects through isInitialized on every call, as the writer).
    await indexProject(parent);
    const live = await CodeGraph.open(parent);
    const opened: string[] = [];
    const real = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(file));
      return (real as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    try {
      expect(isInitialized(parent)).toBe(true);
      expect(hasSchemalessDb(parent)).toBe(false);
      expect(hasForeignDbFile(parent)).toBe(false);
      expect(live.getNodesByKind('function').map((n) => n.name).sort()).toEqual(['alpha', 'beta']);
    } finally {
      spy.mockRestore();
      live.close();
    }
    expect(opened.filter((f) => path.basename(f).startsWith('codegraph.db'))).toEqual([]);
  });

  it('a real index still resolves upward from a subdirectory', async () => {
    await indexProject(parent);
    expect(isInitialized(parent)).toBe(true);
    expect(findNearestCodeGraphRoot(child)).toBe(parent);
    const r = run(child, ['status']);
    expect(r.status).toBe(0);
    expect(r.out).toContain(parent);
  });

  it('the cache follows the file: a db that gains its schema flips to initialized', async () => {
    plantBrokenDb(parent, 'no-tables');
    expect(isInitialized(parent)).toBe(false);
    await indexProject(parent); // repairs the file in place
    expect(isInitialized(parent)).toBe(true);
  });

  it('(a) an empty db in the parent does not hijack the initialized child', async () => {
    plantBrokenDb(parent, 'empty');
    await indexProject(child);
    expect(findNearestCodeGraphRoot(child)).toBe(child);
    expect(resolveServerRoot(child).root).toBe(child);

    const status = run(child, ['status']);
    expect(status.status).toBe(0);
    expect(status.out).toContain(child);
    expect(status.out).not.toMatch(/SQLITE_|not a database|no such table/i);

    const explore = run(child, ['explore', 'alpha']);
    expect(explore.status).toBe(0);
    expect(explore.out).toContain('alpha');
  });

  it('(a) a workspace container adopts its indexed sub-project even under a schema-less ancestor', async () => {
    // The issue's exact reproduction: ws/ has .git and no index, ws/sub is
    // indexed, and an ancestor of ws carries a zero-table db.
    plantBrokenDb(tmp, 'no-tables');
    const ws = path.join(tmp, 'ws');
    const sub = path.join(ws, 'sub');
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    await indexProject(sub);
    fs.writeFileSync(path.join(sub, 'pyproject.toml'), '[project]\nname = "sub"\nversion = "0.1"\n');
    const res = resolveServerRoot(ws);
    expect(res.root).toBe(sub);
    expect(res.viaSubScan).toBe(true);
  });

  it('(b) CLI: parent with a schema-less db, child not initialized → not-initialized guidance, never a SQLite error', () => {
    plantBrokenDb(parent, 'no-tables');
    const r = run(child, ['status']);
    expect(r.out).toMatch(/not initialized/i);
    expect(r.out).toContain('codegraph init');
    expect(r.out).not.toMatch(/SQLITE_|not a database|no such table/i);
  });

  it('(b) MCP: the handler returns success-shaped not-indexed guidance for the child', async () => {
    plantBrokenDb(parent, 'no-tables');
    const handler = new ToolHandler(null);
    const res = await handler.execute('codegraph_explore', { query: 'alpha', projectPath: child });
    expect(res.isError).toBeUndefined();
    const text = res.content.map((c: any) => c.text ?? '').join('\n');
    expect(text).toMatch(/isn't indexed|codegraph init/i);
    expect(text).not.toMatch(/SQLITE_|not a database|no such table/i);
  });

  it('(d) codegraph init in the directory with the broken file repairs it', () => {
    const dbPath = plantBrokenDb(parent, 'no-tables');
    fs.writeFileSync(path.join(parent, 'a.py'), 'def alpha():\n    return 1\n');
    const r = run(parent, ['init', '--yes']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('without the codegraph schema');
    expect(r.out).not.toContain('Already initialized');
    expect(isInitialized(parent)).toBe(true);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").get() as { c: number };
    db.close();
    expect(row.c).toBe(1);
  });

  const originalVersionTable = `
    CREATE TABLE schema_versions (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL,
      description TEXT
    );
    INSERT INTO schema_versions VALUES (1, 123456, 'Initial schema');
  `;

  function plantPartialSchema(sql: string): string {
    const dbPath = plantBrokenDb(parent, 'no-tables');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    return dbPath;
  }

  it('resumes init after an interruption immediately after SQLite recorded the first schema version', () => {
    const dbPath = plantPartialSchema(originalVersionTable);
    expect(isInitialized(parent)).toBe(false);
    fs.writeFileSync(path.join(parent, 'a.py'), 'def alpha():\n    return 1\n');

    const result = run(parent, ['init', '--yes']);

    expect(result.status, result.out).toBe(0);
    expect(isInitialized(parent)).toBe(true);
    const recovered = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT name FROM nodes WHERE kind = 'function'").all()).toEqual([{ name: 'alpha' }]);
      expect(recovered.prepare('SELECT applied_at FROM schema_versions WHERE version = 1').get()).toEqual({ applied_at: 123456 });
    } finally {
      recovered.close();
    }
  });

  it('can retry init when a SQLite reader blocks the switch to WAL', async () => {
    const dbPath = plantBrokenDb(parent, 'no-tables');
    fs.writeFileSync(path.join(parent, 'a.py'), 'def alpha():\n    return 1\n');
    let reader: DatabaseSync | undefined;
    const exec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!reader && sql === 'PRAGMA journal_mode = WAL') {
        reader = new DatabaseSync(dbPath, { readOnly: true });
        reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema;');
      }
      return exec.call(this, sql);
    });
    try {
      expect(() => CodeGraph.initSync(parent)).toThrow(/database is locked/i);
    } finally {
      spy.mockRestore();
      reader?.close();
    }

    expect(isInitialized(parent)).toBe(false);
    const result = run(parent, ['init', '--yes']);
    expect(result.status, result.out).toBe(0);
    const recovered = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT name FROM nodes WHERE kind = 'function'").all()).toEqual([{ name: 'alpha' }]);
    } finally {
      recovered.close();
    }
  });

  it.each([
    ['unrelated tables', `${originalVersionTable} CREATE TABLE other(value); INSERT INTO other VALUES ('keep me');`],
    ['an unrecognized schema version', `${originalVersionTable} INSERT INTO schema_versions VALUES (999, 123456, 'Other application');`],
    ['an unrelated version table', "CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, text TEXT); INSERT INTO schema_versions VALUES (1, 'keep me');"],
    ['a nullable column with a similar type name', originalVersionTable.replace('INTEGER NOT NULL', 'INTEGERNOTNULL')],
    ['a fractional timestamp', `${originalVersionTable} UPDATE schema_versions SET applied_at = 123456.5;`],
    ['a schema version beyond the safe integer range', `${originalVersionTable} UPDATE schema_versions SET version = 9223372036854775807;`],
    ['an application ID', 'PRAGMA application_id = 12345;'],
  ])('preserves a SQLite file containing %s', (_description, sql) => {
    const dbPath = plantPartialSchema(sql);
    const contents = fs.readFileSync(dbPath);
    const result = run(parent, ['init', '--yes']);

    expect(result.status, result.out).toBe(1);
    expect(result.out).toMatch(/could not verify.*move it aside/i);
    expect(fs.readFileSync(dbPath)).toEqual(contents);
  });

  it('(d) an empty file is repaired too; a file that is not SQLite is refused with guidance and left alone', () => {
    plantBrokenDb(parent, 'empty');
    fs.writeFileSync(path.join(parent, 'a.py'), 'def alpha():\n    return 1\n');
    const empty = run(parent, ['init', '--yes']);
    expect(empty.status).toBe(0);
    expect(empty.out).toContain('without the codegraph schema');
    expect(isInitialized(parent)).toBe(true);

    for (const bytes of ['x'.repeat(4096), 'hello']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-1895-foreign-'));
      try {
        const cgDir = path.join(dir, '.codegraph');
        fs.mkdirSync(cgDir);
        const dbPath = path.join(cgDir, 'codegraph.db');
        fs.writeFileSync(dbPath, bytes);
        fs.writeFileSync(path.join(dir, 'a.py'), 'def alpha():\n    return 1\n');
        const r = run(dir, ['init', '--yes']);
        expect(r.status).toBe(1);
        expect(r.out).toContain('is not a SQLite database');
        expect(r.out).not.toContain('rebuilding');
        expect(r.out).not.toContain('file is not a database');
        // Nothing is deleted or rewritten behind the user's back.
        expect(fs.readFileSync(dbPath, 'utf-8')).toBe(bytes);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('codegraph index with an explicit project path', () => {
  const timeout = 60_000;
  const graphNames = 'SELECT name FROM nodes WHERE kind = \'function\' ORDER BY name';
  const originalGraph = [{ name: 'alpha' }, { name: 'beta' }];
  let root: string;
  let project: string;
  let indexDir: string;
  let dbPath: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-index-inspection-')));
    project = path.join(root, process.platform === 'win32' ? 'project % #' : 'project % # ?');
    indexDir = getCodeGraphDir(project);
    dbPath = path.join(indexDir, 'codegraph.db');
    fs.mkdirSync(project);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function prepareGraph() {
    await indexProject(project);
    fs.writeFileSync(path.join(project, 'src', 'a.py'), 'def replacement():\n    return 42\n');
  }

  function readRows(sql: string) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }

  function databaseIdentity() {
    const stat = fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false });
    return stat && { dev: stat.dev, ino: stat.ino };
  }

  function expectReleasedLocks() {
    expect.soft(fs.readdirSync(indexDir).filter(name => /^(?:writer\.pid|rebuild\.pid|codegraph\.lock)(?:\.|$)/i.test(name))).toEqual([]);
  }

  function expectRefusal(result: ReturnType<typeof run>, identity: ReturnType<typeof databaseIdentity>) {
    expect.soft(result.status, result.out).toBe(1);
    expect.soft(result.out).not.toMatch(/\bDone\b/);
    expect.soft(result.out).toMatch(/could not rebuild the index/i);
    expect.soft(result.out).toMatch(/check access and retry/i);
    expect.soft(result.out).toMatch(/stop all writers.*move .* aside.*codegraph init/i);
    expect.soft(result.out).toContain(indexDir);
    expect.soft(result.out).not.toMatch(/(?:delete|remove) the .*directory|--force/i);
    expect.soft(databaseIdentity()).toEqual(identity);
    expectReleasedLocks();
  }

  it.each([
    ['rollback journal', 'delete', 'EXCLUSIVE'],
    ['WAL', 'wal', 'IMMEDIATE'],
  ] as const)('preserves a committed graph while a %s write transaction is active', async (_label, mode, lock) => {
    await prepareGraph();
    expect(readRows(graphNames)).toEqual(originalGraph);
    const db = new DatabaseSync(dbPath);
    let result: ReturnType<typeof run>;
    const identity = databaseIdentity();
    let committedName = 'alpha';
    try {
      expect(db.prepare(`PRAGMA journal_mode = ${mode}`).get()).toEqual({ journal_mode: mode });
      if (mode === 'wal') {
        db.exec('PRAGMA wal_autocheckpoint = 0');
        committedName = 'committedWal';
        expect(db.prepare("UPDATE nodes SET name = ? WHERE name = 'alpha'").run(committedName).changes).toBe(1);
        expect(fs.statSync(dbPath + '-wal').size).toBeGreaterThan(32);
      }
      db.exec(`BEGIN ${lock}`);
      try {
        expect(db.prepare("UPDATE nodes SET name = 'uncommitted' WHERE name = ?").run(committedName).changes).toBe(1);
        result = run(root, ['index', project]);
      } finally {
        expect.soft(() => db.exec('ROLLBACK')).not.toThrow();
      }
    } finally {
      db.close();
    }
    expectRefusal(result, identity);
    expect.soft(readRows(graphNames)).toEqual(mode === 'wal'
      ? [{ name: 'beta' }, { name: committedName }]
      : originalGraph);
  }, timeout);

  const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.runIf(canDenyAccess).each([
    ['unreadable', 0o000],
    ['unwritable', 0o444],
  ] as const)('preserves an %s graph in a writable index directory', async (label, deniedMode) => {
    await prepareGraph();
    expect(readRows(graphNames)).toEqual(originalGraph);
    fs.accessSync(indexDir, fs.constants.W_OK);
    const identity = databaseIdentity();
    const mode = fs.statSync(dbPath).mode & 0o777;
    fs.chmodSync(dbPath, deniedMode);
    let result: ReturnType<typeof run>;
    try {
      if (label === 'unwritable') fs.accessSync(dbPath, fs.constants.R_OK);
      const deniedAccess = label === 'unreadable' ? fs.constants.R_OK : fs.constants.W_OK;
      expect(() => fs.accessSync(dbPath, deniedAccess)).toThrow();
      result = run(root, ['index', project]);
    } finally {
      if (fs.existsSync(dbPath)) fs.chmodSync(dbPath, mode);
    }
    expectRefusal(result, identity);
    expect.soft(readRows(graphNames)).toEqual(originalGraph);
  }, timeout);

  it('preserves an independent SQLite database with a nodes table', () => {
    fs.mkdirSync(indexDir);
    fs.writeFileSync(path.join(project, 'a.py'), 'def replacement():\n    return 42\n');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE nodes (name TEXT); INSERT INTO nodes VALUES ('independent data')");
    } finally {
      db.close();
    }
    const identity = databaseIdentity();
    const result = run(root, ['index', project]);
    expectRefusal(result, identity);
    expect.soft(readRows('SELECT name FROM nodes')).toEqual([{ name: 'independent data' }]);
  }, timeout);

  it.each(['missing', 'replaced'] as const)('refuses a database that is %s after schema inspection', async (change) => {
    await prepareGraph();
    const oldDb = path.join(indexDir, 'original.db');
    const replacementDb = path.join(indexDir, 'replacement.db');
    if (change === 'replaced') {
      fs.copyFileSync(dbPath, replacementDb);
      const db = new DatabaseSync(replacementDb);
      try {
        db.exec("UPDATE nodes SET name = 'differentGraph' WHERE name = 'alpha'");
      } finally {
        db.close();
      }
    }

    let changed = false;
    const close = DatabaseSync.prototype.close;
    const probe = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      close.call(this);
      if (changed || !fs.existsSync(path.join(indexDir, 'codegraph.lock'))) return;
      changed = true;
      fs.renameSync(dbPath, oldDb);
      if (change === 'replaced') fs.renameSync(replacementDb, dbPath);
    });
    try {
      await expect(CodeGraph.recreate(project).then(cg => cg.close())).rejects.toThrow(/database .*changed/i);
    } finally {
      probe.mockRestore();
    }
    expect(changed).toBe(true);
    expectReleasedLocks();
    if (change === 'replaced') {
      expect(readRows(graphNames)).toEqual([{ name: 'beta' }, { name: 'differentGraph' }]);
      fs.rmSync(dbPath);
    }
    expect(fs.existsSync(dbPath)).toBe(false);
    fs.renameSync(oldDb, dbPath);
    expect(readRows(graphNames)).toEqual(originalGraph);
  }, timeout);

  it('rechecks the database after a Windows removal retry', async () => {
    await prepareGraph();
    const oldDb = path.join(indexDir, 'original.db');
    const replacementDb = path.join(indexDir, 'replacement.db');
    fs.copyFileSync(dbPath, replacementDb);
    const replacement = fs.statSync(replacementDb, { bigint: true });
    const remove = fs.rmSync;
    let attempts = 0;
    const unlink = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === dbPath && ++attempts === 1) {
        fs.renameSync(dbPath, oldDb);
        fs.renameSync(replacementDb, dbPath);
        throw Object.assign(new Error('The database is in use'), { code: 'EBUSY' });
      }
      remove(file, options);
    });

    // Exercise the Windows retry logic without depending on file sharing
    // behavior or scheduling a competing process.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      expect(() => removeDatabaseFiles(dbPath, { heldRetryMs: 1_000, verifyReplacement: true }))
        .toThrow(/database .*changed/i);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      unlink.mockRestore();
    }
    expect(attempts).toBe(1);
    expect(databaseIdentity()).toEqual({ dev: replacement.dev, ino: replacement.ino });
    expect(readRows(graphNames)).toEqual(originalGraph);
  }, timeout);

  it('preserves committed WAL data when the main database cannot be removed', async () => {
    await prepareGraph();
    const identity = databaseIdentity();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE nodes SET name = 'committedWal' WHERE name = 'alpha'");
      const walSize = fs.statSync(dbPath + '-wal').size;
      expect(walSize).toBeGreaterThan(32);

      const remove = fs.rmSync;
      const probe = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
        if (file === dbPath) throw Object.assign(new Error('Could not remove database file'), { code: 'EIO' });
        remove(file, options);
      });
      try {
        await expect(CodeGraph.recreate(project).then(cg => cg.close())).rejects.toThrow(/check access and retry/i);
        expect(probe.mock.calls.map(([file]) => file)).not.toContain(dbPath + '-wal');
        expect(probe.mock.calls.map(([file]) => file)).not.toContain(dbPath + '-shm');
      } finally {
        probe.mockRestore();
      }
      expect(databaseIdentity()).toEqual(identity);
      expect(fs.statSync(dbPath + '-wal').size).toBe(walSize);
      expect(readRows(graphNames)).toEqual([{ name: 'beta' }, { name: 'committedWal' }]);
      expectReleasedLocks();
    } finally {
      db.close();
    }
    expect(readRows(graphNames)).toEqual([{ name: 'beta' }, { name: 'committedWal' }]);
  }, timeout);

  // The layout a later version writes: edges and references live in other
  // tables, and `edges` and `unresolved_refs` are views.
  function execSql(sql: string) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }

  function plantLaterLayoutWithoutItsTables() {
    fs.mkdirSync(indexDir);
    fs.writeFileSync(path.join(project, 'a.py'), 'def replacement():\n    return 42\n');
    execSql(`
      CREATE TABLE schema_versions (version, applied_at);
      CREATE TABLE nodes (num, id, kind, name, qualified_name, file_path, start_line);
      CREATE TABLE files (path, content_hash, indexed_at);
      CREATE VIEW edges AS SELECT 1 AS source, 2 AS target, 'calls' AS kind;
      CREATE VIEW unresolved_refs AS SELECT 1 AS from_node_id, 'x' AS reference_name, 'calls' AS reference_kind;
    `);
  }

  function addLaterTables() {
    execSql(`
      CREATE TABLE edge_rows (source, target, kind);
      CREATE TABLE unresolved_ref_rows (from_node, name_id, reference_kind);
      CREATE TABLE ref_names (reference_name);
    `);
  }

  it('rebuilds an index a later version wrote, but not one without its tables', () => {
    plantLaterLayoutWithoutItsTables();
    const identity = databaseIdentity();
    expectRefusal(run(root, ['index', project]), identity);

    addLaterTables();
    const result = run(root, ['index', project]);
    expect(result.status, result.out).toBe(0);
    expect(readRows(graphNames)).toEqual([{ name: 'replacement' }]);
    expect(readRows("SELECT type FROM sqlite_master WHERE name = 'edges'")).toEqual([{ type: 'table' }]);
    expectReleasedLocks();
  }, timeout);

  it.each([
    ['without `files`', 'DROP TABLE files'],
    ['without `ref_names`', 'DROP TABLE ref_names'],
  ])('uninit refuses a later layout %s', (_label, drop) => {
    plantLaterLayoutWithoutItsTables();
    addLaterTables();
    execSql(drop);
    const identity = databaseIdentity();
    const result = run(root, ['uninit', '--force', project]);
    expect(result.status, result.out).toBe(1);
    expect(result.out).toMatch(/could not verify .* removal cancelled/i);
    expect(databaseIdentity()).toEqual(identity);
  }, timeout);

  it('uninit removes an index a later version wrote, but not one without its tables', () => {
    plantLaterLayoutWithoutItsTables();
    const refused = run(root, ['uninit', '--force', project]);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toMatch(/could not verify .* removal cancelled/i);
    expect(fs.existsSync(dbPath)).toBe(true);

    addLaterTables();
    const result = run(root, ['uninit', '--force', project]);
    expect(result.status, result.out).toBe(0);
    expect(fs.existsSync(indexDir)).toBe(false);
  }, timeout);

  it('rebuilds a healthy graph from the current source', async () => {
    await prepareGraph();
    expect(readRows(graphNames)).toEqual(originalGraph);
    const result = run(root, ['index', project]);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toMatch(/\bDone\b/);
    expect(readRows(graphNames)).toEqual([{ name: 'replacement' }]);
    expectReleasedLocks();
  }, timeout);
});
