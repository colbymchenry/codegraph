/**
 * Converting an index of the last release safely: off the thread that opened
 * it, under the project's lock, only with room on the disk, all or nothing,
 * and once however many processes open it.
 *
 * A test makes a conversion slow with a trigger that fires inside its
 * transaction, and holds one by keeping SQLite's write lock, which the
 * converting process then waits for. Runs against the built dist, which
 * converts on a worker thread as an installed CodeGraph does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChildProcess, ChildProcessWithoutNullStreams, execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { toPreviousReleaseLayout } from './previous-release-index';

const DIST = path.resolve(__dirname, '../dist');
const BIN = path.join(DIST, 'bin', 'codegraph.js');
const DUMP = path.resolve(__dirname, '../scripts/dump-graph.mjs');
const CodeGraph = (require(path.join(DIST, 'index.js')) as typeof import('../src/index')).default;
const conversion = require(path.join(DIST, 'db', 'conversion.js')) as typeof import('../src/db/conversion');
const { disk } = conversion;
const { MCPEngine } = require(path.join(DIST, 'mcp', 'engine.js')) as typeof import('../src/mcp/engine');
const { IndexVersionWarningState, INDEX_VERSION_WARNING_PREFIX } = require(path.join(DIST, 'mcp', 'index-version-warning.js')) as typeof import('../src/mcp/index-version-warning');
const { acquireProject } = require(path.join(DIST, 'mcp', 'project-lifecycle.js')) as typeof import('../src/mcp/project-lifecycle');
const { ToolHandler } = require(path.join(DIST, 'mcp', 'tools.js')) as typeof import('../src/mcp/tools');
const { GraphSession } = require(path.join(DIST, 'ui-server', 'api', 'session.js')) as typeof import('../src/ui-server/api/session');
const { DatabaseConnection } = require(path.join(DIST, 'db', 'index.js')) as typeof import('../src/db');
const { QueryBuilder } = require(path.join(DIST, 'db', 'queries.js')) as typeof import('../src/db/queries');

const ENV = {
  CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
  CODEGRAPH_NO_RELAUNCH: '1', CODEGRAPH_WASM_RELAUNCHED: '1',
  CODEGRAPH_NO_PROMPT_HOOK: '0', CODEGRAPH_PROMPT_HOOK: '1',
  NO_COLOR: '1', CODEGRAPH_UI: '1',
};

let template: string;
let dumped: string;
const dirs: string[] = [];
const children: ChildProcess[] = [];
const connections: SqliteDatabase[] = [];

const dbOf = (root: string): string => path.join(root, '.codegraph', 'codegraph.db');
const dump = (root: string): string =>
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', DUMP, root], { encoding: 'utf8' });

function sql<T>(root: string, fn: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(dbOf(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const one = (root: string, query: string): number =>
  sql(root, (db) => (db.prepare(query).get() as { n: number }).n);
const version = (root: string): number => one(root, 'SELECT MAX(version) AS n FROM schema_versions');

/** A project whose index is in the last release's layout. */
function oldProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-convert-'));
  dirs.push(root);
  fs.cpSync(template, root, { recursive: true });
  return root;
}

/** Make the conversion burn a few seconds of CPU before it commits, writing nothing. */
function slowDown(root: string, rows: number): void {
  sql(root, (db) => db.exec(`
    CREATE TABLE spin (x INTEGER);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO spin SELECT i FROM n;
    CREATE TRIGGER slow_conversion BEFORE INSERT ON schema_versions WHEN NEW.version = 18 BEGIN
      SELECT count(*) FROM spin a, spin b WHERE a.x + b.x < 0;
    END;`));
}

/** Hold the database's write lock, so that a conversion waits inside its process. Returns the release. */
function holdWrites(root: string): () => void {
  const { db } = createDatabase(dbOf(root));
  connections.push(db);
  db.exec('BEGIN IMMEDIATE');
  return () => db.exec('ROLLBACK');
}

interface Cli {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<number | null>;
}

function cli(root: string, args: string[], stdin?: string, nodeArgs: string[] = []): Cli {
  return run(spawn(process.execPath, [...nodeArgs, BIN, ...args], { cwd: root, env: { ...process.env, ...ENV } }), stdin);
}

/** Node arguments that run `code` in the process before anything else does. */
function preload(root: string, code: string): string[] {
  const file = path.join(root, '.codegraph', 'preload.js');
  fs.writeFileSync(file, code);
  return ['-r', file];
}

/** {@link cli} with a bound on a silent heartbeat short enough to meet. */
function cliShortBound(root: string, args: string[]): Cli {
  const conversionJs = JSON.stringify(path.join(DIST, 'db', 'conversion.js'));
  return cli(root, args, undefined, preload(root, `require(${conversionJs}).limits.staleMs = 500;`));
}

/** Node on `script`, with `conversion` and `CodeGraph` of the built dist in scope. */
function node(root: string, script: string): Cli {
  const prelude = `const conversion = require(${JSON.stringify(path.join(DIST, 'db', 'conversion.js'))});
    const CodeGraph = require(${JSON.stringify(path.join(DIST, 'index.js'))}).default;
    const root = ${JSON.stringify(root)};`;
  return run(spawn(process.execPath, ['-e', prelude + script], { env: { ...process.env, ...ENV } }));
}

function run(child: ChildProcessWithoutNullStreams, stdin?: string): Cli {
  const started = runOpen(child);
  child.stdin!.end(stdin ?? '');
  return started;
}

/** {@link run}, leaving stdin open. */
function runOpen(child: ChildProcessWithoutNullStreams): Cli {
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += chunk; });
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  const exit = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
  return { child, stdout: () => stdout, stderr: () => stderr, exit };
}

const until = (check: () => boolean): Promise<void> =>
  vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 30_000, interval: 20 });

interface ToolReply { result?: { isError?: boolean; content: Array<{ text: string }> } }

