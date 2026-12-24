import { EventEmitter } from 'events';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createResolver } from '../src/resolution';
import { SYNTH_PASSES, synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';
import type { ProjectScans } from '../src/resolution/project-scans';
import { ResolverPool, type ResolverPoolWorker } from '../src/resolution/resolver-pool';
import type { Edge, UnresolvedReference } from '../src/types';

class FakeWorker extends EventEmitter implements ResolverPoolWorker {
  readonly posted: unknown[] = [];
  terminated = false;

  postMessage(value: unknown): void {
    this.posted.push(value);
    const msg = value as { type?: string };
    if (msg.type === 'close') {
      queueMicrotask(() => this.emit('exit', 0));
    }
  }

  terminate(): Promise<number> {
    this.terminated = true;
    return Promise.resolve(0);
  }

  emitReady(): void {
    this.emit('message', { type: 'ready' });
  }

  emitSynthResult(id: number, edges: Edge[] = [], ms = 1): void {
    this.emit('message', { type: 'synth-result', id, edges, ms });
  }

  emitPassError(id: number, message: string): void {
    this.emit('message', { type: 'error', id, message });
  }

  emitOomCrash(): void {
    const err = new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
    this.emit('error', err);
    this.emit('exit', 1);
  }

  lastMessageOfType<T extends { type: string }>(type: T['type']): T | undefined {
    for (let i = this.posted.length - 1; i >= 0; i--) {
      const m = this.posted[i] as { type?: string };
      if (m?.type === type) return m as T;
    }
    return undefined;
  }
}

describe('ResolverPool crash isolation and respawn', () => {
  it('isolates a single-worker OOM during synthesis, keeps siblings alive, and respawns one replacement', async () => {
    const created: FakeWorker[] = [];
    const pool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 4,
      createWorker: () => {
        const w = new FakeWorker();
        created.push(w);
        return w;
      },
    });
    expect(created).toHaveLength(4);
    for (const w of created) w.emitReady();
    await pool.ready();

    const scans: ProjectScans = {
      cpp: {
        namespaces: { aliases: new Map(), macros: new Map() } as unknown as NonNullable<ProjectScans['cpp']>['namespaces'],
        includeTargets: new Map([['a.h', 'a.h']]),
        probes: new Map([['a.h', true]]),
      },
    };
    pool.shareScans(scans);

    const p0 = pool.runSynthPass('nextProxyEdges');
    const p1 = pool.runSynthPass('reactRouterLinkEdges');
    const p2 = pool.runSynthPass('tanstackLinkEdges');
    const p3 = pool.runSynthPass('vueRouterLinkEdges');

    // Worker 2 dies with error + exit(1) (Node's real ERR_WORKER_OUT_OF_MEMORY sequence).
    created[2]!.emitOomCrash();

    await expect(p2).rejects.toThrow(/JS heap out of memory/);

    // Exactly one replacement worker spawned (error + exit did not double-count),
    // and it received both open and the previously shared project scans.
    expect(created).toHaveLength(5);
    expect(pool.size).toBe(4);
    const replacement = created[4]!;
    expect(replacement.lastMessageOfType<{ type: 'open' }>('open')).toBeDefined();
    expect(replacement.lastMessageOfType<{ type: 'scans'; scans: ProjectScans }>('scans')?.scans).toBe(scans);

    // Retry the failed pass while siblings are still busy: it lands on the
    // freshly spawned replacement worker (busy === 0).
    replacement.emitReady();
    const retry = pool.runSynthPass('tanstackLinkEdges');
    const retryMsg = replacement.lastMessageOfType<{ type: 'synth'; id: number; pass: string }>('synth')!;
    expect(retryMsg.pass).toBe('tanstackLinkEdges');
    replacement.emitSynthResult(retryMsg.id, [], 5);
    await expect(retry).resolves.toEqual({ edges: [], ms: 5 });

    // Sibling workers finish their in-flight passes normally.
    const m0 = created[0]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    const m1 = created[1]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    const m3 = created[3]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    created[0]!.emitSynthResult(m0.id, [], 2);
    created[1]!.emitSynthResult(m1.id, [], 3);
    created[3]!.emitSynthResult(m3.id, [], 4);
    await expect(p0).resolves.toEqual({ edges: [], ms: 2 });
    await expect(p1).resolves.toEqual({ edges: [], ms: 3 });
    await expect(p3).resolves.toEqual({ edges: [], ms: 4 });

    const p4 = pool.runSynthPass('angularTemplateEdges');
    const fifthOwner = created.find((w) => w.lastMessageOfType<{ type: 'synth'; pass: string }>('synth')?.pass === 'angularTemplateEdges')!;
    const fifthMsg = fifthOwner.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    fifthOwner.emitSynthResult(fifthMsg.id, [], 6);
    await expect(p4).resolves.toEqual({ edges: [], ms: 6 });

    await pool.destroy(50);
  });

  it('keeps worker capacity intact when a synthesis pass throws an ordinary error', async () => {
    const created: FakeWorker[] = [];
    const pool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      createWorker: () => {
        const w = new FakeWorker();
        created.push(w);
        return w;
      },
    });
    for (const w of created) w.emitReady();
    await pool.ready();

    const p0 = pool.runSynthPass('nextProxyEdges');
    const m0 = created[0]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    created[0]!.emitPassError(m0.id, 'bad input');

    await expect(p0).rejects.toThrow(/resolver worker: bad input/);
    expect(created).toHaveLength(2);
    expect(pool.size).toBe(2);

    const p1 = pool.runSynthPass('reactRouterLinkEdges');
    const m1 = created[0]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    created[0]!.emitSynthResult(m1.id, [], 1);
    await expect(p1).resolves.toEqual({ edges: [], ms: 1 });

    await pool.destroy(50);
  });

  it('stops respawning past crash budget, drains on survivors, and fails once no workers remain', async () => {
    const created: FakeWorker[] = [];
    const pool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      maxCrashes: 1,
      createWorker: () => {
        const w = new FakeWorker();
        created.push(w);
        return w;
      },
    });
    for (const w of created) w.emitReady();
    await pool.ready();

    // Crash 1 (within budget): respawns replacement #2.
    const first = pool.runSynthPass('nextProxyEdges');
    created[0]!.emitOomCrash();
    await expect(first).rejects.toThrow(/JS heap out of memory/);
    expect(created).toHaveLength(3);
    expect(pool.size).toBe(2);
    created[2]!.emitReady();

    // Crash 2 (over budget): retires worker without respawn; sibling still works.
    const second = pool.runSynthPass('reactRouterLinkEdges');
    const sibling = pool.runSynthPass('tanstackLinkEdges');
    created[1]!.emitOomCrash();
    await expect(second).rejects.toThrow(/JS heap out of memory/);
    expect(created).toHaveLength(3);
    expect(pool.size).toBe(1);

    const sibMsg = created[2]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    created[2]!.emitSynthResult(sibMsg.id, [], 2);
    await expect(sibling).resolves.toEqual({ edges: [], ms: 2 });

    // Crash 3 (last worker): pool fails and rejects immediately without hanging.
    const third = pool.runSynthPass('vueRouterLinkEdges');
    created[2]!.emitOomCrash();
    await expect(third).rejects.toThrow(/JS heap out of memory/);
    expect(pool.size).toBe(0);
    await expect(pool.runSynthPass('angularTemplateEdges')).rejects.toThrow(/JS heap out of memory/);

    await pool.destroy(50);
  });

  it('does not poison healthy siblings or loop when a replacement worker dies before ready', async () => {
    const created: FakeWorker[] = [];
    const pool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      maxCrashes: 4,
      createWorker: () => {
        const w = new FakeWorker();
        created.push(w);
        return w;
      },
    });
    for (const w of created) w.emitReady();
    await pool.ready();

    const p0 = pool.runSynthPass('nextProxyEdges');
    const p1 = pool.runSynthPass('reactRouterLinkEdges');
    created[0]!.emitOomCrash();
    await expect(p0).rejects.toThrow(/JS heap out of memory/);
    expect(created).toHaveLength(3);

    // Replacement dies during boot (before 'ready'): should not respawn again or fail sibling.
    created[2]!.emit('exit', 1);
    expect(created).toHaveLength(3);
    expect(pool.size).toBe(1);

    const m1 = created[1]!.lastMessageOfType<{ type: 'synth'; id: number }>('synth')!;
    created[1]!.emitSynthResult(m1.id, [], 3);
    await expect(p1).resolves.toEqual({ edges: [], ms: 3 });

    await pool.destroy(50);
  });

  it('still fails the whole pool on startup, resolveBatch, or recycleWorkers worker crashes', async () => {
    // 1) Startup failure rejects ready() without respawning.
    const bootWorkers: FakeWorker[] = [];
    const bootPool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      createWorker: () => {
        const w = new FakeWorker();
        bootWorkers.push(w);
        return w;
      },
    });
    bootWorkers[0]!.emit('exit', 1);
    await expect(bootPool.ready()).rejects.toThrow(/exited with code 1/);
    expect(bootWorkers).toHaveLength(2);
    await bootPool.destroy(50);

    // 2) resolveBatch crash rejects the batch without respawning.
    const batchWorkers: FakeWorker[] = [];
    const batchPool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      createWorker: () => {
        const w = new FakeWorker();
        batchWorkers.push(w);
        return w;
      },
    });
    for (const w of batchWorkers) w.emitReady();
    await batchPool.ready();
    const refs: UnresolvedReference[] = [
      { fromNodeId: 'fn:a', referenceName: 'x', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' },
    ];
    const batch = batchPool.resolveBatch(refs);
    batchWorkers[0]!.emitOomCrash();
    await expect(batch).rejects.toThrow(/JS heap out of memory/);
    expect(batchWorkers).toHaveLength(2);
    await batchPool.destroy(50);

    // 3) recycleWorkers crash rejects recycle cleanly without hanging or silent success.
    const recycleWorkers: FakeWorker[] = [];
    const recyclePool = ResolverPool.createForTest({
      dbPath: '/tmp/test.db',
      projectRoot: '/tmp/proj',
      size: 2,
      createWorker: () => {
        const w = new FakeWorker();
        recycleWorkers.push(w);
        return w;
      },
    });
    for (const w of recycleWorkers) w.emitReady();
    await recyclePool.ready();
    const recycle = recyclePool.recycleWorkers();
    recycleWorkers[0]!.emitOomCrash();
    await expect(recycle).rejects.toThrow(/JS heap out of memory/);
    expect(recycleWorkers).toHaveLength(2);
    await recyclePool.destroy(50);
  });
});

