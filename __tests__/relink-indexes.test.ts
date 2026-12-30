/**
 * External indexes whose project moved or was deleted: the not-indexed message,
 * `codegraph relink` and `codegraph indexes`.
 *
 * Everything moved or deleted here is under a temp folder the test made, which
 * is also the home of every process it runs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { optInExternalIndex } from '../src/external-index';
import { listIndexes, pruneIndex, pruneRefusal, relinkIndex, type IndexListing } from '../src/index-management';
import * as records from '../src/index-records';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  CODEGRAPH_DIR: process.env.CODEGRAPH_DIR,
};
let tmp: string;
let parent: string;
let children: ChildProcessWithoutNullStreams[];

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-relink-')));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  delete process.env.CODEGRAPH_DIR;
  // Records keep Windows roots lowercased; start there, so paths compare as written.
  if (process.platform === 'win32') tmp = tmp.toLowerCase();
  parent = path.join(tmp, 'ix');
  children = [];
});

afterEach(async () => {
  for (const child of children) child.stdin.end();
  const end = Date.now() + 30_000;
  while (!children.every((c) => c.exitCode !== null || c.signalCode !== null)) {
    if (Date.now() > end) throw new Error('a server is still running');
    await new Promise((r) => setTimeout(r, 25));
  }
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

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

function sources(...segments: string[]): string {
  const dir = path.join(tmp, ...segments);
  write(
    path.join(dir, 'src', 'a.ts'),
    "export function hello(n: string) { return 'hi ' + n; }\n" +
      'export function greet(n: string) { return hello(n); }\n',
  );
  return dir;
}

/** A project indexed into a folder of its own under `parent`. */
async function external(...segments: string[]): Promise<{ root: string; folder: string }> {
  const root = sources(...segments);
  const { folder } = optInExternalIndex(root, { indexDir: parent, probe: () => null });
  (await CodeGraph.init(root, { index: true })).close();
  return { root, folder };
}

function recordFile(root: string): string {
  return path.join(records.indexRecordsDir(), `${records.indexKey(root)}.json`);
}

const env = (): NodeJS.ProcessEnv => ({
  ...process.env,
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_TELEMETRY: '0',
  DO_NOT_TRACK: '1',
  CODEGRAPH_NO_PROMPT_HOOK: '1',
  NO_COLOR: '1',
});

function cli(args: string[], cwd = tmp, input?: string): Promise<{ status: number; output: string; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { cwd, env: env(), timeout: 120_000 }, (err, stdout, stderr) =>
      resolve({ status: err ? ((err.code as number) ?? -1) : 0, output: stdout + stderr, stdout }),
    );
    child.stdin?.end(input);
  });
}

async function ok(args: string[], cwd = tmp): Promise<string> {
  const run = await cli(args, cwd);
  expect(run.status, run.output).toBe(0);
  return run.output;
}