/** A `serve --mcp` session on `root`. */
function mcp(root: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'serve', '--mcp', '--path', root], {
    cwd: root, env: { ...process.env, ...ENV, ...env },
  }) as ChildProcessWithoutNullStreams;
  children.push(child);
  child.stdin.on('error', () => {});
  let buffer = '';
  const waiting = new Map<number, (reply: ToolReply) => void>();
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as ToolReply & { id?: number };
      buffer = buffer.slice(newline + 1);
      if (message.id !== undefined) waiting.get(message.id)?.(message);
    }
  });
  child.stderr.resume();
  let next = 0;
  const exited = new Promise<never>((_resolve, reject) => {
    child.once('close', (code, signal) => reject(new Error(`server exited: ${code ?? signal}`)));
  });
  exited.catch(() => { /* reported by the request waiting on it */ });
  const answered = (method: string, params: unknown): Promise<ToolReply> => new Promise((resolve) => {
    const id = ++next;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const request = (method: string, params: unknown): Promise<ToolReply> => Promise.race([answered(method, params), exited]);
  const start = request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const callers = async (projectPath?: string): Promise<{ isError: boolean; text: string }> => {
    await start;
    const { result } = await request('tools/call', { name: 'codegraph_callers', arguments: { symbol: 'normalize', projectPath } });
    return { isError: result?.isError === true, text: result?.content[0]?.text ?? '' };
  };
  return { child, callers };
}

beforeAll(async () => {
  if (!fs.existsSync(BIN)) throw new Error('Build the project first (npm run build).');
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-convert-template-'));
  fs.writeFileSync(path.join(template, 'parser.ts'), [
    'export function normalize(raw: string) { return raw.trim(); }',
    'export function parseUser(raw: string) { return normalize(raw); }',
    'export function parseOrder(raw: string) { return normalize(raw) + notDeclaredAnywhere(); }',
    ...Array.from({ length: 300 }, (_, i) => `export function step${i}(raw: string) { return parseUser(step${(i + 1) % 300}(raw)); }`),
  ].join('\n'));
  const cg = CodeGraph.initSync(template);
  await cg.indexAll();
  cg.close();
  dumped = dump(template);
  toPreviousReleaseLayout(dbOf(template));
}, 60_000);

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const beat of beats.splice(0)) clearInterval(beat);
  for (const db of connections.splice(0)) db.close();
  await Promise.all(children.splice(0).map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
    child.kill('SIGKILL');
  })));
  for (const dir of dirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Converted, with the graph of the fresh index and no large share of the file left free. */
function expectConverted(root: string, oldSize: number): void {
  expect(version(root)).toBe(18);
  expect(dump(root)).toBe(dumped);
  expect(fs.statSync(dbOf(root)).size).toBeLessThan(oldSize);
  expect(one(root, 'SELECT freelist_count * 4 > page_count AS n FROM pragma_freelist_count, pragma_page_count')).toBe(0);
}

describe('converting an index of the last release', { timeout: 90_000 }, () => {
  it('converts and compacts it when the library opens it', async () => {
    const root = oldProject();
    const size = fs.statSync(dbOf(root)).size;
    const stages = new Set<string>();
    const cg = await CodeGraph.open(root, { onUpgrade: (p) => stages.add(p.stage) });
    cg.close();
    expect([...stages]).toEqual(['converting', 'compacting']);
    expectConverted(root, size);
  });

  it('converts and compacts it when the CLI syncs, showing how far it is', async () => {
    const root = oldProject();
    const size = fs.statSync(dbOf(root)).size;
    const sync = cli(root, ['sync']);
    expect(await sync.exit, sync.stderr()).toBe(0);
    expect(sync.stderr()).toMatch(/Upgrading the index to the current format: \d+% done, [\d.]+ MB written/);
    expectConverted(root, size);
  });

  it.each([
    ['status', ['status', '--json'], /"nodeCount":\s*30\d/],
    ['callers', ['callers', 'normalize'], /parseOrder/],
  ])('converts it before `%s` answers from it', async (_name, args, answer) => {
    const root = oldProject();
    const run = cli(root, args);
    expect(await run.exit, run.stderr()).toBe(0);
    expect(run.stdout()).toMatch(answer);
    expect(version(root)).toBe(18);
  });

  it.each(['nodes', 'edges', 'references'])('converts again after a kill once the %s are done', async (step) => {
    const root = oldProject();
    const killed = spawn(process.execPath, ['-e', `
      const { createDatabase } = require(${JSON.stringify(path.join(DIST, 'db', 'sqlite-adapter.js'))});
      const { convertIndexSync } = require(${JSON.stringify(path.join(DIST, 'db', 'conversion.js'))});
      const file = ${JSON.stringify(dbOf(root))};
      const { db } = createDatabase(file);
      db.pragma('cache_size = 1');
      convertIndexSync(file, db, (step) => { if (step === ${JSON.stringify(step)}) process.kill(process.pid, 'SIGKILL'); });
    `], { env: { ...process.env, ...ENV } });
    children.push(killed);
    const signal = await new Promise((resolve) => killed.once('close', (_code, sig) => resolve(sig)));
    expect(signal).toBe('SIGKILL');
    expect(version(root)).toBe(17);
    expect(dump(root)).toBe(dumped);

    (await CodeGraph.open(root)).close();
    expect(version(root)).toBe(18);
    expect(dump(root)).toBe(dumped);
  });

  it('converts after the CLI was killed while converting', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    const sync = cli(root, ['sync']);
    await until(() => sync.stderr().includes('Upgrading the index'));
    sync.child.kill('SIGKILL');
    await sync.exit;
    release();
    const next = cli(root, ['status', '--json']);
    expect(await next.exit, next.stderr()).toBe(0);
    expect(version(root)).toBe(18);
    expect(dump(root)).toBe(dumped);
  });

  it('changes nothing when the disk has too little room', async () => {
    const root = oldProject();
    const before = fs.readFileSync(dbOf(root));
    vi.spyOn(disk, 'freeBytes').mockReturnValue(1000);
    await expect(CodeGraph.open(root)).rejects.toThrow(/needs \d+ bytes and 1000 bytes are free.*"codegraph index"/);
    expect(() => CodeGraph.openSync(root)).toThrow(/needs \d+ bytes/);
    expect(fs.readFileSync(dbOf(root)).equals(before)).toBe(true);
  });

  it('keeps the old index and asks for a re-index when a step fails', async () => {
    const root = oldProject();
    // The third step creates this table.
    sql(root, (db) => db.exec('CREATE TABLE ref_paths (unexpected TEXT)'));
    await expect(CodeGraph.open(root)).rejects.toThrow(/ref_paths already exists.*was not converted and still works.*"codegraph index"/s);
    expect(version(root)).toBe(17);
    expect(dump(root)).toBe(dumped);
    expect(one(root, "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('edge_rows', 'ref_names')")).toBe(0);
  });

  it('keeps the event loop turning while it converts', async () => {
    const root = oldProject();
    slowDown(root, 6000);
    const release = holdWrites(root);
    let ticks = 0;
    // A real timer: the claim is that the event loop runs it during the conversion.
    const timer = setInterval(() => { ticks++; }, 20);
    try {
      const opening = CodeGraph.open(root);
      // Held open here: these ticks all come from inside the conversion.
      await until(() => ticks > 50);
      expect(conversion.isUpgrading()).toBe(true);
      const held = ticks;
      const started = Date.now();
      release();
      (await opening).close();
      expect(ticks - held).toBeGreaterThan((Date.now() - started) / 100);
    } finally {
      clearInterval(timer);
    }
  });

  it('converts it once when three processes open it at once', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    // One writer: two syncs at once contend for the lock whatever the index's age.
    const runs = [cli(root, ['sync']), cli(root, ['status', '--json']), cli(root, ['callers', 'normalize'])];
    await until(() => runs.every((run) => /upgrading/i.test(run.stderr())));
    // Outlast SQLite's 5 s busy timeout, which only a real wait can.
    await new Promise((resolve) => setTimeout(resolve, 6000));
    release();
    for (const run of runs) {
      expect(await run.exit, run.stderr()).toBe(0);
      expect(run.stderr()).not.toContain('database is locked');
    }
    expect(runs.filter((run) => run.stderr().includes('Upgrading the index to the current format'))).toHaveLength(1);
    expect(one(root, 'SELECT count(*) AS n FROM schema_versions WHERE version = 18')).toBe(1);
    expect(dump(root)).toBe(dumped);
  });

  it('has the CLI wait and an MCP call say so while another process converts', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    // Not `sync`: once the index is converted the server catches up under the
    // file lock, which would refuse that command's own pass, as it does any sync.
    const converting = cli(root, ['callers', 'normalize']);
    await until(() => converting.stderr().includes('Upgrading the index'));

    const server = mcp(root);
    const during = await server.callers();
    expect(during.isError).toBe(false);
    expect(during.text).toMatch(/being upgraded to the current format, about \d+% done/);

    const reader = cli(root, ['callers', 'normalize']);
    await until(() => /Waiting for another process that is upgrading the index: \d+% done/.test(reader.stderr()));
    expect(reader.stdout()).toBe('');
    release();

    expect(await reader.exit, reader.stderr()).toBe(0);
    expect(reader.stdout()).toContain('parseOrder');
    expect(await converting.exit, converting.stderr()).toBe(0);
    await vi.waitFor(async () => expect((await server.callers()).text).toContain('parseOrder'), { timeout: 30_000, interval: 100 });
  });

  it('keeps an MCP server alive through a conversion longer than the watchdog limit', async () => {
    const root = oldProject();
    slowDown(root, 12_000);
    const release = holdWrites(root);
    const server = mcp(root, { CODEGRAPH_WATCHDOG_TIMEOUT_MS: '4000' });
    const first = await server.callers();
    expect(first).toMatchObject({ isError: false });
    expect(first.text).toContain('being upgraded');
    // Longer than the limit whatever the machine's speed, which only a real wait can be.
    await new Promise((resolve) => setTimeout(resolve, 6000));
    release();
    await vi.waitFor(async () => expect((await server.callers()).text).toContain('parseOrder'), { timeout: 60_000, interval: 100 });
    expect(server.child.exitCode).toBeNull();
    expect(server.child.signalCode).toBeNull();
  });

  it('tells an MCP call to re-index, without an error, when the conversion fails', async () => {
    const root = oldProject();
    sql(root, (db) => db.exec('CREATE TABLE ref_paths (unexpected TEXT)'));
    const server = mcp(root);
    await vi.waitFor(async () => {
      const reply = await server.callers();
      expect(reply).toMatchObject({ isError: false });
      expect(reply.text).toMatch(/was not converted and still works.*"codegraph index"/s);
    }, { timeout: 30_000, interval: 100 });
  });

  it('is left alone, silently, by the prompt hook, also while another process converts', async () => {
    const root = oldProject();
    const prompt = JSON.stringify({ prompt: 'how does parseUser reach normalize?', cwd: root });
    const idle = cli(root, ['prompt-hook'], prompt);
    expect(await idle.exit).toBe(0);
    expect(idle.stdout() + idle.stderr()).toBe('');
    expect(version(root)).toBe(17);

    const release = holdWrites(root);
    const converting = cli(root, ['sync']);
    await until(() => converting.stderr().includes('Upgrading the index'));
    const beside = cli(root, ['prompt-hook'], prompt);
    // It exits while the conversion is still held.
    expect(await beside.exit).toBe(0);
    expect(beside.stdout() + beside.stderr()).toBe('');
    release();
    expect(await converting.exit, converting.stderr()).toBe(0);
  });

  it('removes it on `uninit` without converting it, and not under a running conversion', async () => {
    const unconverted = oldProject();
    const removed = cli(unconverted, ['uninit', '--force']);
    expect(await removed.exit, removed.stdout() + removed.stderr()).toBe(0);
    expect(removed.stderr()).not.toContain('Upgrading the index');
    expect(fs.existsSync(path.join(unconverted, '.codegraph'))).toBe(false);

    const root = oldProject();
    const release = holdWrites(root);
    const converting = cli(root, ['sync']);
    await until(() => converting.stderr().includes('Upgrading the index'));
    const refused = cli(root, ['uninit', '--force']);
    expect(await refused.exit).toBe(1);
    expect(refused.stdout() + refused.stderr()).toMatch(/locked by another process.*Retry/s);
    release();
    expect(await converting.exit, converting.stderr()).toBe(0);
    expect(version(root)).toBe(18);
  });

  it('leaves a file replaced by an old index alone until a sync converts it', async () => {
    const root = oldProject();
    const cg = await CodeGraph.open(root);
    try {
      const replacement = oldProject();
      fs.renameSync(dbOf(replacement), `${dbOf(root)}.new`);
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbOf(root) + suffix, { force: true });
      fs.renameSync(`${dbOf(root)}.new`, dbOf(root));
      expect(cg.reopenIfReplaced()).toBe(false);
      expect(cg.replacedByUnconvertedIndex()).not.toBeNull();
      expect(version(root)).toBe(17);
      await cg.sync();
      expect(version(root)).toBe(18);
      expect(cg.replacedByUnconvertedIndex()).toBeNull();
      expect(cg.searchNodes('parseOrder')).not.toHaveLength(0);
    } finally {
      cg.close();
    }
  });
});

