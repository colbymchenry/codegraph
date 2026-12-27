/**
 * `uninit` removes the files CodeGraph created and nothing else, for an index
 * inside the project and for one outside it.
 *
 * Everything deleted here is under a temp folder the test made, which is also
 * the home of every process it runs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildProcessWithoutNullStreams, execFile, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import {
  folderSize,
  getCodeGraphDir,
  hasMoveLeftovers,
  isCodeGraphFile,
  removalPlan,
  removeLoneIndexRecord,
} from '../src/directory';
import { optInExternalIndex } from '../src/external-index';
import * as records from '../src/index-records';
import { isProcessAlive, stopDaemonAt } from '../src/mcp/daemon-registry';
import { tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { installGitSyncHook } from '../src/sync/git-hooks';
import { writeStoredTrail } from '../src/ui-server/api/trail-store';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';

// A plain copy of `fs`, so single functions can be spied on.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  CODEGRAPH_DIR: process.env.CODEGRAPH_DIR,
};
let tmp: string;
let home: string;
let project: string;
let children: ChildProcessWithoutNullStreams[];

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uninit-')));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  delete process.env.CODEGRAPH_DIR;
  project = path.join(tmp, 'app');
  write(path.join(project, 'src', 'a.ts'), 'export function hello() { return 1; }\n');
  children = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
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

function write(file: string, content = 'mine\n'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function tree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split(path.sep).join('/')).sort();
}

/** {@link tree} without the files SQLite leaves when the database is read to verify it. */
const kept = (dir: string): string[] => tree(dir).filter((name) => !/codegraph\.db-(shm|wal)$/.test(name));

function recordFiles(): string[] {
  const dir = records.indexRecordsDir();
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

async function indexed(root = project): Promise<CodeGraph> {
  return CodeGraph.init(root, { index: true });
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

function cli(args: string[], cwd = project, extra: NodeJS.ProcessEnv = {}): Promise<{ status: number; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, env: cliEnv(extra), timeout: 120_000 },
      (err, stdout, stderr) => resolve({ status: err ? ((err.code as number) ?? -1) : 0, output: stdout + stderr }),
    );
    child.stdin?.end();
  });
}

/** An MCP client of `serve --mcp`, one `codegraph_explore` call already answered. */
async function serve(extra: NodeJS.ProcessEnv): Promise<{ errors: () => string }> {
  const recorder = recordSpawns(project);
  const child = spawn(process.execPath, ['--liftoff-only', ...recorder.args, BIN, 'serve', '--mcp', '--path', project], {
    cwd: project,
    env: { ...cliEnv({ CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '60000', ...extra }), ...recorder.env },
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (b) => (out += b));
  child.stderr.on('data', (b) => (err += b));
  child.stdin.on('error', () => {});
  const call = async (id: number, method: string, params: unknown): Promise<void> => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await until(() => out.includes(`"id":${id}`), `a reply to ${method}\n${err}`);
  };
  await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  await call(2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'hello' } });
  return { errors: () => err };
}

/** An external index with a newer one inside the project that hides it, as an older CodeGraph's `init` leaves. */
async function shadowed(): Promise<{ folder: string; inside: string }> {
  const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
  (await indexed()).close();
  const inside = path.join(project, '.codegraph');
  fs.mkdirSync(inside);
  for (const name of ['codegraph.db', '.gitignore']) fs.copyFileSync(path.join(folder, name), path.join(inside, name));
  expect(getCodeGraphDir(project)).toBe(inside);
  return { folder, inside };
}

describe('uninit of a project with an index inside and an external one', () => {
  it('removes both and the record, and names what stays in each', async () => {
    const { folder, inside } = await shadowed();
    write(path.join(inside, 'mine.txt'));
    write(path.join(folder, 'notes.txt'));
    expect(removalPlan(project)).toEqual({ inside, external: { kind: 'usable', folder, database: true } });

    const removed = CodeGraph.removeIndex(project);

    expect(removed.map((r) => [r.dir, r.external, r.remaining])).toEqual([
      [inside, false, ['mine.txt']],
      [folder, true, ['notes.txt']],
    ]);
    expect(tree(inside)).toEqual(['mine.txt']);
    expect(tree(folder)).toEqual(['notes.txt']);
    expect(recordFiles()).toEqual([]);
    expect(CodeGraph.isInitialized(project)).toBe(false);
  });

  it('drops only the record of an external folder that holds nothing of this project', async () => {
    const { folder, inside } = await shadowed();
    fs.writeFileSync(path.join(folder, records.INDEX_MARKER_FILENAME), `${path.join(tmp, 'elsewhere')}\n`);
    fs.rmSync(path.join(folder, 'codegraph.db'));
    const before = tree(folder);

    const removed = CodeGraph.removeIndex(project);

    expect(removed[1]).toMatchObject({ dir: folder, notEmptied: expect.stringContaining('holds no index') });
    expect(tree(folder)).toEqual(before);
    expect(fs.existsSync(inside)).toBe(false);
    expect(recordFiles()).toEqual([]);
  });

  it('says so when the external folder cannot be found, and drops its record', async () => {
    const { folder, inside } = await shadowed();
    fs.rmSync(folder, { recursive: true });
    expect(removalPlan(project).external).toEqual({ kind: 'missing', folder });

    const removed = CodeGraph.removeIndex(project);

    expect(removed[1]).toMatchObject({ dir: folder, missing: true });
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(inside)).toBe(false);
    expect(recordFiles()).toEqual([]);
  });

  it('removes nothing while another process holds the external folder', async () => {
    const { folder, inside } = await shadowed();
    write(path.join(folder, 'writer.pid'), JSON.stringify({ pid: process.ppid, mode: 'direct', startedAt: Date.now() }));

    expect(() => CodeGraph.removeIndex(project)).toThrow(/writer PID \d+ is still running/);
    expect(fs.existsSync(path.join(inside, 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(recordFiles()).toHaveLength(1);
  });

  it('stays claimed while the database is deleted when the registered folder is a link to .codegraph', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    const inside = path.join(project, '.codegraph');
    fs.renameSync(folder, inside);
    fs.symlinkSync(inside, folder, 'junction');
    const database = path.join(inside, 'codegraph.db');
    const held: boolean[] = [];
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target === database) {
        for (const name of ['rebuild.pid', 'codegraph.lock']) held.push(fs.existsSync(path.join(inside, name)));
      }
      rm(target, options);
    });

    CodeGraph.removeIndex(project);

    expect(held).toEqual([true, true]);
    // The marker that came along is no file of an index inside a project.
    expect(tree(inside)).toEqual([records.INDEX_MARKER_FILENAME]);
    expect(fs.lstatSync(folder, { throwIfNoEntry: false })).toBeUndefined();
    expect(recordFiles()).toEqual([]);
  });

  it('keeps a server that stepped aside off the external index until both are gone', async () => {
    const { folder, inside } = await shadowed();
    const server = await serve({});
    await until(() => fs.existsSync(path.join(inside, 'writer.pid')), 'the writer lock');
    // As `codegraph uninit` does: the rebuild lock tells the server to step aside.
    tryAcquireWriterLock(project, 'rebuild', 'rebuild.pid');
    await until(() => server.errors().includes('Stepped aside'), 'the server to step aside');
    const unlink = fs.unlinkSync;
    const seen: boolean[] = [];
    vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      unlink(target);
      // The database inside is gone by now: give the server several polls.
      if (target === path.join(inside, '.gitignore')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
        seen.push(fs.existsSync(path.join(folder, 'writer.pid')));
      }
    });

    CodeGraph.removeIndex(project);

    expect(seen).toEqual([false]);
    await sleep(1000);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(inside)).toBe(false);
  }, 120_000);
});

