/**
 * The resolver pool fans batches out ahead of the ones still running, and keeps
 * a file's chunks on one worker. Neither may change what the graph holds: the
 * edges of a project resolved on the pool are the edges of the same project
 * resolved on one thread, inherited methods included, which read the `extends`
 * edges of an earlier batch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createResolver } from '../src/resolution';
import { POOL_START_WAIT_MS, ResolverPool, poolStartSettled } from '../src/resolution/resolver-pool';
import type { UnresolvedReference } from '../src/types';

// Any run that reaches the check engages: a test can't rely on a measured rate.
// The wait for a starting pool is watched, and does what it does.
/** Stands in for synthesis in a test that sets it. */
const synthesis = vi.hoisted(() => ({ instead: undefined as undefined | ((...args: unknown[]) => Promise<number>) }));
vi.mock('../src/resolution/callback-synthesizer', async (original) => {
  const real = await original<typeof import('../src/resolution/callback-synthesizer')>();
  return {
    ...real,
    synthesizeCallbackEdges: (...args: Parameters<typeof real.synthesizeCallbackEdges>) =>
      synthesis.instead?.(...args) ?? real.synthesizeCallbackEdges(...args),
  };
});

vi.mock('../src/resolution/resolver-pool', async (original) => {
  const actual = await original<typeof import('../src/resolution/resolver-pool')>();
  return { ...actual, shouldEngageAdaptively: () => true, poolStartSettled: vi.fn(actual.poolStartSettled) };
});

const repo = path.resolve(__dirname, '..');
const cli = path.join(repo, 'dist/bin/codegraph.js');
const dump = path.join(repo, 'scripts/dump-graph.mjs');

/** Enough calls for several batches of the pool's size, each file calling into its neighbours and its base class. */
function writeProject(root: string): void {
  fs.mkdirSync(path.join(root, 'src'));
  const files = 12;
  const methods = 60;
  for (let f = 0; f < files; f++) {
    const base = f === 0 ? '' : ` extends Service${f - 1}`;
    const body: string[] = [];
    for (let m = 0; m < methods; m++) {
      const calls = Array.from({ length: 12 }, (_, c) => `    this.method${f}_${(m + c) % methods}();\n    this.inherited${Math.max(0, f - 1)}();\n    helper${(f + c) % files}();`);
      body.push(`  method${f}_${m}(): void {\n${calls.join('\n')}\n  }`);
    }
    fs.writeFileSync(path.join(root, 'src', `service${f}.ts`), [
      ...(f === 0 ? [] : [`import { Service${f - 1} } from './service${f - 1}';`]),
      ...Array.from({ length: files }, (_, i) => i).filter((i) => i !== f).map((i) => `import { helper${i} } from './service${i}';`),
      `export function helper${f}(): void {}`,
      `export class Service${f}${base} {`,
      `  inherited${f}(): void {}`,
      ...body,
      '}',
      '',
    ].join('\n'));
  }
}

function indexedGraph(root: string, env: NodeJS.ProcessEnv): { graph: string; log: string } {
  const result = spawnSync(process.execPath, [cli, 'init', '-y', root], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1', ...env },
  });
  expect(result.status, result.stderr).toBe(0);
  const graph = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', dump, root], { encoding: 'utf8', maxBuffer: 1 << 28 });
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  return { graph, log: result.stderr };
}

describe('the resolver pool', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pool-pipeline-'));
    writeProject(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('makes the graph one thread makes', () => {
    const alone = indexedGraph(root, { CODEGRAPH_NO_PARALLEL_RESOLVE: '1' });
    const pooled = indexedGraph(root, { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CODEGRAPH_RESOLVE_WORKERS: '2', CODEGRAPH_SYNTH_TIMINGS: '1' });
    expect(pooled.log).toMatch(/batch pool: \d+ refs/);
    expect(alone.graph.length).toBeGreaterThan(1000);
    expect(pooled.graph === alone.graph).toBe(true);
  }, 120_000);
});