describe('synthesizeCallbackEdges pooled retry and high-node skip behavior', () => {
  let dir: string;
  let db: DatabaseConnection;
  let q: QueryBuilder;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synth-recovery-'));
    db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    q = new QueryBuilder(db.getDb());
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a() {}\nexport function b() {}\n');
    q.upsertFile({ path: 'a.ts', contentHash: 'h', language: 'typescript', size: 10, modifiedAt: 0, indexedAt: 0, nodeCount: 2 });
    q.insertNode({
      id: 'fn:a', kind: 'function', name: 'a', qualifiedName: 'a', filePath: 'a.ts', language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
    q.insertNode({
      id: 'fn:b', kind: 'function', name: 'b', qualifiedName: 'b', filePath: 'a.ts', language: 'typescript',
      startLine: 2, endLine: 2, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sampleEdge = (passName: string): Edge => ({
    source: 'fn:a',
    target: 'fn:b',
    kind: 'calls',
    line: 1,
    provenance: 'heuristic',
    metadata: { synthesizedBy: passName },
  });

  it('retries a failed pass once on the pool above 1.5M nodes and recovers without skipping', async () => {
    vi.spyOn(q, 'getNodeAndEdgeCount').mockReturnValue({ nodes: 2_200_000, edges: 6_400_000 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const attempts = new Map<string, number>();
    const pool = {
      size: 4,
      async runSynthPass(name: string): Promise<{ edges: Edge[]; ms: number }> {
        const count = (attempts.get(name) ?? 0) + 1;
        attempts.set(name, count);
        if (name === 'tanstackLinkEdges' && count === 1) {
          throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
        }
        return { edges: name === 'tanstackLinkEdges' ? [sampleEdge(name)] : [], ms: 1 };
      },
    };

    const resolver = createResolver(dir, q);
    const added = await synthesizeCallbackEdges(q, resolver.getResolutionContext(), undefined, pool);

    expect(attempts.get('tanstackLinkEdges')).toBe(2);
    expect(added).toBe(1);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('skips only a persistently failing pass above 1.5M nodes while every other pass completes', async () => {
    vi.spyOn(q, 'getNodeAndEdgeCount').mockReturnValue({ nodes: 2_200_000, edges: 6_400_000 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const attempts = new Map<string, number>();
    const pool = {
      size: 4,
      async runSynthPass(name: string): Promise<{ edges: Edge[]; ms: number }> {
        attempts.set(name, (attempts.get(name) ?? 0) + 1);
        if (name === 'tanstackLinkEdges') {
          throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
        }
        return { edges: name === 'angularTemplateEdges' ? [sampleEdge(name)] : [], ms: 1 };
      },
    };

    const resolver = createResolver(dir, q);
    const added = await synthesizeCallbackEdges(q, resolver.getResolutionContext(), undefined, pool);

    expect(attempts.get('tanstackLinkEdges')).toBe(2);
    expect(attempts.get('nextProxyEdges')).toBe(1);
    expect(attempts.get('reactRouterLinkEdges')).toBe(1);
    expect(attempts.get('vueRouterLinkEdges')).toBe(1);
    expect(attempts.get('angularTemplateEdges')).toBe(1);
    expect(added).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]![0]).toContain("pass 'tanstackLinkEdges' failed on a worker at 2200000 nodes — skipped");
  });

  it('settles all queued passes without hanging or retrying twice when pool size drops to 0', async () => {
    vi.spyOn(q, 'getNodeAndEdgeCount').mockReturnValue({ nodes: 1_500_001, edges: 1_000_000 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const attempts = new Map<string, number>();
    const pool = {
      size: 2,
      async runSynthPass(name: string): Promise<{ edges: Edge[]; ms: number }> {
        attempts.set(name, (attempts.get(name) ?? 0) + 1);
        this.size = 0;
        throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
      },
    };

    let lastDone = 0;
    let totalSteps = 0;
    const resolver = createResolver(dir, q);
    await synthesizeCallbackEdges(q, resolver.getResolutionContext(), (done, total) => {
      lastDone = done;
      totalSteps = total;
    }, pool);

    const tsPasses = SYNTH_PASSES.filter((p) => p.gate((...ls) => ls.includes('typescript')));
    for (const p of tsPasses) expect(attempts.get(p.name)).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(tsPasses.length);
    expect(lastDone).toBe(totalSteps);
  });

  it('retries on the main thread at exactly 1,500,000 nodes and skips at 1,500,001', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pool = {
      size: 2,
      async runSynthPass(name: string): Promise<{ edges: Edge[]; ms: number }> {
        if (name === 'nextProxyEdges') throw new Error('worker died');
        return { edges: [], ms: 1 };
      },
    };

    const resolver = createResolver(dir, q);

    vi.spyOn(q, 'getNodeAndEdgeCount').mockReturnValue({ nodes: 1_500_000, edges: 1_000_000 });
    await synthesizeCallbackEdges(q, resolver.getResolutionContext(), undefined, pool);
    expect(errSpy).not.toHaveBeenCalled();

    vi.spyOn(q, 'getNodeAndEdgeCount').mockReturnValue({ nodes: 1_500_001, edges: 1_000_000 });
    await synthesizeCallbackEdges(q, resolver.getResolutionContext(), undefined, pool);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]![0]).toContain("pass 'nextProxyEdges' failed on a worker at 1500001 nodes — skipped");
  });
});

describe('compiled ResolverPool real-thread crash recovery', () => {
  const repo = path.resolve(__dirname, '..');
  let dir: string;
  let db: DatabaseConnection;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pool-real-recovery-'));
    db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    const q = new QueryBuilder(db.getDb());
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a() {}\n');
    q.upsertFile({ path: 'a.ts', contentHash: 'h', language: 'typescript', size: 10, modifiedAt: 0, indexedAt: 0, nodeCount: 1 });
    q.insertNode({
      id: 'fn:a', kind: 'function', name: 'a', qualifiedName: 'a', filePath: 'a.ts', language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0,
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('recovers from terminating a live worker thread and still completes synthesis passes', () => {
    const script = `
const { ResolverPool } = require(process.argv[1]);
const pool = ResolverPool.tryCreate(process.argv[2], process.argv[3]);
(async () => {
  await pool.ready();
  // Terminate one worker thread abruptly after ready (simulating an OOM exit).
  await pool.workers[0].worker.terminate();
  // Give exit handler a tick to retire and spawn replacement, then run passes across both slots.
  await new Promise((r) => setTimeout(r, 50));
  const [r1, r2] = await Promise.all([
    pool.runSynthPass('nextProxyEdges'),
    pool.runSynthPass('reactRouterLinkEdges'),
  ]);
  console.log('OK ' + r1.edges.length + ' ' + r2.edges.length + ' size=' + pool.size);
  await pool.destroy();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
    const result = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '-e', script, path.join(repo, 'dist/resolution/resolver-pool.js'), path.join(dir, 'test.db'), dir],
      {
        encoding: 'utf8',
        env: { ...process.env, CODEGRAPH_RESOLVE_WORKERS: '2', CODEGRAPH_NO_PARALLEL_RESOLVE: '' },
      }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('OK 0 0 size=2');
  }, 60_000);
});
