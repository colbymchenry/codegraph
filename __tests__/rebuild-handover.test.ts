/**
 * A server that holds a project on its own — a direct-mode session
 * (`CODEGRAPH_NO_DAEMON=1`) or a launcher serving in-process because the
 * daemon was unreachable — steps aside for `codegraph index` and comes back.
 *
 * The rebuild never stops such a server: it is the MCP host's own process, and
 * stopping it would end the user's session. The server sees the rebuild's lock,
 * answers calls for the project with guidance (never an error), closes every
 * handle on the database, lets the writer lock go, and takes it back once the
 * rebuild is over. The rebuild waits a bounded time for that. End to end, with
 * real processes and the descriptors a server holds, in
 * `index-daemon-rebuild.test.ts`; the pieces here.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import CodeGraph from '../src/index';
import { optInExternalIndex } from '../src/external-index';
import { NOT_STARTED, ToolHandler, __setLoadCodeGraphForTests, type ToolResult } from '../src/mcp/tools';
import {
  acquireWriterLockForRebuild,
  assertNoRebuild,
  getWriterPidPath,
  indexMovedTo,
  isRebuildRunning,
  readWriterLock,
  rebuildHandoverWaitMs,
  releaseWriterLock,
  tryAcquireWriterLock,
  REBUILD_HANDOVER_WAIT_MS,
} from '../src/mcp/writer-lock';

const DIST = path.resolve(__dirname, '../dist');
// The engine as it ships: it loads the rest of the engine with require().
const { MCPEngine } = require(path.join(DIST, 'mcp', 'engine.js')) as typeof import('../src/mcp/engine');

const children: ChildProcess[] = [];
const roots: string[] = [];

/** A process that stays alive until it is stopped, to stand in for another server or a rebuild. */
function liveProcess(script = 'setInterval(() => {}, 1000);'): ChildProcess & { said: () => string } {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  let said = '';
  child.stdout!.on('data', (b) => { said += b; });
  return Object.assign(child, { said: () => said });
}