/** A live process that does nothing, for a lock or pid file to name. */
function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  children.push(child);
  return child;
}

const lockOf = (root: string): string => path.join(root, '.codegraph', 'codegraph.lock');

/** Heartbeats of the hand-written converter locks, stopped after each test. */
const beats: NodeJS.Timeout[] = [];

/**
 * `codegraph.lock` naming a live process. A `converting` one is touched as a
 * converter touches its own; a `silent` one never is, and is dated long ago.
 */
function holdLock(root: string, kind: 'plain' | 'converting' | 'silent' = 'plain'): () => void {
  fs.writeFileSync(lockOf(root), `${sleeper().pid}${kind === 'plain' ? '' : '\nconverting'}`);
  if (kind === 'silent') fs.utimesSync(lockOf(root), 0, 0);
  let beat: NodeJS.Timeout | undefined;
  if (kind === 'converting') {
    beat = setInterval(() => { try { const now = new Date(); fs.utimesSync(lockOf(root), now, now); } catch { /* gone */ } }, 200);
    beats.push(beat);
  }
  return () => {
    clearInterval(beat);
    fs.rmSync(lockOf(root), { force: true });
  };
}

function writerFile(root: string, name: 'writer.pid' | 'rebuild.pid', mode: string): number {
  const pid = sleeper().pid!;
  fs.writeFileSync(path.join(root, '.codegraph', name), JSON.stringify({ pid, mode, version: '0', startedAt: Date.now() }));
  return pid;
}

/** Put a fresh old-layout index in place of the one at `root`, as another version's rebuild does. */
function replaceWithOld(root: string, prepare?: (from: string) => void): void {
  const replacement = oldProject();
  prepare?.(replacement);
  fs.renameSync(dbOf(replacement), `${dbOf(root)}.new`);
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbOf(root) + suffix, { force: true });
  fs.renameSync(`${dbOf(root)}.new`, dbOf(root));
}

/** The step that creates `ref_paths` then fails. */
const breakConversion = (root: string): void => sql(root, (db) => db.exec('CREATE TABLE ref_paths (unexpected TEXT)'));

/** `codegraph_callers` for `normalize`, as one session of `engine` asks it. */
function session(engine: InstanceType<typeof MCPEngine>): (projectPath?: string) => Promise<{ isError: boolean; text: string }> {
  const said = new IndexVersionWarningState();
  return async (projectPath) => {
    const reply = await engine.getToolHandler().execute('codegraph_callers', { symbol: 'normalize', projectPath }, undefined, said);
    return { isError: reply.isError === true, text: reply.content[0]!.text };
  };
}

const AS_IT_IS = "answering from this project's index as it is";

/** One call to an engine of this process for the project at `root`, which it cannot take the writer lock of. */
async function inProcess(root: string): Promise<{ isError: boolean; text: string }> {
  const engine = new MCPEngine({ watch: false });
  try {
    await engine.ensureInitialized(root);
    return await session(engine)();
  } finally {
    await engine.stop();
  }
}

async function converted(root: string): Promise<string> {
  (await CodeGraph.open(root)).close();
  return root;
}