it('reports config files read by a successful synthesis pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pool-synth-config-'));
  const config = path.join(root, 'nested', 'go.mod');
  let graph: CodeGraph | undefined;
  let pool: ResolverPool | null = null;
  try {
    fs.mkdirSync(path.join(root, 'nested', 'app'), { recursive: true });
    fs.mkdirSync(path.join(root, 'nested', 'handlers'));
    fs.writeFileSync(config, 'module example.test/nested\n\ngo 1.22\n');
    fs.writeFileSync(path.join(root, 'nested', 'handlers', 'types.go'), 'package handlers\n\ntype Callback func()\n');
    fs.writeFileSync(path.join(root, 'nested', 'app', 'app.go'), `package app

import "example.test/nested/handlers"

type Task struct {
    RunAction handlers.Callback
}

func finish() {}

func NewTask() *Task {
    return &Task{RunAction: finish}
}

func (t *Task) Run() {
    t.RunAction()
}
`);
    vi.stubEnv('CODEGRAPH_NO_PARALLEL_RESOLVE', '1');
    graph = await CodeGraph.init(root, { index: true });
    const nodes = graph.getNodesInFile('nested/app/app.go');
    const run = nodes.find((node) => node.name === 'Run');
    const finish = nodes.find((node) => node.name === 'finish');
    expect(run && finish).toBeTruthy();

    // This pool has not resolved any references when Go synthesis looks up
    // the callback type's imported package in the nested module.
    const { ResolverPool: BuiltPool }: typeof import('../src/resolution/resolver-pool') = require('../dist/resolution/resolver-pool.js');
    vi.stubEnv('CODEGRAPH_NO_PARALLEL_RESOLVE', '');
    vi.stubEnv('CODEGRAPH_RESOLVE_WORKERS', '1');
    const moduleConfigFiles = new Set<string>();
    pool = BuiltPool.tryCreate(getDatabasePath(root), root, [], undefined, undefined, moduleConfigFiles);
    expect(pool).not.toBeNull();
    await pool!.ready();
    expect(moduleConfigFiles.size).toBe(0);
    const result = await pool!.runSynthPass('goFuncFieldEdges');
    expect(result.edges).toEqual(expect.arrayContaining([expect.objectContaining({ source: run!.id, target: finish!.id })]));
    expect(moduleConfigFiles).toContain(config);
  } finally {
    await pool?.destroy();
    graph?.close();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

describe('the batch loop over a pool', () => {
  let dir: string;
  let db: DatabaseConnection;
  let q: QueryBuilder;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pool-batches-'));
    db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    q = new QueryBuilder(db.getDb());
    fs.writeFileSync(path.join(dir, 'a.ts'), 'callee();\n');
    q.insertNode({
      id: 'fn:a', kind: 'function', name: 'a', qualifiedName: 'a', filePath: 'a.ts', language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '0');
    vi.spyOn(ResolverPool, 'worthParallel').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('queues a batch ahead, and leaves the pool idle for the WAL valve and the recycle', async () => {
    const refs: UnresolvedReference[] = Array.from({ length: 80 }, (_, i) => ({
      fromNodeId: 'fn:a', referenceName: `missing${i}`, referenceKind: 'calls',
      line: 1, column: i, filePath: 'a.ts', language: 'typescript',
    }));
    q.insertUnresolvedRefsBatch(refs);

    let running = 0;
    let most = 0;
    let fannedOut = 0;
    const atPark: number[] = [];
    const atRecycle: number[] = [];
    vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue({
      ready: async () => undefined,
      shareScans: () => undefined,
      destroy: async () => undefined,
      recycleWorkers: async () => { atRecycle.push(running); },
      resolveBatch: (batch: UnresolvedReference[]) => {
        fannedOut += batch.length;
        running++;
        most = Math.max(most, running);
        return new Promise((resolve) => setTimeout(() => {
          running--;
          resolve({ resolved: [], unresolved: batch, deferredChain: [], deferredThisMember: [], byMethod: {} });
        }, 2));
      },
    } as unknown as ResolverPool);

    await createResolver(dir, q).resolveAndPersistBatched(undefined, 4, undefined, {
      dbPath: path.join(dir, 'test.db'),
      backpressure: () => {
        atPark.push(running);
        return null;
      },
    }, false);

    // The pool was up before the first batch: nothing resolves on the main thread.
    expect(fannedOut).toBe(refs.length);
    expect(most).toBe(2);
    expect(atPark.length).toBeGreaterThan(0);
    expect(atPark.filter((n) => n > 0)).toEqual([]);
    expect(atRecycle.length).toBeGreaterThan(0);
    expect(atRecycle.filter((n) => n > 0)).toEqual([]);
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  /** References no node answers to, and a pool whose start goes as `ready` says, that nothing should reach. */
  function pendingWithPool(ready: () => Promise<void>): { refs: number; destroy: ReturnType<typeof vi.fn>; resolveBatch: ReturnType<typeof vi.fn>; tryCreate: ReturnType<typeof vi.spyOn> } {
    const refs = Array.from({ length: 12 }, (_, i): UnresolvedReference => ({
      fromNodeId: 'fn:a', referenceName: `missing${i}`, referenceKind: 'calls',
      line: 1, column: i, filePath: 'a.ts', language: 'typescript',
    }));
    q.insertUnresolvedRefsBatch(refs);
    const destroy = vi.fn(async () => undefined);
    const resolveBatch = vi.fn();
    const tryCreate = vi.spyOn(ResolverPool, 'tryCreate').mockReturnValue({ ready, destroy, resolveBatch, shareScans: () => undefined } as unknown as ResolverPool);
    return { refs: refs.length, destroy, resolveBatch, tryCreate };
  }

  const resolve = (): Promise<unknown> => createResolver(dir, q).resolveAndPersistBatched(undefined, 4, undefined, { dbPath: path.join(dir, 'test.db') }, false);

  it('keeps config reads from successful chunks when the batch retries on the main thread', async () => {
    const config = 'config/tsconfig.shared.json';
    fs.mkdirSync(path.join(dir, 'config'));
    fs.writeFileSync(path.join(dir, config), '{}');
    const { tryCreate, resolveBatch, destroy } = pendingWithPool(async () => undefined);
    tryCreate.mockImplementation((_db, _root, _frameworks, _worth, _beforeStart, moduleConfigFiles) => {
      resolveBatch.mockImplementation(async () => {
        moduleConfigFiles!.add(path.join(dir, config));
        throw new Error('another chunk failed');
      });
      return { ready: async () => undefined, resolveBatch, destroy, shareScans: () => undefined } as unknown as ResolverPool;
    });

    const resolver = createResolver(dir, q);
    const result = await resolver.resolveAndPersistBatched(undefined, 4, undefined, { dbPath: path.join(dir, 'test.db') }, false);
    expect(resolveBatch).toHaveBeenCalledTimes(2); // The current batch and its prefetched successor.
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(result.stats.unresolved).toBe(12);
    expect(q.getUnresolvedReferencesCount()).toBe(0);
    expect(resolver.getModuleConfigSnapshot(null)[config]).toMatch(/@/);
  });

  it('resolves on its own thread when the pool fails to start', async () => {
    const { destroy, resolveBatch } = pendingWithPool(async () => { throw new Error('no workers'); });
    await resolve();
    expect(resolveBatch).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  it('stops waiting for a pool that never comes up, and resolves on its own thread', async () => {
    const { refs, resolveBatch } = pendingWithPool(() => new Promise<void>(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = resolve();
      await vi.advanceTimersByTimeAsync(POOL_START_WAIT_MS - 1);
      expect(q.getUnresolvedReferencesCount()).toBe(refs);
      await vi.advanceTimersByTimeAsync(1);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(resolveBatch).not.toHaveBeenCalled();
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  /** What the loop does in order: the pool's start and what has to come before it, the bulk windows, each batch it reads. */
  function recordStart(refs: number): { events: string[]; resolveBatch: ReturnType<typeof vi.fn> } {
    q.insertUnresolvedRefsBatch(Array.from({ length: refs }, (_, i): UnresolvedReference => ({
      fromNodeId: 'fn:a', referenceName: `missing${i}`, referenceKind: 'calls',
      line: 1, column: i, filePath: 'a.ts', language: 'typescript',
    })));
    const events: string[] = [];
    const resolveBatch = vi.fn();
    vi.spyOn(ResolverPool, 'tryCreate').mockImplementation((_db, _root, _frameworks, _worth, beforeStart) => {
      beforeStart?.();
      events.push('start');
      // A pool that never comes up: nothing may wait for it.
      return { ready: () => new Promise<void>(() => undefined), destroy: async () => undefined, resolveBatch, shareScans: () => undefined } as unknown as ResolverPool;
    });
    const read = q.getUnresolvedReferencesBatchAfter.bind(q);
    vi.spyOn(q, 'getUnresolvedReferencesBatchAfter').mockImplementation((after, limit, prerequisites) => {
      const batch = read(after, limit, prerequisites);
      if (batch.length > 0) events.push('batch');
      return batch;
    });
    return { events, resolveBatch };
  }

  const resolveRecorded = (events: string[], fullIndex: boolean): Promise<unknown> =>
    createResolver(dir, q).resolveAndPersistBatched(undefined, 4, undefined, {
      dbPath: path.join(dir, 'test.db'),
      shareFrameworks: fullIndex,
      beforePool: () => { events.push('before'); },
      bulkEdgeLoad: { begin: () => { events.push('edge indexes'); }, end: () => undefined },
      refIndexLoad: { begin: () => { events.push('ref indexes'); }, end: () => undefined },
    }, false);

  it('builds a deferred index again when building it while synthesis runs failed', async () => {
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '24');
    recordStart(24);
    // As SQLite refuses to drop the placeholder while a read is open on the connection.
    const deferred = vi.fn().mockImplementationOnce(() => { throw new Error('database table is locked'); });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    synthesis.instead = async (...args) => {
      (args[5] as () => void)();
      return 0;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = createResolver(dir, q).resolveAndPersistBatched(undefined, 4, undefined, {
        dbPath: path.join(dir, 'test.db'),
        bulkEdgeLoad: { begin: () => undefined, end: () => undefined, deferred },
      });
      await vi.advanceTimersByTimeAsync(POOL_START_WAIT_MS);
      await run;
    } finally {
      vi.useRealTimers();
      synthesis.instead = undefined;
    }
    expect(deferred).toHaveBeenCalledTimes(2);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('Could not build a deferred index'), expect.anything());
  });

  it('starts the pool of a full index near the gate before its first batch, and goes on while it boots', async () => {
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '30'); // near it from 20
    const { events, resolveBatch } = recordStart(24);
    const waits = vi.mocked(poolStartSettled).mock.calls.length;
    await resolveRecorded(events, true);
    expect(events).toEqual(['before', 'start', 'edge indexes', 'ref indexes', ...Array(6).fill('batch')]);
    // Every batch resolved here, none of them held for the pool, which never came up.
    expect(vi.mocked(poolStartSettled).mock.calls.length).toBe(waits);
    expect(resolveBatch).not.toHaveBeenCalled();
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  it('waits for the pool it starts at the gate', async () => {
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '24');
    const { events } = recordStart(24);
    const waits = vi.mocked(poolStartSettled).mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = resolveRecorded(events, false);
      await vi.advanceTimersByTimeAsync(POOL_START_WAIT_MS);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(vi.mocked(poolStartSettled).mock.calls.length).toBe(waits + 1);
    expect(events).toEqual(['before', 'start', 'edge indexes', 'ref indexes', ...Array(6).fill('batch')]);
  });

  it('leaves a sync near the gate to the check after its first batch, with the indexes kept', async () => {
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '30');
    const { events } = recordStart(24);
    await resolveRecorded(events, false);
    // The first batch and the one read ahead of it, then the adaptive check (always engaging here).
    expect(events).toEqual(['batch', 'batch', 'before', 'start', ...Array(4).fill('batch')]);
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  it('leaves a full index under two thirds of the gate to the same check', async () => {
    vi.stubEnv('CODEGRAPH_PARALLEL_RESOLVE_MIN', '30');
    const { events } = recordStart(19);
    await resolveRecorded(events, true);
    expect(events).toEqual(['batch', 'batch', 'before', 'start', ...Array(3).fill('batch')]);
  });

  it('runs what has to come before the workers only when they start', () => {
    const script = `
const { ResolverPool } = require(process.argv[1]);
const order = [];
const pool = ResolverPool.tryCreate(process.argv[2], process.argv[3], undefined, undefined, () => order.push('before'));
order.push(pool ? 'started' : 'none');
console.log(order.join(' '));
(pool ? pool.ready().catch(() => undefined).then(() => pool.destroy()) : Promise.resolve()).finally(() => process.exit(0));
`;
    const run = (env: NodeJS.ProcessEnv): string => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script, path.join(repo, 'dist/resolution/resolver-pool.js'), path.join(dir, 'test.db'), dir], {
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_NO_PARALLEL_RESOLVE: '', ...env },
    }).stdout.trim();
    expect(run({ CODEGRAPH_RESOLVE_WORKERS: '2' })).toBe('before started');
    expect(run({ CODEGRAPH_RESOLVE_WORKERS: '0' })).toBe('none');
    expect(run({ CODEGRAPH_RESOLVE_WORKERS: '2', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' })).toBe('none');
  }, 60_000);

  it('starts nothing up front under the bar, and never waits for a pool engaged mid-run', async () => {
    vi.unstubAllEnvs();
    expect(process.env.CODEGRAPH_PARALLEL_RESOLVE_MIN).toBeUndefined();
    const { tryCreate, resolveBatch } = pendingWithPool(() => new Promise<void>(() => undefined));
    await resolve();
    // Once, by the adaptive check after the first batch, and that batch was not held up for it.
    expect(tryCreate).toHaveBeenCalledTimes(1);
    expect(resolveBatch).not.toHaveBeenCalled();
    expect(q.getUnresolvedReferencesCount()).toBe(0);
  });

  it('fails the start of a worker that cannot open the index, rather than leave it waiting', () => {
    const script = `
const { ResolverPool } = require(process.argv[1]);
const pool = ResolverPool.tryCreate(process.argv[2], process.argv[3]);
const stuck = setTimeout(() => { console.log('STUCK'); process.exit(0); }, 30000);
pool.ready().then(() => console.log('READY'), (err) => console.log('FAILED ' + err.message)).finally(() => {
  clearTimeout(stuck);
  pool.destroy().finally(() => process.exit(0));
});
`;
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script, path.join(repo, 'dist/resolution/resolver-pool.js'), path.join(dir, 'missing.db'), dir], {
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_RESOLVE_WORKERS: '2' },
    });
    expect(result.stdout).toMatch(/^FAILED /m);
  }, 60_000);
});

describe('a fresh index whose pool starts mid-run', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pool-wal-'));
    fs.writeFileSync(path.join(root, 'a.ts'), 'export function a(): void { b(); }\nexport function b(): void { a(); }\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Fast init keeps a fresh index's journal in memory; the workers' reads and
  // this thread's commits only stop waiting on each other in WAL.
  it('is in WAL before a worker reads it', async () => {
    const cg = await CodeGraph.init(root);
    const db = (cg as unknown as { db: DatabaseConnection }).db;
    const modes: string[] = [];
    vi.spyOn(ResolverPool, 'tryCreate').mockImplementation((_db, _root, _frameworks, _worth, beforeStart) => {
      modes.push(db.getJournalMode());
      beforeStart?.();
      modes.push(db.getJournalMode());
      return {
        ready: () => new Promise<void>(() => undefined),
        destroy: async () => undefined,
        shareScans: () => undefined,
        resolveBatch: vi.fn(),
        runSynthPass: async () => { throw new Error('no workers'); },
      } as unknown as ResolverPool;
    });
    try {
      await cg.indexAll();
    } finally {
      cg.close();
    }
    // The adaptive check (always engaging here) starts it after the first batch.
    expect(modes).toEqual(['memory', 'wal']);
  });
});