/** A rebuild in another process: it takes `rebuild.pid`, as `codegraph index` does first. */
function rebuildHolding(root: string): ReturnType<typeof liveProcess> {
  const lock = path.join(DIST, 'mcp', 'writer-lock.js');
  return liveProcess([
    `const lock = require(${JSON.stringify(lock)});`,
    `lock.tryAcquireWriterLock(${JSON.stringify(root)}, 'rebuild', 'rebuild.pid');`,
    "console.log('holding');",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
}

function writeWriterLock(root: string, pid: number, mode: string): void {
  const pidPath = getWriterPidPath(root);
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, JSON.stringify({ pid, mode, startedAt: Date.now() }) + '\n');
}

async function until<T>(fn: () => T, timeout = 20000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out');
}

function text(result: ToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

async function project(symbol: string): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-')));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'app.ts'), `export function ${symbol}() { return 1; }\n`);
  const cg = await CodeGraph.init(root, { index: false });
  await cg.indexAll();
  cg.close();
  return root;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await until(() => child.exitCode !== null || child.signalCode !== null);
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

describe('the rebuild waits for a server to step aside', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-lock-')));
    roots.push(root);
  });

  it('takes the writer lock once a direct-mode or fallback server lets it go', async () => {
    for (const mode of ['direct', 'fallback']) {
      const server = liveProcess();
      writeWriterLock(root, server.pid!, mode);
      setTimeout(() => fs.unlinkSync(getWriterPidPath(root)), 300);
      const told: number[] = [];
      const started = Date.now();
      const result = await acquireWriterLockForRebuild(root, 10_000, (holder) => told.push(holder.pid), { pollMs: 25 });
      expect(result.kind).toBe('acquired');
      expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'rebuild' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      // One line saying whom it waits for, not one per poll.
      expect(told).toEqual([server.pid]);
      releaseWriterLock(root);
    }
  });

  it('gives up at its deadline on a server that never lets go, and names it', async () => {
    const server = liveProcess();
    writeWriterLock(root, server.pid!, 'direct');
    const told: number[] = [];
    const started = Date.now();
    const result = await acquireWriterLockForRebuild(root, 400, (holder) => told.push(holder.pid), { pollMs: 25 });
    expect(result.kind).toBe('taken');
    expect(result.kind === 'taken' && result.existing?.pid).toBe(server.pid);
    expect(told).toEqual([server.pid]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });

  it('does not wait for a holder that does not step aside', async () => {
    // A daemon is stopped by the rebuild before this, and is never waited for.
    const daemon = liveProcess();
    writeWriterLock(root, daemon.pid!, 'daemon');
    let told = false;
    const sleeps: number[] = [];
    const result = await acquireWriterLockForRebuild(root, 10_000, () => { told = true; },
      { sleep: async (ms) => { sleeps.push(ms); } });
    expect(result.kind).toBe('taken');
    expect(result.kind === 'taken' && result.existing?.pid).toBe(daemon.pid);
    expect(told).toBe(false);
    expect(sleeps).toEqual([]);
  });

  it('sleeps between tries on a lock that is taken but cannot be read, instead of spinning', async () => {
    // A lock file that cannot be read or taken: on Windows a deleted file a
    // handle still has open stays like this until the handle closes. A folder
    // in its place behaves the same way on every platform.
    const pidPath = getWriterPidPath(root);
    fs.mkdirSync(pidPath, { recursive: true });
    const sleeps: number[] = [];
    let told = false;
    const result = await acquireWriterLockForRebuild(root, 60_000, () => { told = true; }, {
      sleep: async (ms) => {
        sleeps.push(ms);
        // It goes away after the third wait; every try before then slept first.
        if (sleeps.length === 3) fs.rmdirSync(pidPath);
      },
    });
    expect(result.kind).toBe('acquired');
    expect(sleeps).toHaveLength(3);
    expect(sleeps.every((ms) => ms > 0 && ms <= 5)).toBe(true);
    expect(told).toBe(false);
    releaseWriterLock(root);
  });

  it('waits a minute unless CODEGRAPH_REBUILD_WAIT_MS says otherwise', () => {
    const saved = process.env.CODEGRAPH_REBUILD_WAIT_MS;
    try {
      delete process.env.CODEGRAPH_REBUILD_WAIT_MS;
      expect(rebuildHandoverWaitMs()).toBe(REBUILD_HANDOVER_WAIT_MS);
      expect(REBUILD_HANDOVER_WAIT_MS).toBe(60_000);
      process.env.CODEGRAPH_REBUILD_WAIT_MS = '1500';
      expect(rebuildHandoverWaitMs()).toBe(1500);
      process.env.CODEGRAPH_REBUILD_WAIT_MS = 'soon';
      expect(rebuildHandoverWaitMs()).toBe(REBUILD_HANDOVER_WAIT_MS);
    } finally {
      if (saved === undefined) delete process.env.CODEGRAPH_REBUILD_WAIT_MS;
      else process.env.CODEGRAPH_REBUILD_WAIT_MS = saved;
    }
  });

  it('counts a rebuild whose process is gone as over, so no server stays aside for ever', async () => {
    const gone = spawn(process.execPath, ['-e', '']);
    await until(() => gone.exitCode !== null);
    // A killed rebuild leaves both locks naming its process.
    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
    fs.writeFileSync(getWriterPidPath(root, 'rebuild.pid'), JSON.stringify({ pid: gone.pid, mode: 'rebuild', startedAt: 1 }) + '\n');
    writeWriterLock(root, gone.pid!, 'rebuild');
    expect(isRebuildRunning(root)).toBe(false);
    // A live one is running, by either lock.
    const rebuild = liveProcess();
    writeWriterLock(root, rebuild.pid!, 'rebuild');
    expect(isRebuildRunning(root)).toBe(true);
    fs.writeFileSync(getWriterPidPath(root, 'rebuild.pid'), JSON.stringify({ pid: rebuild.pid, mode: 'rebuild', startedAt: 1 }) + '\n');
    fs.unlinkSync(getWriterPidPath(root));
    expect(isRebuildRunning(root)).toBe(true);
  });
});