describe('uninit after the folders changed or could not be read', () => {
  /** Permission bits don't bind root, and Windows has none. */
  const modesBind = process.platform !== 'win32' && process.getuid?.() !== 0;

  it('removes nothing when the folders differ from the ones confirmed', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    const confirmed = removalPlan(project);
    // As `move --index-dir` does while the question waits.
    const elsewhere = path.join(tmp, 'other');
    fs.cpSync(folder, elsewhere, { recursive: true });
    fs.chmodSync(elsewhere, 0o700);
    records.replaceIndexRecord({ root: records.listIndexRecords()[0]!.record!.root, folder: elsewhere });
    const before = [tree(folder), tree(elsewhere)];

    expect(() => CodeGraph.removeIndex(project, confirmed)).toThrow(/has changed since it was confirmed/);
    expect([tree(folder), tree(elsewhere)].map((t) => t.includes('codegraph.db'))).toEqual([true, true]);
    expect(kept(elsewhere)).toEqual(before[1]);
    expect(recordFiles()).toHaveLength(1);

    CodeGraph.removeIndex(project, removalPlan(project));
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  it('takes a folder holding a database for nothing a move left', async () => {
    const { inside } = await shadowed();

    expect(hasMoveLeftovers(project)).toBe(null);
    expect(fs.existsSync(path.join(inside, 'codegraph.db'))).toBe(true);
  });

  it('leaves an empty folder of the user that CODEGRAPH_DIR names', async () => {
    process.env.CODEGRAPH_DIR = 'mine';
    optInExternalIndex(project, { probe: () => null });
    (await indexed()).close();
    fs.mkdirSync(path.join(project, 'mine'));

    CodeGraph.removeIndex(project);

    expect(fs.existsSync(path.join(project, 'mine'))).toBe(true);
  });

  it('stops at a project whose record cannot be read, and says what a rerun without it would act on', async () => {
    (await indexed()).close();
    const child = path.join(project, 'child');
    write(path.join(child, 'b.ts'), 'export const b = 1;\n');
    const { folder } = optInExternalIndex(child, { probe: () => null });
    (await indexed(child)).close();
    const record = records.indexRecordFile(child);
    const held = fs.readFileSync(record, 'utf-8');
    fs.writeFileSync(record, '{\n');

    for (const args of [['uninit', '-f'], ['move', '--external', '-y']]) {
      const run = await cli(args, child);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(`The index record ${record} of ${child} can't be read`);
      expect(run.output).not.toContain('Ignoring');
      expect(run.output).toContain('Repair it, then run the command again');
      expect(run.output).toContain(`would act on the project above it, ${project}`);
    }

    fs.writeFileSync(record, held);
    const repaired = await cli(['uninit', '-f'], child);
    expect(repaired.status, repaired.output).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(path.join(project, '.codegraph', 'codegraph.db'))).toBe(true);
  });

  it('stops at an unreadable record behind an index inside, and never writes over it', async () => {
    const { folder, inside } = await shadowed();
    const record = records.indexRecordFile(project);
    fs.writeFileSync(record, '{\n');

    for (const args of [['uninit', '-f'], ['move', '--external', '-y'], ['move', '--internal', '-y']]) {
      const run = await cli(args);
      expect(run.status, `${args.join(' ')}: ${run.output}`).toBe(1);
      expect(run.output).toContain(record);
      expect(run.output).toContain('Repair or delete it, then run the command again');
    }
    expect(() => CodeGraph.removeIndex(project)).toThrow(/can't be read/);
    expect(fs.readFileSync(record, 'utf-8')).toBe('{\n');
    expect(fs.existsSync(path.join(inside, 'codegraph.db'))).toBe(true);

    fs.rmSync(record);
    const run = await cli(['uninit', '-f']);
    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
  });

  it('refuses behind an index inside when a file stands where the external folder was', async () => {
    const { folder, inside } = await shadowed();
    fs.rmSync(folder, { recursive: true });
    write(folder);
    const record = records.indexRecordFile(project);

    const refused = await cli(['uninit', '-f']);
    expect(refused.status, refused.output).toBe(1);
    expect(refused.output).toContain(`${folder}, which is a file, not a folder`);
    expect(refused.output).toContain(`delete ${record} to drop the registration`);
    expect(refused.output).not.toContain('ENOTDIR');
    expect(fs.existsSync(path.join(inside, 'codegraph.db'))).toBe(true);

    fs.rmSync(record);
    const run = await cli(['uninit', '-f']);
    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('gives both ways out for a foreign marker beside a database that is not CodeGraph\'s', async () => {
    const { folder } = optInExternalIndex(project, { probe: () => null });
    (await indexed()).close();
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
    write(path.join(folder, 'codegraph.db'), 'not a database');
    const marker = write(path.join(folder, records.INDEX_MARKER_FILENAME), '/somewhere/else\n');

    const refused = await cli(['uninit', '-f']);
    expect(refused.status, refused.output).toBe(1);
    expect(refused.output).toContain(`write ${project} into ${marker}`);
    expect(refused.output).toContain(`If it is not, delete ${records.indexRecordFile(project)}`);

    fs.writeFileSync(marker, `${project}\n`);
    const run = await cli(['uninit', '-f']);
    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it.runIf(modesBind)('says the project is still registered when the external folder cannot be reached', async () => {
    const { folder, inside } = await shadowed();
    fs.chmodSync(folder, 0o000);
    try {
      const run = await cli(['uninit', '-f']);

      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain(`still registered with an index in ${folder}`);
      expect(run.output).not.toContain('Removed CodeGraph from');
      expect(run.output).toContain(`delete ${records.indexRecordFile(project)} to drop the registration`);
      expect(run.output).toContain('once it can be reached');
      expect(fs.existsSync(inside)).toBe(false);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  it.runIf(modesBind).each([
    ['its files cannot be examined', (folder: string) => [folder, 0o400] as const],
    ['its marker cannot be read', (folder: string) => [path.join(folder, records.INDEX_MARKER_FILENAME), 0o000] as const],
  ])('keeps the record of a folder when %s', async (_name, closed) => {
    const { folder } = optInExternalIndex(project, { probe: () => null });
    (await indexed()).close();
    const [shut, mode] = closed(folder);
    const usual = fs.statSync(shut).mode;
    fs.chmodSync(shut, mode);
    try {
      expect(() => removeLoneIndexRecord(project)).toThrow(/can't be examined \(EACCES/);
      expect((await cli(['uninit', '-f'])).output).toContain("can't be examined (EACCES");
      expect(recordFiles()).toHaveLength(1);
    } finally {
      fs.chmodSync(shut, usual);
    }
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
  });

  describe('an external folder with a database whose marker names another project', () => {
    const disown = (folder: string): void => { write(path.join(folder, records.INDEX_MARKER_FILENAME), "/somewhere/else\n"); };
    const record = (): string => records.indexRecordFile(project);
    const marker = (folder: string): string => path.join(folder, records.INDEX_MARKER_FILENAME);

    /** Both ways out, as a refusal words them. */
    function expectBothWays(output: string, folder: string): void {
      expect(output).toContain(`write ${project} into ${marker(folder)}`);
      expect(output).toContain(`If it is not, delete ${record()}`);
    }

    it.each(['the marker', 'the record'])('is refused by every command with both ways out; following %s works', async (way) => {
      const { folder } = optInExternalIndex(project, { probe: () => null });
      (await indexed()).close();
      disown(folder);
      const other = path.join(tmp, 'other');

      for (const args of [['init', '--index-dir', other], ['move', '--internal', '-y'], ['uninit']]) {
        const run = await cli(args);
        expectBothWays(run.output, folder);
        expect(run.output, args.join(' ')).not.toContain('permanently delete');
      }

      if (way === 'the marker') {
        fs.writeFileSync(marker(folder), `${project}\n`);
        expect((await cli(['uninit', '-f'])).status).toBe(0);
        expect(fs.existsSync(folder)).toBe(false);
      } else {
        fs.rmSync(record());
        const run = await cli(['init', '--index-dir', other, '-y']);
        expect(run.status, run.output).toBe(0);
        expect(getCodeGraphDir(project).startsWith(other)).toBe(true);
        expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
      }
    });

    it.each(['the marker', 'the record'])('beside an index inside is left with its record; following %s works', async (way) => {
      const { folder, inside } = await shadowed();
      disown(folder);

      const asked = await cli(['uninit']);
      expect(asked.output).toContain(`keep ${folder} and its record`);
      expect(asked.output).not.toContain(`delete CodeGraph's files in ${folder}`);
      const run = await cli(['uninit', '-f']);
      expect(run.status, run.output).toBe(0);
      expectBothWays(run.output, folder);
      expect(fs.existsSync(inside)).toBe(false);
      expect(run.output).toContain(`still registered with an index in ${folder}`);
      expect(run.output).not.toContain('Removed CodeGraph from');
      expect(fs.existsSync(record())).toBe(true);

      if (way === 'the marker') {
        fs.writeFileSync(marker(folder), `${project}\n`);
        expect((await cli(['uninit', '-f'])).status).toBe(0);
        expect(fs.existsSync(folder)).toBe(false);
      } else {
        fs.rmSync(record());
        const again = await cli(['init', '-y']);
        expect(again.status, again.output).toBe(0);
        expect(getCodeGraphDir(project)).toBe(inside);
        expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
      }
    });
  });

  it.runIf(modesBind)('counts a folder it cannot remove as a warning, once its files are gone', async () => {
    (await indexed()).close();
    const dir = getCodeGraphDir(project);
    fs.chmodSync(project, 0o500);
    try {
      const [removed] = CodeGraph.removeIndex(project);

      expect(removed!.warning).toContain(dir);
      expect(removed!.remaining).toEqual([]);
      expect(tree(dir)).toEqual([]);
    } finally {
      fs.chmodSync(project, 0o700);
    }
  });

  it.runIf(modesBind).each([
    ['the folder itself', (folder: string) => folder],
    ['the folder above it', (folder: string) => path.dirname(folder)],
  ])('removes the index inside and keeps the record when %s cannot be read', async (_name, closed) => {
    const { folder, inside } = await shadowed();
    const shut = closed(folder);
    fs.chmodSync(shut, 0o000);
    try {
      expect(removalPlan(project).external).toEqual({ kind: 'unreachable', folder, why: 'EACCES' });

      const removed = CodeGraph.removeIndex(project);

      expect(removed[1]).toMatchObject({ dir: folder, notEmptied: expect.stringContaining('EACCES') });
      expect(fs.existsSync(inside)).toBe(false);
      expect(recordFiles()).toHaveLength(1);
      // Now the only index: nothing to remove until it can be reached.
      expect(() => CodeGraph.removeIndex(project)).toThrow(/can't be examined \(EACCES/);
      expect(recordFiles()).toHaveLength(1);
    } finally {
      fs.chmodSync(shut, 0o700);
    }
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    CodeGraph.removeIndex(project);
    expect(fs.existsSync(folder)).toBe(false);
  });
});

describe('uninit of a project whose external folder is missing', () => {
  it('removes just the record, and only once the folder is gone', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    expect(() => removeLoneIndexRecord(project)).toThrow(/holds an index, so its record stays/);
    fs.rmSync(folder, { recursive: true });

    expect(removalPlan(project)).toEqual({ inside: null, external: { kind: 'missing', folder } });
    expect(() => CodeGraph.removeIndex(project)).toThrow(/removes the registration/);
    expect(recordFiles()).toHaveLength(1);
    expect(removeLoneIndexRecord(project)).toBe(folder);

    expect(recordFiles()).toEqual([]);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.readdirSync(project)).toEqual(['src']);
  });
});

describe('uninit of a project whose recorded folder holds nothing of its index', () => {
  const emptied = (folder: string) => {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
  };
  const stranger = (folder: string) => {
    emptied(folder);
    write(path.join(folder, records.INDEX_MARKER_FILENAME), `${path.join(tmp, 'elsewhere')}\n`);
    write(path.join(folder, 'notes.txt'));
  };
  const uninit = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, [BIN, 'uninit', ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input: 'y\n',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', NO_COLOR: '1' },
    });

  it.each([['emptied', emptied], ["another project's, without a database", stranger]] as const)(
    'offers to remove just the record, and touches nothing in the folder: %s',
    async (_name, spoil) => {
      const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
      (await indexed()).close();
      spoil(folder);
      const held = tree(folder);

      // What `init --index-dir <elsewhere>` says to run.
      expect(() => optInExternalIndex(project, { indexDir: path.join(tmp, 'other'), probe: () => null }))
        .toThrow(`Run "codegraph uninit" in ${project} to drop that registration`);
      const output = uninit(project);

      expect(output).toContain('Remove just the record of it?');
      expect(recordFiles()).toEqual([]);
      expect(tree(folder)).toEqual(held);
      optInExternalIndex(project, { indexDir: path.join(tmp, 'other'), probe: () => null });
    },
  );

  it('does not reach the project above, with -f or from a folder below', async () => {
    const parent = path.join(tmp, 'outer');
    write(path.join(parent, 'src', 'a.ts'), 'export function hello() { return 1; }\n');
    (await CodeGraph.init(parent, { index: true })).close();
    const nested = path.join(parent, 'nested');
    write(path.join(nested, 'sub', 'b.ts'), 'export const b = 1;\n');
    const { folder } = optInExternalIndex(nested, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    emptied(folder);

    uninit(path.join(nested, 'sub'), '-f');

    expect(recordFiles()).toEqual([]);
    expect(CodeGraph.isInitialized(parent)).toBe(true);
    expect(fs.existsSync(folder)).toBe(true);
  });
});

describe('uninit that only drops a registration', () => {
  /** A folder that is not this project's and has files under the names of the locks. */
  const stranger = (folder: string): void => {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
    write(path.join(folder, records.INDEX_MARKER_FILENAME), `${path.join(tmp, 'elsewhere')}\n`);
    write(path.join(folder, 'codegraph.lock'), 'not a process number');
    write(path.join(folder, 'rebuild.pid'), 'mine');
  };
  const contents = (folder: string): string[] =>
    tree(folder).map((name) => `${name}: ${fs.readFileSync(path.join(folder, name), 'utf8')}`);

  it('writes nothing into the folder, also one that cannot be written to', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    stranger(folder);
    const before = contents(folder);
    fs.chmodSync(folder, 0o500);
    try {
      const run = await cli(['uninit', '-f']);

      expect(run.status, run.output).toBe(0);
      expect(recordFiles()).toEqual([]);
      expect(contents(folder)).toEqual(before);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  it('nor into a hidden folder behind an index inside the project', async () => {
    const { folder, inside } = await shadowed();
    stranger(folder);
    fs.rmSync(path.join(folder, 'codegraph.db'), { force: true });
    const before = contents(folder);
    fs.chmodSync(folder, 0o500);
    try {
      CodeGraph.removeIndex(project);

      expect(fs.existsSync(inside)).toBe(false);
      expect(recordFiles()).toEqual([]);
      expect(contents(folder)).toEqual(before);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });
});

describe('uninit, through the library', () => {
  it.each(['inside', 'hidden external'])('does not wait for a database that cannot be deleted, on Windows either: %s', async (which) => {
    let dir: string;
    if (which === 'inside') {
      (await indexed()).close();
      dir = getCodeGraphDir(project);
    } else {
      dir = (await shadowed()).folder;
    }
    const database = path.join(dir, 'codegraph.db');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const rm = fs.rmSync;
    let attempts = 0;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target !== database) return rm(target, options);
      attempts++;
      throw Object.assign(new Error('Database file is busy'), { code: 'EPERM' });
    });
    // Windows only where the delete asks: elsewhere it would file records under
    // another casing of the project.
    Object.defineProperty(process, 'platform', {
      configurable: true,
      get: () => (new Error().stack!.includes('removeDatabaseFiles') ? 'win32' : platform.value),
    });
    try {
      expect(() => CodeGraph.removeIndex(project)).toThrow('Database file is busy');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(attempts).toBe(1);
  }, 30_000);

  it("leaves a file CodeGraph did not create, names it, and removes CodeGraph's own", async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    write(path.join(dir, 'notes.txt'));
    write(path.join(dir, 'cache', 'old.bin'));
    write(path.join(dir, 'daemon.key'));
    write(path.join(dir, 'other.log'));
    write(path.join(dir, 'ui', 'layout.json'));
    write(path.join(dir, 'ui', 'trails', 'tour.json'), '{}\n');
    write(path.join(dir, 'ui', 'trails', `tour.json.12.${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.tmp`));
    write(path.join(dir, '.dirty'), '');
    write(path.join(dir, 'daemon.pid.12.tmp'));
    write(path.join(dir, 'codegraph.lock.break.12.0.tmp'));

    const [removed] = cg.uninitialize();

    expect(tree(dir)).toEqual(['cache', 'cache/old.bin', 'daemon.key', 'notes.txt', 'other.log', 'ui', 'ui/layout.json']);
    expect(removed!.dir).toBe(dir);
    expect(removed!.remaining.sort()).toEqual(['cache', 'daemon.key', 'notes.txt', 'other.log', 'ui/layout.json']);
    expect(CodeGraph.isInitialized(project)).toBe(false);
  });

  it('removes an external index and its record, though a foreign file keeps the folder', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    const cg = await indexed();
    write(path.join(folder, 'notes.txt'));
    expect(recordFiles()).toHaveLength(1);

    const [removed] = cg.uninitialize();

    expect(tree(folder)).toEqual(['notes.txt']);
    expect(removed!.remaining).toEqual(['notes.txt']);
    expect(recordFiles()).toEqual([]);
    expect(fs.readdirSync(project)).toEqual(['src']);
  });

  it('removes nothing from a folder whose record or marker does not name the project', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    const file = path.join(records.indexRecordsDir(), recordFiles()[0]!);
    const record = fs.readFileSync(file, 'utf-8');
    const marker = path.join(folder, records.INDEX_MARKER_FILENAME);
    const root = fs.readFileSync(marker, 'utf-8');
    const before = tree(folder);

    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(record), root: path.join(tmp, 'elsewhere') }));
    expect(() => CodeGraph.removeIndex(project)).toThrow(/names another project/);
    fs.writeFileSync(file, record);

    fs.writeFileSync(marker, `${path.join(tmp, 'elsewhere')}\n`);
    expect(() => CodeGraph.removeIndex(project)).toThrow(/project-root file in .+ is missing or does not name/);
    fs.rmSync(marker);
    expect(() => CodeGraph.removeIndex(project)).toThrow(/project-root file in .+ is missing or does not name/);

    expect(tree(folder)).toEqual(before.filter((name) => name !== records.INDEX_MARKER_FILENAME));
    expect(recordFiles()).toHaveLength(1);
    fs.writeFileSync(marker, root);
    CodeGraph.removeIndex(project);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('finishes an external removal that was interrupted after the database went', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    fs.rmSync(path.join(folder, 'codegraph.db'));
    write(path.join(folder, 'daemon.log'));

    CodeGraph.removeIndex(project);

    expect(fs.existsSync(folder)).toBe(false);
    expect(recordFiles()).toEqual([]);
  });

  it('drops the record while the project is still held, and before the marker', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    const cg = await indexed();
    const record = path.join(records.indexRecordsDir(), recordFiles()[0]!);
    const held: boolean[] = [];
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target === record) {
        for (const name of ['rebuild.pid', 'codegraph.lock', records.INDEX_MARKER_FILENAME]) {
          held.push(fs.existsSync(path.join(folder, name)));
        }
      }
      rm(target, options);
    });

    cg.uninitialize();

    expect(held).toEqual([true, true, true]);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('keeps a record that was pointed elsewhere while the files were going', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    const cg = await indexed();
    write(path.join(folder, 'daemon.log'));
    const root = records.listIndexRecords()[0]!.record!.root;
    const elsewhere = path.join(tmp, 'relinked');
    const relink = (target: fs.PathLike): void => {
      if (target === path.join(folder, 'daemon.log')) records.replaceIndexRecord({ root, folder: elsewhere });
    };
    const rm = fs.rmSync;
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => (relink(target), rm(target, options)));
    vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => (relink(target), unlink(target)));

    cg.uninitialize();

    expect(records.listIndexRecords().map((e) => e.record?.folder)).toEqual([elsewhere]);
  });

  it('takes a saved trail or a log from a CODEGRAPH_DIR of the user only when it can tell they are its own', async () => {
    process.env.CODEGRAPH_DIR = 'src';
    const cg = await indexed();
    const src = path.join(project, 'src');
    writeStoredTrail(project, {
      version: 1, id: 'saved', name: 'saved', note: '', author: '', createdAt: '', updatedAt: '', hops: [],
    });
    const mine = write(path.join(src, 'ui', 'trails', 'tour.json'), '{"name":"my tour","hops":[1]}\n');
    for (const name of ['errors.log', 'daemon.log', '.dirty']) write(path.join(src, name));

    const [removed] = cg.uninitialize();

    expect(tree(src)).toEqual(['.dirty', 'a.ts', 'daemon.log', 'errors.log', 'ui', 'ui/trails', 'ui/trails/tour.json']);
    expect(removed!.remaining).toEqual(['.dirty', 'a.ts', 'daemon.log', 'errors.log', 'ui/trails/tour.json']);
    expect(fs.readFileSync(mine, 'utf-8')).toContain('my tour');
  });

  it('removes a dangling link and a link to a folder standing under its own names', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    const outside = path.join(tmp, 'outside');
    write(path.join(outside, 'precious.txt'));
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(dir, 'daemon.log'), 'junction');
    fs.symlinkSync(outside, path.join(dir, 'errors.log'), 'junction');

    expect(cg.uninitialize()[0]!.remaining).toEqual([]);

    expect(fs.existsSync(dir)).toBe(false);
    expect(tree(outside)).toEqual(['precious.txt']);
  });

  it('knows no file that nothing writes', () => {
    expect(isCodeGraphFile('.gitignore.move.tmp')).toBe(false);
    expect(isCodeGraphFile('codegraph.db.move.tmp')).toBe(true);
  });

  it('measures a folder past a file that went away', () => {
    const dir = path.join(tmp, 'sized');
    write(path.join(dir, 'kept'), '12345');
    const gone = write(path.join(dir, 'gone'), '123');
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: string) => {
      if (p === gone) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return stat(p);
    }) as typeof fs.statSync);

    expect(folderSize(dir)).toBe(5);
    expect(() => folderSize(path.join(tmp, 'none'))).toThrow(/ENOENT/);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('measures a folder past one it cannot read', () => {
    const dir = path.join(tmp, 'sized');
    write(path.join(dir, 'kept'), '12345');
    write(path.join(dir, 'closed', 'x'));
    fs.chmodSync(path.join(dir, 'closed'), 0o000);
    try {
      expect(folderSize(dir)).toBe(5);
    } finally {
      fs.chmodSync(path.join(dir, 'closed'), 0o700);
    }
  });

  it('takes saved trails in a folder without a database for no index, and keeps them', async () => {
    (await indexed()).close();
    const dir = path.join(project, '.codegraph');
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
    write(path.join(dir, 'ui', 'trails', 'tour.json'));

    expect(removalPlan(project)).toEqual({ inside: null, external: null });
    expect(() => CodeGraph.removeIndex(project)).toThrow(/No CodeGraph index/);
    expect(tree(dir)).toEqual(['ui', 'ui/trails', 'ui/trails/tour.json']);
  });

  it('refuses a folder that holds no CodeGraph index, and touches nothing in it', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    cg.close();
    fs.rmSync(path.join(dir, 'codegraph.db'));
    write(path.join(dir, 'daemon.log'));
    const before = tree(dir);

    expect(() => cg.uninitialize()).toThrow(/No CodeGraph index/);
    expect(tree(dir)).toEqual(before);
  });

  it('refuses a regular file where the data folder should be', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    cg.close();
    fs.rmSync(dir, { recursive: true });
    write(dir);

    expect(() => cg.uninitialize()).toThrow(/is a file/);
    expect(fs.readFileSync(dir, 'utf-8')).toBe('mine\n');
  });

  it('removes only the link of a symlinked data folder', async () => {
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    // A junction on Windows, which needs no privilege; elsewhere a symlink.
    fs.symlinkSync(target, path.join(project, '.codegraph'), 'junction');
    const cg = await indexed();
    write(path.join(target, 'notes.txt'));
    cg.close();
    const before = tree(target);
    const reopened = CodeGraph.openSync(project);

    const [removed] = reopened.uninitialize();

    expect(removed!.link).toBe(true);
    expect(fs.readdirSync(project)).toEqual(['src']);
    expect(kept(target)).toEqual(before);
  });

  it.runIf(process.platform === 'win32')('does not follow a junction inside the folder', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    write(path.join(tmp, 'outside', 'precious.txt'));
    write(path.join(tmp, 'shared-trails', 'tour.json'));
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(dir, 'cache'), 'junction');
    fs.mkdirSync(path.join(dir, 'ui'));
    fs.symlinkSync(path.join(tmp, 'shared-trails'), path.join(dir, 'ui', 'trails'), 'junction');

    const [removed] = cg.uninitialize();

    expect(tree(path.join(tmp, 'outside'))).toEqual(['precious.txt']);
    expect(tree(path.join(tmp, 'shared-trails'))).toEqual(['tour.json']);
    expect(removed!.remaining.sort()).toEqual(['cache', 'ui/trails']);
  });

  it.runIf(process.platform !== 'win32')('unlinks a symlink inside the folder and leaves its target', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    const target = write(path.join(tmp, 'outside', 'precious.txt'));
    fs.symlinkSync(target, path.join(dir, 'daemon.log'));
    fs.symlinkSync(path.dirname(target), path.join(dir, 'cache'));
    fs.mkdirSync(path.join(dir, 'ui'));
    write(path.join(tmp, 'shared-trails', 'tour.json'));
    fs.symlinkSync(path.join(tmp, 'shared-trails'), path.join(dir, 'ui', 'trails'));

    const [removed] = cg.uninitialize();

    expect(tree(path.join(tmp, 'outside'))).toEqual(['precious.txt']);
    expect(tree(path.join(tmp, 'shared-trails'))).toEqual(['tour.json']);
    expect(fs.readdirSync(dir).sort()).toEqual(['cache', 'ui']);
    expect(removed!.remaining.sort()).toEqual(['cache', 'ui/trails']);
  });

  it('removes only its own files from a CODEGRAPH_DIR that holds source, keeping a .gitignore the user wrote', async () => {
    process.env.CODEGRAPH_DIR = 'src';
    const gitignore = write(path.join(project, 'src', '.gitignore'), 'build/\n');
    const cg = await indexed();

    const [removed] = cg.uninitialize();

    expect(tree(path.join(project, 'src'))).toEqual(['.gitignore', 'a.ts']);
    expect(fs.readFileSync(gitignore, 'utf-8')).toBe('build/\n');
    expect(removed!.remaining.sort()).toEqual(['.gitignore', 'a.ts']);
  });

  it('removes a local-only .gitignore CodeGraph wrote, and the folder with it', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    fs.writeFileSync(path.join(dir, '.gitignore'), '*\r\n');

    expect(cg.uninitialize()[0]!.remaining).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("keeps the per-user files of a project rooted at the home folder", async () => {
    write(path.join(home, 'src', 'a.ts'), 'export function hello() { return 1; }\n');
    const cg = await indexed(home);
    const dir = path.join(home, '.codegraph');
    const perUser = [
      'beta-signup.json',
      'current',
      'daemon.key',
      'daemons/abc.json',
      'indexes/abc.json',
      'telemetry.json',
      'versions/1.0.0/bin/codegraph',
    ];
    for (const file of perUser) write(path.join(dir, file), '{}\n');
    write(path.join(dir, 'notes.txt'));

    const [removed] = cg.uninitialize();

    expect(tree(dir).filter((p) => fs.statSync(path.join(dir, p)).isFile())).toEqual([...perUser, 'notes.txt'].sort());
    expect(removed!.userState).toEqual(
      ['beta-signup.json', 'current', 'daemon.key', 'daemons', 'indexes', 'telemetry.json', 'versions'],
    );
    expect(removed!.remaining).toEqual(['notes.txt']);
  });

  it('refuses while another process holds the writer lock', async () => {
    const cg = await indexed();
    const dir = getCodeGraphDir(project);
    // The test runner's parent: a live process that is not this one.
    write(path.join(dir, 'writer.pid'), JSON.stringify({ pid: process.ppid, mode: 'direct', startedAt: Date.now() }));

    expect(() => cg.uninitialize()).toThrow(/writer PID \d+ is still running/);
    expect(fs.existsSync(path.join(dir, 'codegraph.db'))).toBe(true);
  });
});