describe('waiting for the lock of an unconverted index', { timeout: 90_000 }, () => {
  afterEach(() => {
    Object.assign(conversion.limits, { staleMs: 10_000, heldMs: 10_000 });
  });

  it('gives up on a process that is not converting, naming it and how to unlock', async () => {
    const root = oldProject();
    holdLock(root);
    const sync = cli(root, ['sync']);
    expect(await sync.exit).toBe(1);
    expect(sync.stderr()).toContain('Waiting for another CodeGraph process to release the index');
    expect(sync.stderr()).not.toContain('is upgrading');
    expect(sync.stderr()).toMatch(/process \d+ holds its lock.*codegraph unlock/s);
    expect(version(root)).toBe(17);
  });

  it('outlasts the busy timeout for one that lets go, then converts', async () => {
    const root = oldProject();
    const release = holdLock(root);
    const sync = cli(root, ['sync']);
    await until(() => sync.stderr().includes('Waiting for another CodeGraph process'));
    // Longer than SQLite's 5 s busy timeout, which only a real wait can show.
    await new Promise((resolve) => setTimeout(resolve, 5500));
    release();
    expect(await sync.exit, sync.stderr()).toBe(0);
    expect(version(root)).toBe(18);
  });

  it.each([
    ['a converter\'s lock without a heartbeat', (root: string) => { holdLock(root, 'silent'); }, /no sign of life.*codegraph unlock/s],
    ['a lock that cannot be read', (root: string) => { fs.mkdirSync(lockOf(root)); }, /holds its lock.*codegraph unlock/s],
  ])('bounds both opens on %s', async (_name, prepare, message) => {
    const root = oldProject();
    prepare(root);
    const child = node(root, `
      Object.assign(conversion.limits, { heldMs: 500, staleMs: 500 });
      try { CodeGraph.openSync(root); } catch (err) { console.log('sync:', err.message); }
      CodeGraph.open(root).catch((err) => console.log('async:', err.message));
    `);
    expect(await child.exit, child.stderr()).toBe(0);
    const [sync, async] = child.stdout().split('async:');
    expect(sync).toMatch(message);
    expect(async).toMatch(message);
  });

  it('lets a waiting reader through once converted, whatever the holder does next', async () => {
    const root = oldProject();
    holdLock(root, 'converting');
    const read = cli(root, ['callers', 'normalize']);
    await until(() => read.stderr().includes('Waiting for another process that is upgrading'));
    conversion.convertDatabase(dbOf(root));
    expect(await read.exit, read.stderr()).toBe(0);
    expect(read.stdout()).toContain('parseOrder');
  });

  /**
   * A `sync` that waits for a converter which, once done, hands the lock to a
   * plain live holder, as a server does for its catch-up sync.
   */
  async function syncPastConverter(nodeArgs: (root: string) => string[] = () => []) {
    const root = oldProject();
    holdLock(root, 'converting');
    const sync = cli(root, ['sync'], undefined, nodeArgs(root));
    await until(() => sync.stderr().includes('Waiting for another process that is upgrading'));
    conversion.convertDatabase(dbOf(root));
    beats.splice(0).forEach(clearInterval);
    // Renamed into place: the lock is never free in between.
    fs.writeFileSync(`${lockOf(root)}.next`, String(sleeper().pid));
    fs.renameSync(`${lockOf(root)}.next`, lockOf(root));
    return { root, sync };
  }

  /** `sync` says it waits, rather than failing; once the holder lets go it succeeds. */
  async function outwaits(root: string, sync: Cli): Promise<void> {
    await until(() => sync.stderr().includes('Waiting for another CodeGraph process') || sync.child.exitCode !== null);
    expect(sync.child.exitCode, sync.stderr()).toBeNull();
    fs.rmSync(lockOf(root));
    expect(await sync.exit, sync.stderr()).toBe(0);
  }

  it('has a `sync` that waited for a conversion outwait what takes the lock next', async () => {
    const { root, sync } = await syncPastConverter();
    await outwaits(root, sync);
  });

  it('has the `sync` that converted the index outwait what takes the lock next', async () => {
    const root = oldProject();
    const utilsJs = JSON.stringify(path.join(DIST, 'utils.js'));
    // Another process takes the lock the moment the conversion lets it go.
    const sync = cli(root, ['sync'], undefined, preload(root, `
      const { FileLock } = require(${utilsJs});
      const release = FileLock.prototype.release;
      FileLock.prototype.release = function () {
        release.call(this);
        if (!this.lockPath.endsWith('codegraph.lock')) return;
        FileLock.prototype.release = release;
        require('fs').writeFileSync(this.lockPath, '${sleeper().pid}');
      };`));
    await outwaits(root, sync);
    expect(sync.stderr()).toContain('Upgrading the index');
    expect(version(root)).toBe(18);
  });

  it('bounds that wait, then fails as for any held lock', async () => {
    const conversionJs = JSON.stringify(path.join(DIST, 'db', 'conversion.js'));
    const { sync } = await syncPastConverter((root) =>
      preload(root, `require(${conversionJs}).limits.followUpMs = 500;`));
    const swapped = performance.now();
    expect(await sync.exit).toBe(1);
    expect(performance.now() - swapped).toBeLessThan(30_000);
    expect(sync.stderr().match(/Waiting for another CodeGraph process/g)).toHaveLength(1);
    expect(sync.stderr()).toMatch(/could not acquire the file lock.*codegraph unlock/s);
  });

  it('has a `sync` that waited for no conversion fail at once on a held lock', async () => {
    const root = await converted(oldProject());
    holdLock(root);
    const sync = cli(root, ['sync']);
    expect(await sync.exit).toBe(1);
    expect(sync.stderr()).toMatch(/could not acquire the file lock.*codegraph unlock/s);
    expect(sync.stderr()).not.toContain('Waiting for another');
  });

  it.each([['sync'], ['sync --quiet'], ['index']])('has `%s` wait while the converter compacts', async (command) => {
    const root = await converted(oldProject());
    const release = holdLock(root, 'converting');
    const run = cli(root, command.split(' '));
    if (command === 'sync') await until(() => run.stderr().includes('compacting the upgraded index'));
    else await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(run.child.exitCode).toBeNull();
    release();
    expect(await run.exit, run.stderr()).toBe(0);
    if (command === 'sync --quiet') expect(run.stdout() + run.stderr()).toBe('');
  });

  it.each([
    ['rebuild starts', (root: string) => { writerFile(root, 'rebuild.pid', 'rebuild'); }, 'being built right now'],
    ['the file is replaced', (root: string) => { replaceWithOld(root); }, 'was replaced'],
  ])('stops a synchronous wait when a %s', async (_name, change, message) => {
    const root = oldProject();
    holdLock(root, 'converting');
    const child = node(root, `
      console.log('ready');
      try { CodeGraph.openSync(root); console.log('opened'); } catch (err) { console.log(err.message); }
    `);
    await until(() => child.stdout().includes('ready'));
    // Into the wait; a change before its first round is met by that round.
    await new Promise((resolve) => setTimeout(resolve, 600));
    change(root);
    expect(await child.exit, child.stderr()).toBe(0);
    expect(child.stdout()).toContain(message);
  });
});

