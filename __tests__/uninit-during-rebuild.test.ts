import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { getWriterPidPath, holdIndexForRemoval, readWriterLock, tryAcquireWriterLock } from '../src/mcp/writer-lock';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
const preload = path.join(__dirname, 'fixtures/uninit-rebuild-barriers.cjs');
const labels = ['bulk', 'claim', 'cleanup', 'rmdir'];
const source = 'export function projectEntry() { return dependency(); }\nexport function dependency() { return 42; }\n';
const deadPid = 2_147_483_000;
const timeout = 10_000;
let root: string;
let project: string;
let signals: string;
let indexName: string;
let children: ReturnType<typeof start>[];

function indexDir(cwd: string) {
  return path.join(cwd, indexName);
}

function start(cwd: string, args: string[], mode?: 'bulk' | 'claim' | 'probe' | 'server' | 'cleanup' | 'busy' | 'temp-collision') {
  const cli = spawn(process.execPath, [
    ...WASM_RUNTIME_FLAGS, ...(mode ? ['--require', preload] : []), bin, ...args,
  ], {
    cwd,
    env: {
      ...process.env,
      CODEGRAPH_DIR: indexName, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_QUERY_POOL_SIZE: '0',
      CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_WATCHDOG: '1', NO_COLOR: '1',
      GIT_CEILING_DIRECTORIES: root,
      // Run the real bulk load with a tiny fixture and keep resolution on the main thread.
      CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1',
      UNINIT_REBUILD_MODE: mode, UNINIT_REBUILD_SIGNALS: signals, UNINIT_REBUILD_DIR: indexDir(cwd),
    },
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let error: Error | undefined;
  let closed = false;
  cli.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  cli.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  cli.stdin.on('error', () => {});
  cli.once('error', err => { error = err; });
  cli.once('close', () => { closed = true; });
  const child = { cli, stdout: () => stdout, output: () => stdout + stderr, error: () => error, closed: () => closed };
  children.push(child);
  return child;
}

type Run = ReturnType<typeof start>;

async function waitFor(predicate: () => boolean, description: string, run?: Run, budget = timeout) {
  const deadline = Date.now() + budget;
  while (!predicate()) {
    if (run?.closed() || Date.now() >= deadline) {
      throw new Error(`Did not reach ${description}\n${run?.output() ?? ''}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function finish(run: Run, budget = timeout) {
  try {
    await waitFor(run.closed, 'process exit', run, budget);
  } catch (error) {
    run.cli.kill('SIGKILL');
    throw error;
  }
  if (run.error()) throw run.error();
  return { status: run.cli.exitCode, out: run.output() };
}

function seen(label: string) {
  return fs.existsSync(path.join(signals, label));
}

function release(label: string) {
  fs.writeFileSync(path.join(signals, 'release-' + label), '');
}

async function init(cwd = project, contents = source) {
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'app.ts'), contents);
  const result = await finish(start(cwd, ['init', '--yes']));
  expect(result.status, result.out).toBe(0);
}

function edgeIndexes() {
  const file = path.join(indexDir(project), 'codegraph.db');
  if (!fs.existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edges' AND sql IS NOT NULL ORDER BY name"
    ).all();
  } finally {
    db.close();
  }
}

function readSlot(name: string) {
  const file = path.join(indexDir(project), name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
}

async function searched(name = 'projectEntry') {
  const run = start(project, ['query', name, '--json']);
  const result = await finish(run);
  expect(result.status, result.out).toBe(0);
  const hits = JSON.parse(run.stdout()) as { node: { name: string } }[];
  expect(hits.some(hit => hit.node.name === name), result.out).toBe(true);
}

// Ignore the echoed fixture path when checking the CLI's instructions.
function instructions(output: string) {
  const normalizedRoot = root.replaceAll('\\', '/');
  const escapedRoot = normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return output.replaceAll('\\', '/').replace(new RegExp(escapedRoot, process.platform === 'win32' ? 'gi' : 'g'), '<project>');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uninit-retry-rebuild-')));
  project = path.join(root, 'project');
  signals = path.join(root, 'signals');
  fs.mkdirSync(project);
  fs.mkdirSync(signals);
  indexName = '.codegraph';
  children = [];
});

afterEach(async () => {
  for (const label of labels) release(label);
  for (const { cli } of children) cli.stdin.end();
  try {
    await waitFor(() => children.every(run => run.closed()), 'child cleanup', undefined, 2_000);
  } catch {
    for (const run of children) if (!run.closed()) run.cli.kill('SIGKILL');
    await waitFor(() => children.every(run => run.closed()), 'terminated child cleanup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

const force = ['uninit', '--force'];

it.each([
  ['a nodes table', ''],
  ['matching core table names', `
    CREATE TABLE schema_versions (revision TEXT);
    CREATE TABLE files (filename TEXT);
    CREATE TABLE edges (origin TEXT, destination TEXT);
    CREATE TABLE unresolved_refs (label TEXT);
  `],
])('preserves a foreign SQLite database with %s', async (_description, otherTables) => {
  indexName = '.codegraph-custom';
  const parent = project;
  await init(parent, 'export function parentEntry() { return 0; }\n');
  const parentDatabase = path.join(indexDir(parent), 'codegraph.db');
  const parentBefore = fs.readFileSync(parentDatabase);
  project = path.join(parent, 'child');
  const directory = indexDir(project);
  fs.mkdirSync(directory, { recursive: true });
  const database = path.join(directory, 'codegraph.db');
  const sqlite = new DatabaseSync(database);
  try {
    sqlite.exec(`
      CREATE TABLE nodes (label TEXT);
      INSERT INTO nodes VALUES ('foreign data');
      ${otherTables}
    `);
  } finally {
    sqlite.close();
  }
  fs.writeFileSync(path.join(directory, 'notes.txt'), 'unrelated notes\r\n');
  fs.writeFileSync(path.join(directory, 'codegraph.lock'), String(deadPid));
  fs.writeFileSync(path.join(directory, 'rebuild.pid'), JSON.stringify({ pid: deadPid, mode: 'rebuild' }));
  fs.writeFileSync(path.join(directory, 'writer.pid'), JSON.stringify({ pid: deadPid, mode: 'direct' }));

  const snapshot = () => fs.readdirSync(directory).sort().map(name => [
    name, fs.readFileSync(path.join(directory, name)),
  ]);
  const before = snapshot();
  const result = await finish(start(project, force));

  expect.soft(result.status, result.out).toBe(1);
  expect.soft(result.out).toMatch(/could not verify.*CodeGraph index/i);
  expect.soft(instructions(result.out), result.out).not.toMatch(/retry/i);
  expect(fs.readFileSync(parentDatabase)).toEqual(parentBefore);
  expect(fs.existsSync(directory)).toBe(true);
  expect(snapshot()).toEqual(before);
});

it('preserves an index whose schema changes in place before the removal claim', async () => {
  await init();
  const directory = indexDir(project);
  const database = path.join(directory, 'codegraph.db');
  const notes = path.join(directory, 'notes.txt');
  fs.writeFileSync(notes, 'keep these notes');
  const inode = fs.statSync(database, { bigint: true }).ino;
  const uninit = start(project, force, 'claim');
  await waitFor(() => seen('claim'), 'removal about to claim its slot', uninit);

  const sqlite = new DatabaseSync(database);
  try {
    sqlite.exec('DROP TABLE unresolved_refs');
  } finally {
    sqlite.close();
  }
  expect(fs.statSync(database, { bigint: true }).ino).toBe(inode);
  const before = fs.readFileSync(database);
  release('claim');
  const result = await finish(uninit);

  expect.soft(result.status, result.out).toBe(1);
  expect.soft(result.out).toMatch(/could not verify.*CodeGraph index/i);
  expect.soft(instructions(result.out), result.out).not.toMatch(/retry/i);
  expect(fs.readFileSync(database)).toEqual(before);
  expect(fs.readFileSync(notes, 'utf8')).toBe('keep these notes');
  expect(readSlot('rebuild.pid')).toBeUndefined();
  expect(readSlot('codegraph.lock')).toBeUndefined();
});

it.each(['init', 'index', 'index before the removal claim'] as const)(
  'refuses uninit during %s before opening SQLite for writes', async scenario => {
    const first = scenario === 'init';
    const race = scenario === 'index before the removal claim';
    if (first) fs.writeFileSync(path.join(project, 'app.ts'), source);
    else await init();

    const uninit = race ? start(project, force, 'claim') : undefined;
    if (uninit) {
      await waitFor(() => seen('claim'), 'removal about to claim its slot', uninit);
    }
    const builder = start(project, first ? ['init', '--yes'] : ['index', '--quiet'], 'bulk');
    await waitFor(() => seen('bulk'), 'dropped bulk edge indexes', builder);
    const dropped = edgeIndexes();
    const lease = readSlot('rebuild.pid');
    expect(JSON.parse(lease!).pid).toBe(builder.cli.pid);
    expect(dropped?.length).toBeGreaterThan(0);

    release('claim');
    const result = await finish(uninit ?? start(project, force, 'probe'));
    const after = { indexes: edgeIndexes(), lease: readSlot('rebuild.pid'), writable: seen('writable') };
    release('bulk');
    const built = await finish(builder);

    expect(result.status, result.out).toBe(1);
    expect(instructions(result.out), result.out).toMatch(/retry/i);
    expect(instructions(result.out).match(/\bretry\b/gi), result.out).toHaveLength(1);
    expect(after).toEqual({ indexes: dropped, lease, writable: false });
    if (race) expect(seen('writer-after-claim')).toBe(false);
    expect(built.status, built.out).toBe(0);
    expect(edgeIndexes()?.length).toBeGreaterThan(dropped!.length);
    await searched();
    const retry = await finish(start(project, force));
    expect(retry.status, retry.out).toBe(0);
    expect(fs.existsSync(indexDir(project))).toBe(false);
  },
  60_000,
);

it('does not acquire the removal slot when the user cancels', async () => {
  await init();
  const uninit = start(project, ['uninit'], 'claim');
  await waitFor(() => uninit.stdout().includes('Continue?'), 'confirmation prompt', uninit);
  uninit.cli.stdin.end('n\n');
  const result = await finish(uninit);
  expect(result.status, result.out).toBe(0);
  expect(result.out).toContain('Cancelled');
  expect(seen('claim')).toBe(false);
  await searched();
});

it.each([deadPid, 0])('removes an initialized index with stale lease PID %s', async pid => {
  await init();
  const record = JSON.stringify({ pid, mode: 'rebuild', startedAt: 1 }) + '\r\n';
  for (const file of ['writer.pid', 'rebuild.pid']) fs.writeFileSync(path.join(indexDir(project), file), record);
  const result = await finish(start(project, force));
  expect(result.status, result.out).toBe(0);
  expect(fs.existsSync(indexDir(project))).toBe(false);
});

it.runIf(process.platform !== 'win32').each([
  'writer.pid', 'rebuild.pid', 'rebuild.pid.break', 'codegraph.lock', 'codegraph.lock.break',
])('finishes promptly when %s is a FIFO', async name => {
  await init();
  const dir = indexDir(project);
  if (name.endsWith('.break')) {
    const slot = name.slice(0, -'.break'.length);
    const record = slot === 'rebuild.pid' ? JSON.stringify({ pid: deadPid, mode: 'rebuild' }) : String(deadPid);
    fs.writeFileSync(path.join(dir, slot), record);
  }
  execFileSync('mkfifo', [path.join(dir, name)], { timeout: 2_000 });
  const result = await finish(start(project, force), 4_000);
  if (result.status === 0) {
    expect(fs.existsSync(dir), result.out).toBe(false);
  } else {
    expect(result.status, result.out).toBe(1);
    expect(instructions(result.out), result.out).toMatch(/retry/i);
    expect(instructions(result.out).match(/\bretry\b/gi), result.out).toHaveLength(1);
    expect(fs.lstatSync(path.join(dir, name)).isFIFO()).toBe(true);
    expect(edgeIndexes()?.length).toBeGreaterThan(1);
  }
});

it('removes an index containing a long path under a custom data directory', async () => {
  indexName = '.cg';
  await init();
  let nested = indexDir(project);
  const maxLength = process.platform === 'linux' ? 4_071 : 1_001;
  while (Buffer.byteLength(nested) + 1 < maxLength) {
    const componentLength = Math.min(150, maxLength - Buffer.byteLength(nested) - 1);
    nested = path.join(nested, 'd'.repeat(componentLength));
  }
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'item'), 'data');
  try {
    const result = await finish(start(project, force));
    expect(result.status, result.out).toBe(0);
    expect(fs.readdirSync(project)).toEqual(['app.ts']);
  } finally {
    // Let fixture teardown reach a long path if deletion detached it and then failed.
    const left = fs.readdirSync(project, { withFileTypes: true }).filter(entry => entry.isDirectory());
    if (left.length === 1 && left[0]!.name !== indexName) {
      fs.renameSync(path.join(project, left[0]!.name), indexDir(project));
    }
  }
});

it('only removes a linked data directory and releases its target lease', async () => {
  const original = path.join(root, 'original');
  await init(original);
  const target = indexDir(original);
  const database = path.join(target, 'codegraph.db');
  const before = fs.readFileSync(database);
  fs.symlinkSync(target, indexDir(project), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await finish(start(project, force));
  expect(result.status, result.out).toBe(0);
  expect(fs.lstatSync(indexDir(project), { throwIfNoEntry: false })).toBeUndefined();
  expect(fs.readFileSync(database)).toEqual(before);
  expect(fs.existsSync(path.join(target, 'rebuild.pid'))).toBe(false);
});

async function rpc(server: Run, id: number, method: string, params: object) {
  server.cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  let response: { id?: number; result?: unknown; error?: unknown } | undefined;
  await waitFor(() => {
    for (const line of server.stdout().split('\n').slice(0, -1)) {
      try {
        const message = JSON.parse(line) as NonNullable<typeof response>;
        if (message.id === id) {
          response = message;
          return true;
        }
      } catch { /* Only complete JSON-RPC messages count. */ }
    }
    return false;
  }, `MCP response ${id}`, server);
  expect(response?.error, server.output()).toBeUndefined();
  expect(response?.result, server.output()).toBeDefined();
  return JSON.stringify(response?.result);
}

it.each(['direct', 'fallback'] as const)(
  'preserves the %s server and the project it serves', async mode => {
    const parent = project;
    await init(parent, 'export function parentEntry() { return 0; }\n');
    project = path.join(parent, 'nested');
    await init();

    // An explicitly opened child gets a fallback writer in the parent session.
    const served = mode === 'direct' ? project : parent;
    const server = start(served, ['serve', '--mcp', '--no-watch', '--path', served]);
    await rpc(server, 1, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' },
    });
    server.cli.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const search = (id: number, query: string) => rpc(server, id, 'tools/call', {
      name: 'codegraph_search', arguments: { query, ...(mode === 'fallback' ? { projectPath: project } : {}) },
    });
    expect(await search(2, 'projectEntry')).toContain('app.ts');
    expect(JSON.parse(readSlot('writer.pid')!)).toMatchObject({ mode, pid: server.cli.pid });

    const uninit = start(project, force, 'server');
    await waitFor(() => seen('claim') || uninit.closed(), 'removal claim or early refusal', uninit);
    if (seen('claim')) {
      // A new, live removal marker must never make an MCP writer step aside.
      expect(await search(3, 'projectEntry')).toContain('app.ts');
      release('claim');
    }
    const result = await finish(uninit);
    expect(result.status, result.out).toBe(1);
    expect(instructions(result.out), result.out).toMatch(/retry/i);
    expect(instructions(result.out).match(/\bretry\b/gi), result.out).toHaveLength(1);
    expect(seen('writable')).toBe(false);
    expect(readSlot('rebuild.pid')).toBeUndefined();
    expect(JSON.parse(readSlot('writer.pid')!)).toMatchObject({ mode, pid: server.cli.pid });
    expect(await search(4, 'projectEntry')).toContain('app.ts');
    expect(await search(5, 'parentEntry')).not.toContain('app.ts');
  },
  60_000,
);

it.each(['existing', 'new'] as const)(
  'handles a removal marker published during the %s writer claim', ownership => {
    const writerPath = getWriterPidPath(project);
    const removalPath = getWriterPidPath(project, 'rebuild.pid');
    const marker = { pid: process.pid, mode: 'uninit', startedAt: 1, ready: false };
    // A retry can make the same PID, mode and timestamp as its original claim.
    vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
      const existing = ownership === 'existing' ? tryAcquireWriterLock(project, 'fallback') : undefined;
      const link = fs.linkSync;
      const publish = vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        if (destination === writerPath) fs.writeFileSync(removalPath, JSON.stringify(marker), { flag: 'wx' });
        return link(source, destination);
      });
      expect(existing?.kind).toBe(ownership === 'existing' ? 'acquired' : undefined);
      const result = tryAcquireWriterLock(project, 'fallback');
      expect(publish).toHaveBeenCalledWith(`${writerPath}.${process.pid}.tmp`, writerPath);
      expect(readWriterLock(project, 'rebuild.pid')).toEqual(marker);
      if (existing?.kind === 'acquired') {
        expect(readWriterLock(project)).toEqual(existing.info);
        expect(result).toEqual(existing);
      } else {
        expect(readWriterLock(project)).toBeNull();
        expect(result).toEqual({ kind: 'taken', existing: marker, pidPath: writerPath });
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each(['deleted', 'replaced', 'marker unreadable'] as const)(
  'refuses a fresh writer claim during the removal check (%s)', scenario => {
    const writerPath = getWriterPidPath(project);
    const removalPath = getWriterPidPath(project, 'rebuild.pid');
    const replacement = scenario === 'replaced'
      ? { pid: process.ppid, mode: 'fallback', startedAt: 1, ready: false }
      : null;
    const link = fs.linkSync;
    const open = fs.openSync;
    let finishRemoval: (() => void) | undefined;
    let reachedPostcheck = false;
    try {
      vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        if (destination !== writerPath) return link(source, destination);
        const releaseRemoval = holdIndexForRemoval(path.dirname(writerPath));
        link(source, destination);
        finishRemoval = () => {
          fs.unlinkSync(writerPath);
          if (replacement) fs.writeFileSync(writerPath, JSON.stringify(replacement), { flag: 'wx' });
          releaseRemoval();
        };
      });
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === removalPath && finishRemoval && !reachedPostcheck) {
          reachedPostcheck = true;
          if (scenario === 'marker unreadable') throw Object.assign(new Error('Cannot read marker'), { code: 'EIO' });
          // Removal has already checked for a writer. It can finish even if the
          // fresh writer reads its own slot before looking for the marker.
          finishRemoval();
        }
        return open(file, flags, mode);
      });
      const result = tryAcquireWriterLock(project, 'fallback');
      expect(reachedPostcheck).toBe(true);
      expect(result).toEqual({ kind: 'taken', existing: replacement, pidPath: writerPath });
      if (replacement) expect(fs.readFileSync(writerPath, 'utf8')).toBe(JSON.stringify(replacement));
      else expect(fs.existsSync(writerPath)).toBe(false);
      expect(fs.existsSync(removalPath)).toBe(scenario === 'marker unreadable');
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each(['deleted', 'replaced'] as const)(
  'refuses a surviving fresh writer when its database is %s by removal', outcome => {
    const writerPath = getWriterPidPath(project);
    const directory = path.dirname(writerPath);
    const database = path.join(directory, 'codegraph.db');
    const replacement = path.join(project, 'replacement.db');
    fs.mkdirSync(directory);
    const original = new DatabaseSync(database);
    original.exec('CREATE TABLE original (value TEXT)');
    original.close();
    if (outcome === 'replaced') {
      const next = new DatabaseSync(replacement);
      next.exec('CREATE TABLE replacement (value TEXT)');
      next.close();
    }
    const link = fs.linkSync;
    let survivedRemoval = false;
    try {
      vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        if (destination !== writerPath) return link(source, destination);
        const releaseRemoval = holdIndexForRemoval(directory);
        const names = fs.readdirSync(directory);
        link(source, destination);
        // The remover deletes the entries it saw before writer.pid appeared.
        for (const name of names) {
          if (name !== 'rebuild.pid') fs.unlinkSync(path.join(directory, name));
        }
        releaseRemoval();
        if (outcome === 'replaced') fs.renameSync(replacement, database);
        survivedRemoval = fs.existsSync(writerPath);
      });
      const result = tryAcquireWriterLock(project, 'fallback');
      expect(survivedRemoval).toBe(true);
      expect(result).toEqual({ kind: 'taken', existing: null, pidPath: writerPath });
      expect(fs.existsSync(writerPath)).toBe(false);
      expect(fs.existsSync(getWriterPidPath(project, 'rebuild.pid'))).toBe(false);
      if (outcome === 'replaced') {
        const next = new DatabaseSync(database, { readOnly: true });
        try {
          expect(next.prepare('SELECT * FROM replacement').all()).toEqual([]);
        } finally {
          next.close();
        }
      } else {
        expect(fs.existsSync(database)).toBe(false);
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it('holds the removal slot through cleanup and preserves an init before the final directory removal', async () => {
  await init();
  const dir = indexDir(project);
  fs.writeFileSync(path.join(dir, 'cleanup-sentinel'), 'old data');
  const uninit = start(project, force, 'cleanup');
  await waitFor(() => seen('cleanup'), 'deletion of old data', uninit);
  const marker = readSlot('rebuild.pid');
  expect(marker, uninit.output()).toBeDefined();
  expect(JSON.parse(marker!), uninit.output()).toMatchObject({ pid: uninit.cli.pid });
  expect(JSON.parse(marker!).mode).not.toBe('rebuild');
  release('cleanup');
  await waitFor(() => seen('rmdir'), 'final directory removal', uninit);
  expect(fs.readdirSync(dir)).toEqual([]);

  fs.writeFileSync(path.join(project, 'app.ts'), source.replace('projectEntry', 'replacementEntry'));
  const replacement = start(project, ['init', '--yes'], 'bulk');
  await waitFor(() => seen('bulk'), 'replacement index bulk load', replacement);
  release('rmdir');
  const removed = await finish(uninit);
  expect(removed.status, removed.out).toBe(1);
  expect(removed.out).toMatch(/index was removed/i);
  expect(instructions(removed.out), removed.out).not.toMatch(/retry/i);
  const replacementSlot = readSlot('rebuild.pid');
  expect(JSON.parse(replacementSlot!).pid).toBe(replacement.cli.pid);
  release('bulk');
  const result = await finish(replacement);
  expect(result.status, result.out).toBe(0);
  await searched('replacementEntry');
}, 60_000);

it('releases the removal lease when the database cannot be deleted and permits another attempt', async () => {
  await init();
  const database = path.join(indexDir(project), 'codegraph.db');
  const writer = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE committed (value TEXT);');
    db.prepare('INSERT INTO committed VALUES (?)').run('keep this committed row');
    require('node:fs').writeSync(1, 'committed');
    process.kill(process.pid, 'SIGKILL');
  `, database], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  expect(writer.error).toBeUndefined();
  expect(writer.stdout).toBe('committed');
  expect(fs.statSync(database + '-wal').size).toBeGreaterThan(32);
  const committedValue = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return db.prepare('SELECT value FROM committed').get()?.value;
    } finally {
      db.close();
    }
  };
  expect(committedValue()).toBe('keep this committed row');
  const result = await finish(start(project, force, 'busy'));
  expect(result.status, result.out).toBe(1);
  expect(instructions(result.out), result.out).toMatch(/retry/i);
  expect(committedValue()).toBe('keep this committed row');
  expect(readSlot('rebuild.pid')).toBeUndefined();
  expect(edgeIndexes()?.length).toBeGreaterThan(1);
  const retry = await finish(start(project, force));
  expect(retry.status, retry.out).toBe(0);
  expect(fs.existsSync(indexDir(project))).toBe(false);
});

it('leaves unrelated data untouched when temporary lock paths already exist', async () => {
  await init();
  const outside = path.join(signals, 'outside-index');
  fs.writeFileSync(outside, 'keep this data');
  const result = await finish(start(project, force, 'temp-collision'));
  expect(fs.readFileSync(outside, 'utf8'), result.out).toBe('keep this data');
  expect(seen('unlinked-staging-entry')).toBe(false);
  expect(result.status, result.out).toBe(0);
  expect(fs.existsSync(indexDir(project))).toBe(false);
});

it('reports that the child index is already removed when a file arrives during final cleanup', async () => {
  const parent = project;
  await init(parent);
  project = path.join(parent, 'child');
  await init();
  const dir = indexDir(project);
  const lateFile = path.join(dir, '.DS_Store');

  const uninit = start(project, force, 'cleanup');
  await waitFor(() => seen('rmdir'), 'final directory removal', uninit);
  fs.writeFileSync(lateFile, 'new file');
  release('rmdir');

  const result = await finish(uninit);
  expect(result.status, result.out).toBe(1);
  expect(result.out).toMatch(/index was removed/i);
  expect(instructions(result.out), result.out).not.toMatch(/retry/i);
  expect(fs.existsSync(path.join(dir, 'codegraph.db'))).toBe(false);
  expect(fs.readFileSync(lateFile, 'utf8')).toBe('new file');
  expect(fs.existsSync(path.join(indexDir(parent), 'codegraph.db'))).toBe(true);
});

function checkCaseFolding(skip: (condition: boolean, note?: string) => void) {
  const lower = path.join(signals, 'case-probe');
  fs.writeFileSync(lower, '');
  skip(!fs.existsSync(path.join(signals, 'CASE-PROBE')), 'requires a case-insensitive filesystem');
}

it('removes the selected child database when its on-disk name differs in case', async ({ skip }) => {
  checkCaseFolding(skip);
  const parent = project;
  await init(parent);
  project = path.join(parent, 'child');
  await init();
  const dir = indexDir(project);
  const intermediate = path.join(dir, 'db-intermediate');
  fs.renameSync(path.join(dir, 'codegraph.db'), intermediate);
  fs.renameSync(intermediate, path.join(dir, 'CodeGraph.DB'));

  const result = await finish(start(project, force));
  expect(result.status, result.out).toBe(0);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.existsSync(path.join(indexDir(parent), 'codegraph.db'))).toBe(true);
});

for (const name of ['Rebuild.PID', 'Writer.PID', 'CodeGraph.LOCK']) {
  it(`refuses to remove a live lease whose on-disk name is ${name}`, async ({ skip }) => {
    checkCaseFolding(skip);
    await init();
    const file = path.join(indexDir(project), name);
    const lease = name === 'CodeGraph.LOCK' ? String(process.pid) : JSON.stringify({ pid: process.pid, mode: 'rebuild' });
    fs.writeFileSync(file, lease);

    const result = await finish(start(project, force));
    expect(result.status, result.out).toBe(1);
    expect(instructions(result.out), result.out).toMatch(/retry/i);
    expect(instructions(result.out).match(/\bretry\b/gi), result.out).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(lease);
    expect(edgeIndexes()?.length).toBeGreaterThan(1);
  });
}
