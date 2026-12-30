/**
 * The MCP server on a project whose index is outside it (`init --external`).
 *
 * A host starts the server without the user's shell settings, so every server
 * here runs with `HOME` and `PATH` only and has to find the index through the
 * per-user record.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChildProcess, ChildProcessWithoutNullStreams, execFileSync, spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import CodeGraph from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { optInExternalIndex } from '../src/external-index';
import * as records from '../src/index-records';
import { MCPServer } from '../src/mcp';
import { Daemon, tryAcquireDaemonLock } from '../src/mcp/daemon';
import { stopDaemonAt } from '../src/mcp/daemon-registry';
import { rebuildBlocksFreshness } from '../src/mcp/writer-lock';
import * as proxy from '../src/mcp/proxy';
import { recordSpawns, removeSpawnLog, settleLosingCandidates } from './daemon-candidates';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let tmp: string;
let home: string;
let project: string;
let folder: string;
const clients: Client[] = [];

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mcpx-')));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  project = makeProject('app', 'hello', 'greet');
  // A short parent, so the daemon socket fits in the folder.
  folder = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null }).folder;
  (await CodeGraph.init(project, { index: true })).close();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await settleLosingCandidates(project, daemonPid);
  const pid = daemonPid();
  if (pid !== null && pid !== process.pid) {
    process.kill(pid, 'SIGKILL');
    await until(() => !isAlive(pid), 'the daemon to exit');
  }
  removeSpawnLog(project);
  for (const [name, value] of Object.entries(savedHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

/** A project where `caller` calls `callee`. */
function makeProject(name: string, callee: string, caller: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'a.ts'),
    `export function ${callee}(n: string) { return 'hi ' + n; }\n` +
      `export function ${caller}(n: string) { return ${callee}(n); }\n`,
  );
  return dir;
}

function daemonPid(): number | null {
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(folder, 'daemon.pid'), 'utf8'));
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(done: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Only what a host passes on, plus what Node itself needs and the telemetry opt-out. */
function hostEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: homeDir, PATH: process.env.PATH, DO_NOT_TRACK: '1', ...extra };
  if (process.platform === 'win32') {
    env.USERPROFILE = homeDir;
    for (const name of ['SystemRoot', 'TEMP', 'TMP']) env[name] = process.env[name];
  }
  return env;
}

interface ToolReply {
  text: string;
  isError: boolean;
}

class Client {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly replies = new Map<number, any>();
  private buffer = '';
  private nextId = 0;
  stderr = '';

  constructor(cwd: string, env: NodeJS.ProcessEnv) {
    const recorder = recordSpawns(project);
    this.child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...recorder.args, BIN, 'serve', '--mcp'], {
      cwd,
      env: { ...env, ...recorder.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', () => { /* reported by the request that times out */ });
    this.child.stdin.on('error', () => { /* child gone */ });
    this.child.stderr.on('data', (chunk) => { this.stderr += String(chunk); });
    this.child.stdout.on('data', (chunk) => {
      const lines = (this.buffer + String(chunk)).split('\n');
      this.buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined && message.method === undefined) this.replies.set(message.id, message);
      }
    });
    clients.push(this);
  }

  async request(method: string, params: unknown): Promise<any> {
    const id = ++this.nextId;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await until(() => this.replies.has(id), `${method}; stderr:\n${this.stderr}`);
    return this.replies.get(id);
  }

  async initialize(root: string): Promise<string> {
    const reply = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '0.0.0' },
      rootUri: `file://${root}`,
    });
    return reply.result.instructions;
  }

  async explore(query: string, projectPath?: string): Promise<ToolReply> {
    const reply = await this.request('tools/call', {
      name: 'codegraph_explore',
      arguments: { query, ...(projectPath ? { projectPath } : {}) },
    });
    return { text: reply.result.content[0].text, isError: reply.result.isError === true };
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, 'exit');
    this.child.kill('SIGKILL');
    await exited;
  }
}

/** No data folder of CodeGraph's appeared in the project. */
function expectCleanProject(): void {
  expect(fs.readdirSync(project)).toEqual(['src']);
}