describe('a live writer of another process', { timeout: 90_000 }, () => {
  it('keeps every opener from converting: a read answers, status --json says why', async () => {
    const root = oldProject();
    const pid = writerFile(root, 'writer.pid', 'direct');
    const read = cli(root, ['callers', 'normalize']);
    const status = cli(root, ['status', '--json']);
    expect(await read.exit, read.stderr()).toBe(0);
    expect(read.stdout()).toContain('parseOrder');
    expect(read.stderr().trim().split('\n')).toHaveLength(1);
    expect(read.stderr()).toContain(`(PID ${pid}) is using it. Stop or update that process`);
    const sync = cli(root, ['sync', '--quiet']);
    expect(await sync.exit).toBe(1);
    expect(sync.stderr()).toContain(`PID ${pid}`);
    expect(await status.exit, status.stderr()).toBe(0);
    const report = JSON.parse(status.stdout());
    expect(report.upgradeError).toContain(`PID ${pid}`);
    expect(report.nodeCount).toBeGreaterThan(300);
    expect(version(root)).toBe(17);
  });

  it('has a server answer from the index as it is, saying why once, until it is converted', async () => {
    const root = oldProject();
    const pid = writerFile(root, 'writer.pid', 'direct');
    sql(root, (db) => db.exec("UPDATE project_metadata SET value = '1' WHERE key = 'indexed_with_extraction_version'"));
    const engine = new MCPEngine({ watch: false });
    try {
      await engine.ensureInitialized(root);
      const ask = session(engine);
      const first = await ask();
      expect(first).toMatchObject({ isError: false });
      // The out-of-date note first, where the proxy looks for it.
      expect(first.text.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
      expect(first.text.split('\n\n')[1]).toContain(AS_IT_IS);
      expect(first.text).toContain(`(PID ${pid}) is using it. Stop or update that process`);
      expect(first.text).toContain('parseOrder');
      const second = await ask();
      expect(second.text).toContain('parseOrder');
      expect(second.text).not.toContain(AS_IT_IS);
      fs.appendFileSync(path.join(root, 'parser.ts'), '\nexport function added() { return 1; }\n');
      const status = await engine.getToolHandler().execute('codegraph_status', {});
      expect(status.content[0]!.text).toContain('**Changes since index:** 0 added, 1 modified, 0 removed');
      expect(version(root)).toBe(17);

      // The older writer is gone and another process converts the index.
      fs.rmSync(path.join(root, '.codegraph', 'writer.pid'));
      const converting = cli(root, ['status']);
      expect(await converting.exit, converting.stderr()).toBe(0);
      const after = await session(engine)();
      expect(after.text).toContain('parseOrder');
      expect(after.text).not.toContain(AS_IT_IS);
      expect(version(root)).toBe(18);
    } finally {
      await engine.stop();
    }
  });

  it('has a server do the same for projectPath', async () => {
    const root = oldProject();
    const pid = writerFile(root, 'writer.pid', 'direct');
    const server = mcp(await converted(oldProject()));
    const first = await server.callers(root);
    expect(first).toMatchObject({ isError: false });
    expect(first.text).toContain(AS_IT_IS);
    expect(first.text).toContain(`PID ${pid}`);
    expect(first.text).toContain('parseOrder');
    expect((await server.callers(root)).text).not.toContain(AS_IT_IS);
    expect(version(root)).toBe(17);

    fs.rmSync(path.join(root, '.codegraph', 'writer.pid'));
    const status = cli(root, ['status']);
    expect(await status.exit, status.stderr()).toBe(0);
    const after = await server.callers(root);
    expect(after.text).toContain('parseOrder');
    expect(version(root)).toBe(18);
  });

  it('keeps a read-only engine from converting', async () => {
    const root = oldProject();
    const engine = new MCPEngine({ readOnly: true });
    try {
      await engine.ensureInitialized(root);
      const ask = session(engine);
      for (const projectPath of [undefined, root]) {
        const reply = await ask(projectPath);
        expect(reply.isError).toBe(false);
        expect(reply.text).toContain('parseOrder');
      }
      expect((await session(engine)()).text).toContain('this server only reads it. Run "codegraph status" once');
      expect(conversion.isUpgrading()).toBe(false);
      expect(version(root)).toBe(17);
    } finally {
      await engine.stop();
    }
  });

  it.each(['another process', 'a later attempt'])(
    'has a server answer from an index whose conversion fails, until %s converts it',
    async (converter) => {
      const root = oldProject();
      breakConversion(root);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const engine = new MCPEngine({ watch: false });
      try {
        await engine.ensureInitialized(root);
        await vi.waitFor(() => expect(engine.hasDefaultCodeGraph()).toBe(true), { timeout: 30_000, interval: 50 });
        const ask = session(engine);
        const first = await ask();
        expect(first).toMatchObject({ isError: false });
        expect(first.text).toContain(AS_IT_IS);
        expect(first.text).toContain('was not converted and still works');
        expect(first.text).toContain('parseOrder');

        sql(root, (db) => db.exec('DROP TABLE ref_paths'));
        if (converter === 'another process') {
          const status = cli(root, ['status']);
          expect(await status.exit, status.stderr()).toBe(0);
        } else {
          const later = Date.now() + 61_000;
          vi.spyOn(Date, 'now').mockReturnValue(later);
          // The call that starts the attempt is answered from the handle in hand.
          const during = await ask();
          expect(during.text).toContain('parseOrder');
          expect(during.text).not.toContain('being upgraded');
          await vi.waitFor(() => expect(version(root)).toBe(18), { timeout: 30_000, interval: 50 });
          expect((await session(engine)()).text).not.toContain(AS_IT_IS);
        }
        await vi.waitFor(async () => {
          const reply = await ask();
          expect(reply.text).toContain('parseOrder');
          expect(reply.text).not.toContain(AS_IT_IS);
        }, { timeout: 30_000, interval: 50 });
        expect(version(root)).toBe(18);
      } finally {
        await engine.stop();
      }
    }
  );
});

describe('a conversion that cannot run', { timeout: 90_000 }, () => {
  it('measures the free disk without a killed conversion\'s WAL', async () => {
    for (const open of [(root: string) => CodeGraph.open(root), async (root: string) => CodeGraph.openSync(root)]) {
      const root = oldProject();
      const killed = node(root, `
        const { createDatabase } = require(${JSON.stringify(path.join(DIST, 'db', 'sqlite-adapter.js'))});
        const file = ${JSON.stringify(dbOf(root))};
        const { db } = createDatabase(file);
        db.pragma('cache_size = 1');
        conversion.convertIndexSync(file, db, (step) => { if (step === 'references') process.kill(process.pid, 'SIGKILL'); });
      `);
      await killed.exit;
      const wal = (): number => { try { return fs.statSync(`${dbOf(root)}-wal`).size; } catch { return 0; } };
      expect(wal()).toBeGreaterThan(0);
      // Room for the conversion only once the dead WAL is gone.
      const room = Math.ceil(fs.statSync(dbOf(root)).size * 0.6) + 8 * 1024 * 1024;
      vi.spyOn(disk, 'freeBytes').mockImplementation(() => room - wal());
      (await open(root)).close();
      expect(version(root)).toBe(18);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an index folder it cannot write as a failed upgrade', async () => {
      const root = oldProject();
      const other = await converted(oldProject());
      // Keeps the -wal and -shm files there, which a reader of the folder needs.
      const { db } = createDatabase(dbOf(root));
      connections.push(db);
      db.prepare('SELECT * FROM schema_versions').all();
      fs.chmodSync(path.join(root, '.codegraph'), 0o555);
      try {
        const read = cli(root, ['callers', 'normalize']);
        expect(await read.exit, read.stderr()).toBe(0);
        expect(read.stdout()).toContain('parseOrder');
        expect(read.stderr()).toMatch(/Could not upgrade the index.*E(ACCES|PERM|ROFS)/s);
        const server = mcp(other);
        await vi.waitFor(async () => {
          const reply = await server.callers(root);
          expect(reply).toMatchObject({ isError: false });
          expect(reply.text).toContain('Could not upgrade the index');
        }, { timeout: 30_000, interval: 100 });
        await vi.waitFor(async () => {
          const reply = await inProcess(root);
          expect(reply).toMatchObject({ isError: false });
          expect(reply.text).toContain('Could not upgrade the index');
        }, { timeout: 30_000, interval: 100 });
      } finally {
        fs.chmodSync(path.join(root, '.codegraph'), 0o755);
      }
    });

  it('does not report what fails after the commit as a failed conversion', async () => {
    const root = oldProject();
    vi.spyOn(DatabaseConnection.prototype, 'compactIfSparse').mockRejectedValue(new Error('disk I/O error'));
    (await CodeGraph.open(root)).close();
    expect(version(root)).toBe(18);
  });

  it('survives a progress listener that throws', async () => {
    const root = oldProject();
    (await CodeGraph.open(root, { onUpgrade: () => { throw new Error('listener'); } })).close();
    expect(version(root)).toBe(18);
  });

  it('leaves `init` as it was: already initialized, the gitignore applied, nothing converted', async () => {
    const root = oldProject();
    breakConversion(root);
    const init = cli(root, ['init', '--local-only', '--yes']);
    expect(await init.exit, init.stdout() + init.stderr()).toBe(0);
    expect(init.stdout()).toContain('Already initialized');
    expect(fs.readFileSync(path.join(root, '.codegraph', '.gitignore'), 'utf8')).toMatch(/^\*$/m);
    expect(version(root)).toBe(17);
  });

});

describe('an unconverted index during a rebuild', { timeout: 90_000 }, () => {
  it.each([17, 15, 7, 4] as const)('is read as it is by status and the read commands, from schema %i', async (schema) => {
    const reference = await converted(oldProject());
    const expected = cli(reference, ['status', '--json']);
    expect(await expected.exit).toBe(0);
    const root = schema === 17 ? oldProject() : await converted(oldProject());
    if (schema !== 17) toPreviousReleaseLayout(dbOf(root), schema);
    writerFile(root, 'rebuild.pid', 'rebuild');

    const json = cli(root, ['status', '--json']);
    expect(await json.exit, json.stderr()).toBe(0);
    const report = JSON.parse(json.stdout());
    const base = JSON.parse(expected.stdout());
    expect(Object.keys(report)).toEqual(Object.keys(base));
    expect(report).toMatchObject({ rebuildInProgress: true, nodeCount: base.nodeCount, edgeCount: base.edgeCount });

    for (const [args, answer] of [
      [['status'], /Index Statistics/],
      [['callers', 'normalize'], /parseOrder/],
      [['callees', 'parseOrder'], /normalize/],
      [['impact', 'normalize'], /parseUser/],
      [['query', 'parseOrder'], /parseOrder/],
      [['node', 'parseOrder'], /parseOrder/],
      [['explore', 'parseOrder', 'normalize'], /parser\.ts/],
      [['files', '--json'], /parser\.ts/],
    ] as const) {
      const command = cli(root, [...args]);
      expect(await command.exit, `${args.join(' ')}: ${command.stderr()}`).toBe(0);
      expect(command.stdout()).toMatch(answer);
    }
    const ui = new GraphSession(root);
    try {
      expect(ui.acquire().searchNodes('parseOrder')).not.toHaveLength(0);
    } finally {
      ui.close();
    }
    expect(version(root)).toBe(schema);
  });

  it('has a call for that projectPath say the index is being built', async () => {
    const server = mcp(await converted(oldProject()));
    const root = oldProject();
    writerFile(root, 'rebuild.pid', 'rebuild');
    const reply = await server.callers(root);
    expect(reply).toMatchObject({ isError: false });
    expect(reply.text).toContain('being built right now');
  });
});

describe('a server and a conversion', { timeout: 90_000 }, () => {
  it('converts for a call with projectPath', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    const server = mcp(await converted(oldProject()));
    const during = await server.callers(root);
    expect(during).toMatchObject({ isError: false });
    expect(during.text).toContain('being upgraded');
    release();
    await vi.waitFor(async () => expect((await server.callers(root)).text).toContain('parseOrder'), { timeout: 30_000, interval: 100 });
    expect(version(root)).toBe(18);
  });

  it('converts in the shared daemon, which then answers', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    const server = mcp(root, { CODEGRAPH_NO_DAEMON: '', CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '1000' });
    let daemonPid: number | undefined;
    try {
      const during = await server.callers();
      expect(during).toMatchObject({ isError: false });
      expect(during.text).toContain('being upgraded');
      daemonPid = JSON.parse(fs.readFileSync(path.join(root, '.codegraph', 'daemon.pid'), 'utf8')).pid;
      release();
      await vi.waitFor(async () => expect((await server.callers()).text).toContain('parseOrder'), { timeout: 30_000, interval: 100 });
      expect(version(root)).toBe(18);
    } finally {
      if (daemonPid) { try { process.kill(daemonPid, 'SIGTERM'); } catch { /* idled out */ } }
    }
  });

  it('does not end over a failure while opening what it converted', async () => {
    const root = oldProject();
    const reopen = vi.spyOn(MCPEngine.prototype, 'retryInitializeSync').mockImplementation(() => { throw new Error('gone'); });
    const engine = new MCPEngine({ watch: false });
    try {
      await engine.ensureInitialized(root);
      await until(() => reopen.mock.calls.length > 0);
    } finally {
      await engine.stop();
    }
  });

  it('reports a failed upgrade of a replaced file, once per back-off', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    const handler = new ToolHandler(cg);
    try {
      replaceWithOld(root, breakConversion);
      const attempts = vi.spyOn(disk, 'freeBytes');
      const first = await handler.execute('codegraph_callers', { symbol: 'normalize' });
      expect(first.content[0]!.text).toContain('being upgraded');
      await vi.waitFor(async () => {
        const reply = await handler.execute('codegraph_callers', { symbol: 'normalize' });
        expect(reply.isError).toBeFalsy();
        expect(reply.content[0]!.text).toContain('was not converted and still works');
      }, { timeout: 30_000, interval: 50 });
      // A watcher's sync hears lock contention, and starts no attempt of its own.
      for (let i = 0; i < 2; i++) {
        await expect(cg.sync()).rejects.toMatchObject({
          name: 'LockUnavailableError',
          message: expect.stringContaining('was not converted'),
        });
      }
      expect(attempts).toHaveBeenCalledTimes(1);
    } finally {
      cg.close();
    }
  });

  it('has a watched project write why its replaced file was not upgraded, once', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { written.push(String(chunk)); return true; });
    replaceWithOld(root, breakConversion);
    const lease = acquireProject(root, () => cg, {});
    try {
      await lease.ready();
      await lease.ready();
      expect(written.filter((line) => line.includes('was not converted and still works'))).toHaveLength(1);
    } finally {
      await lease.release();
    }
  });

  it('has a sync meet a rebuild of a replaced file as lock contention', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    try {
      replaceWithOld(root);
      writerFile(root, 'rebuild.pid', 'rebuild');
      await expect(cg.sync()).rejects.toMatchObject({ name: 'LockUnavailableError' });
    } finally {
      cg.close();
    }
  });

  it('converts a replaced file before a put-off synthesis runs on it', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    try {
      (cg as unknown as { queries: { setMetadata(k: string, v: string): void } }).queries.setMetadata('synthesis_pending', '1');
      replaceWithOld(root);
      await (cg as unknown as { runDeferredSynthesis(): Promise<void> }).runDeferredSynthesis();
      expect(version(root)).toBe(18);
    } finally {
      cg.close();
    }
  });

  it('has the viewer answer at once instead of converting on its thread', async () => {
    const root = oldProject();
    const session = new GraphSession(root);
    try {
      expect(() => session.acquire()).toThrow(/being upgraded/);
      await vi.waitFor(() => expect(session.acquire().searchNodes('parseOrder')).not.toHaveLength(0), { timeout: 30_000, interval: 100 });
    } finally {
      session.close();
    }
  });

  it('has the viewer answer from the old layout while it tries a failed conversion again', async () => {
    const root = oldProject();
    breakConversion(root);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(conversion.upgradeIndex(dbOf(root))).rejects.toThrow('was not converted');
    const session = new GraphSession(root);
    try {
      const found = (): number => session.acquire().searchNodes('parseOrder').length;
      expect(found()).toBeGreaterThan(0);
      const later = Date.now() + 61_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      // This request starts the next attempt; it and the ones after it are answered.
      expect(found()).toBeGreaterThan(0);
      expect(found()).toBeGreaterThan(0);
      await conversion.upgradeInBackground(dbOf(root));
      expect(found()).toBeGreaterThan(0);
      expect(version(root)).toBe(17);
    } finally {
      session.close();
    }
  });

  it('keeps an index or sync that stored its work when pruning strings fails', async () => {
    const root = await converted(oldProject());
    vi.spyOn(QueryBuilder.prototype, 'pruneReferenceStrings').mockImplementation(() => { throw new Error('database or disk is full'); });
    const cg = await CodeGraph.open(root);
    try {
      fs.appendFileSync(path.join(root, 'parser.ts'), '\nexport function added() { return 1; }\n');
      expect((await cg.sync()).filesModified).toBe(1);
      expect((await cg.indexAll()).success).toBe(true);
    } finally {
      cg.close();
    }
  });
});