describe('uninit, through the CLI', () => {
  it('names the folder and what is left in it, and drops the record of an external index', async () => {
    const init = await cli(['init', '-y', '--index-dir', path.join(tmp, 'ix')]);
    expect(init.status, init.output).toBe(0);
    const folder = getCodeGraphDir(project);
    write(path.join(folder, 'notes.txt'));

    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain(folder);
    expect(run.output).toContain('notes.txt');
    expect(tree(folder)).toEqual(['notes.txt']);
    expect(recordFiles()).toEqual([]);
  });

  it('removes a registered folder that .codegraph links to, and the sync hooks', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    const inside = path.join(project, '.codegraph');
    fs.symlinkSync(folder, inside, 'junction');
    execFileSync('git', ['init', '-q'], { cwd: project });
    // Over a `core.hooksPath` of the developer's own configuration.
    execFileSync('git', ['config', 'core.hooksPath', '.git/hooks'], { cwd: project });
    expect(installGitSyncHook(project).installed).not.toEqual([]);

    const asked = await cli(['uninit']);
    expect(asked.output).toContain(`remove the link ${inside}`);
    expect(asked.output).not.toContain('stays');
    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain('sync hook');
    expect(run.output).toContain(`Removed the link ${inside}`);
    expect(run.output).not.toContain('as it was');
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.lstatSync(inside, { throwIfNoEntry: false })).toBeUndefined();
    expect(recordFiles()).toEqual([]);
  });

  it('says what became of the external folder also when the one inside cannot be removed', async () => {
    const { folder, inside } = await shadowed();
    fs.writeFileSync(path.join(folder, records.INDEX_MARKER_FILENAME), `${path.join(tmp, 'elsewhere')}\n`);
    const preload = write(path.join(tmp, 'stuck-folder.cjs'), `
      const fs = require('fs');
      const real = fs.rmdirSync;
      fs.rmdirSync = (dir, ...args) => {
        if (dir === ${JSON.stringify(inside)}) throw Object.assign(new Error('the folder is stuck'), { code: 'EPERM' });
        return real(dir, ...args);
      };
    `);

    const run = await cli(['uninit', '-f'], project, { NODE_OPTIONS: `--require ${preload}` });

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('the folder is stuck');
    expect(run.output).toContain('its record kept');
  });

  it('runs again after an interrupted removal of an external index', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    fs.rmSync(path.join(folder, 'codegraph.db'));

    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
    expect(recordFiles()).toEqual([]);
  });

  it('asks about the folder it will remove, and a no removes nothing', async () => {
    (await indexed()).close();
    const run = await cli(['uninit'], path.join(project, 'src'));

    expect(run.output).toContain(path.join(project, '.codegraph'));
    expect(CodeGraph.isInitialized(project)).toBe(true);
  });

  describe('in a folder whose data folder holds only the committed .gitignore', () => {
    /** A fresh clone of a repository that commits it. */
    const clone = (dir: string): string => write(path.join(dir, '.codegraph', '.gitignore'), '*.db\n');

    it('says it is not initialized, as before, and leaves the file', async () => {
      const gitignore = clone(project);

      const run = await cli(['uninit', '-f']);

      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain(`CodeGraph is not initialized in ${project}`);
      expect(fs.existsSync(gitignore)).toBe(true);
    });

    it('walks up to the project above, as before', async () => {
      (await indexed()).close();
      const gitignore = clone(path.join(project, 'pkg'));

      const run = await cli(['uninit', '-f'], path.join(project, 'pkg'));

      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain(`Removed CodeGraph from ${project}`);
      expect(fs.existsSync(gitignore)).toBe(true);
    });
  });

  it.runIf(process.platform !== 'win32')('takes the per-user folder of a home reached through a link for no leftover', async () => {
    const link = path.join(tmp, 'home-link');
    fs.symlinkSync(home, link);
    write(path.join(home, '.codegraph', 'daemon.key'));

    const run = await cli(['uninit', '-f'], home, { HOME: link });

    expect(run.status, run.output).toBe(0);
    expect(run.output).not.toContain('delete that folder');
    expect(fs.existsSync(path.join(home, '.codegraph', 'daemon.key'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses a redirected project before it claims that project\'s index', async () => {
    (await indexed()).close();
    const other = path.join(tmp, 'other');
    write(path.join(other, 'src', 'b.ts'), 'export function other() { return 2; }\n');
    (await indexed(other)).close();
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(other, alias);
    await serve({ CODEGRAPH_NO_DAEMON: '' });
    const pidFile = path.join(project, '.codegraph', 'daemon.pid');
    await until(() => fs.existsSync(pidFile), 'the daemon');
    const { pid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    const child = spawn(process.execPath, [BIN, 'uninit', alias], { cwd: tmp, env: cliEnv({ CODEGRAPH_NO_DAEMON: '' }) });
    children.push(child);
    let output = '';
    child.stdout.on('data', (b) => (output += b));
    child.stderr.on('data', (b) => (output += b));
    await until(() => output.includes('Continue?'), 'the question');

    fs.unlinkSync(alias);
    fs.symlinkSync(project, alias);
    child.stdin.end('y\n');
    await until(() => child.exitCode !== null, 'uninit to exit');

    expect(child.exitCode, output).toBe(1);
    expect(output).toContain('selected for removal changed');
    expect(isProcessAlive(pid)).toBe(true);
  }, 120_000);

  it('removes an index where taking the locks moves the data folder\'s birth time', async () => {
    (await indexed()).close();
    // Where the file system keeps no birth time Node reports the change time,
    // here once the folder holds the lock of the run.
    const preload = write(path.join(tmp, 'birthtime-is-ctime.cjs'), `
      const fs = require('fs');
      const path = require('path');
      for (const name of ['statSync', 'lstatSync']) {
        const real = fs[name];
        fs[name] = (file, ...args) => {
          const stat = real(file, ...args);
          if (stat && typeof stat.birthtimeNs === 'bigint' && fs.existsSync(path.join(String(file), 'rebuild.pid'))) {
            stat.birthtimeNs = stat.ctimeNs;
          }
          return stat;
        };
      }
    `);

    const run = await cli(['uninit', '-f'], project, { NODE_OPTIONS: `--require ${preload}` });

    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(path.join(project, '.codegraph'))).toBe(false);
  });

  it('says a folder without an index is not initialized, and leaves what is there', async () => {
    const notes = write(path.join(project, '.codegraph', 'daemon.log'));

    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain(`CodeGraph is not initialized in ${project}`);
    expect(fs.existsSync(notes)).toBe(true);
  });

  it('removes a staged .gitignore that an interrupted write left', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    (await indexed()).close();
    write(path.join(folder, `.gitignore-new-${'0af9'.repeat(8)}`), '*\n');

    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('lets two runs at once both end without tripping over a missing file', async () => {
    for (const external of [false, true]) {
      if (external) optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
      (await indexed()).close();
      const dir = getCodeGraphDir(project);

      const runs = await Promise.all([cli(['uninit', '-f']), cli(['uninit', '-f'])]);

      for (const run of runs) expect(run.output).not.toMatch(/ENOENT|no such file/i);
      expect(runs.map((r) => r.status)).toContain(0);
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.readdirSync(project)).toEqual(['src']);
    }
  }, 120_000);

  it.each(['inside', 'outside'])(
    'refuses while the daemon serves the project, and leaves it running (%s)',
    async (place) => {
      if (place === 'outside') optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
      (await indexed()).close();
      const dir = getCodeGraphDir(project);
      await serve({ CODEGRAPH_NO_DAEMON: '' });
      await until(() => fs.existsSync(path.join(dir, 'daemon.pid')), 'the daemon');
      const { pid } = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.pid'), 'utf8'));

      const run = await cli(['uninit', '-f']);

      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(`writer PID ${pid} is still running`);
      expect(isProcessAlive(pid)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'codegraph.db'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'rebuild.pid'))).toBe(false);
    },
    120_000,
  );

  it('refuses while a server without a daemon serves the project, and does not make it step aside', async () => {
    (await indexed()).close();
    const dir = getCodeGraphDir(project);
    const server = await serve({});
    await until(() => fs.existsSync(path.join(dir, 'writer.pid')), 'the writer lock');

    const run = await cli(['uninit', '-f']);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('is still running. Close it and retry.');
    expect(server.errors()).not.toContain('stepping aside');
    expect(fs.existsSync(path.join(dir, 'codegraph.db'))).toBe(true);
  }, 120_000);
});