/** Wait until the server's answer holds the body of a function written after it started. */
async function seesAnEdit(client: Client): Promise<void> {
  // A new file: an answer can only hold it once the index does.
  fs.writeFileSync(path.join(project, 'src', 'b.ts'), "export function farewell() { return 'bye'; }\n");
  await until(async () => (await client.explore('farewell')).text.includes("return 'bye'"), 'the edit in an answer');
}

const HELLO_BODY = "return 'hi ' + n;";

describe('MCP server with an external index', { timeout: 90_000 }, () => {
  it('answers in direct mode, and shows an edit in the next answer', async () => {
    const client = new Client(project, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    const instructions = await client.initialize(project);
    expect(instructions).not.toContain('per-project; pass projectPath');

    const answer = await client.explore('greet hello');
    expect(answer.text).toContain(HELLO_BODY);
    await seesAnEdit(client);
    expectCleanProject();
  });

  it('serves two sessions from one background server kept in the external folder', async () => {
    const first = new Client(project, hostEnv(home));
    await first.initialize(project);
    expect((await first.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const pid = daemonPid();

    const second = new Client(project, hostEnv(home));
    await second.initialize(project);
    expect((await second.explore('greet hello')).text).toContain(HELLO_BODY);

    const log = () => fs.readFileSync(path.join(folder, 'daemon.log'), 'utf8');
    await until(() => log().includes('Listening on'), 'the daemon log');
    await seesAnEdit(second);

    expect(daemonPid()).toBe(pid);
    expect(log().split('\n').filter((l) => l.includes('Listening on'))).toHaveLength(1);
    if (process.platform !== 'win32' && path.join(folder, 'daemon.sock').length <= 100) {
      expect(log()).toContain(path.join(folder, 'daemon.sock'));
    }
    expectCleanProject();
  });

  it('reaches the new background server after the index is moved', async () => {
    const client = new Client(project, hostEnv(home, {
      CODEGRAPH_MCP_DEBUG: '1',
      CODEGRAPH_DAEMON_RETRY_MS: '200',
      CODEGRAPH_DAEMON_RETRY_MAX_MS: '1000',
    }));
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const before = daemonPid();

    execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, 'move', '--internal', '-y'], {
      cwd: project,
      env: hostEnv(home),
      stdio: 'pipe',
    });
    folder = path.join(project, '.codegraph'); // the teardown stops the daemon found here

    const reattached = () => client.stderr.includes('proxying this session to it');
    await until(reattached, 'the session to reach the new daemon');
    expect(daemonPid()).not.toBeNull();
    expect(daemonPid()).not.toBe(before);

    const forwarded = () => client.stderr.split('proxy->daemon').length;
    const sent = forwarded();
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    expect(forwarded()).toBeGreaterThan(sent);
  });

  it('names the records folder to a host that runs with another HOME', async () => {
    const other = path.join(tmp, 'other-home');
    fs.mkdirSync(other);
    const client = new Client(project, hostEnv(other));
    await client.initialize(project);
    const records = path.join(other, '.codegraph', 'indexes');

    const byDefault = await client.explore('greet hello');
    expect(byDefault.isError).toBe(false);
    expect(byDefault.text).toContain(records);
    expect(byDefault.text).not.toContain(HELLO_BODY);

    const byPath = await client.explore('greet hello', project);
    expect(byPath.isError).toBe(false);
    expect(byPath.text).toContain(records);
    expectCleanProject();
  });

  describe('whose background server is gone, inside an indexed project', () => {
    beforeEach(async () => {
      makeProject('.', 'parentOnly', 'parentCaller');
      (await CodeGraph.init(tmp, { index: true })).close();
    });

    /** Lose what `spoil` takes and the background server, then ask a session that was connected to it. */
    async function askAfterLosing(spoil: () => void): Promise<ToolReply> {
      const client = new Client(project, hostEnv(home, { CODEGRAPH_DAEMON_RETRY_MS: '60000' }));
      await client.initialize(project);
      expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
      await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
      const pid = daemonPid()!;
      spoil();
      process.kill(pid, 'SIGKILL');
      await until(() => !isAlive(pid), 'the daemon to exit');
      fs.rmSync(path.join(folder, 'daemon.pid'), { force: true });
      return client.explore('parentOnly parentCaller');
    }

    it('does not create the deleted folder again, and names it instead of answering from the parent', async () => {
      const answer = await askAfterLosing(() => fs.rmSync(folder, { recursive: true }));
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain(folder);
      expect(answer.text).not.toContain('parentCaller(');
      expect(fs.existsSync(folder)).toBe(false);
      expectCleanProject();
    });

    // Windows does not rename a folder that holds an open database.
    it.runIf(process.platform !== 'win32')('lets every session answer again once the folder is back, with no daemon retry', async () => {
      const env = hostEnv(home, { CODEGRAPH_DAEMON_RETRY_MS: '0' });
      const sessions = [new Client(project, env), new Client(project, env)];
      for (const client of sessions) {
        await client.initialize(project);
        expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
      }
      await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
      const pid = daemonPid()!;
      const away = `${folder}.away`;
      fs.renameSync(folder, away);
      process.kill(pid, 'SIGKILL');
      await until(() => !isAlive(pid), 'the daemon to exit');
      fs.rmSync(path.join(away, 'daemon.pid'), { force: true });
      for (const client of sessions) expect((await client.explore('greet hello')).text).toContain('is missing');
      // Looking again is quiet: the first search alone says there is no default project.
      for (const client of sessions) {
        await client.explore('greet hello');
        expect(client.stderr.split('no default project')).toHaveLength(2);
      }

      fs.renameSync(away, folder);
      for (const client of sessions) expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    });

    it('writes nothing into the project when the record cannot be read', async () => {
      const answer = await askAfterLosing(() => fs.writeFileSync(records.indexRecordFile(project), '{'));
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain(records.indexRecordFile(project));
      expect(answer.text).not.toContain('parentCaller(');
      expectCleanProject();
    });
  });

  it('does not create a deleted folder again to clear up after a server', async () => {
    fs.rmSync(folder, { recursive: true });
    expect((await stopDaemonAt(project)).outcome).toBe('no-daemon');
    expect(fs.existsSync(folder)).toBe(false);
  });

  describe('whose folder is missing, inside an indexed project', () => {
    let parent: string;

    beforeEach(async () => {
      parent = tmp;
      makeProject('.', 'parentOnly', 'parentCaller');
      (await CodeGraph.init(parent, { index: true })).close();
      fs.rmSync(folder, { recursive: true });
    });

    for (const [mode, extra] of [['direct', { CODEGRAPH_NO_DAEMON: '1' }], ['daemon', {}]] as const) {
      it(`${mode}: says which folder is missing instead of answering from the parent`, async () => {
        const client = new Client(project, hostEnv(home, extra));
        await client.initialize(project);
        for (const projectPath of [undefined, path.join(project, 'src')]) {
          const answer = await client.explore('parentOnly parentCaller', projectPath);
          expect(answer.isError).toBe(false);
          expect(answer.text).toContain(folder);
          expect(answer.text).not.toContain('parentCaller(');
        }
        // It may be an unmounted drive: nothing creates it again.
        expect(fs.existsSync(folder)).toBe(false);
        expectCleanProject();
      });
    }

    it.each([
      ['a record that cannot be read', () => {
        fs.writeFileSync(records.indexRecordFile(project), '{');
        return records.indexRecordFile(project);
      }],
      ['a file where the folder was', () => {
        fs.writeFileSync(folder, '');
        return `${folder}, which is a file`;
      }],
    ])('reports %s instead of answering from the parent', async (_name, spoil) => {
      const said = spoil();
      const client = new Client(project, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
      await client.initialize(project);
      for (const projectPath of [undefined, path.join(project, 'src')]) {
        const answer = await client.explore('parentOnly parentCaller', projectPath);
        expect(answer.isError).toBe(false);
        expect(answer.text).toContain(said);
        expect(answer.text).not.toContain('parentCaller(');
      }
    });

    it('says so for a projectPath from a session served by the parent', async () => {
      const client = new Client(parent, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
      await client.initialize(parent);
      expect((await client.explore('parentOnly')).text).toContain('parentCaller(');

      const answer = await client.explore('parentOnly', project);
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain(folder);
      expect(answer.text).not.toContain('parentCaller(');
    });
  });
});

/** An index inside the project, made as an older version would: it takes over from the record's. */
function createInsideIndex(root: string, external: string): string {
  const inside = path.join(root, '.codegraph');
  fs.mkdirSync(inside);
  // Renamed into place, so no server reads half a database.
  fs.copyFileSync(path.join(external, 'codegraph.db'), path.join(inside, 'db.copy'));
  fs.renameSync(path.join(inside, 'db.copy'), path.join(inside, 'codegraph.db'));
  return inside;
}

describe('the status change count while an older release builds an index inside', () => {
  it('counts that as a build in progress', () => {
    const { inside } = startInsideBuild(folder, true, 'codegraph.lock', 'indexing');
    // Another live process: the lock an older `init` holds, and no writer or rebuild record.
    fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(process.ppid));

    expect(rebuildBlocksFreshness(project)).toBe(true);
  });
});

/** The pid a `daemon.pid` or `writer.pid` in `dir` names, else null. */
function lockPid(dir: string, name: 'daemon.pid' | 'writer.pid'): number | null {
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

describe('MCP server when an index appears inside an externally indexed project', { timeout: 90_000 }, () => {
  it('replaces the background server with one kept inside the project', async () => {
    const env = hostEnv(home, {
      CODEGRAPH_MCP_DEBUG: '1',
      CODEGRAPH_DAEMON_ROOT_CHECK_MS: '200',
      CODEGRAPH_DAEMON_RETRY_MS: '200',
      CODEGRAPH_DAEMON_RETRY_MAX_MS: '1000',
    });
    const client = new Client(project, env);
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const before = daemonPid()!;
    await until(() => lockPid(folder, 'writer.pid') === before, 'the daemon writer lock');

    const external = folder;
    const inside = createInsideIndex(project, external);
    folder = inside; // the teardown stops the daemon found here

    await until(() => !isAlive(before), 'the old daemon to exit', 15_000);
    expect(fs.existsSync(path.join(external, 'daemon.pid'))).toBe(false);
    expect(fs.existsSync(path.join(external, 'writer.pid'))).toBe(false);

    await until(() => client.stderr.includes('proxying this session to it'), 'the session to reach the new daemon');
    const after = daemonPid();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);

    const forwarded = () => client.stderr.split('proxy->daemon').length;
    const sent = forwarded();
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    expect(forwarded()).toBeGreaterThan(sent);
    const externalDb = fs.statSync(path.join(external, 'codegraph.db')).mtimeMs;
    await seesAnEdit(client);
    expect(fs.statSync(path.join(external, 'codegraph.db')).mtimeMs).toBe(externalDb);

    const second = new Client(project, env);
    await second.initialize(project);
    expect((await second.explore('farewell')).text).toContain("return 'bye'");
    expect(daemonPid()).toBe(after);
    const log = fs.readFileSync(path.join(inside, 'daemon.log'), 'utf8');
    expect(log.split('\n').filter((l) => l.includes('Listening on'))).toHaveLength(1);
  });

  it('moves the writer lock of a direct-mode server', async () => {
    const client = new Client(project, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => lockPid(folder, 'writer.pid') !== null, 'the writer lock');
    const pid = lockPid(folder, 'writer.pid');

    const inside = createInsideIndex(project, folder);

    await until(() => lockPid(inside, 'writer.pid') === pid, 'the writer lock inside the project', 15_000);
    expect(fs.existsSync(path.join(folder, 'writer.pid'))).toBe(false);
    await seesAnEdit(client);
  });

  it('moves the writer lock of a project the server holds by projectPath', async () => {
    const other = makeProject('other', 'otherCallee', 'otherCaller');
    (await CodeGraph.init(other, { index: true })).close();
    const client = new Client(other, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    await client.initialize(other);
    expect((await client.explore('greet hello', project)).text).toContain(HELLO_BODY);
    await until(() => lockPid(folder, 'writer.pid') !== null, 'the writer lock');
    const pid = lockPid(folder, 'writer.pid');

    const inside = createInsideIndex(project, folder);

    await until(async () => (await client.explore('greet hello', project)).text.includes(HELLO_BODY) &&
      lockPid(inside, 'writer.pid') === pid, 'the writer lock inside the project', 15_000);
    expect(fs.existsSync(path.join(folder, 'writer.pid'))).toBe(false);
  });
});

interface InsideBuild {
  db: string;
  /** The database as the build left it. */
  bytes: Buffer;
  inside: string;
}

/**
 * A copy of the external database at `<project>/.codegraph`, as a build there
 * would leave it: in rollback-journal mode, so a writable open (which switches
 * to WAL) shows in the file's bytes.
 */
function startInsideBuild(
  external: string,
  schema: boolean,
  lock?: 'writer.pid' | 'rebuild.pid' | 'codegraph.lock',
  indexState?: 'indexing',
): InsideBuild {
  const inside = path.join(project, '.codegraph');
  fs.mkdirSync(inside);
  const staged = path.join(inside, 'db.copy');
  if (schema) fs.copyFileSync(path.join(external, 'codegraph.db'), staged);
  const raw = new DatabaseSync(staged);
  raw.exec(schema ? 'PRAGMA journal_mode=DELETE' : 'CREATE TABLE half_built (x)');
  if (indexState) raw.prepare("UPDATE project_metadata SET value = ? WHERE key = 'index_state'").run(indexState);
  raw.close();
  const bytes = fs.readFileSync(staged);
  const db = path.join(inside, 'codegraph.db');
  // A live process other than the server holds the build.
  if (lock) {
    const record = lock === 'codegraph.lock' ? process.pid : { pid: process.pid, mode: 'rebuild', startedAt: Date.now() };
    fs.writeFileSync(path.join(inside, lock), JSON.stringify(record));
  }
  fs.renameSync(staged, db);
  return { db, bytes, inside };
}

function expectUntouched(build: InsideBuild): void {
  expect(fs.readFileSync(build.db).equals(build.bytes)).toBe(true);
  for (const suffix of ['-wal', '-shm', '-journal']) expect(fs.existsSync(build.db + suffix)).toBe(false);
}

/** Several ticks of the servers' one-second timers. */
const severalTicks = () => new Promise((resolve) => setTimeout(resolve, 3_500));

describe('MCP server while an index is being built inside an externally indexed project', { timeout: 90_000 }, () => {
  for (const held of ['default project', 'projectPath project'] as const) {
    async function serve(): Promise<{ client: Client; projectPath: string | undefined }> {
      let root = project;
      let projectPath: string | undefined;
      if (held === 'projectPath project') {
        root = makeProject('other', 'otherCallee', 'otherCaller');
        (await CodeGraph.init(root, { index: true })).close();
        projectPath = project;
      }
      const client = new Client(root, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
      await client.initialize(root);
      expect((await client.explore('greet hello', projectPath)).text).toContain(HELLO_BODY);
      await until(() => lockPid(folder, 'writer.pid') !== null, 'the writer lock');
      return { client, projectPath };
    }

    /** The build is over: the server's next ticks and calls move to the index inside. */
    async function switches(client: Client, projectPath: string | undefined, inside: string, pid: number | null): Promise<void> {
      await until(async () => {
        await client.explore('greet hello', projectPath);
        return lockPid(inside, 'writer.pid') === pid;
      }, 'the writer lock inside the project', 20_000);
      expect((await client.explore('greet hello', projectPath)).text).toContain(HELLO_BODY);
    }

    it(`${held}: leaves a new database with no schema yet alone`, async () => {
      const { client, projectPath } = await serve();
      const pid = lockPid(folder, 'writer.pid');
      const build = startInsideBuild(folder, false);

      await severalTicks();
      expect(lockPid(folder, 'writer.pid')).toBe(pid);
      expectUntouched(build);
      expect(fs.existsSync(path.join(build.inside, 'writer.pid'))).toBe(false);

      fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(build.inside, 'db.copy'));
      fs.renameSync(path.join(build.inside, 'db.copy'), build.db);
      await switches(client, projectPath, build.inside, pid);
    });

    it(`${held}: keeps answering from the external index while an indexer holds the writer lock inside`, async () => {
      const { client, projectPath } = await serve();
      const pid = lockPid(folder, 'writer.pid');
      const build = startInsideBuild(folder, true, 'writer.pid');

      await severalTicks();
      expect((await client.explore('greet hello', projectPath)).text).toContain(HELLO_BODY);
      expect(lockPid(folder, 'writer.pid')).toBe(pid);
      expectUntouched(build);

      fs.rmSync(path.join(build.inside, 'writer.pid'));
      await switches(client, projectPath, build.inside, pid);
    });

    // An older release's `init` takes neither rebuild.pid nor a rebuild-mode
    // writer.pid: only the index lock, and the state it keeps in the database.
    it(`${held}: leaves a new database alone while a process indexes it under its index lock`, async () => {
      const { client, projectPath } = await serve();
      const pid = lockPid(folder, 'writer.pid');
      const build = startInsideBuild(folder, true, 'codegraph.lock', 'indexing');

      await severalTicks();
      expect((await client.explore('greet hello', projectPath)).text).toContain(HELLO_BODY);
      expect(lockPid(folder, 'writer.pid')).toBe(pid);
      expectUntouched(build);

      // That process is gone and left the index unfinished: nobody is building it.
      fs.rmSync(path.join(build.inside, 'codegraph.lock'));
      await switches(client, projectPath, build.inside, pid);
    });

    it(`${held}: leaves a database under a rebuild lock alone, and switches once it is over`, async () => {
      const { client, projectPath } = await serve();
      const pid = lockPid(folder, 'writer.pid');
      const build = startInsideBuild(folder, true, 'rebuild.pid');

      await client.explore('greet hello', projectPath);
      await severalTicks();
      await client.explore('greet hello', projectPath);
      expectUntouched(build);
      expect(fs.existsSync(path.join(build.inside, 'writer.pid'))).toBe(false);

      fs.rmSync(path.join(build.inside, 'rebuild.pid'));
      await switches(client, projectPath, build.inside, pid);
    });
  }
});

describe('the background server while an index is being built inside an externally indexed project', { timeout: 90_000 }, () => {
  it('stays on the external index, and no server opens the one being built', async () => {
    const env = hostEnv(home, { CODEGRAPH_DAEMON_ROOT_CHECK_MS: '200' });
    const client = new Client(project, env);
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const daemon = daemonPid()!;
    await until(() => lockPid(folder, 'writer.pid') === daemon, 'the daemon writer lock');

    const external = folder;
    // An older release's `init`: the index lock only.
    const build = startInsideBuild(external, true, 'codegraph.lock', 'indexing');
    try {
      await severalTicks();
      expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
      expect(isAlive(daemon)).toBe(true);
      expectUntouched(build);

      const late = new Client(project, env);
      await late.initialize(project);
      const answer = await late.explore('greet hello');
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain('being built right now');
      expect(answer.text).not.toContain(HELLO_BODY);
      await severalTicks();
      expectUntouched(build);
      expect(fs.existsSync(path.join(build.inside, 'writer.pid'))).toBe(false);
      await late.close();

      fs.rmSync(path.join(build.inside, 'codegraph.lock'));
      const raw = new DatabaseSync(build.db);
      raw.exec("UPDATE project_metadata SET value = 'complete' WHERE key = 'index_state'");
      raw.close();
      await until(() => !isAlive(daemon), 'the old daemon to exit', 15_000);
    } finally {
      if (isAlive(daemon)) process.kill(daemon, 'SIGKILL');
      folder = build.inside; // the teardown stops a daemon found here
    }
  });
});

describe('a server reading a project another server writes, when an index appears inside it', { timeout: 90_000 }, () => {
  it('follows the index, takes the writer slot and catches up', async () => {
    const env = hostEnv(home, { CODEGRAPH_DAEMON_ROOT_CHECK_MS: '200' });
    const owner = new Client(project, env);
    await owner.initialize(project);
    expect((await owner.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const daemon = daemonPid()!;
    await until(() => lockPid(folder, 'writer.pid') === daemon, 'the daemon writer lock');

    const other = makeProject('other', 'otherCallee', 'otherCaller');
    (await CodeGraph.init(other, { index: true })).close();
    const reader = new Client(other, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    await reader.initialize(other);
    expect((await reader.explore('greet hello', project)).text).toContain(HELLO_BODY);
    // Gone, so nothing starts another daemon: the reader is on its own.
    await owner.close();

    const external = folder;
    // Written before the index appears: only a catch-up puts it in the new one.
    fs.writeFileSync(path.join(project, 'src', 'b.ts'), "export function farewell() { return 'bye'; }\n");
    const externalFiles = () => indexedFiles(path.join(external, 'codegraph.db'));
    await until(() => externalFiles().includes('src/b.ts'), 'the daemon to sync the edit');
    fs.writeFileSync(path.join(project, 'src', 'c.ts'), "export function later() { return 'later'; }\n");
    const inside = createInsideIndex(project, external);
    folder = inside; // the teardown stops a daemon found here

    await until(() => !isAlive(daemon), 'the old daemon to exit', 15_000);
    // The reader lets go of the old one by itself; a call that names the project opens the new one.
    await until(async () => {
      await reader.explore('greet hello', project);
      return indexedFiles(path.join(inside, 'codegraph.db')).includes('src/c.ts');
    }, 'the catch-up sync', 20_000);
    expect(lockPid(inside, 'writer.pid')).not.toBeNull();
    expect(fs.existsSync(path.join(external, 'writer.pid'))).toBe(false);
    expect((await reader.explore('later', project)).text).toContain("return 'later'");
  });
});

/** The paths of the files an index holds, read without touching it. */
function indexedFiles(db: string): string[] {
  const raw = new DatabaseSync(db, { readOnly: true });
  try {
    return raw.prepare('SELECT path FROM files').all().map((row) => String(row.path));
  } finally {
    raw.close();
  }
}

describe('the background server between an index appearing inside and its periodic check', { timeout: 90_000 }, () => {
  it('exits on the next tool call instead of following the index, periodic check off', async () => {
    const env = hostEnv(home, { CODEGRAPH_DAEMON_ROOT_CHECK_MS: '0' });
    const client = new Client(project, env);
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => daemonPid() !== null, 'the daemon lock in the external folder');
    const before = daemonPid()!;
    await until(() => lockPid(folder, 'writer.pid') === before, 'the daemon writer lock');

    const external = folder;
    folder = createInsideIndex(project, external); // the teardown stops a daemon found here
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);

    await until(() => !isAlive(before), 'the old daemon to exit', 15_000);
    const log = fs.readFileSync(path.join(external, 'daemon.log'), 'utf8');
    expect(log).toContain('The index of this project is now in');
    expect(log).not.toContain('reopened the live database');
    expect(fs.existsSync(path.join(external, 'writer.pid'))).toBe(false);
  });
});

describe('MCP server on an externally indexed project whose index inside was left unfinished', { timeout: 90_000 }, () => {
  it('answers a new server after an older `init` was killed, instead of saying it is being built', async () => {
    const build = startInsideBuild(folder, true, undefined, 'indexing');
    fs.writeFileSync(path.join(build.inside, 'codegraph.lock'), String(await deadPid()));
    folder = build.inside; // the teardown stops a daemon found here
    const client = new Client(project, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
  });

  it('brings a direct-mode server back after `codegraph index` was killed', async () => {
    const inside = createInsideIndex(project, folder);
    folder = inside;
    const client = new Client(project, hostEnv(home, { CODEGRAPH_NO_DAEMON: '1' }));
    await client.initialize(project);
    expect((await client.explore('greet hello')).text).toContain(HELLO_BODY);
    await until(() => lockPid(inside, 'writer.pid') !== null, 'the writer lock');

    const rebuild = holder();
    try {
      setIndexState(path.join(inside, 'codegraph.db'), 'indexing');
      fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(rebuild.pid));
      fs.writeFileSync(path.join(inside, 'rebuild.pid'), JSON.stringify({ pid: rebuild.pid, mode: 'rebuild', startedAt: Date.now() }));
      await until(() => client.stderr.includes('Stepped aside for the rebuild'), 'the server to step aside');
    } finally {
      rebuild.kill('SIGKILL');
      await once(rebuild, 'exit');
    }
    await until(async () => (await client.explore('greet hello')).text.includes(HELLO_BODY), 'an answer again', 20_000);
  });

  for (const [mode, extra] of [['a projectPath call', { CODEGRAPH_NO_DAEMON: '1' }], ['a new background server', {}]] as const) {
    it(`serves ${mode} while another process syncs the finished index inside`, async () => {
      const inside = createInsideIndex(project, folder);
      folder = inside;
      const sync = holder();
      try {
        fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(sync.pid));
        let root = project;
        if (extra.CODEGRAPH_NO_DAEMON) {
          root = makeProject('other', 'otherCallee', 'otherCaller');
          (await CodeGraph.init(root, { index: true })).close();
        }
        const client = new Client(root, hostEnv(home, extra));
        await client.initialize(root);
        const answer = await client.explore('greet hello', root === project ? undefined : project);
        expect(answer.text).toContain(HELLO_BODY);
        if (root === project) await until(() => daemonPid() !== null, 'the daemon lock inside the project');
      } finally {
        sync.kill('SIGKILL');
        await once(sync, 'exit');
      }
    });
  }
});

/** A process that stays until it is killed: another indexer or sync. */
function holder(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

function setIndexState(db: string, state: string): void {
  const raw = new DatabaseSync(db);
  raw.prepare("UPDATE project_metadata SET value = ? WHERE key = 'index_state'").run(state);
  raw.close();
}

describe('a background server that is retiring', () => {
  // Windows pipes are not files a late unlink could remove.
  it.runIf(process.platform !== 'win32')('leaves alone a successor that binds its socket path while its engine stops', async () => {
    expect(tryAcquireDaemonLock(project).kind).toBe('acquired');
    const daemon = new Daemon(project, { idleTimeoutMs: 0 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const engine = (daemon as unknown as { engine: { stop(): Promise<void> } }).engine;
    const realStop = engine.stop.bind(engine);
    let stopping = false;
    vi.spyOn(engine, 'stop').mockImplementation(async () => {
      stopping = true;
      await held;
      await realStop();
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as unknown as typeof process.exit);
    const successor = net.createServer();
    try {
      const { socketPath } = await daemon.start();
      const stopped = daemon.stop('test');
      await until(() => stopping, 'the engine to be stopping');
      await new Promise<void>((resolve) => successor.listen(socketPath, resolve));
      release();
      await stopped;
      expect(fs.existsSync(socketPath)).toBe(true);
    } finally {
      release();
      await new Promise((resolve) => successor.close(resolve));
      exit.mockRestore();
    }
  });
});

/**
 * A daemon of an older release for `root`, in a process of its own. It answers
 * the hello, and asked to stop it first leaves an index inside the project.
 */
async function startOlderDaemon(root: string, external: string): Promise<ChildProcess> {
  const socketPath = path.join(external, 'daemon.sock');
  const source = `
    const fs = require('fs'), net = require('net'), path = require('path');
    const [root, external, socketPath] = process.argv.slice(1);
    const version = '0.0.1';
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end(JSON.stringify({ protocol: 1, codegraph: version, pid: process.pid, socketPath }) + '\\n');
    });
    server.listen(socketPath, () => {
      fs.writeFileSync(path.join(external, 'daemon.pid'),
        JSON.stringify({ pid: process.pid, version, socketPath, startedAt: Date.now() }));
      console.log('ready');
    });
    process.on('SIGTERM', () => {
      fs.mkdirSync(path.join(root, '.codegraph'));
      fs.copyFileSync(path.join(external, 'codegraph.db'), path.join(root, '.codegraph', 'codegraph.db'));
      process.exit(0);
    });
  `;
  const child = spawn(process.execPath, ['-e', source, root, external, socketPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(child.stdout!, 'data');
  return child;
}

describe('a launcher holding the writer slot for the daemon it starts', { timeout: 60_000 }, () => {
  // Windows terminates on SIGTERM, so the stand-in daemon cannot act on it.
  it.runIf(process.platform !== 'win32')('releases the slot it took after the index changed place', async () => {
    const older = await startOlderDaemon(project, folder);
    vi.spyOn(proxy, 'runLocalHandshakeProxy').mockImplementation(async ({ getDaemonSocket }) => {
      await getDaemonSocket();
    });
    // The daemon it spawns is this script: one that never binds.
    const script = process.argv[1]!;
    process.argv[1] = path.join(tmp, 'no-daemon.js');
    fs.writeFileSync(process.argv[1], '');
    try {
      await (new MCPServer(project) as unknown as { runProxyWithLocalHandshake(r: string): Promise<void> })
        .runProxyWithLocalHandshake(project);
    } finally {
      process.argv[1] = script;
      vi.restoreAllMocks();
      older.kill('SIGKILL');
    }
    expect(fs.existsSync(path.join(project, '.codegraph', 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(path.join(folder, 'writer.pid'))).toBe(false);
  });
});