describe('whether someone is building an index', () => {
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  afterEach(() => {
    for (const [name, value] of Object.entries(savedHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function setState(db: string, state: string): void {
    const raw = new DatabaseSync(db);
    raw.prepare("UPDATE project_metadata SET value = ? WHERE key = 'index_state'").run(state);
    raw.close();
  }

  /** A project with an external index and a finished one inside that hides it. */
  async function shadowed(): Promise<{ root: string; external: string; inside: string }> {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-home-')));
    roots.push(home);
    process.env.HOME = process.env.USERPROFILE = home;
    const root = await project('shadowedOne');
    fs.rmSync(path.join(root, '.codegraph'), { recursive: true });
    const external = optInExternalIndex(root, { indexDir: path.join(home, 'ix'), probe: () => null }).folder;
    (await CodeGraph.init(root, { index: true })).close();
    const inside = path.join(root, '.codegraph');
    fs.mkdirSync(inside);
    fs.copyFileSync(path.join(external, 'codegraph.db'), path.join(inside, 'codegraph.db'));
    return { root, external, inside };
  }

  it('is a live holder of the index lock only while the index inside is not finished', async () => {
    const { root, external, inside } = await shadowed();
    const db = path.join(inside, 'codegraph.db');
    const other = liveProcess();
    fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(other.pid));
    // An ordinary sync.
    expect(isRebuildRunning(root)).toBe(false);
    expect(indexMovedTo(root, external)).toBe(inside);

    setState(db, 'indexing');
    expect(isRebuildRunning(root)).toBe(true);
    expect(() => assertNoRebuild(root)).toThrow('being built');
    expect(indexMovedTo(root, external)).toBeNull();

    // Left that way, nobody working on it.
    fs.rmSync(path.join(inside, 'codegraph.lock'));
    expect(isRebuildRunning(root)).toBe(false);
    expect(indexMovedTo(root, external)).toBe(inside);
  });

  it('does not count a server syncing the unfinished index as building it', async () => {
    const { root, external, inside } = await shadowed();
    setState(path.join(inside, 'codegraph.db'), 'indexing');
    const server = liveProcess();
    fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(server.pid));
    for (const mode of ['daemon', 'direct', 'fallback']) {
      writeWriterLock(root, server.pid!, mode);
      expect(isRebuildRunning(root), mode).toBe(false);
      expect(() => assertNoRebuild(root), mode).not.toThrow();
      expect(indexMovedTo(root, external), mode).toBe(inside);
    }

    // The writer slot is another process's: the lock holder is no server.
    writeWriterLock(root, liveProcess().pid!, 'daemon');
    expect(isRebuildRunning(root)).toBe(true);
    expect(indexMovedTo(root, external)).toBeNull();
  });

  it('keeps counting a holder whose write keeps readers out, and not one over a damaged database', async () => {
    const { root, inside } = await shadowed();
    const db = path.join(inside, 'codegraph.db');
    const other = liveProcess();
    fs.writeFileSync(path.join(inside, 'codegraph.lock'), String(other.pid));
    const writer = new DatabaseSync(db);
    writer.exec('PRAGMA journal_mode=DELETE');
    writer.exec('BEGIN EXCLUSIVE');
    try {
      expect(isRebuildRunning(root)).toBe(true);
    } finally {
      writer.close();
    }
    fs.writeFileSync(db, 'not a database');
    expect(isRebuildRunning(root)).toBe(false);
  });

  it('does not look at the index lock of a project without a record', async () => {
    const root = await project('plainOne');
    setState(path.join(root, '.codegraph', 'codegraph.db'), 'indexing');
    const other = liveProcess();
    fs.writeFileSync(path.join(root, '.codegraph', 'codegraph.lock'), String(other.pid));
    expect(isRebuildRunning(root)).toBe(false);
    expect(() => assertNoRebuild(root)).not.toThrow();
  });
});

describe('calls while the server has stepped aside', () => {
  let handler: ToolHandler | null = null;
  let graphs: CodeGraph[] = [];

  beforeEach(() => { __setLoadCodeGraphForTests(CodeGraph); });
  afterEach(async () => {
    __setLoadCodeGraphForTests(null);
    await handler?.closeAll();
    handler = null;
    for (const graph of graphs.splice(0)) graph.close();
  });

  it('answer with guidance for the project being rebuilt, and serve every other project', async () => {
    const rebuilt = await project('rebuiltOne');
    const other = await project('otherOne');
    const cg = CodeGraph.openSync(rebuilt);
    graphs.push(cg);
    handler = new ToolHandler(cg);
    handler.setRebuildFence(rebuilt);

    for (const args of [{ query: 'rebuiltOne' }, { query: 'rebuiltOne', projectPath: rebuilt }, { query: 'rebuiltOne', projectPath: path.join(rebuilt, 'app.ts') }]) {
      const result = await handler.execute('codegraph_search', args);
      expect(result.isError).not.toBe(true);
      expect(text(result)).toContain('index is being built right now');
      expect(text(result)).toContain('Ask again a little later');
    }
    const elsewhere = await handler.execute('codegraph_search', { query: 'otherOne', projectPath: other });
    expect(elsewhere.isError).not.toBe(true);
    expect(text(elsewhere)).toContain('otherOne');
    // The prompt hook has its own explore to fall back on: nothing to inject.
    expect(await handler.execute('codegraph_explore', { query: 'rebuiltOne' }, undefined, undefined, { startNow: true })).toBe(NOT_STARTED);

    // An index that changed place is over at once, and says so.
    handler.setRebuildFence(rebuilt, true);
    const moved = await handler.execute('codegraph_search', { query: 'rebuiltOne' });
    expect(moved.isError).not.toBe(true);
    expect(text(moved)).toContain('moved to another folder');
    expect(text(moved)).not.toContain('can take minutes');

    handler.setRebuildFence(null);
    const back = await handler.execute('codegraph_search', { query: 'rebuiltOne' });
    expect(text(back)).toContain('rebuiltOne');
    expect(text(back)).not.toContain('index is being built right now');
  });
});

describe('an engine that holds the project on its own', () => {
  let engine: InstanceType<typeof MCPEngine> | null = null;
  afterEach(async () => {
    await engine?.stop();
    engine = null;
  });

  it('steps aside for a rebuild, answers meanwhile, and comes back in the mode it held the writer lock', async () => {
    const root = await project('heldSymbol');
    engine = new MCPEngine({ writerLockRoot: root, rebuildHandover: { root } });
    await engine.ensureInitialized(root);
    await until(() => readWriterLock(root)?.ready);
    expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'fallback' });

    const rebuild = rebuildHolding(root);
    await until(() => rebuild.said().includes('holding'));
    // Noticed on the next call even before the monitor looks.
    const during = await engine.getToolHandler().execute('codegraph_search', { query: 'heldSymbol' });
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('index is being built right now');
    expect(engine.isSteppedAside()).toBe(true);
    // Nothing is held for the rebuild to wait on.
    await until(() => readWriterLock(root) === null);
    expect(engine.hasDefaultCodeGraph()).toBe(false);

    rebuild.kill('SIGKILL');
    await until(() => !engine!.isSteppedAside(), 20000);
    expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'fallback' });
    const after = await engine.getToolHandler().execute('codegraph_search', { query: 'heldSymbol' });
    expect(after.isError).not.toBe(true);
    expect(text(after)).toContain('heldSymbol');
    expect(engine.getToolHandler().hasDefaultCodeGraph()).toBe(true);
  });

  it('tries again when opening the project after the rebuild throws, instead of ending the server', async () => {
    const root = await project('laterSymbol');
    const rebuild = rebuildHolding(root);
    await until(() => rebuild.said().includes('holding'));
    engine = new MCPEngine({ rebuildHandover: { root } });
    await engine.ensureInitialized(root);
    expect(engine.hasDefaultCodeGraph()).toBe(false);

    // The search for the project throws, as when its folder goes between two looks at it.
    const directory = require(path.join(DIST, 'directory.js')) as typeof import('../src/directory');
    const search = directory.resolveServerRoot;
    const scannedBelow: (boolean | undefined)[] = [];
    directory.resolveServerRoot = (from, options) => {
      scannedBelow.push(options?.subprojectScan);
      if (scannedBelow.length <= 2) throw new Error('the folder went away');
      return search(from, options);
    };
    const uncaught: unknown[] = [];
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => { uncaught.push(err); });
    try {
      rebuild.kill('SIGKILL');
      await until(() => engine!.hasDefaultCodeGraph() || uncaught.length > 0);
    } finally {
      directory.resolveServerRoot = search;
      process.removeAllListeners('uncaughtException');
      for (const listener of listeners) process.on('uncaughtException', listener);
    }
    expect(uncaught).toEqual([]);
    // Only the first try after the rebuild searches below the folder at once.
    expect(scannedBelow).toEqual([true, false, false]);
    // Cleared, so a later rebuild's failure is said again.
    expect((engine as unknown as { loggedReopenFailure: string | null }).loggedReopenFailure).toBeNull();
    expect(text(await engine.getToolHandler().execute('codegraph_search', { query: 'laterSymbol' }))).toContain('laterSymbol');
  });

  it('remembers the path its session started from through two rebuilds back to back', async () => {
    const root = await project('twiceSymbol');
    const from = path.join(root, 'sub');
    fs.mkdirSync(from);
    engine = new MCPEngine({ rebuildHandover: { root } });
    await engine.ensureInitialized(from);
    expect(engine.hasDefaultCodeGraph()).toBe(true);

    // The second rebuild starts as the engine reopens after the first.
    const inside = engine as unknown as { doInitialize(from: string): Promise<void>; searchedFrom: string };
    const open = inside.doInitialize.bind(engine);
    let second: ReturnType<typeof rebuildHolding> | null = null;
    let met = false;
    inside.doInitialize = async (searchFrom) => {
      if (!second) {
        second = rebuildHolding(root);
        await until(() => second!.said().includes('holding'));
        await open(searchFrom);
        met = true;
        return;
      }
      await open(searchFrom);
    };
    const first = rebuildHolding(root);
    await until(() => first.said().includes('holding'));
    await until(() => engine!.isSteppedAside());
    first.kill('SIGKILL');
    await until(() => met);
    await new Promise((r) => setTimeout(r, 50));
    // What a session without a path of its own searches from on its next call.
    expect(engine.hasDefaultCodeGraph()).toBe(false);
    expect(engine.getProjectPath()).toBe(from);
    second!.kill('SIGKILL');
    await until(() => engine!.hasDefaultCodeGraph() && !engine!.isSteppedAside());
    expect(inside.searchedFrom).toBe(from);
  });

  it('releases everything when stopped while aside, and never comes back', async () => {
    const root = await project('stoppedSymbol');
    engine = new MCPEngine({ writerLockRoot: root, rebuildHandover: { root } });
    await engine.ensureInitialized(root);
    await until(() => readWriterLock(root)?.ready);

    const rebuild = rebuildHolding(root);
    await until(() => rebuild.said().includes('holding'));
    await until(() => engine!.isSteppedAside() && readWriterLock(root) === null);
    await engine.stop();
    engine = null;

    rebuild.kill('SIGKILL');
    await until(() => rebuild.exitCode !== null || rebuild.signalCode !== null);
    // Longer than the way back takes: it must not take the writer lock again.
    await new Promise((r) => setTimeout(r, 1000));
    expect(readWriterLock(root)).toBeNull();
  });

  it('is not the shared daemon: an engine without the hand-over never steps aside for its default project', async () => {
    const root = await project('daemonSymbol');
    engine = new MCPEngine({ watch: false });
    await engine.ensureInitialized(root);
    const rebuild = rebuildHolding(root);
    await until(() => rebuild.said().includes('holding'));
    await new Promise((r) => setTimeout(r, 500));
    expect(engine.isSteppedAside()).toBe(false);
    expect(engine.hasDefaultCodeGraph()).toBe(true);
  });
});