describe('a command that only reads an index that cannot be upgraded', { timeout: 90_000 }, () => {
  it.each([
    ['the conversion fails', breakConversion, /was not converted and still works/],
    ['the converter has stopped', (root: string) => { holdLock(root, 'silent'); }, /no sign of life.*codegraph unlock/],
    ['another process holds the lock', (root: string) => { holdLock(root); }, /holds its lock/],
  ])('answers and says why in one line when %s', async (_name, prepare, why) => {
    const root = oldProject();
    prepare(root);
    for (const args of [['callers', 'normalize'], ['query', 'parseOrder'], ['explore', 'parseOrder', 'normalize']]) {
      const read = cliShortBound(root, args);
      expect(await read.exit, read.stderr()).toBe(0);
      expect(read.stdout()).toMatch(/parse/);
      const said = read.stderr().trim().split('\n')
        .filter((line) => !line.startsWith('Upgrading the index') && !line.startsWith('Waiting for another process that is upgrading'));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(why);
    }
    expect(version(root)).toBe(17);
  });

  it.each([[[]], [['--read-only']]])('starts the viewer on it (%j)', async (flags) => {
    const root = oldProject();
    breakConversion(root);
    const ui = runOpen(spawn(process.execPath, [BIN, 'ui', '--no-open', '--port', '0', ...flags], { cwd: root, env: { ...process.env, ...ENV } }));
    await until(() => /http:\/\/\S+/.test(ui.stdout()) || ui.child.exitCode !== null);
    expect(ui.child.exitCode, ui.stderr()).toBeNull();
    const url = ui.stdout().match(/http:\/\/\S+/)![0];
    const found = await fetch(new URL('/api/search?q=parseOrder', url));
    expect(await found.text()).toContain('parseOrder');
    const said = ui.stderr().trim().split('\n').filter((line) => !line.startsWith('Upgrading the index'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('Answering from the index as it is.');
    expect(version(root)).toBe(17);
  });

  it('has `sync --quiet` say that it could not upgrade, and nothing about a mere lock', async () => {
    const broken = oldProject();
    breakConversion(broken);
    const failed = cli(broken, ['sync', '--quiet']);
    expect(await failed.exit).toBe(1);
    expect(failed.stderr()).toContain('was not converted and still works');

    const locked = await converted(oldProject());
    holdLock(locked);
    const refused = cli(locked, ['sync', '--quiet']);
    expect(await refused.exit).toBe(1);
    expect(refused.stdout() + refused.stderr()).toBe('');
  });
});

describe('a server that stops', { timeout: 90_000 }, () => {
  it.each([
    ['the default project', false],
    ['a project opened by projectPath', true],
  ])('stops waiting for another process\'s converter of %s', { timeout: 20_000 }, async (_name, byPath) => {
    const root = await converted(oldProject());
    const release = holdLock(root, 'converting');
    const looks = vi.spyOn(conversion.clock, 'now');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const engine = new MCPEngine();
    try {
      let call: Promise<unknown> | undefined;
      if (byPath) call = engine.getToolHandler().execute('codegraph_callers', { symbol: 'normalize', projectPath: root });
      else await engine.ensureInitialized(root);
      await until(() => looks.mock.calls.length > 0);
      await engine.stop();
      await call;
    } finally {
      release();
    }
  });

  it('leaves a shared project\'s syncs no converter to wait for once both its engines stop', { timeout: 20_000 }, async () => {
    const root = await converted(oldProject());
    const release = holdLock(root, 'converting');
    const looks = vi.spyOn(conversion.clock, 'now');
    const signals = vi.spyOn(CodeGraph.prototype, 'abandonUpgradesOn');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const engines = [new MCPEngine(), new MCPEngine()];
    try {
      for (const engine of engines) await engine.ensureInitialized(root);
      await until(() => looks.mock.calls.length > 0);
      // What the next sync of the instance both engines share waits under.
      const latest = (): AbortSignal => signals.mock.calls.filter((_call, i) => signals.mock.contexts[i] === signals.mock.contexts[0]).at(-1)![0];
      await Promise.all(engines.map((engine) => engine.stop()));
      expect(latest().aborted).toBe(true);
    } finally {
      release();
    }
  });

  it('lets go of another process\'s converter once `codegraph index` wants the index', { timeout: 20_000 }, async () => {
    const root = await converted(oldProject());
    const release = holdLock(root, 'converting');
    let waiting = false;
    const cg = await CodeGraph.open(root, { onUpgrade: () => { waiting = true; } });
    try {
      const sync = expect(cg.sync()).rejects.toThrow('Sync could not acquire the file lock');
      await until(() => waiting);
      writerFile(root, 'rebuild.pid', 'rebuild');
      await sync;
    } finally {
      release();
      cg.close();
    }
  });

  it('gives up the conversion it started, and no other engine\'s', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    const engine = new MCPEngine({ watch: false });
    await engine.ensureInitialized(root);
    await until(() => conversion.isUpgrading());
    await new MCPEngine({ watch: false }).stop();
    const run = expect(conversion.upgradeIndex(dbOf(root))).rejects.toThrow('was stopped before it finished');
    await engine.stop();
    await run;
    release();
    expect(version(root)).toBe(17);
    expect(fs.existsSync(lockOf(root))).toBe(false);
  });

  it('keeps no other engine of the process from converting, or from running its timers', { timeout: 30_000 }, async () => {
    const other = await converted(oldProject());
    const root = oldProject();
    // The stopping engine needs a timer to finish: its sync is made to look busy.
    const child = node(root, `
      const { MCPEngine } = require(${JSON.stringify(path.join(DIST, 'mcp', 'engine.js'))});
      let busy = true;
      CodeGraph.prototype.isIndexing = () => busy;
      (async () => {
        const stopping = new MCPEngine({ watch: false });
        await stopping.ensureInitialized(${JSON.stringify(other)});
        const stopped = stopping.stop();
        setTimeout(() => { busy = false; }, 20);
        const engine = new MCPEngine({ watch: false });
        await engine.ensureInitialized(root);
        await stopped;
        const opened = setInterval(async () => {
          if (!engine.hasDefaultCodeGraph()) return;
          clearInterval(opened);
          await engine.stop();
          console.log('opened');
        }, 20);
      })();
    `);
    expect(await child.exit, child.stderr().slice(0, 2000)).toBe(0);
    expect(child.stdout()).toContain('opened');
    expect(version(root)).toBe(18);
  });

  it('does not finish stopping while its conversion worker is still starting', async () => {
    const root = oldProject();
    const child = node(root, `
      const threads = require('worker_threads');
      const { MCPEngine } = require(${JSON.stringify(path.join(DIST, 'mcp', 'engine.js'))});
      const engine = new MCPEngine({ watch: false });
      const Real = threads.Worker;
      threads.Worker = class extends Real {
        constructor(script, options) {
          super(script, options);
          if (!String(script).endsWith('conversion-worker.js')) return;
          let started = false;
          this.once('message', () => { started = true; });
          // Once the converter has its hands on the new worker, before that can have loaded.
          process.nextTick(() => engine.stop().then(() => { console.log('started:', started); process.exit(0); }));
        }
      };
      engine.ensureInitialized(root);
    `);
    expect(await child.exit, child.stderr()).toBe(0);
    expect(child.stdout()).toContain('started: true');
  });
});

describe('a converter\'s lock that names this process\'s PID', { timeout: 90_000 }, () => {
  // A dead converter's, or that of a live one in another container: only its heartbeat tells.
  const mark = (root: string): void => fs.writeFileSync(lockOf(root), `${process.pid}\nconverting`);
  const STOPPED = /no sign of life.*codegraph unlock/s;

  afterEach(() => {
    Object.assign(conversion.limits, { staleMs: 10_000, heldMs: 10_000 });
  });

  it.each([
    ['open', (root: string) => CodeGraph.open(root)],
    ['openSync', async (root: string) => CodeGraph.openSync(root)],
  ])('is reported by %s as a stopped converter\'s once it stands still', async (_name, open) => {
    const root = oldProject();
    mark(root);
    conversion.limits.staleMs = 600;
    await expect(open(root)).rejects.toThrow(STOPPED);
    expect(version(root)).toBe(17);
    expect(fs.existsSync(lockOf(root))).toBe(true);
  });

  it('is reported by sync as a stopped converter\'s once it stands still', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    try {
      mark(root);
      conversion.limits.staleMs = 600;
      await expect(cg.sync()).rejects.toThrow(STOPPED);
      expect(fs.existsSync(lockOf(root))).toBe(true);
    } finally {
      cg.close();
    }
  });

  it('is left alone while it beats, and waited for', async () => {
    const root = oldProject();
    mark(root);
    // Beaten from another process, as a real one is: openSync blocks this thread's timers.
    const beater = run(spawn(process.execPath, ['-e', `
      const fs = require('fs');
      setInterval(() => { const now = new Date(); try { fs.utimesSync(${JSON.stringify(lockOf(root))}, now, now); } catch {} }, 100);
    `]));
    const first = fs.statSync(lockOf(root)).mtimeMs;
    await until(() => fs.statSync(lockOf(root)).mtimeMs !== first);
    expect(() => CodeGraph.openSync(root)).toThrow('being upgraded');
    let waiting = false;
    const opened = CodeGraph.open(root, { onUpgrade: () => { waiting = true; } });
    await until(() => waiting);
    expect(version(root)).toBe(17);
    expect(fs.readFileSync(lockOf(root), 'utf8')).toContain('converting');
    beater.child.kill('SIGKILL');
    await beater.exit;
    fs.rmSync(lockOf(root));
    (await opened).close();
    expect(version(root)).toBe(18);
  });

  it.each([
    ['removes it when it stands still', false, 0],
    ['leaves it while it beats', true, 1],
  ])('`unlock` %s', async (_name, beating, code) => {
    const root = oldProject();
    const lock = JSON.stringify(lockOf(root));
    const unlock = cli(root, ['unlock'], undefined, preload(root, `
      const fs = require('fs');
      fs.writeFileSync(${lock}, process.pid + '\\nconverting');
      ${beating ? `setInterval(() => { try { const now = new Date(); fs.utimesSync(${lock}, now, now); } catch {} }, 100).unref();` : ''}
    `));
    expect(await unlock.exit, unlock.stderr()).toBe(code);
    expect(fs.existsSync(lockOf(root))).toBe(beating);
  });
});

