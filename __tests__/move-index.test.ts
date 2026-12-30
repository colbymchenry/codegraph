/**
 * `codegraph move` takes an existing index out of a project and back without
 * indexing again.
 *
 * Everything moved or deleted here is under a temp folder the test made, which
 * is also the home of every process it runs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildProcessWithoutNullStreams, execFile, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { ensureGitignore, getCodeGraphDir } from '../src/directory';
import { optInExternalIndex } from '../src/external-index';
import { GraphSession } from '../src/ui-server/api/session';
import * as records from '../src/index-records';
import { moveIndex, planMove, type MoveStep, type MoveTarget } from '../src/index-management';
import { isProcessAlive, stopDaemonAt } from '../src/mcp/daemon-registry';
import { releaseWriterLock, releaseWriterLockAt, tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { writeStoredTrail } from '../src/ui-server/api/trail-store';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';

// Passed through; only the calls are recorded.
const databaseRemovals = vi.hoisted(() => [] as [string, unknown][]);
vi.mock('../src/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/db')>();
  return {
    ...real,
    removeDatabaseFiles: (dbPath: string, opts?: { heldRetryMs?: number }): void => {
      databaseRemovals.push([dbPath, opts]);
      real.removeDatabaseFiles(dbPath, opts);
    },
  };
});

// A plain copy of `fs`, so single functions can be spied on.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const DIST = path.resolve(__dirname, '../dist/index-management.js');
const DUMP = path.resolve(__dirname, '../scripts/dump-graph.mjs');

const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  CODEGRAPH_DIR: process.env.CODEGRAPH_DIR,
};
let tmp: string;
let project: string;
let parent: string;
let children: ChildProcessWithoutNullStreams[];

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-move-')));
  // Records keep Windows roots lowercased; start there, so paths compare as written.
  if (process.platform === 'win32') tmp = tmp.toLowerCase();
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  delete process.env.CODEGRAPH_DIR;
  project = makeProject('app');
  parent = path.join(tmp, 'ix');
  children = [];
});

afterEach(async () => {
  for (const child of children) child.stdin.end();
  await until(() => children.every((c) => c.exitCode !== null || c.signalCode !== null), 'the servers to exit');
  // Only daemons this test's launchers recorded.
  const end = Date.now() + 30_000;
  while (recordedPids(project).some(isProcessAlive)) {
    if (Date.now() > end) throw new Error(`daemons of ${project} are still running`);
    await stopDaemonAt(project, { preserveUnverified: true });
    await sleep(50);
  }
  removeSpawnLog(project);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 90_000);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(done: () => unknown, what: string, timeout = 30_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function makeProject(name: string): string {
  const dir = path.join(tmp, name);
  write(
    path.join(dir, 'src', 'a.ts'),
    "export function hello(n: string) { return 'hi ' + n; }\n" +
      'export function greet(n: string) { return hello(n); }\n',
  );
  return dir;
}

function write(file: string, content = 'mine\n'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** The files under `dir`, SQLite's own sidecars aside: reading a database makes them. */
function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((p) => p.split(path.sep).join('/'))
    .filter((p) => !/-(wal|shm)$/.test(p))
    .sort();
}

const inside = () => path.join(project, '.codegraph');
const db = (dir: string) => path.join(dir, 'codegraph.db');
const out = (): MoveTarget => ({ external: true, indexDir: parent });
const back: MoveTarget = { external: false };
const outArgs = () => ['move', '--index-dir', parent, '-y'];
const backArgs = ['move', '--internal', '-y'];

async function indexProject(): Promise<void> {
  (await CodeGraph.init(project, { index: true })).close();
}

/** Every node, edge, pending reference and file of the graph. */
function dump(dir: string): string {
  return execFileSync(process.execPath, [DUMP, db(dir)], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
}

async function answers(): Promise<{ callers: string[]; found: string[] }> {
  const cg = await CodeGraph.open(project);
  try {
    const node = cg.searchNodes('hello').find((r) => r.node.name === 'hello')!.node;
    return {
      callers: cg.getCallers(node.id).map((c) => c.node.name),
      found: cg.searchNodes('greet').map((r) => r.node.name),
    };
  } finally {
    cg.close();
  }
}

function cliEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    CODEGRAPH_NO_PROMPT_HOOK: '1',
    NO_COLOR: '1',
    ...extra,
  };
}

interface Run { status: number; output: string }

function cli(args: string[], cwd = project): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { cwd, env: cliEnv(), timeout: 120_000 }, (err, stdout, stderr) =>
      resolve({ status: err ? ((err.code as number) ?? -1) : 0, output: stdout + stderr }),
    );
    child.stdin?.end();
  });
}

async function ok(args: string[], cwd = project): Promise<string> {
  const run = await cli(args, cwd);
  expect(run.status, run.output).toBe(0);
  return run.output;
}

async function indexPath(): Promise<string> {
  const output = await ok(['status', '--json']);
  return JSON.parse(output.split('\n').find((line) => line.startsWith('{'))!).indexPath;
}

async function serve(extra: NodeJS.ProcessEnv) {
  const recorder = recordSpawns(project);
  const child = spawn(process.execPath, ['--liftoff-only', ...recorder.args, BIN, 'serve', '--mcp', '--path', project], {
    cwd: project,
    env: { ...cliEnv({ CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '60000', ...extra }), ...recorder.env },
  });
  children.push(child);
  let buffer = '';
  let errors = '';
  let id = 0;
  const replies = new Map<number, any>();
  child.stdout.on('data', (chunk) => {
    const lines = (buffer + String(chunk)).split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && message.method === undefined) replies.set(message.id, message);
    }
  });
  child.stderr.on('data', (b) => (errors += b));
  child.stdin.on('error', () => {});
  const request = async (method: string, params: unknown): Promise<any> => {
    const n = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    await until(() => replies.has(n), `a reply to ${method}\n${errors}`);
    return replies.get(n);
  };
  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const explore = async (query: string): Promise<string> =>
    (await request('tools/call', { name: 'codegraph_explore', arguments: { query } })).result.content[0].text;
  return { explore };
}