describe('a first `codegraph init` under an engine that found no index', () => {
  let engine: InstanceType<typeof MCPEngine> | null = null;
  afterEach(async () => {
    await engine?.stop();
    engine = null;
  });

  it('is left alone while it indexes, answered for with the guidance, and opened once it is done', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-init-')));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'app.ts'), 'export function firstSymbol() { return secondSymbol(); }\nexport function secondSymbol() { return 1; }\n');
    // As a direct-mode server starts where there is no `.codegraph/` yet.
    engine = new MCPEngine({ rebuildHandover: { root: null } });
    await engine.ensureInitialized(root);
    expect(engine.hasDefaultCodeGraph()).toBe(false);

    // Outside the project: `hold.go` in it would be indexed as a Go file.
    const holdDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-hold-')));
    roots.push(holdDir);
    const hold = path.join(holdDir, 'hold');
    const init = spawn(process.execPath, ['--liftoff-only', '--require', path.join(__dirname, 'fixtures', 'hold-index.cjs'),
      path.join(DIST, 'bin', 'codegraph.js'), 'init', '--yes'], {
      cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CG_TEST_HOLD: hold },
    });
    children.push(init);
    let said = '';
    init.stdout!.on('data', (b) => { said += b; });
    const ask = async (): Promise<string> => {
      // What a session does before each call that finds no project open.
      engine!.retryInitializeSync(root);
      const result = await engine!.getToolHandler().execute('codegraph_search', { query: 'firstSymbol' });
      expect(result.isError).not.toBe(true);
      return text(result);
    };
    await until(() => fs.existsSync(`${hold}.held`));
    const during = await ask();
    fs.writeFileSync(`${hold}.go`, '');
    await until(() => init.exitCode !== null);

    expect(said).not.toContain('database is locked');
    expect(init.exitCode, said).toBe(0);
    expect(during).toContain('index is being built right now');
    expect(await ask()).toContain('app.ts');
    expect(engine.hasDefaultCodeGraph()).toBe(true);
    const cg = CodeGraph.openSync(root);
    try { expect(cg.getIndexState()).toBe('complete'); } finally { cg.close(); }
    await until(() => readWriterLock(root)?.pid === process.pid);
  });
});