describe('a converter\'s heartbeat', { timeout: 90_000 }, () => {
  const mtimeOf = (root: string): number | undefined => {
    try { return fs.statSync(lockOf(root)).mtimeMs; } catch { return undefined; }
  };

  it.each([
    ['goes on while a synchronous conversion blocks the converter\'s thread', ''],
    ['writes the lock over where its time cannot be set', `require('fs').utimesSync = () => { throw new Error('EPERM'); };`],
  ])('%s', async (_name, fault) => {
    const root = oldProject();
    const release = holdWrites(root);
    const script = `require(${JSON.stringify(path.join(DIST, 'index.js'))}).default.openSync(${JSON.stringify(root)}).close();`;
    const converter = run(spawn(process.execPath, [...preload(root, fault), '-e', script], { env: { ...process.env, ...ENV } }));
    const beats = new Set<number>();
    await until(() => {
      const mtime = mtimeOf(root);
      if (mtime !== undefined) beats.add(mtime);
      return beats.size >= 4;
    });
    release();
    expect(await converter.exit, converter.stderr()).toBe(0);
    expect(version(root)).toBe(18);
  });

  it('is judged by whether it moves, not by the time of day or one long gap', () => {
    const root = oldProject();
    // Dated 1970: to a wall clock, silent for decades.
    holdLock(root, 'silent');
    let now = 0;
    vi.spyOn(conversion.clock, 'now').mockImplementation(() => now);
    const look = (after: number): string => {
      now += after;
      try {
        conversion.assertUpgraded(dbOf(root), { readOnly: true });
        return 'converted';
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(look(0)).toContain('being upgraded');
    // Asleep for a day between two looks.
    expect(look(86_400_000)).toContain('being upgraded');
    for (let beat = 1; beat <= 10; beat++) {
      fs.utimesSync(lockOf(root), beat, beat);
      expect(look(60_000)).toContain('being upgraded');
    }
    for (let i = 0; i < 3; i++) expect(look(60_000)).toContain('being upgraded');
    expect(look(60_000)).toMatch(/no sign of life.*codegraph unlock/s);
  });

  it('has a server name a stopped converter once it has watched it, and answer as it is', async () => {
    const root = oldProject();
    holdLock(root, 'silent');
    let now = 0;
    vi.spyOn(conversion.clock, 'now').mockImplementation(() => (now += 60_000));
    const replies: string[] = [];
    while (replies.length < 6 && !replies.at(-1)?.includes('no sign of life')) {
      const reply = await inProcess(root);
      expect(reply.isError).toBe(false);
      replies.push(reply.text);
    }
    expect(replies[0]).toContain('being upgraded');
    expect(replies.at(-1)).toMatch(/no sign of life.*codegraph unlock/s);
    expect(replies.at(-1)).toContain('parseOrder');
    expect(conversion.isUpgrading()).toBe(false);
  });

  it.each(['sync', 'sync --quiet', 'index'])('has `%s` report a stopped converter of a converted index', async (command) => {
    const root = await converted(oldProject());
    holdLock(root, 'silent');
    const run = cliShortBound(root, command.split(' '));
    expect(await run.exit).toBe(1);
    expect(run.stderr() + run.stdout()).toMatch(/no sign of life.*codegraph unlock/s);
  });

  it('has `index` say that it waits for a converter', async () => {
    const root = await converted(oldProject());
    const release = holdLock(root, 'converting');
    const index = cli(root, ['index']);
    await until(() => index.stderr().includes('Waiting for another process that is compacting'));
    release();
    expect(await index.exit, index.stderr()).toBe(0);
  });

  it('has a read-only open say whether the index is being upgraded', async () => {
    const root = oldProject();
    await expect(CodeGraph.open(root, { readOnly: true })).rejects.toThrow('has not been upgraded yet');
    holdLock(root, 'converting');
    await expect(CodeGraph.open(root, { readOnly: true })).rejects.toThrow('is being upgraded');
  });

  it('has `unlock` leave a beating lock, and remove one that stands still or whose process is dead', async () => {
    const root = oldProject();
    const release = holdLock(root, 'converting');
    const live = cli(root, ['unlock']);
    expect(await live.exit).toBe(1);
    expect(live.stderr() + live.stdout()).toContain("holds this index's lock to upgrade it and is running");
    expect(fs.existsSync(lockOf(root))).toBe(true);
    release();

    for (const prepare of [
      () => { holdLock(root, 'silent'); },
      () => { fs.writeFileSync(lockOf(root), `${spawnSync(process.execPath, ['-e', '']).pid}\nconverting`); },
    ]) {
      prepare();
      const unlock = cli(root, ['unlock']);
      expect(await unlock.exit, unlock.stderr()).toBe(0);
      expect(fs.existsSync(lockOf(root))).toBe(false);
    }
  });
});

describe('stopping while converting', { timeout: 90_000 }, () => {
  /** A stopped conversion left the last release's index whole, and the next open converts it. */
  async function expectConvertsAgain(root: string): Promise<void> {
    expect(version(root)).toBe(17);
    (await CodeGraph.open(root)).close();
    expect(version(root)).toBe(18);
    expect(dump(root)).toBe(dumped);
  }

  it('gives up at the next step, leaving the index as it was', async () => {
    const root = oldProject();
    const stop = new Int32Array(new SharedArrayBuffer(4));
    expect(() => conversion.convertDatabase(dbOf(root), (step) => { if (step === 'nodes') Atomics.store(stop, 0, 1); }, stop))
      .toThrow('was stopped before it finished');
    await expectConvertsAgain(root);
  });

  it.each([
    ['a rebuild wants the index', (root: string) => { writerFile(root, 'rebuild.pid', 'rebuild'); }, 'RebuildInProgressError'],
  ])('gives up, without waiting for another writer, when %s', async (_name, interrupt, error) => {
    const root = oldProject();
    const release = holdWrites(root);
    const upgrade = conversion.upgradeIndex(dbOf(root));
    const abandoned = expect(upgrade).rejects.toMatchObject({ name: error });
    await until(() => conversion.isUpgrading());
    await interrupt(root);
    await abandoned;
    release();
    expect(fs.existsSync(lockOf(root))).toBe(false);
    fs.rmSync(path.join(root, '.codegraph', 'rebuild.pid'), { force: true });
    await expectConvertsAgain(root);
  });

  const daemonOf = (root: string): { pid: number } =>
    JSON.parse(fs.readFileSync(path.join(root, '.codegraph', 'daemon.pid'), 'utf8'));
  const converting = (root: string): boolean =>
    fs.existsSync(lockOf(root)) && fs.readFileSync(lockOf(root), 'utf8').includes('converting');
  const DAEMON = { CODEGRAPH_NO_DAEMON: '', CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '30000' };

  /**
   * The daemon of `served` converting `target`, held there by another writer.
   * `end` kills it, should the test not have.
   */
  async function convertingDaemon(served: string, target = served) {
    const release = holdWrites(target);
    const server = mcp(served, DAEMON);
    expect((await server.callers(target === served ? undefined : target)).text).toContain('being upgraded');
    await until(() => converting(target));
    const { pid } = daemonOf(served);
    return { pid, release, end: () => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } };
  }

  it('has `index` end a daemon that is converting, and rebuild', async () => {
    const root = oldProject();
    const daemon = await convertingDaemon(root);
    try {
      // `index` deletes nothing while another process holds the write lock, so
      // it is held before the deletion until the test has let go of its own.
      const reached = path.join(root, '.codegraph', 'reached');
      const go = path.join(root, '.codegraph', 'go');
      const dbJs = JSON.stringify(path.join(DIST, 'db', 'index.js'));
      const index = cli(root, ['index'], undefined, preload(root, `
        const fs = require('fs');
        const db = require(${dbJs});
        const remove = db.removeDatabaseFiles;
        db.removeDatabaseFiles = (...args) => {
          fs.writeFileSync(${JSON.stringify(reached)}, '');
          const pause = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(pause, 0, 0, 20);
          return remove(...args);
        };
      `));
      await until(() => fs.existsSync(reached));
      expect(() => process.kill(daemon.pid, 0)).toThrow();
      daemon.release();
      fs.writeFileSync(go, '');
      expect(await index.exit, index.stdout() + index.stderr()).toBe(0);
      expect(version(root)).toBeGreaterThanOrEqual(18);
    } finally {
      daemon.end();
    }
  });

  it('has `index` end a daemon that is converting another project', async () => {
    const served = await converted(oldProject());
    const other = oldProject();
    const daemon = await convertingDaemon(served, other);
    try {
      const index = cli(served, ['index']);
      expect(await index.exit, index.stdout() + index.stderr()).toBe(0);
      expect(() => process.kill(daemon.pid, 0)).toThrow();
      daemon.release();
      await expectConvertsAgain(other);
    } finally {
      daemon.end();
    }
  });

  it('stops a daemon that is converting without waiting for the conversion', async () => {
    const root = oldProject();
    const daemon = await convertingDaemon(root);
    const { stopDaemonAt } = require(path.join(DIST, 'mcp', 'daemon-registry.js')) as typeof import('../src/mcp/daemon-registry');
    try {
      expect((await stopDaemonAt(fs.realpathSync(root))).outcome).toBe('term');
      expect(() => process.kill(daemon.pid, 0)).toThrow();
      daemon.release();
      await expectConvertsAgain(root);
    } finally {
      daemon.end();
    }
  });

  it('lets a session start as one that was converting ends', async () => {
    const root = oldProject();
    const release = holdWrites(root);
    const first = mcp(root);
    expect((await first.callers()).text).toContain('being upgraded');
    await until(() => converting(root));
    const gone = new Promise((resolve) => first.child.once('close', resolve));
    first.child.stdin.end();
    // While the writer still holds the database: the session did not wait for it.
    expect(await gone).toBe(0);
    expect(version(root)).toBe(17);

    const second = mcp(root);
    expect((await second.callers()).text).toContain('being upgraded');
    release();
    await vi.waitFor(async () => expect((await second.callers()).text).toContain('parseOrder'), { timeout: 30_000, interval: 100 });
    expect(dump(root)).toBe(dumped);
  });
});

describe('a sync that cannot run', { timeout: 90_000 }, () => {
  it('releases the lock when it fails right after taking it', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    try {
      vi.spyOn(DatabaseConnection.prototype, 'getJournalMode').mockImplementation(() => { throw new Error('database is closed'); });
      await expect(cg.sync()).rejects.toThrow('database is closed');
      expect(fs.existsSync(lockOf(root))).toBe(false);
    } finally {
      cg.close();
    }
  });

  it('has the watcher give up naming why the index was not upgraded', async () => {
    const root = await converted(oldProject());
    const cg = await CodeGraph.open(root);
    const { FileWatcher, __emitWatchEventForTests } = require(path.join(DIST, 'sync', 'watcher.js')) as typeof import('../src/sync/watcher');
    let said: string | undefined;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    replaceWithOld(root, breakConversion);
    const watcher = new FileWatcher(root, () => cg.sync(), { debounceMs: 25, onDegraded: (reason) => { said = reason; } });
    try {
      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(root, 'parser.ts');
      await until(() => said !== undefined);
      expect(said).toContain('was not converted and still works');
      expect(said).not.toContain('held by another process');
    } finally {
      watcher.stop();
      cg.close();
    }
  });
});