describe('codegraph move', { timeout: 120_000 }, () => {
  it('moves out and back without indexing again, and leaves foreign files where they are', async () => {
    await indexProject();
    writeStoredTrail(project, { name: 'Tour', hops: [] } as never);
    write(path.join(inside(), 'notes.txt'));
    const graph = dump(inside());
    const before = await answers();
    expect(before.callers).toEqual(['greet']);
    const trails = tree(path.join(inside(), 'ui'));

    await ok(outArgs());
    const folder = getCodeGraphDir(project);
    expect(path.dirname(folder)).toBe(parent);
    expect(tree(inside())).toEqual(['notes.txt']);
    expect(await indexPath()).toBe(folder);
    expect(dump(folder)).toBe(graph);
    expect(await answers()).toEqual(before);
    expect(tree(path.join(folder, 'ui'))).toEqual(trails);

    write(path.join(folder, 'mine.txt'));
    await ok(backArgs);
    expect(getCodeGraphDir(project)).toBe(inside());
    expect(tree(folder)).toEqual(['mine.txt']);
    expect(tree(records.indexRecordsDir())).toEqual([]);
    expect(await indexPath()).toBe(inside());
    expect(dump(inside())).toBe(graph);
    expect(await answers()).toEqual(before);
    expect(tree(path.join(inside(), 'ui'))).toEqual(trails);
    expect(fs.existsSync(path.join(inside(), 'notes.txt'))).toBe(true);
  });

  it('refuses to move from one external folder to another, naming the two commands', async () => {
    const first = optInExternalIndex(project, { indexDir: parent, probe: () => null }).folder;
    await indexProject();
    const files = tree(first);
    const other = path.join(tmp, 'other');

    const run = await cli(['move', '--index-dir', other, '-y']);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('codegraph move --internal');
    expect(run.output).toContain(`codegraph move --index-dir "${other}"`);
    expect(run.output).toContain('codegraph uninit');
    expect(tree(first)).toEqual(files);
    expect(fs.existsSync(other)).toBe(false);
    expect(getCodeGraphDir(project)).toBe(first);
  });

  it('loses nothing that is still only in the write-ahead log', async () => {
    await indexProject();
    // A writer that dies without closing, its commit only in the WAL.
    const script =
      "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);" +
      "db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');" +
      "db.exec('CREATE TABLE unsynced(x); INSERT INTO unsynced VALUES (42)');process.kill(process.pid,'SIGKILL');";
    try {
      execFileSync(process.execPath, ['-e', script, db(inside())], { stdio: 'ignore' });
    } catch { /* killed, as meant */ }
    expect(fs.statSync(`${db(inside())}-wal`).size).toBeGreaterThan(0);

    moveIndex(project, out());

    const { DatabaseSync } = require('node:sqlite');
    const moved = new DatabaseSync(db(getCodeGraphDir(project)), { readOnly: true });
    try {
      expect(moved.prepare('SELECT x FROM unsynced').all()).toEqual([{ x: 42 }]);
    } finally {
      moved.close();
    }
  });

  it('refuses while another command holds the project, and changes nothing', async () => {
    await indexProject();
    const files = tree(inside());
    expect(tryAcquireWriterLock(project, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
    try {
      const run = await cli(outArgs());
      expect(run.status).toBe(1);
      expect(run.output).toContain('Nothing was changed');
      expect(tree(inside())).toEqual([...files, 'rebuild.pid'].sort());
      expect(fs.existsSync(parent)).toBe(false);
      expect(tree(records.indexRecordsDir())).toEqual([]);
    } finally {
      releaseWriterLock(project, 'rebuild.pid');
    }
  });

  it('refuses a second move of the same project while one is running', async () => {
    await indexProject();
    let second: unknown;
    moveIndex(project, out(), {
      afterStep: (step) => {
        if (step !== 'copied') return;
        try {
          moveIndex(project, out());
        } catch (err) {
          second = err;
        }
      },
    });
    expect(String(second)).toMatch(/Another "codegraph move"/);
    expect((await answers()).callers).toEqual(['greet']);
  });

  it('leaves a working index when two moves run at once', async () => {
    await indexProject();
    const runs = await Promise.all([cli(outArgs()), cli(['move', '--index-dir', path.join(tmp, 'other'), '-y'])]);
    expect(runs.some((r) => r.status === 0), runs.map((r) => r.output).join('\n')).toBe(true);
    expect((await answers()).callers).toEqual(['greet']);
    expect(fs.existsSync(db(inside()))).toBe(false);
  });

  it('refuses a destination that holds files, a symlinked folder, a bad parent and the place it is in', async () => {
    await indexProject();
    const files = () => tree(inside());
    const before = files();

    const taken = path.join(parent, `app-${records.indexKey(project)}`);
    write(path.join(taken, 'theirs.txt'));
    const file = write(path.join(tmp, 'a-file'));
    for (const [args, message] of [
      [outArgs(), 'already holds files'],
      [['move', '--index-dir', '', '-y'], 'empty'],
      [['move', '--index-dir', path.join(project, 'ix'), '-y'], 'inside the project'],
      [['move', '--index-dir', file, '-y'], 'is a file'],
      [backArgs, 'already'],
      [['move', '-y'], 'exactly one'],
      [['move', '--external', '--internal', '-y'], 'exactly one'],
    ] as const) {
      const run = await cli([...args]);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(message);
      expect(files()).toEqual(before);
    }
    expect(tree(taken)).toEqual(['theirs.txt']);
    expect(tree(records.indexRecordsDir())).toEqual([]);
  });

  it('refuses to move a symlinked data folder', async () => {
    await indexProject();
    const real = path.join(tmp, 'by-hand');
    fs.renameSync(inside(), real);
    // A junction on Windows, which needs no privilege; elsewhere a symlink.
    fs.symlinkSync(real, inside(), 'junction');
    const before = tree(real);

    const run = await cli(outArgs());

    expect(run.status).toBe(1);
    expect(run.output).toContain('is a link');
    expect(tree(real)).toEqual(before);
    expect(fs.lstatSync(inside()).isSymbolicLink()).toBe(true);
  });

  it('asks before moving, and moves nothing without a yes', async () => {
    await indexProject();
    const run = await cli(['move', '--index-dir', parent]);
    expect(run.status).toBe(1);
    expect(run.output).toContain('--yes');
    expect(getCodeGraphDir(project)).toBe(inside());
  });

  it('stops the background server, and the next MCP call answers from the new place', async () => {
    await indexProject();
    const server = await serve({ CODEGRAPH_NO_DAEMON: '' });
    expect(await server.explore('greet hello')).toContain("return 'hi ' + n;");
    await until(() => fs.existsSync(path.join(inside(), 'daemon.pid')), 'the daemon lock');
    const pid = JSON.parse(fs.readFileSync(path.join(inside(), 'daemon.pid'), 'utf8')).pid;

    await ok(outArgs());

    expect(isProcessAlive(pid)).toBe(false);
    write(path.join(project, 'src', 'b.ts'), "export function farewell() { return 'bye'; }\n");
    let answer = '';
    const end = Date.now() + 30_000;
    while (!answer.includes("return 'bye'")) {
      expect(Date.now(), answer).toBeLessThan(end);
      answer = await server.explore('farewell');
    }
    expect(fs.existsSync(db(inside()))).toBe(false);
  });

  it('has a direct-mode server step aside and come back on the new place, and do so again', async () => {
    await indexProject();
    const server = await serve({});
    expect(await server.explore('greet hello')).toContain("return 'hi ' + n;");

    for (const [n, args] of [outArgs(), backArgs].entries()) {
      await ok(args);
      write(path.join(project, 'src', `b${n}.ts`), `export function farewell${n}() { return 'bye${n}'; }\n`);
      let answer = '';
      const end = Date.now() + 30_000;
      while (!answer.includes(`return 'bye${n}'`)) {
        expect(Date.now(), answer).toBeLessThan(end);
        answer = await server.explore(`farewell${n}`);
      }
    }
  });

  it('is what init --external names on a project that already has an index', async () => {
    await indexProject();
    expect(await ok(['init', '--external'])).toContain('codegraph move --external');
  });
});

describe('the viewer on a project whose index moved', () => {
  it('reads the index where it is now', async () => {
    await indexProject();
    const session = new GraphSession(project);
    try {
      session.acquire();
      moveIndex(project, out());
      const moved = session.acquire();
      expect(moved.searchNodes('greet').length).toBeGreaterThan(0);
      // Held, not reopened on every request.
      expect(session.acquire()).toBe(moved);
    } finally {
      session.close();
    }
  });
});

describe('codegraph move, what it must not lose', { timeout: 120_000 }, () => {
  /** An external index that an index inside the project has come to shadow. */
  async function shadowed(): Promise<{ folder: string; record: string }> {
    const { folder } = optInExternalIndex(project, { indexDir: parent, probe: () => null });
    await indexProject();
    fs.mkdirSync(inside(), { recursive: true });
    fs.copyFileSync(db(folder), db(inside()));
    return { folder, record: fs.readFileSync(records.indexRecordFile(project), 'utf-8') };
  }

  /** A shadowed index whose trails and database differ from the one inside. */
  async function stale(): Promise<{ folder: string }> {
    const { folder } = await shadowed();
    write(trailFile(folder, 'old-only'), '"old"\n');
    write(trailFile(folder, 'both'), '"old"\n');
    write(trailFile(inside(), 'both'), '"new"\n');
    write(path.join(project, 'src', 'later.ts'), 'export function later() {}\n');
    const cg = await CodeGraph.open(project);
    try {
      await cg.sync();
    } finally {
      cg.close();
    }
    return { folder };
  }

  const trailsOf = (dir: string) =>
    Object.fromEntries(
      fs.readdirSync(path.join(dir, 'ui', 'trails')).map((f) => [f, fs.readFileSync(path.join(dir, 'ui', 'trails', f), 'utf-8')]),
    );

  it('replaces the older external index when moving out, and keeps its trails', async () => {
    const { folder } = await stale();
    const graph = dump(inside());
    expect(planMove(project, { external: true })).toEqual({ from: inside(), to: folder, older: folder });

    const asked = await cli(['move', '--external']);
    expect(asked.status).toBe(1);
    expect(asked.output).toContain(`The older external index in ${folder} will be replaced`);
    await ok(['move', '--external', '-y']);

    expect(getCodeGraphDir(project)).toBe(folder);
    expect(dump(folder)).toBe(graph);
    expect(trailsOf(folder)).toEqual({ 'both.json': '"new"\n', 'old-only.json': '"old"\n' });
    expect(fs.existsSync(db(inside()))).toBe(false);
  });

  for (const holds of [true, false]) {
    it(`refuses to move elsewhere while the record names another folder ${holds ? 'that holds an index' : 'with no index in it'}`, async () => {
      const { folder } = await stale();
      if (!holds) fs.rmSync(db(folder));
      const other = path.join(tmp, 'other');
      const before = [tree(folder), tree(inside()), recordText()];

      const run = await cli(['move', '--index-dir', other, '-y']);

      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(`registered with an index in ${folder}`);
      expect(run.output).toContain('codegraph move --internal');
      expect(run.output).toContain(`codegraph move --index-dir "${other}"`);
      expect(run.output).toContain('codegraph uninit');
      expect([tree(folder), tree(inside()), recordText()]).toEqual(before);
      expect(fs.existsSync(other)).toBe(false);

      // The first way out it names works.
      await ok(backArgs);
      await ok(['move', '--index-dir', other, '-y']);
      expect(path.dirname(getCodeGraphDir(project))).toBe(other);
    });
  }

  it('clears the older external index when moving in, keeping the trails of the index in use', async () => {
    const { folder } = await stale();
    const graph = dump(inside());

    const asked = await cli(['move', '--internal']);
    expect(asked.output).toContain(`Remove the older external index in ${folder}?`);
    const output = await ok(backArgs);

    expect(getCodeGraphDir(project)).toBe(inside());
    expect(dump(inside())).toBe(graph);
    expect(trailsOf(inside())).toEqual({ 'both.json': '"new"\n', 'old-only.json': '"old"\n' });
    expect(output).not.toContain('Kept');
    expect(fs.existsSync(folder)).toBe(false);
    expect(records.listIndexRecords()).toEqual([]);
  });

  it('leaves an older external index alone while a live process uses it', async () => {
    const { folder, record } = await shadowed();
    write(path.join(folder, 'writer.pid'), JSON.stringify({ pid: process.ppid, mode: 'direct', startedAt: 0 }));
    const files = tree(folder);

    for (const target of [back, out()]) expect(() => moveIndex(project, target)).toThrow(`PID ${process.ppid}`);

    expect(tree(folder)).toEqual(files);
    expect(recordText()).toBe(record);
  });

  it('refuses it too while the folder of the older index is missing', async () => {
    const { folder, record } = await shadowed();
    fs.renameSync(folder, `${folder}-unmounted`);

    for (const target of [back, out(), { external: true, indexDir: path.join(tmp, 'other') }]) {
      expect(() => moveIndex(project, target)).toThrow(/is missing \(its drive may not be mounted\)/);
    }

    expect(recordText()).toBe(record);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'other'))).toBe(false);
    expect((await answers()).callers).toEqual(['greet']);
  });

  for (const direction of ['out', 'back'] as const) {
    it(`keeps a trail saved, changed or deleted while the database is copied (${direction})`, async () => {
      if (direction === 'back') optInExternalIndex(project, { indexDir: parent, probe: () => null });
      await indexProject();
      const source = getCodeGraphDir(project);
      const trail = (dir: string, name: string) => path.join(dir, 'ui', 'trails', `${name}.json`);
      for (const name of ['changed', 'deleted', 'same', 'resaved']) write(trail(source, name), `"old ${name}"\n`);

      moveIndex(project, direction === 'out' ? out() : back, {
        afterStep: (step) => {
          if (step === 'renamed') {
            write(trail(source, 'changed'), '"new changed"\n');
            write(trail(source, 'added'), '"new added"\n');
            write(trail(source, 'resaved'), '"during the copy"\n');
            fs.rmSync(trail(source, 'deleted'));
          }
          // The viewer already writes to the new place: newer than what the copy saw.
          if (step === (direction === 'out' ? 'switched' : 'renamed')) write(trail(getCodeGraphDir(project), 'resaved'), '"after"\n');
        },
      });

      const now = getCodeGraphDir(project);
      const saved = Object.fromEntries(
        fs.readdirSync(path.join(now, 'ui', 'trails')).map((f) => [f, fs.readFileSync(path.join(now, 'ui', 'trails', f), 'utf-8')]),
      );
      expect(saved).toEqual({
        'added.json': '"new added"\n',
        'changed.json': '"new changed"\n',
        'resaved.json': '"after"\n',
        'same.json': '"old same"\n',
      });
      expect(tree(path.join(source, 'ui'))).toEqual([]);
    });
  }

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'refuses while the folder of the older index cannot be examined',
    async () => {
      const { folder, record } = await shadowed();
      fs.chmodSync(folder, 0o000);
      try {
        for (const target of [back, out()]) expect(() => moveIndex(project, target)).toThrow(/can't be examined \(EACCES/);
        expect(recordText()).toBe(record);
      } finally {
        fs.chmodSync(folder, 0o700);
      }
    },
  );

  it('removes the old database with the wait for a reader that uninit has', async () => {
    for (const external of [false, true]) {
      project = makeProject(external ? 'from-outside' : 'from-inside');
      if (external) optInExternalIndex(project, { indexDir: parent, probe: () => null });
      await indexProject();
      const source = getCodeGraphDir(project);
      databaseRemovals.length = 0;

      moveIndex(project, external ? back : out());

      expect(databaseRemovals).toContainEqual([db(source), { heldRetryMs: 10_000 }]);
    }
  });

  it('copies the database without dropping the locks this process holds on it', async () => {
    await indexProject();
    const { DatabaseSync } = require('node:sqlite');
    const mine = new DatabaseSync(db(inside()));
    try {
      mine.prepare('SELECT COUNT(*) FROM nodes').get();
      expect(() =>
        moveIndex(project, out(), {
          afterStep: (step) => {
            if (step === 'copied') throw new Error('stop here');
          },
        }),
      ).toThrow('stop here');

      // Another process must still be kept from taking the database for itself.
      const script =
        "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);" +
        "try{d.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');console.log('taken')}catch{console.log('refused')}";
      expect(execFileSync(process.execPath, ['-e', script, db(inside())], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()).toBe('refused');
    } finally {
      mine.close();
    }
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'reports a lock it cannot take as what it is, not as another move',
    async () => {
      await indexProject();
      const dir = records.indexRecordsDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o500);
      try {
        let message = '';
        try {
          moveIndex(project, out());
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).toContain('.move.lock');
        expect(message).toContain('EACCES');
        expect(message).not.toContain('Another');
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('refuses while a sync holds the database lock, and changes nothing', async () => {
    await indexProject();
    write(path.join(inside(), 'codegraph.lock'), String(process.pid));

    const run = await cli(outArgs());

    expect(run.status).toBe(1);
    expect(run.output).toContain('locked by another process');
    expect(fs.existsSync(db(inside()))).toBe(true);
    expect(fs.existsSync(parent)).toBe(false);
    expect(tree(records.indexRecordsDir())).toEqual([]);
  });
});

describe('codegraph move, the forms of its arguments', { timeout: 120_000 }, () => {
  it('resolves a relative --index-dir against the current directory, for init and move', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);

    await ok(['init', project, '--index-dir', 'ix', '-y'], elsewhere);
    expect(path.dirname(getCodeGraphDir(project))).toBe(path.join(elsewhere, 'ix'));

    await ok(['move', project, '--internal', '-y'], elsewhere);
    await ok(['move', project, '--index-dir', 'other', '-y'], elsewhere);
    expect(path.dirname(getCodeGraphDir(project))).toBe(path.join(elsewhere, 'other'));
  });

  it('takes a path, and finds the project from a subfolder', async () => {
    await indexProject();

    await ok(['move', project, '--index-dir', parent, '-y'], tmp);
    expect(path.dirname(getCodeGraphDir(project))).toBe(parent);

    await ok(backArgs, path.join(project, 'src'));
    expect(getCodeGraphDir(project)).toBe(inside());
  });

  it('--external moves into the default folder of the home', async () => {
    await indexProject();

    await ok(['move', '--external', '-y']);

    const folder = getCodeGraphDir(project);
    expect(folder.startsWith(path.join(tmp, 'home'))).toBe(true);
    expect(folder).toContain('indexes');
    expect(fs.existsSync(db(folder))).toBe(true);
    expect(fs.existsSync(db(inside()))).toBe(false);
  });
});

type Direction = 'out' | 'back';

/** A move that really dies after `step`, in a process of its own. */
function killedAt(target: MoveTarget, step: MoveStep): void {
  const script =
    'const [dist, project, target, stop] = process.argv.slice(1);' +
    'require(dist).moveIndex(project, JSON.parse(target), { afterStep: (step) => {' +
    "  if (step === stop) { require('fs').writeSync(1, 'killed'); process.kill(process.pid, 'SIGKILL'); } } });";
  let output = '';
  try {
    output = execFileSync(process.execPath, ['-e', script, DIST, project, JSON.stringify(target), step], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    output = String((err as { stdout?: string }).stdout);
  }
  expect(output, `the move never reached ${step}`).toBe('killed');
}

/** A project indexed where a move in `direction` starts, and that move's target. */
async function ready(direction: Direction, name = 'app'): Promise<MoveTarget> {
  if (name !== 'app') project = makeProject(name);
  if (direction !== 'out') optInExternalIndex(project, { indexDir: parent, probe: () => null });
  await indexProject();
  return direction === 'back' ? back : out();
}

const recordText = (): string | null =>
  fs.existsSync(records.indexRecordFile(project)) ? fs.readFileSync(records.indexRecordFile(project), 'utf-8') : null;
const trailFile = (dir: string, name: string) => path.join(dir, 'ui', 'trails', `${name}.json`);
const externalFolder = () => path.join(parent, `${path.basename(project)}-${records.indexKey(project)}`);

/** What `codegraph indexes` says of this project's index, if it lists one. */
async function listed(): Promise<string | undefined> {
  const output = await ok(['indexes', '--json']);
  const { indexes } = JSON.parse(output.split('\n').find((line) => line.startsWith('{'))!);
  return indexes.find((entry: { root: string }) => entry.root === project)?.state;
}

/** For each step: where the index is found after a kill there, and what `indexes` says. */
const KILLS: Record<Direction, [MoveStep, 'inside' | 'external', string | undefined][]> = {
  out: [
    ['made', 'inside', undefined],
    ['recorded', 'inside', 'shadowed'],
    ['copied', 'inside', 'shadowed'],
    ['renamed', 'inside', 'shadowed'],
    ['switched', 'external', 'ok'],
    ['cleaned', 'external', 'ok'],
  ],
  back: [
    ['copied', 'external', 'ok'],
    ['renamed', 'inside', 'shadowed'],
    ['cleared', 'inside', 'shadowed'],
    ['unrecorded', 'inside', undefined],
  ],
};

describe('a move that was killed, run again', { timeout: 300_000 }, () => {
  for (const direction of ['out', 'back'] as const) {
    it(`finds one index after a kill at any step, and completes when run again (${direction})`, async () => {
      for (const [stop, where, state] of KILLS[direction]) {
        const target = await ready(direction, `at-${stop}`);
        write(trailFile(getCodeGraphDir(project), 'tour'), '"a tour"\n');
        const graph = dump(getCodeGraphDir(project));

        killedAt(target, stop);

        const place = (side: 'inside' | 'external') => (side === 'inside' ? inside() : externalFolder());
        expect(getCodeGraphDir(project), stop).toBe(place(where));
        expect(await ok(['callers', 'hello']), stop).toContain('greet');
        expect(await listed(), stop).toBe(state);

        const run = await cli(direction === 'out' ? outArgs() : backArgs);

        // With the record gone there is nothing left to do.
        expect(run.status, `${stop}: ${run.output}`).toBe(stop === 'unrecorded' ? 1 : 0);
        const now = place(direction === 'out' ? 'external' : 'inside');
        const before = place(direction === 'out' ? 'inside' : 'external');
        expect(getCodeGraphDir(project), stop).toBe(now);
        expect(dump(now), stop).toBe(graph);
        expect(fs.readFileSync(trailFile(now, 'tour'), 'utf-8'), stop).toBe('"a tour"\n');
        expect(fs.existsSync(db(before)), stop).toBe(false);
        expect([...tree(now), ...tree(before)].filter((f) => f.endsWith('.tmp')), stop).toEqual([]);
        // Only a kill after the record went can leave the emptied folder.
        if (stop !== 'unrecorded') expect(fs.existsSync(before), stop).toBe(false);
      }
    });
  }

  for (const [direction, stop] of [['out', 'switched'], ['out', 'recorded'], ['back', 'copied'], ['back', 'cleared']] as const) {
    it(`uninit removes all a killed move left (${direction}, ${stop})`, async () => {
      killedAt(await ready(direction), stop);

      const output = await ok(['uninit', '-f']);

      expect(output).not.toContain('may not be');
      expect(fs.existsSync(inside())).toBe(false);
      expect(fs.existsSync(externalFolder())).toBe(false);
      expect(recordText()).toBe(null);
    });
  }
});

describe('a move that fails without being killed', { timeout: 120_000 }, () => {
  const failAt = (target: MoveTarget, stop: MoveStep): string => {
    try {
      moveIndex(project, target, {
        afterStep: (step) => {
          if (step === stop) throw new Error(`fault after ${step}.`);
        },
      });
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error(`the move never reached ${stop}`);
  };

  for (const [direction, stops] of [['out', ['made', 'recorded', 'copied']], ['back', ['copied']]] as const) {
    it(`takes back its copy before the index changed place (${direction})`, async () => {
      for (const stop of stops) {
        const target = await ready(direction, `fail-${stop}`);
        const source = getCodeGraphDir(project);
        write(trailFile(source, 'tour'), '"a tour"\n');
        // The project's own folder has files of its own before the move.
        const to = direction === 'back' ? inside() : parent;
        if (direction === 'back') write(path.join(to, 'notes.txt'));
        const before = [tree(source), recordText(), tree(to)];

        const message = failAt(target, stop);

        expect(message, stop).toContain(`The index is in ${source}. The move was not made.`);
        expect(getCodeGraphDir(project), stop).toBe(source);
        expect([tree(source), recordText(), tree(to)], stop).toEqual(before);
      }
    });
  }

  it('keeps the record once its folder holds a database', async () => {
    const target = await ready('out');

    const message = failAt(target, 'renamed');

    expect(message).toContain(`The index is in ${inside()}.`);
    expect(await listed()).toBe('shadowed');
    moveIndex(project, target);
    expect(getCodeGraphDir(project)).toBe(externalFolder());
  });

  for (const [direction, stop] of [['out', 'switched'], ['back', 'renamed'], ['back', 'cleared']] as const) {
    it(`says where the index is once it has changed place, and finishes on a rerun (${direction}, ${stop})`, async () => {
      const target = await ready(direction);
      write(trailFile(getCodeGraphDir(project), 'tour'), '"a tour"\n');

      const message = failAt(target, stop);

      const to = getCodeGraphDir(project);
      expect(message).toContain(`The index is in ${to}. Run the command again to finish.`);
      moveIndex(project, target);
      expect(getCodeGraphDir(project)).toBe(to);
      expect((await answers()).callers).toEqual(['greet']);
    });
  }

  it('says a move out is complete when only the .gitignore was left to clear', async () => {
    const target = await ready('out');
    // What `codegraph move` holds in the project while it moves.
    const writer = tryAcquireWriterLock(project, 'rebuild', 'rebuild.pid');
    const slot = tryAcquireWriterLock(project, 'rebuild');
    if (writer.kind !== 'acquired' || slot.kind !== 'acquired') throw new Error('the locks were not free');
    let message = '';
    try {
      message = failAt(target, 'switched');
    } finally {
      releaseWriterLockAt(slot.pidPath);
      releaseWriterLockAt(writer.pidPath);
    }

    expect(message).toContain('The move is complete.');

    expect(() => moveIndex(project, target)).toThrow('already in');
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'removes its record when the destination cannot be made',
    async () => {
      await indexProject();
      fs.mkdirSync(parent, { mode: 0o500 });
      try {
        expect(() => moveIndex(project, out())).toThrow(/EACCES.*The move was not made/s);
        expect(recordText()).toBe(null);
        expect(tree(parent)).toEqual([]);
      } finally {
        fs.chmodSync(parent, 0o700);
      }
    },
  );

  it('takes back a half-written copy when the copying process fails', async () => {
    await indexProject();
    const preload = write(
      path.join(tmp, 'disk-full.cjs'),
      "const fs = require('fs'); fs.copyFileSync = (a, b) => { fs.writeFileSync(b, 'half'); throw new Error('ENOSPC: no space left'); };\n",
    );
    const options = process.env.NODE_OPTIONS;
    let message = '';
    try {
      moveIndex(project, out(), {
        // Set only now: it is the child that copies which must fail.
        afterStep: (step) => {
          if (step === 'recorded') process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
        },
      });
    } catch (err) {
      message = (err as Error).message;
    } finally {
      if (options === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = options;
    }

    expect(message).toContain('ENOSPC');
    expect(message).toContain(`The index is in ${inside()}. The move was not made.`);
    expect(tree(parent)).toEqual([]);
    expect(recordText()).toBe(null);
    expect((await answers()).found).toContain('greet');
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'succeeds with a warning when the emptied source folder cannot be removed',
    async () => {
      await indexProject();
      fs.chmodSync(project, 0o500);
      try {
        const run = await cli(outArgs());

        expect(run.status, run.output).toBe(0);
        expect(run.output).toContain(`${inside()} is empty but could not be removed`);
        expect(tree(inside())).toEqual([]);
        expect((await answers()).found).toContain('greet');
      } finally {
        fs.chmodSync(project, 0o700);
      }
    },
  );

  it('writes a cut marker again when it is all the folder holds', async () => {
    const target = await ready('out');
    fs.mkdirSync(externalFolder(), { recursive: true, mode: 0o700 });
    write(path.join(externalFolder(), records.INDEX_MARKER_FILENAME), project.slice(0, 4));

    moveIndex(project, target);

    expect(getCodeGraphDir(project)).toBe(externalFolder());
    expect(fs.readFileSync(path.join(externalFolder(), records.INDEX_MARKER_FILENAME), 'utf-8')).toBe(`${project}\n`);
  });

  const marker = () => path.join(externalFolder(), records.INDEX_MARKER_FILENAME);

  for (const [name, hidden] of [['the index itself', false], ['the older one an index inside hides', true]] as const) {
    it(`leaves a recorded folder with an empty marker alone, until it is written by hand: ${name}`, async () => {
      await ready('back');
      const folder = externalFolder();
      if (hidden) {
        fs.mkdirSync(inside(), { recursive: true });
        fs.copyFileSync(db(folder), db(inside()));
      }
      fs.writeFileSync(marker(), '');
      const held = tree(folder);
      const advice = `write ${project} into ${marker()}`;

      expect(() => moveIndex(project, hidden ? out() : back)).toThrow(advice);
      if (hidden) {
        const [, older] = CodeGraph.removeIndex(project);
        expect(older!.notEmptied).toContain(advice);
      } else {
        expect(() => CodeGraph.removeIndex(project)).toThrow(advice);
        expect(records.listIndexRecords()).toHaveLength(1);
      }
      expect(tree(folder)).toEqual(held);

      // Written without the newline CodeGraph puts there.
      if (hidden) return;
      fs.writeFileSync(marker(), project);
      CodeGraph.removeIndex(project);
      expect(fs.existsSync(folder)).toBe(false);
    });
  }

  it('says what to write into a marker that names another project', async () => {
    await ready('back');
    fs.writeFileSync(marker(), `${path.join(tmp, 'another')}\n`);

    for (const act of [() => moveIndex(project, back), () => CodeGraph.removeIndex(project)]) {
      expect(act).toThrow(`write ${project} into ${marker()}`);
    }
  });

  it('takes --index-dir naming the parent of the recorded folder for that folder, whatever it is called', async () => {
    await ready('back');
    const old = path.join(parent, 'old-name');
    fs.renameSync(externalFolder(), old);
    records.replaceIndexRecord({ root: project, folder: old });
    fs.mkdirSync(inside(), { recursive: true });
    fs.copyFileSync(db(old), db(inside()));

    expect(optInExternalIndex(project, { indexDir: parent, probe: () => null }).folder).toBe(old);
    moveIndex(project, out());

    expect(getCodeGraphDir(project)).toBe(old);
    expect(fs.readdirSync(parent)).toEqual(['old-name']);
  });

  it('refuses a source folder that another record names too', async () => {
    const target = await ready('back');
    const folder = getCodeGraphDir(project);
    const other = path.join(tmp, 'twin');
    write(records.indexRecordFile(other), JSON.stringify({ root: other, folder }));
    const files = tree(folder);

    expect(() => moveIndex(project, target)).toThrow(`also registered to ${other}`);

    expect(tree(folder)).toEqual(files);
  });
});

describe('codegraph move and the .gitignore it finds', { timeout: 120_000 }, () => {
  it('takes a folder holding only a staged .gitignore an interrupted write left for a free one', async () => {
    await indexProject();
    // Private, as CodeGraph made it before it was interrupted.
    fs.mkdirSync(externalFolder(), { recursive: true, mode: 0o700 });
    write(path.join(externalFolder(), `.gitignore-new-${'0af9'.repeat(8)}`), '*\n');

    moveIndex(project, out());

    expect(await indexPath()).toBe(externalFolder());
  });

  // As `init` does with a link where the file belongs: it is left alone and the rest goes ahead.
  describe.runIf(process.platform !== 'win32')('with a dangling link where the .gitignore goes', () => {
    afterEach(() => vi.restoreAllMocks());

    for (const direction of ['out', 'back'] as const) {
      for (const when of ['there before the move', 'appearing just before the file is made'] as const) {
        it(`move ${direction}: leaves the link and its absent target alone, ${when}`, async () => {
          await indexProject();
          if (direction === 'back') moveIndex(project, out());
          const to = direction === 'out' ? externalFolder() : inside();
          const gitignore = path.join(to, '.gitignore');
          const target = path.join(tmp, 'elsewhere');
          const plant = () => {
            fs.mkdirSync(to, { recursive: true, mode: 0o700 });
            fs.rmSync(gitignore, { force: true });
            fs.symlinkSync(target, gitignore);
          };
          if (when === 'there before the move') plant();
          else {
            let planted = false;
            const before = (file: unknown) => {
              if (planted || file !== gitignore) return;
              planted = true;
              plant();
            };
            const { openSync, copyFileSync } = fs;
            vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
              if (typeof flags === 'number' && flags & fs.constants.O_CREAT) before(file);
              return openSync(file, flags, mode);
            });
            vi.spyOn(fs, 'copyFileSync').mockImplementation((source, destination, mode) => {
              before(destination);
              copyFileSync(source, destination, mode);
            });
          }

          moveIndex(project, direction === 'out' ? out() : back);

          expect(fs.readlinkSync(gitignore)).toBe(target);
          expect(fs.existsSync(target)).toBe(false);
          expect(fs.existsSync(db(to))).toBe(true);
        });
      }
    }
  });

  it.runIf(process.platform !== 'win32')('keeps a project .gitignore that has another hard link, and says why', async () => {
    await indexProject();
    const gitignore = path.join(inside(), '.gitignore');
    const other = path.join(tmp, 'shared-ignore');
    fs.linkSync(gitignore, other);

    const output = await ok(outArgs());

    expect(output).toContain(`Kept ${inside()}: .gitignore is shared by a hard link`);
    expect(output).not.toContain('did not create');
    expect(fs.statSync(gitignore).ino).toBe(fs.statSync(other).ino);
  });

  it('takes a local-only .gitignore out and back with its text', async () => {
    await indexProject();
    fs.writeFileSync(path.join(inside(), '.gitignore'), '*\n');

    moveIndex(project, out());
    expect(fs.readFileSync(path.join(externalFolder(), '.gitignore'), 'utf-8')).toBe('*\n');

    moveIndex(project, back);
    expect(fs.readFileSync(path.join(inside(), '.gitignore'), 'utf-8')).toBe('*\n');
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('moves past a .gitignore it cannot read', async () => {
    await indexProject();
    fs.chmodSync(path.join(inside(), '.gitignore'), 0o000);

    moveIndex(project, out());

    expect(fs.existsSync(db(externalFolder()))).toBe(true);
    expect(fs.readFileSync(path.join(externalFolder(), '.gitignore'), 'utf-8')).toContain('\n*\n');
  });

  it.runIf(process.platform !== 'win32')('stops the move when the .gitignore cannot be made', async () => {
    await indexProject();
    const gitignore = path.join(externalFolder(), '.gitignore');
    const { openSync } = fs;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === gitignore && typeof flags === 'number' && flags & fs.constants.O_CREAT) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return openSync(file, flags, mode);
    });
    try {
      expect(() => moveIndex(project, out())).toThrow(
        new RegExp(`Could not create ${gitignore}.*The move was not made`),
      );
    } finally {
      vi.restoreAllMocks();
    }
    expect(await indexPath()).toBe(inside());
    expect(fs.existsSync(db(inside()))).toBe(true);
    expect(fs.existsSync(db(externalFolder()))).toBe(false);
  });
});

describe('uninit while a move waits', { timeout: 120_000 }, () => {
  it('uninit stops when what it showed has changed while it waited for the answer', async () => {
    await indexProject();
    const child = spawn(process.execPath, [BIN, 'uninit'], { cwd: project, env: cliEnv() });
    children.push(child);
    let output = '';
    child.stdout.on('data', (b) => (output += b));
    child.stderr.on('data', (b) => (output += b));
    await until(() => output.includes('Continue?'), 'the question');
    // Another terminal moves the index out.
    moveIndex(project, out());
    const now = getCodeGraphDir(project);
    child.stdin.end('y\n');
    await until(() => child.exitCode !== null, 'uninit to exit');

    expect(child.exitCode, output).toBe(1);
    expect(output).toContain('The CodeGraph index selected for removal changed');
    expect(fs.existsSync(db(now))).toBe(true);
  });

  it('uninit -f finishes in the nested project it is run in, not the one above', async () => {
    await indexProject();
    const above = tree(inside());
    const outer = project;
    project = makeProject('app/pkg');
    optInExternalIndex(project, { indexDir: parent });
    await indexProject();
    // What an `uninit` that died after the database leaves.
    const folder = getCodeGraphDir(project);
    fs.rmSync(db(folder));

    await ok(['uninit', '-f']);

    expect(fs.existsSync(folder)).toBe(false);
    expect(tree(path.join(outer, '.codegraph'))).toEqual(above);
  });
});

describe('a move with an older external index, killed and run again', { timeout: 300_000 }, () => {
  const targets = {
    out: { target: out, stops: ['made', 'recorded', 'copied', 'renamed', 'switched', 'cleaned'] },
    back: { target: () => back, stops: ['cleared', 'unrecorded'] },
  } satisfies Record<string, { target: () => MoveTarget; stops: MoveStep[] }>;

  for (const [name, { target, stops }] of Object.entries(targets)) {
    it(`finds one whole index at every step, and completes when run again (${name})`, async () => {
      for (const stop of stops) {
        project = makeProject(`${name}-${stop}`);
        const { folder: older } = optInExternalIndex(project, { indexDir: parent, probe: () => null });
        await indexProject();
        fs.mkdirSync(inside(), { recursive: true });
        fs.copyFileSync(db(older), db(inside()));
        const graph = dump(inside());

        killedAt(target(), stop);

        expect(dump(getCodeGraphDir(project)), stop).toBe(graph);
        expect((await answers()).callers, stop).toEqual(['greet']);
        // With the record gone there is nothing left to do.
        if (stop !== 'unrecorded') moveIndex(project, target());

        const now = getCodeGraphDir(project);
        expect(dump(now), stop).toBe(graph);
        if (name === 'back') {
          expect(now, stop).toBe(inside());
          expect(fs.existsSync(db(older)), stop).toBe(false);
        } else {
          expect(now, stop).toBe(older);
          expect(fs.existsSync(db(inside())), stop).toBe(false);
        }
      }
    });
  }
});

describe('codegraph move, what it refuses or says when it cannot finish', { timeout: 120_000 }, () => {
  /** An external index hidden by a newer one inside, each with its own trails. */
  async function hidden(): Promise<string> {
    const { folder } = optInExternalIndex(project, { indexDir: parent, probe: () => null });
    await indexProject();
    fs.mkdirSync(inside(), { recursive: true });
    fs.copyFileSync(db(folder), db(inside()));
    write(trailFile(folder, 'both'), '"old"\n');
    write(trailFile(inside(), 'both'), '"new"\n');
    return folder;
  }

  function setState(dir: string, state: string): void {
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync(db(dir));
    database.prepare("INSERT OR REPLACE INTO project_metadata (key, value, updated_at) VALUES ('index_state', ?, 0)").run(state);
    database.close();
  }

  const failure = (run: () => unknown): string => {
    try {
      run();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error('it did not fail');
  };

  it('runs only the plan the user agreed to', async () => {
    await ready('back');
    const plan = planMove(project, back);
    const folder = getCodeGraphDir(project);
    // While the question waits, an index appears inside.
    fs.mkdirSync(inside(), { recursive: true });
    fs.copyFileSync(db(folder), db(inside()));
    const files = tree(folder);

    expect(() => moveIndex(project, back, { confirmed: plan })).toThrow('changed since it was confirmed');

    expect(tree(folder)).toEqual(files);
  });

  for (const state of ['indexing', 'partial']) {
    it(`neither copies nor deletes over an index left ${state}`, async () => {
      const folder = await hidden();
      setState(inside(), state);
      const files = tree(folder);

      for (const args of [backArgs, ['move', '--external', '-y']]) {
        const run = await cli(args);
        expect(run.status, run.output).toBe(1);
        expect(run.output).toContain('"codegraph index"');
      }

      expect(tree(folder)).toEqual(files);
      expect(fs.existsSync(db(inside()))).toBe(true);
    });
  }

  it('writes over nothing in the older folder when the database cannot be copied', async () => {
    const folder = await hidden();
    const { DatabaseSync } = require('node:sqlite');
    const writer = new DatabaseSync(db(inside()));
    try {
      writer.exec('BEGIN IMMEDIATE');

      const message = failure(() => moveIndex(project, out()));

      expect(message).toContain('is being used by another process');
      expect(message).toContain(`The index is in ${inside()}. The move was not made.`);
      expect(message).not.toContain('Already replaced');
      expect(fs.readFileSync(trailFile(folder, 'both'), 'utf-8')).toBe('"old"\n');
    } finally {
      writer.close();
    }
  });

  it('says what it had already replaced when it fails afterwards', async () => {
    const folder = await hidden();

    const message = failure(() =>
      moveIndex(project, out(), {
        afterStep: (step) => {
          if (step === 'renamed') throw new Error('stop here.');
        },
      }),
    );

    expect(message).toContain(`A copy of it is also in ${folder}.`);
    expect(message).toContain(`Already replaced in ${folder}: saved trails and the older database.`);
  });

  it('completes although a trail was edited between the interruption and the rerun', async () => {
    const target = await ready('out');
    write(trailFile(inside(), 'tour'), '"copied"\n');
    killedAt(target, 'switched');
    write(trailFile(externalFolder(), 'tour'), '"edited"\n');

    const output = await ok(outArgs());

    expect(output).not.toContain('Kept');
    expect(fs.readFileSync(trailFile(externalFolder(), 'tour'), 'utf-8')).toBe('"edited"\n');
    expect(fs.existsSync(inside())).toBe(false);
  });

  it('keeps the marker until the locks are gone when moving in', async () => {
    await ready('back');
    const folder = getCodeGraphDir(project);
    const script =
      "const fs = require('fs'); const unlink = fs.unlinkSync;" +
      "fs.unlinkSync = (file) => { if (String(file) === process.argv[3]) { fs.writeSync(1, 'killed'); process.kill(process.pid, 'SIGKILL'); } return unlink(file); };" +
      'require(process.argv[1]).moveIndex(process.argv[2], { external: false });';

    let output = '';
    try {
      execFileSync(process.execPath, ['-e', script, DIST, project, path.join(folder, 'codegraph.lock')], { stdio: 'pipe' });
    } catch (err) {
      output = String((err as { stdout?: Buffer }).stdout);
    }

    expect(output).toBe('killed');
    expect(tree(folder)).toContain('project-root');
    await ok(backArgs);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('takes no file of the user out of a CODEGRAPH_DIR, and writes over none', async () => {
    process.env.CODEGRAPH_DIR = 'src';
    await indexProject();
    const source = path.join(project, 'src');
    const mine = write(path.join(source, 'ui', 'trails', 'about.json'), '{"title":"mine"}\n');

    moveIndex(project, out());
    const folder = getCodeGraphDir(project);
    expect(fs.readFileSync(mine, 'utf-8')).toBe('{"title":"mine"}\n');
    expect(fs.existsSync(trailFile(folder, 'about'))).toBe(false);

    write(trailFile(folder, 'about'), '"external"\n');
    expect(() => moveIndex(project, back)).toThrow(`${mine} is not a trail CodeGraph wrote`);
    expect(fs.readFileSync(mine, 'utf-8')).toBe('{"title":"mine"}\n');
    expect(fs.existsSync(db(folder))).toBe(true);
  });

  for (const link of ['ui', 'ui/trails']) {
    it(`writes no trail through a linked ${link}`, async () => {
      await ready('back');
      write(trailFile(getCodeGraphDir(project), 'tour'), '"a tour"\n');
      const elsewhere = path.join(tmp, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.mkdirSync(path.dirname(path.join(inside(), link)), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(inside(), link), 'junction');

      expect(() => moveIndex(project, back)).toThrow('is a link, so CodeGraph does not write trails through it');

      expect(tree(elsewhere)).toEqual([]);
    });
  }

  it('takes a data folder with only a committed .gitignore for no leftover', async () => {
    await ready('back');
    const ignore = path.join(inside(), '.gitignore');
    fs.mkdirSync(inside(), { recursive: true });
    ensureGitignore(ignore);

    const run = await cli(outArgs());

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('already in');
    expect(fs.existsSync(ignore)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('says the older index is replaced when --index-dir reaches it by a link', async () => {
    const folder = await hidden();
    const linked = path.join(tmp, 'linked');
    fs.symlinkSync(parent, linked);

    const run = await cli(['move', '--index-dir', linked]);

    expect(run.output).toContain(`The older external index in ${folder} will be replaced`);
  });

  it('refuses through the CLI while the recorded folder is missing', async () => {
    const folder = await hidden();
    fs.renameSync(folder, `${folder}-unmounted`);

    const shadowing = await cli(backArgs);
    expect(shadowing.status).toBe(1);
    expect(shadowing.output).toContain(`which is missing (its drive may not be mounted). Mount it, or delete ${records.indexRecordFile(project)}`);
    fs.rmSync(db(inside()));
    const only = await cli(backArgs);
    expect(only.status).toBe(1);
    expect(only.output).toContain('but that folder is missing');
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('init --external refuses the folder a relinked project still uses', async () => {
    await ok(['init', '--external', '-y']);
    const folder = getCodeGraphDir(project);
    const renamed = path.join(tmp, 'app-old');
    fs.renameSync(project, renamed);
    await ok(['relink', project, renamed], tmp);
    makeProject('app');

    const run = await cli(['init', '--external', '-y']);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('holds the index of another project');
    expect(run.output).toContain('--index-dir');
    expect(records.listIndexRecords().map((entry) => entry.record?.root)).toEqual([renamed]);
    expect(getCodeGraphDir(renamed)).toBe(folder);
    // Another parent gives the new project a folder of its own.
    await ok(['init', '--index-dir', parent, '-y']);
    expect(getCodeGraphDir(project)).not.toBe(folder);
  });
});