describe('a project held by projectPath', () => {
  let engine: InstanceType<typeof MCPEngine> | null = null;
  afterEach(async () => {
    await engine?.stop();
    engine = null;
  });

  it('is closed alone for its rebuild, by any engine, and reopened by the next call that names it', async () => {
    // The shared daemon's kind of engine: no hand-over for its default project.
    const own = await project('ownSymbol');
    const second = await project('secondSymbol');
    engine = new MCPEngine({ watch: true });
    await engine.ensureInitialized(own);
    const handler = engine.getToolHandler();
    const first = await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    expect(text(first)).toContain('secondSymbol');
    // Its lease holds that project's writer lock, in fallback mode: what the rebuild waits on.
    await until(() => readWriterLock(second)?.ready);
    expect(readWriterLock(second)).toMatchObject({ pid: process.pid, mode: 'fallback' });

    const rebuild = rebuildHolding(second);
    await until(() => rebuild.said().includes('holding'));
    // The monitor sees it with nobody calling, and lets that project go.
    await until(() => readWriterLock(second) === null, 20000);
    expect([...handler.heldProjects().keys()]).toEqual([]);
    // Same handler: nothing the session knows is reset, and its own project is served.
    expect(engine.getToolHandler()).toBe(handler);
    expect(engine.isSteppedAside()).toBe(false);
    const ownDuring = await handler.execute('codegraph_search', { query: 'ownSymbol' });
    expect(text(ownDuring)).toContain('ownSymbol');
    const during = await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('index is being built right now');

    rebuild.kill('SIGKILL');
    await until(() => rebuild.exitCode !== null || rebuild.signalCode !== null);
    const after = await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    expect(after.isError).not.toBe(true);
    expect(text(after)).toContain('secondSymbol');
    expect([...handler.heldProjects().keys()]).toEqual([second]);
    await until(() => readWriterLock(second)?.pid === process.pid);
  });

  it('says it moved to a call that names it while it is closed for that', async () => {
    const own = await project('ownSymbol');
    const second = await project('secondSymbol');
    engine = new MCPEngine({ watch: true });
    await engine.ensureInitialized(own);
    const handler = engine.getToolHandler();
    await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    const released = handler.releaseProjectForRebuild(second, true);
    const during = await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    await released;
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('moved to another folder');
  });

  it('a call that names it while its rebuild starts is answered with the guidance at once', async () => {
    const own = await project('ownSymbol');
    const second = await project('secondSymbol');
    engine = new MCPEngine({ watch: true });
    await engine.ensureInitialized(own);
    const handler = engine.getToolHandler();
    await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    // Taken here, in a process of its own, right before the call.
    const rebuild = rebuildHolding(second);
    await until(() => rebuild.said().includes('holding'));
    const during = await handler.execute('codegraph_search', { query: 'secondSymbol', projectPath: second });
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('index is being built right now');
    await until(() => readWriterLock(second) === null, 20000);
  });
});