describe('the list of files CodeGraph creates', () => {
  it('covers everything an index, a server and the viewer write', async () => {
    const { folder } = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null });
    fs.mkdirSync(path.join(folder, 'ui', 'trails'), { recursive: true });
    // Watched, so that locks and temp files that are gone again count too.
    const seen = new Set<string>();
    const watchers = ['', 'ui/trails'].map((sub) =>
      fs.watch(path.join(folder, sub), (_event, name) => {
        if (name) seen.add(sub ? `${sub}/${name}` : String(name));
      }),
    );
    try {
      // A file whose parse never ends, so the run writes its error log.
      write(path.join(project, 'src', 'hang.tsx'), '<a {{b:>c:d(e f)');
      const init = await cli(['init', '-y'], project, { CODEGRAPH_PARSE_TIMEOUT_MS: '400' });
      expect(init.status, init.output).toBe(0);
      writeStoredTrail(project, {
        version: 1, id: 'tour', name: 'tour', note: '', author: '',
        createdAt: '', updatedAt: '', hops: [],
      });
      await serve({ CODEGRAPH_NO_DAEMON: '' });
      await until(() => fs.existsSync(path.join(folder, 'daemon.pid')), 'the daemon');
      await sleep(500);
      for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        seen.add(path.relative(folder, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
      }
    } finally {
      for (const watcher of watchers) watcher.close();
    }
    seen.delete('ui');
    seen.delete('ui/trails');

    const written = [
      '.gitignore', 'codegraph.db', 'codegraph.lock', 'daemon.log', 'daemon.pid', 'errors.log',
      records.INDEX_MARKER_FILENAME, 'rebuild.pid', 'ui/trails/tour.json', 'writer.pid',
    ];
    // A longer socket path goes to the temp folder, as on macOS with its long temp paths.
    if (process.platform !== 'win32' && path.join(folder, 'daemon.sock').length <= 100) written.push('daemon.sock');
    expect([...seen]).toEqual(expect.arrayContaining(written));
    expect([...seen].filter((name) => !isCodeGraphFile(name))).toEqual([]);
  }, 180_000);
});