/** What `codegraph_explore` answers for `projectPath`, from a server with no default project. */
async function mcpExplore(projectPath: string): Promise<string> {
  const child = spawn(process.execPath, ['--liftoff-only', BIN, 'serve', '--mcp'], { cwd: tmp, env: env() });
  children.push(child);
  let out = '';
  child.stdout.on('data', (b) => (out += b));
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const send = async (id: number, method: string, params: unknown): Promise<void> => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const end = Date.now() + 30_000;
    while (!out.includes(`"id":${id}`)) {
      if (Date.now() > end) throw new Error(`no reply to ${method}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  await send(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  await send(2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'greet hello', projectPath } });
  const reply = out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).find((m) => m.id === 2);
  return reply.result.content[0].text;
}

/** An indexed project that then moved, keeping its name. */
async function renamed(): Promise<{ oldRoot: string; root: string; folder: string }> {
  const { root: oldRoot, folder } = await external('before', 'app');
  const root = path.join(tmp, 'after', 'app');
  fs.mkdirSync(path.dirname(root), { recursive: true });
  fs.renameSync(oldRoot, root);
  return { oldRoot, root, folder };
}

interface Listing { root?: string; folder?: string; state: string; size: number | null }

async function listed(): Promise<Listing[]> {
  const run = await cli(['indexes', '--json']);
  expect(run.status, run.output).toBe(0);
  return JSON.parse(run.stdout).indexes;
}

describe('a moved or renamed project', { timeout: 120_000 }, () => {
  it('is told which old root has an index, and relink connects it', async () => {
    const { oldRoot, root, folder } = await renamed();

    for (const args of [['status'], ['sync'], ['callers', 'hello'], ['explore', 'hello']]) {
      const run = await cli(args, root);
      expect(run.output, args.join(' ')).toContain(oldRoot);
      expect(run.output, args.join(' ')).toContain('codegraph relink');
    }
    const guidance = await mcpExplore(root);
    expect(guidance).toContain(oldRoot);
    expect(guidance).toContain('codegraph relink');

    await ok(['relink', oldRoot], root);

    expect(await ok(['callers', 'hello'], root)).toContain('greet');
    expect(await listed()).toEqual([expect.objectContaining({ root, folder, state: 'ok' })]);
    expect(fs.existsSync(recordFile(oldRoot))).toBe(false);
    expect(fs.readFileSync(path.join(folder, records.INDEX_MARKER_FILENAME), 'utf-8')).toBe(`${root}\n`);
    expect(fs.readdirSync(root)).toEqual(['src']);
  });

  /** `relink` in a process of its own, killed at the rename that would put the marker in place. */
  function killedAtTheMarker(from: string, root: string): void {
    const script =
      "const fs = require('fs'); const rename = fs.renameSync;" +
      "fs.renameSync = (a, b) => b.endsWith('project-root') ? process.kill(process.pid, 'SIGKILL') : rename(a, b);" +
      'require(process.argv[1]).relinkIndex(process.argv[2], process.argv[3]);';
    const built = path.resolve(__dirname, '../dist/index-management.js');
    expect(() => execFileSync(process.execPath, ['-e', script, built, from, root], { stdio: 'ignore', env: env() })).toThrow();
  }

  it('finishes a relink stopped before the old record went, with another project at the old path', async () => {
    const { oldRoot, root, folder } = await renamed();
    relinkIndex(oldRoot, root);
    records.replaceIndexRecord({ root: oldRoot, folder });
    sources('before', 'app');

    relinkIndex(oldRoot, root);

    expect(fs.existsSync(recordFile(oldRoot))).toBe(false);
    expect(fs.existsSync(recordFile(root))).toBe(true);
  });

  it('leaves the old marker and record whole when killed while writing the marker', async () => {
    const { oldRoot, root, folder } = await renamed();
    const marker = path.join(folder, records.INDEX_MARKER_FILENAME);

    killedAtTheMarker(oldRoot, root);

    expect(fs.readFileSync(marker, 'utf-8')).toBe(`${oldRoot}\n`);
    expect(fs.existsSync(recordFile(oldRoot))).toBe(true);
    expect(fs.existsSync(recordFile(root))).toBe(false);
    relinkIndex(oldRoot, root);
    expect(fs.readFileSync(marker, 'utf-8')).toBe(`${root}\n`);
    CodeGraph.removeIndex(root);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('writes the marker first, so a relink that stops there gives the old project nothing to delete', async () => {
    const { oldRoot, root, folder } = await renamed();
    // A folder where the new record's temporary file goes: writing it fails.
    const blocked = `${recordFile(root)}.${process.pid}.tmp`;
    fs.mkdirSync(blocked, { recursive: true });

    expect(() => relinkIndex(oldRoot, root)).toThrow();

    // The old path is taken again.
    sources(path.relative(tmp, oldRoot));
    expect(() => CodeGraph.removeIndex(oldRoot)).toThrow(`write ${oldRoot} into`);
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    fs.rmSync(oldRoot, { recursive: true });
    fs.rmdirSync(blocked);
    relinkIndex(oldRoot, root);
    expect(await listed()).toEqual([expect.objectContaining({ root, folder, state: 'ok' })]);
  });

  it.each([
    ['its record cannot be read', "can't be read", (_folder: string, record: string) => {
      fs.writeFileSync(record, '{');
      return () => {};
    }],
    ...(process.platform !== 'win32' && process.getuid?.() !== 0 ? [
      ['its folder cannot be entered', "can't be examined (EACCES", (folder: string) => {
        fs.chmodSync(folder, 0o000);
        return () => fs.chmodSync(folder, 0o700);
      }] as const,
    ] : []),
  ])('is not relinked over a project when %s', async (_name, said, spoil) => {
    const { oldRoot } = await renamed();
    const { root: live, folder } = await external('live');
    const record = recordFile(live);
    const restore = spoil(folder, record);
    const before = fs.readFileSync(record, 'utf-8');
    try {
      expect(() => relinkIndex(oldRoot, live)).toThrow(said);
      expect(fs.readFileSync(record, 'utf-8')).toBe(before);

      // The way out it names: without the record the project takes the other index.
      fs.rmSync(record);
      relinkIndex(oldRoot, live);
    } finally {
      restore();
    }
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'lists a folder whose files cannot be examined as unreadable, not as without a database',
    async () => {
      const { folder } = await external('live');
      fs.chmodSync(folder, 0o400);
      try {
        expect(await listed()).toEqual([expect.objectContaining({ folder, state: 'unreadable' })]);
      } finally {
        fs.chmodSync(folder, 0o700);
      }
    },
  );

  it('can be relinked by naming the index folder, record or none', async () => {
    const { oldRoot, root, folder } = await renamed();
    fs.rmSync(recordFile(oldRoot));

    await ok(['relink', folder, root]);

    expect(await ok(['callers', 'hello'], root)).toContain('greet');
  });

  it('is not relinked over an index, from a project still there, or from a folder without one', async () => {
    const { root: live, folder: liveFolder } = await external('live');
    const { oldRoot, folder } = await renamed();
    const other = sources('other');
    const indexedOther = sources('indexed');
    (await CodeGraph.init(indexedOther, { index: true })).close();
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const before = tree(records.indexRecordsDir());

    for (const [args, message] of [
      [['relink', live, other], 'still'],
      [['relink', liveFolder, other], 'still'],
      [['relink', oldRoot, indexedOther], 'already has an index'],
      [['relink', oldRoot, live], 'already has an index'],
      [['relink', empty, other], 'no CodeGraph index'],
      [['relink', folder, path.join(tmp, 'nowhere')], 'not a folder'],
    ] as const) {
      const run = await cli([...args]);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(message);
      expect(tree(records.indexRecordsDir())).toEqual(before);
    }
  });
});

describe('codegraph indexes', { timeout: 120_000 }, () => {
  /** One project in each state. */
  async function everyState() {
    const fine = await external('ok');
    const gone = await external('gone');
    fs.rmSync(gone.root, { recursive: true });
    const unmounted = await external('unmounted');
    fs.rmSync(unmounted.folder, { recursive: true });
    const shadowed = await external('shadowed');
    fs.mkdirSync(path.join(shadowed.root, '.codegraph'));
    fs.copyFileSync(path.join(shadowed.folder, 'codegraph.db'), path.join(shadowed.root, '.codegraph', 'codegraph.db'));
    const corrupt = write(path.join(records.indexRecordsDir(), `${'0'.repeat(16)}.json`), '{');
    return { fine, gone, unmounted, shadowed, corrupt };
  }

  it('lists every record with its state and size', async () => {
    const { fine, gone, unmounted, shadowed, corrupt } = await everyState();

    const entries = await listed();
    const state = (root: string) => entries.find((e) => e.root === root)!.state;
    expect(entries).toHaveLength(5);
    expect(state(fine.root)).toBe('ok');
    expect(state(gone.root)).toBe('project missing');
    expect(state(unmounted.root)).toBe('folder missing');
    expect(state(shadowed.root)).toBe('shadowed');
    expect(entries.find((e) => e.state === 'corrupt record')).toBeDefined();
    expect(entries.find((e) => e.root === fine.root)!.size).toBeGreaterThan(fs.statSync(path.join(fine.folder, 'codegraph.db')).size - 1);
    expect(entries.find((e) => e.root === unmounted.root)!.size).toBeNull();

    const text = await ok(['indexes']);
    for (const s of ['ok', 'project missing', 'folder missing', 'shadowed', 'corrupt record']) expect(text).toContain(s);
    for (const p of [fine.root, fine.folder, gone.folder, corrupt]) expect(text).toContain(p);
    expect(text).toMatch(/\d(\.\d)? (KB|MB)/);
  });

  it('--prune -y removes only what CodeGraph made for a project that is gone', async () => {
    const { fine, gone, unmounted, shadowed, corrupt } = await everyState();
    write(path.join(gone.folder, 'notes.txt'));
    const kept = [fine, shadowed].map((p) => tree(p.folder));

    const output = await ok(['indexes', '--prune', '-y']);

    expect(tree(gone.folder)).toEqual(['notes.txt']);
    expect(output).toContain('notes.txt');
    expect(fs.existsSync(recordFile(gone.root))).toBe(false);
    expect([fine, shadowed].map((p) => tree(p.folder))).toEqual(kept);
    for (const root of [fine.root, unmounted.root, shadowed.root]) expect(fs.existsSync(recordFile(root))).toBe(true);
    expect(fs.existsSync(corrupt)).toBe(true);
  });

  it('--prune asks, and without a terminal or -y removes nothing', async () => {
    const gone = await external('gone');
    fs.rmSync(gone.root, { recursive: true });
    const before = tree(gone.folder);

    const output = await ok(['indexes', '--prune']);

    expect(output).toContain('-y');
    expect(tree(gone.folder)).toEqual(before);
    expect(fs.existsSync(recordFile(gone.root))).toBe(true);
  });

  it('--prune skips an entry it cannot be sure of, and says why', async () => {
    const unmarked = await external('unmarked');
    fs.rmSync(path.join(unmarked.folder, records.INDEX_MARKER_FILENAME));
    const shared = await external('shared');
    const second = path.join(tmp, 'also-shared');
    write(recordFile(second), JSON.stringify({ root: second, folder: shared.folder }));
    const busy = await external('busy');
    write(path.join(busy.folder, 'writer.pid'), JSON.stringify({ pid: process.pid, mode: 'direct', startedAt: 0 }));
    const holder = await external('holder');
    const nested = path.join(holder.folder, 'nested');
    write(recordFile(nested), JSON.stringify({ root: nested, folder: path.join(tmp, 'absent') }));
    // A project that is there: with both gone, its own record would be pruned first.
    fs.mkdirSync(nested);
    const all = [unmarked, shared, busy, holder];
    for (const p of all) fs.rmSync(p.root, { recursive: true });
    const before = all.map((p) => tree(p.folder));
    const recordsBefore = tree(records.indexRecordsDir());

    const output = await ok(['indexes', '--prune', '-y']);

    expect(all.map((p) => tree(p.folder))).toEqual(before);
    expect(tree(records.indexRecordsDir())).toEqual(recordsBefore);
    expect(output).toContain('no marker');
    expect(output).toContain('more than one record');
    expect(output).toContain(`PID ${process.pid}`);
    expect(output).toContain('holds a project');
  });
});

describe('relink, what it refuses', { timeout: 120_000 }, () => {
  it('names a records folder it cannot read, not a project without a record', async () => {
    const { oldRoot, root } = await renamed();
    const dir = records.indexRecordsDir();
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, '');

    expect(() => relinkIndex(oldRoot, root)).toThrow(
      /^Cannot read the index records folder .*\. Nothing was changed\. Restore access to it, then run the command again\.$/,
    );
  });

  it('leaves a folder alone while a live process uses it', async () => {
    const { oldRoot, root, folder } = await renamed();
    write(path.join(folder, 'writer.pid'), JSON.stringify({ pid: process.pid, mode: 'direct', startedAt: 0 }));
    const before = tree(records.indexRecordsDir());

    expect(() => relinkIndex(oldRoot, root)).toThrow(`PID ${process.pid}`);

    expect(tree(records.indexRecordsDir())).toEqual(before);
  });

  it('waits its turn behind a move or prune of either record, and so does prune', async () => {
    const { oldRoot, root } = await renamed();
    const entry = listIndexes()[0]!;
    for (const held of [oldRoot, root]) {
      const lock = write(path.join(records.indexRecordsDir(), `${records.indexKey(held)}.move.lock`), String(process.pid));
      expect(() => relinkIndex(oldRoot, root), held).toThrow(/Another "codegraph move"/);
      if (held === oldRoot) expect(() => pruneIndex(entry)).toThrow(/Another "codegraph move"/);
      fs.rmSync(lock);
    }
    expect(fs.existsSync(recordFile(oldRoot))).toBe(true);
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it('does not overwrite a record whose folder is missing', async () => {
    const { oldRoot, root } = await renamed();
    const unmounted = path.join(tmp, 'unmounted', 'index');
    const record = JSON.stringify({ root, folder: unmounted });
    write(recordFile(root), record);

    expect(() => relinkIndex(oldRoot, root)).toThrow(/missing/);

    expect(fs.readFileSync(recordFile(root), 'utf-8')).toBe(record);
  });

  it('does not take the data folder inside another project, nor write into it', async () => {
    const other = sources('theirs');
    (await CodeGraph.init(other, { index: true })).close();
    const mine = sources('mine');
    const data = path.join(other, '.codegraph');
    const before = tree(data);

    expect(() => relinkIndex(data, mine)).toThrow(/data folder/);
    // With a marker copied in, it is still a data folder by name.
    write(path.join(data, records.INDEX_MARKER_FILENAME), `${other}\n`);
    expect(() => relinkIndex(data, mine)).toThrow(/data folder/);
    fs.rmSync(path.join(data, records.INDEX_MARKER_FILENAME));

    const unmarked = path.join(tmp, 'copied');
    fs.mkdirSync(unmarked);
    fs.copyFileSync(path.join(data, 'codegraph.db'), path.join(unmarked, 'codegraph.db'));
    expect(() => relinkIndex(unmarked, mine)).toThrow(/write the old project's path into .+project-root/);

    expect(tree(data)).toEqual(before);
    expect(fs.existsSync(path.join(unmarked, records.INDEX_MARKER_FILENAME))).toBe(false);
    expect(fs.existsSync(recordFile(mine))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('knows an old root typed through a symlinked parent', async () => {
    fs.mkdirSync(path.join(tmp, 'before'));
    fs.symlinkSync(path.join(tmp, 'before'), path.join(tmp, 'link'));
    const { root, folder } = await renamed();

    await ok(['relink', path.join(tmp, 'link', 'app')], root);

    expect(await listed()).toEqual([expect.objectContaining({ root, folder, state: 'ok' })]);
  });

  it('from a subfolder of the moved project, names the folder that carries its name', async () => {
    const { oldRoot, root } = await renamed();

    const run = await cli(['relink', oldRoot], path.join(root, 'src'));

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain(`"${root}"`);
    expect(fs.existsSync(recordFile(oldRoot))).toBe(true);
  });

  it('takes a subfolder that was named, and says which root it recorded', async () => {
    const { oldRoot, root } = await renamed();

    const output = await ok(['relink', oldRoot, 'src'], root);

    expect(output).toContain(`${path.join(root, 'src')} now uses`);
  });

  it('refuses the current directory inside an indexed project, and takes a nested project that was named', async () => {
    const { oldRoot } = await renamed();
    const outer = sources('outer');
    (await CodeGraph.init(outer, { index: true })).close();
    const nested = sources('outer', 'app');

    const run = await cli(['relink', oldRoot], nested);
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('index of its own');
    expect(fs.existsSync(recordFile(oldRoot))).toBe(true);

    await ok(['relink', oldRoot, nested]);
    expect(await ok(['callers', 'hello'], nested)).toContain('greet');
  });
});

describe('indexes and --prune, entry by entry', { timeout: 120_000 }, () => {
  async function gone(name: string): Promise<{ root: string; folder: string }> {
    const project = await external(name);
    fs.rmSync(project.root, { recursive: true });
    return project;
  }

  const entryOf = (root: string): IndexListing => listIndexes().find((e) => e.root === root)!;

  it('does not remove an index that was relinked since it was listed', async () => {
    const { oldRoot, root, folder } = await renamed();
    const entry = entryOf(oldRoot);
    relinkIndex(oldRoot, root);

    expect(() => pruneIndex(entry)).toThrow(/record has changed/);

    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(recordFile(root))).toBe(true);
  });

  it('does not remove one whose project is back since it was listed', async () => {
    const { root, folder } = await gone('back');
    const entry = entryOf(root);
    fs.mkdirSync(root);

    expect(() => pruneIndex(entry)).toThrow(/is there again/);

    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(recordFile(root))).toBe(true);
  });

  it('does not remove the folder or a record that now names another folder', async () => {
    const { root, folder } = await gone('repointed');
    const entry = entryOf(root);
    const record = JSON.stringify({ root, folder: path.join(tmp, 'elsewhere') });
    write(recordFile(root), record);

    expect(() => pruneIndex(entry)).toThrow(/record has changed/);

    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(fs.readFileSync(recordFile(root), 'utf-8')).toBe(record);
  });

  it('wants the marker to name the project and the database to be CodeGraph\'s', async () => {
    const foreign = await gone('foreign');
    write(path.join(foreign.folder, records.INDEX_MARKER_FILENAME), `${path.join(tmp, 'another')}\n`);
    const junk = await gone('junk');
    write(path.join(junk.folder, 'codegraph.db'), 'not a database\n'.repeat(20));
    const empty = await external('empty');
    fs.rmSync(path.join(empty.folder, 'codegraph.db'));

    expect(pruneRefusal(entryOf(foreign.root))).toMatch(/marker file does not name that project; if it is this one's, write .+ into .+project-root/);
    expect(pruneRefusal(entryOf(junk.root))).toMatch(/no CodeGraph database/);
    expect(entryOf(empty.root).state).toBe('no database');
  });

  it('refuses the root of the file system, the home and a link', async () => {
    const root = path.join(tmp, 'deleted');
    const real = await gone('real');
    fs.rmSync(recordFile(real.root));
    const link = path.join(tmp, 'link');
    fs.symlinkSync(real.folder, link, 'junction');

    // Built by hand: listing a record of `/` or the home would measure all of it.
    for (const [folder, reason] of [
      [path.parse(tmp).root, 'root of the file system'],
      [os.homedir(), 'home folder'],
      [link, 'is a link'],
    ] as const) {
      write(recordFile(root), JSON.stringify({ root, folder }));
      const entry: IndexListing = { record: recordFile(root), root, folder, size: null, state: 'project missing' };
      expect(pruneRefusal(entry), folder).toContain(reason);
    }
    expect(fs.existsSync(path.join(real.folder, 'codegraph.db'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'lists an entry it cannot read, and still lists and prunes the others',
    async () => {
      const sealed = await external('sealed', 'app');
      const half = await external('half');
      const fine = await gone('fine');
      const locked = [path.join(tmp, 'sealed'), half.folder];
      for (const dir of locked) fs.chmodSync(dir, 0o000);
      try {
        const entries = await listed();
        expect(entries.find((e) => e.root === sealed.root)!.state).toBe('unreadable');
        expect(entries.find((e) => e.root === half.root)!.state).toBe('unreadable');
        expect(await ok(['indexes'])).toContain('EACCES');

        await ok(['indexes', '--prune', '-y']);
        expect(fs.existsSync(fine.folder)).toBe(false);
        expect(fs.existsSync(recordFile(sealed.root))).toBe(true);
      } finally {
        for (const dir of locked) fs.chmodSync(dir, 0o700);
      }
    },
  );

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'reports a prune that fails and goes on to the next',
    async () => {
      const all = [await gone('one'), await gone('two')];
      // The first in listing order fails.
      const [stuck, other] = all.sort((a, b) => (records.indexKey(a.root) < records.indexKey(b.root) ? -1 : 1));
      fs.chmodSync(stuck!.folder, 0o500);
      try {
        const run = await cli(['indexes', '--prune', '-y', '--json']);
        expect(run.status).toBe(1);
        const { pruned } = JSON.parse(run.stdout);
        expect(pruned).toEqual([
          expect.objectContaining({ root: stuck!.root, removed: false, reason: expect.stringContaining('EACCES') }),
          expect.objectContaining({ root: other!.root, removed: true }),
        ]);
      } finally {
        fs.chmodSync(stuck!.folder, 0o700);
      }
    },
  );
});

describe('indexes --prune, what is left to remove', { timeout: 120_000 }, () => {
  const entryOf = (root: string): IndexListing => listIndexes().find((e) => e.root === root)!;

  it('offers the record when the project and its index folder are both gone, and removes only that', async () => {
    const { root, folder } = await external('both');
    fs.rmSync(root, { recursive: true });
    fs.renameSync(folder, `${folder}-away`);
    const files = tree(`${folder}-away`);

    expect(entryOf(root).state).toBe('project and folder missing');
    const asked = await cli(['indexes', '--prune']);
    expect(asked.output).toContain('pass -y');
    expect(fs.existsSync(recordFile(root))).toBe(true);

    const output = await ok(['indexes', '--prune', '-y']);

    expect(output).toContain(`Removed the record of ${root}`);
    expect(fs.existsSync(recordFile(root))).toBe(false);
    expect(fs.existsSync(folder)).toBe(false);
    expect(tree(`${folder}-away`)).toEqual(files);
  });

  for (const kind of ['file', 'dangling link'] as const) {
    it(`clears the record when a ${kind} stands where the folder was, and leaves it`, async () => {
      const { root, folder } = await external('replaced');
      fs.rmSync(root, { recursive: true });
      fs.rmSync(folder, { recursive: true });
      if (kind === 'file') write(folder);
      else fs.symlinkSync(path.join(tmp, 'nowhere'), folder, 'junction');

      expect(entryOf(root).state).toBe('project and folder missing');
      const output = await ok(['indexes', '--prune', '-y']);

      expect(fs.existsSync(recordFile(root))).toBe(false);
      expect(fs.lstatSync(folder).isSymbolicLink()).toBe(kind !== 'file');
      expect(output).toContain(`${folder} is a ${kind === 'file' ? 'file' : 'link'}`);
    });
  }

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'names an emptied folder it cannot remove, and counts the entry as removed',
    async () => {
      const { root, folder } = await external('stuck');
      fs.rmSync(root, { recursive: true });
      fs.chmodSync(parent, 0o500);
      try {
        const output = await ok(['indexes', '--prune', '-y']);

        expect(output).toContain(`${folder} is empty but could not be removed`);
        expect(fs.existsSync(recordFile(root))).toBe(false);
      } finally {
        fs.chmodSync(parent, 0o700);
      }
    },
  );

  it('keeps that record when the folder or the project is back since it was listed', async () => {
    const { root, folder } = await external('returns');
    fs.rmSync(root, { recursive: true });
    fs.renameSync(folder, `${folder}-away`);
    const entry = entryOf(root);

    fs.renameSync(`${folder}-away`, folder);
    expect(() => pruneIndex(entry)).toThrow(/folder is there again/);
    fs.renameSync(folder, `${folder}-away`);
    fs.mkdirSync(root);
    expect(() => pruneIndex(entry)).toThrow(/project is there again/);

    expect(fs.existsSync(recordFile(root))).toBe(true);
  });

  it('finishes a prune or uninit that stopped after the database went', async () => {
    const half = await external('half');
    const foreign = await external('half-foreign');
    for (const project of [half, foreign]) {
      fs.rmSync(project.root, { recursive: true });
      fs.rmSync(path.join(project.folder, 'codegraph.db'));
      write(path.join(project.folder, 'daemon.log'), 'log\n');
    }
    write(path.join(foreign.folder, 'notes.txt'));

    const output = await ok(['indexes', '--prune', '-y']);

    expect(fs.existsSync(half.folder)).toBe(false);
    expect(tree(foreign.folder)).toEqual(['notes.txt']);
    expect(output).toContain('notes.txt');
    for (const { root } of [half, foreign]) expect(fs.existsSync(recordFile(root))).toBe(false);
  });
});

describe('uninit and the external index on record', { timeout: 120_000 }, () => {
  /** An external index that an index inside the project hides. */
  async function hidden(name: string): Promise<{ root: string; folder: string; inside: string }> {
    const { root, folder } = await external(name);
    const inside = path.join(root, '.codegraph');
    fs.mkdirSync(inside, { recursive: true });
    fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(inside, 'codegraph.db'));
    return { root, folder, inside };
  }

  it('names both folders when it asks, and removes both', async () => {
    const { root, folder, inside } = await hidden('twice');

    const declined = await cli(['uninit'], root, 'n\n');
    expect(declined.output).toContain(inside);
    expect(declined.output).toContain(folder);
    expect(fs.existsSync(path.join(folder, 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(path.join(inside, 'codegraph.db'))).toBe(true);

    const output = await ok(['uninit', '-f'], root);

    expect(output).toContain(inside);
    expect(output).toContain(folder);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it('offers to remove just the record when its folder cannot be found', async () => {
    const { root, folder } = await external('lost');
    fs.renameSync(folder, `${folder}-away`);
    const files = tree(`${folder}-away`);

    const declined = await cli(['uninit'], root, 'n\n');
    expect(declined.output).toContain(folder);
    expect(declined.output).toContain('just the record');
    expect(fs.existsSync(recordFile(root))).toBe(true);
    expect(fs.existsSync(folder)).toBe(false);

    const output = await ok(['uninit', '-f'], root);

    expect(output).toContain(`${folder} could not be found`);
    expect(fs.existsSync(recordFile(root))).toBe(false);
    expect(fs.existsSync(folder)).toBe(false);
    expect(tree(`${folder}-away`)).toEqual(files);
  });

  it('removes the index inside, and the record of an external folder that cannot be found', async () => {
    const { root, folder, inside } = await hidden('lost-and-inside');
    fs.renameSync(folder, `${folder}-away`);

    const declined = await cli(['uninit'], root, 'n\n');
    expect(declined.output).toContain(inside);
    expect(declined.output).toContain(`${folder}, which can't be found`);

    const output = await ok(['uninit', '-f'], root);

    expect(output).toContain('could not be found');
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });
});