describe('an index that moved, and is then rebuilt before the server reopens it', () => {
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let engine: InstanceType<typeof MCPEngine> | null = null;
  afterEach(async () => {
    await engine?.stop();
    engine = null;
    for (const [name, value] of Object.entries(savedHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function externalProject(symbol: string): Promise<{ root: string; external: string }> {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-handover-home-')));
    roots.push(home);
    process.env.HOME = process.env.USERPROFILE = home;
    const root = await project(symbol);
    fs.rmSync(path.join(root, '.codegraph'), { recursive: true });
    const external = optInExternalIndex(root, { indexDir: path.join(home, 'ix'), probe: () => null }).folder;
    (await CodeGraph.init(root, { index: true })).close();
    return { root, external };
  }

  /**
   * An index appears inside `root`, the monitor ticks, and a rebuild starts
   * there, all before the server has had a turn to close or reopen anything.
   */
  function moveThenRebuild(root: string, external: string): void {
    const inside = path.join(root, '.codegraph');
    fs.mkdirSync(inside);
    fs.copyFileSync(path.join(external, 'codegraph.db'), path.join(inside, 'codegraph.db'));
    (engine as unknown as { checkForRebuild: () => void }).checkForRebuild();
    const rebuild = liveProcess();
    fs.writeFileSync(path.join(inside, 'rebuild.pid'), JSON.stringify({ pid: rebuild.pid, mode: 'rebuild', startedAt: Date.now() }));
  }

  it('answers that the default project is being rebuilt', async () => {
    const { root, external } = await externalProject('movedSymbol');
    engine = new MCPEngine({ writerLockRoot: root, rebuildHandover: { root } });
    await engine.ensureInitialized(root);
    moveThenRebuild(root, external);
    expect(engine.isSteppedAside()).toBe(true);
    await until(() => !engine!.hasDefaultCodeGraph() && !fs.existsSync(path.join(external, 'writer.pid')));
    const during = await engine.getToolHandler().execute('codegraph_search', { query: 'movedSymbol' });
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('index is being built right now');
    expect(text(during)).not.toContain('Ask again now');
  });

  it('answers that a project held by projectPath is being rebuilt', async () => {
    const own = await project('ownSymbol');
    const { root, external } = await externalProject('movedSymbol');
    engine = new MCPEngine({ watch: true });
    await engine.ensureInitialized(own);
    const handler = engine.getToolHandler();
    await handler.execute('codegraph_search', { query: 'movedSymbol', projectPath: root });
    moveThenRebuild(root, external);
    await until(() => !handler.heldProjects().has(root) && !fs.existsSync(path.join(external, 'writer.pid')));
    const during = await handler.execute('codegraph_search', { query: 'movedSymbol', projectPath: root });
    expect(during.isError).not.toBe(true);
    expect(text(during)).toContain('index is being built right now');
    expect(text(during)).not.toContain('Ask again now');
  });
});

describe('a query pool letting a project go', () => {
  /** A stand-in worker: ready at once; answers a release unless told not to. */
  function fakeWorker(answers: boolean) {
    const posted: Array<{ type?: string; id?: number; root?: string }> = [];
    let onMessage: ((m: unknown) => void) | null = null;
    let onExit: ((code: number) => void) | null = null;
    const worker = {
      posted,
      exit: () => onExit?.(1),
      on(event: string, cb: (arg: never) => void) {
        if (event === 'message') onMessage = cb as (m: unknown) => void;
        if (event === 'exit') onExit = cb as (code: number) => void;
      },
      postMessage(msg: unknown) {
        const m = msg as { type?: string; id?: number; root?: string };
        posted.push(m);
        if (m.type === 'release' && answers) setTimeout(() => onMessage?.({ type: 'released', id: m.id }), 0);
        if (m.type === 'close') setTimeout(() => onExit?.(0), 0);
      },
      terminate() { setTimeout(() => onExit?.(0), 0); return Promise.resolve(0); },
    };
    setTimeout(() => onMessage?.({ type: 'ready', ok: true }), 0);
    return worker;
  }

  it('asks every worker to close it and waits for each to say so', async () => {
    const { QueryPool } = await import('../src/mcp/query-pool');
    const worker = fakeWorker(true);
    const pool = new QueryPool({ root: null, size: 1, createWorker: () => worker });
    await pool.releaseRoot('/some/project');
    expect(worker.posted).toContainEqual(expect.objectContaining({ type: 'release', root: '/some/project' }));
    await pool.destroy();
  });

  it('goes on without a worker that never answers, and says so', async () => {
    const { QueryPool } = await import('../src/mcp/query-pool');
    const lines: string[] = [];
    const worker = fakeWorker(false);
    const pool = new QueryPool({ root: null, size: 1, createWorker: () => worker, log: (l) => lines.push(l) });
    await pool.releaseRoot('/some/project', 50);
    expect(lines.join('\n')).toContain('did not close /some/project');
    await pool.destroy();
  });

  it('counts a worker that goes away as done', async () => {
    const { QueryPool } = await import('../src/mcp/query-pool');
    const worker = fakeWorker(false);
    const pool = new QueryPool({ root: null, size: 1, createWorker: () => worker, log: () => {} });
    const released = pool.releaseRoot('/some/project', 60_000);
    worker.exit();
    await released;
    await pool.destroy();
  });
});
