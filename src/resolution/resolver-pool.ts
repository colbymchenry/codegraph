/**
 * ResolverPool — main-thread client for the parallel-resolution workers.
 *
 * resolveBatch() splits a rowid-ordered batch into ordered chunks, fans the
 * chunks across the pool, and reassembles the results IN CHUNK ORDER, so the
 * caller's admission (edge inserts, row cleanup, failure parking, deferred
 * post-pass queues) is byte-for-byte the sequence the single-threaded loop
 * would have produced. Any worker failure fails the batch — the caller falls
 * back to the sequential path. Kill switch: CODEGRAPH_NO_PARALLEL_RESOLVE=1.
 */

import { Worker } from 'worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { Edge, UnresolvedReference } from '../types';
import type { ProjectScans } from './project-scans';
import type { ResolvedRef, UnresolvedRef } from './types';
import { memoryBudgetBytes } from './memory-budget';
import { terminateOnceStarted, workerStarted } from '../worker-teardown';

/** One synthesis pass's output: its edge list + worker-measured wall clock. */
export interface SynthPassResult {
  edges: Edge[];
  ms: number;
}

export interface ChunkResult {
  resolved: ResolvedRef[];
  unresolved: UnresolvedRef[];
  deferredChain: UnresolvedRef[];
  deferredThisMember: UnresolvedRef[];
  byMethod: Record<string, number>;
}

/** Minimal Worker surface ResolverPool drives; injectable for deterministic tests. */
export interface ResolverPoolWorker {
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
}

interface PoolWorker {
  worker: ResolverPoolWorker;
  ready: Promise<void>;
  /** Settles on the worker's first message or its end — see worker-teardown.ts. */
  started: Promise<void>;
  busy: number;
  isReady: boolean;
  isReplacement: boolean;
  dead: boolean;
}

/** How long destroy() waits for a worker to exit on 'close' before terminating it. */
const CLOSE_TIMEOUT_MS = 5000;

const MIN_PARALLEL_BATCH = 1000;
const CHUNK_SIZE = 500;

/**
 * Minimum TOTAL pending refs for the pool to start up front, before the first
 * batch, with the batch loop waiting for it. Pool boot (module load + readonly
 * DB open + framework detect + cache warm, times N workers) costs real CPU that
 * CONTENDS with sequential resolution on the same cores — measured on a medium
 * repo (~40k refs, ~1.2s of resolution) the pool made indexing slower. It pays
 * off when resolution runs for tens of seconds to minutes (large
 * JVM/Spring-class repos). Below it a full index near the gate starts the pool
 * without waiting (nearGatePoolMin), and smaller runs leave it to the batch
 * loop's adaptive check. Override: CODEGRAPH_PARALLEL_RESOLVE_MIN=<refs> (0
 * forces the pool on).
 */
export function minRefsForPool(): number {
  const raw = process.env.CODEGRAPH_PARALLEL_RESOLVE_MIN;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 150_000;
}

/**
 * Fewest refs for a full index to start the pool before its first batch
 * without waiting for it: two thirds of the up-front gate, which an override of
 * the gate moves too. A run this size clears the adaptive bar at the cheapest
 * per-ref rate measured (Go's 4 µs: 100,000 refs project 400 ms), so the batch
 * loop would start the pool after its first batch anyway, ready only for the
 * third. Started now, it boots while the first batch resolves on this thread.
 */
export function nearGatePoolMin(): number {
  return Math.round((minRefsForPool() * 2) / 3);
}

/**
 * Whether the batch loop starts the pool before its first batch, from the refs
 * it has to settle: 'up-front' at the gate, where it waits for the pool;
 * 'near-gate' in a full index from nearGatePoolMin, where it goes on while the
 * pool boots; null below, where the adaptive check decides mid-run. A sync never
 * starts it near the gate: its workers detect the project's frameworks for
 * themselves, which can read every source file.
 */
export function poolStartBeforeFirstBatch(total: number, fullIndex: boolean): 'up-front' | 'near-gate' | null {
  if (total >= minRefsForPool()) return 'up-front';
  if (fullIndex && total >= nearGatePoolMin()) return 'near-gate';
  return null;
}

/**
 * Fewest refs still to settle for the batch loop to boot the pool mid-run
 * from its observed per-ref rate. Booting takes seconds (each worker opens the
 * database and warms a resolver), only batches of MIN_PARALLEL_BATCH refs fan
 * out, and synthesis waits for a booting pool. A rate measured on a busy
 * machine inflates every projection, so with no floor a ten-file project booted
 * the pool in half its runs under heavy load and paid seconds for nothing.
 * Repos the adaptive bar is for (Rust-class per-ref cost) have tens of
 * thousands of refs and still engage.
 */
export const ADAPTIVE_ENGAGE_MIN_REFS = 20_000;

/** Whether the resolve loop should boot the pool mid-run (see ADAPTIVE_ENGAGE_MIN_REFS). */
export function shouldEngageAdaptively(projectedMs: number, remainingRefs: number, barMs: number): boolean {
  return remainingRefs >= ADAPTIVE_ENGAGE_MIN_REFS && projectedMs >= barMs;
}

/**
 * The most workers a run takes, however large the project. The main thread saves
 * every batch itself, in order, and that keeps about this many busy: a further
 * worker mostly waits, and meanwhile costs a second or two of CPU to load, warm
 * up and compile the hot code in its own isolate, a share of what the others
 * would have found in their caches, and a few hundred MB. On rocksdb, 4 workers
 * finish with 6 for a seventh less CPU and memory.
 */
const MAX_RESOLVE_WORKERS = 4;

/**
 * What a further worker has to take off the time resolving would take alone to
 * be worth starting, in ms: on tokio, 3 workers finish with 6 for a fifth less
 * CPU and a quarter less memory.
 */
const RESOLVE_WORK_PER_WORKER_MS = 2000;

/** The workers resolving is worth, from what it would take alone, in ms. */
export function resolveWorkersWorthStarting(projectedMs: number): number {
  return Math.ceil(projectedMs / RESOLVE_WORK_PER_WORKER_MS);
}

/**
 * The longest a run that starts the pool before its first batch waits for it, in
 * ms. A full index's workers are up in a second or two; a sync's detect the
 * project's frameworks for themselves, which can read every source file. Past
 * this the run goes on on its own thread, as it would with no pool, and takes the
 * pool up if it does come.
 */
export const POOL_START_WAIT_MS = 30_000;

/** Waits for a pool's start to settle, however it goes, for at most POOL_START_WAIT_MS. */
export async function poolStartSettled(start: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    start.catch(() => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, POOL_START_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}

/**
 * What a resolver worker's heap may hold of new objects. Resolving keeps many
 * of them alive for a while, so V8 grows this space as far as it may: 192 MB a
 * worker on Node 24, where it was the larger part of a big repo's peak memory,
 * and 48 MB on Node 22. At 48 MB the peak is about a quarter lower and CPU time
 * doesn't move.
 */
const WORKER_YOUNG_GENERATION_MB = 48;

export class ResolverPool {
  private workers: PoolWorker[] = [];
  /** The worker that last resolved references of a file. */
  private fileWorkers = new Map<string | undefined, PoolWorker>();
  private nextId = 0;
  private waiters = new Map<number, { worker: PoolWorker; resolve: (r: ChunkResult) => void; reject: (e: Error) => void }>();
  private synthWaiters = new Map<number, { worker: PoolWorker; resolve: (r: SynthPassResult) => void; reject: (e: Error) => void }>();
  private recycleWaiters = new Map<number, { worker: PoolWorker; resolve: () => void; reject: (e: Error) => void }>();
  private failed: Error | null = null;
  /** Fail the workers still starting: a failure is a pool that will never be ready. */
  private failStarts: Array<(err: Error) => void> = [];
  private readonly dbPath: string;
  private readonly projectRoot: string;
  private readonly frameworks?: readonly string[];
  private readonly targetSize: number;
  private readonly maxCrashes: number;
  private readonly createWorker: () => ResolverPoolWorker;
  private lastScans: ProjectScans | null = null;
  private crashes = 0;
  private destroyed = false;

  /**
   * Pool size from CPU headroom, memory headroom, and the explicit override.
   * Pure — every input injected — so the whole matrix is unit-testable.
   *
   * CPU term: `availableParallelism` (cpuset/affinity-honest — `os.cpus()`
   * enumerates the host's CPUs and sized SIX workers inside a 2-CPU cpuset,
   * §7a.1's false-premise finding), minus one for the persisting main thread,
   * floored at 2 so a true 2-core box keeps the pool's ~2× on synthesis,
   * capped at MAX_RESOLVE_WORKERS.
   *
   * Memory term: workers hold real heap at scale (~1GB each against a 4.6GB
   * kernel-scale DB — six of them OOM-killed a 7GB container once real
   * 8-core concurrency let them peak simultaneously). Estimate per-worker
   * cost from the DB size, keep 30% of the budget for the main thread, and
   * let the smaller term win. Below 2 workers the pool isn't worth its boot
   * cost — callers get null and stay sequential.
   */
  static resolvePoolSize(opts: {
    explicit?: string;
    availableParallelism: number;
    memoryBudget: number;
    dbSizeBytes: number;
    /** The workers the work is worth; left out, as many as the machine can carry. */
    worth?: number;
  }): number | null {
    if (opts.explicit !== undefined && opts.explicit !== '') {
      const n = Number.parseInt(opts.explicit, 10);
      if (Number.isFinite(n)) {
        if (n <= 0) return null;
        return Math.min(n, 16);
      }
    }
    // No floor: at ap=2 the pool LOSES to sequential outright — measured on
    // the kernel-scale 2-cpuset envelope: resolution 853s sequential vs
    // 1,150s pooled-6-on-2 (§7a.1), and synthesis is Amdahl-bound by its
    // dominant pass (cFnPtrEdges 306s of 358s) so pooling it bought nothing.
    // ap−1 < 2 ⇒ sequential is the fast path, not a fallback.
    const cpuCap = Math.min(opts.availableParallelism - 1, MAX_RESOLVE_WORKERS);
    const perWorker = Math.min(Math.max(opts.dbSizeBytes * 0.2, 256 * 1024 * 1024), 1.5 * 1024 * 1024 * 1024);
    const memCap = Math.floor((opts.memoryBudget * 0.7) / perWorker);
    const size = Math.min(cpuCap, memCap);
    return size >= 2 ? Math.min(size, Math.max(2, opts.worth ?? size)) : null;
  }

  /**
   * Create a pool when the compiled worker exists (absent when running from
   * source in tests → callers use the sequential path), the kill switch is
   * off, and the machine has the cores AND memory to carry it. Returns null
   * otherwise. `CODEGRAPH_RESOLVE_WORKERS` overrides the computed size
   * (0 disables the pool; values are capped at 16). `beforeStart` runs once the
   * pool is going to start, before any worker opens the database.
   */
  static tryCreate(
    dbPath: string,
    projectRoot: string,
    frameworks?: readonly string[],
    worth?: number,
    beforeStart?: () => void
  ): ResolverPool | null {
    if (process.env.CODEGRAPH_NO_PARALLEL_RESOLVE === '1') return null;
    const workerScript = path.join(__dirname, 'resolver-worker.js');
    if (!fs.existsSync(workerScript)) return null;
    let dbSizeBytes = 0;
    try {
      dbSizeBytes = fs.statSync(dbPath).size;
    } catch { /* fresh/missing file — the 256MB per-worker floor applies */ }
    const ap = os.availableParallelism();
    const budget = memoryBudgetBytes();
    const size = ResolverPool.resolvePoolSize({
      explicit: process.env.CODEGRAPH_RESOLVE_WORKERS,
      availableParallelism: ap,
      memoryBudget: budget,
      dbSizeBytes,
      worth,
    });
    // Both outcomes log under SYNTH_TIMINGS — a silent null is how §7a.1's
    // diagnostic run hid the memory-term misfire for a whole 25-minute cycle.
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(
        `[pool-timing] pool ${size === null ? 'disabled' : `size=${size}`} (ap=${ap} budget=${Math.round(budget / 1024 / 1024)}MB db=${Math.round(dbSizeBytes / 1024 / 1024)}MB)`
      );
    }
    if (size === null) return null;
    beforeStart?.();
    try {
      return new ResolverPool(workerScript, dbPath, projectRoot, size, frameworks);
    } catch {
      return null;
    }
  }

  /** Construct a pool with an injected worker factory for deterministic tests. */
  static createForTest(opts: {
    dbPath: string;
    projectRoot: string;
    size: number;
    frameworks?: readonly string[];
    maxCrashes?: number;
    createWorker: () => ResolverPoolWorker;
  }): ResolverPool {
    return new ResolverPool('', opts.dbPath, opts.projectRoot, opts.size, opts.frameworks, opts.createWorker, opts.maxCrashes);
  }

  private constructor(
    workerScript: string,
    dbPath: string,
    projectRoot: string,
    size: number,
    frameworks?: readonly string[],
    createWorker?: () => ResolverPoolWorker,
    maxCrashes?: number
  ) {
    this.dbPath = dbPath;
    this.projectRoot = projectRoot;
    this.frameworks = frameworks;
    this.targetSize = size;
    this.maxCrashes = maxCrashes ?? size;
    this.createWorker = createWorker ?? (() => new Worker(workerScript, { resourceLimits: { maxYoungGenerationSizeMb: WORKER_YOUNG_GENERATION_MB } }));
    for (let i = 0; i < size; i++) {
      this.spawnWorker(false);
    }
  }

  private spawnWorker(isReplacement: boolean): void {
    const worker = this.createWorker();
    const started = workerStarted(worker as Worker);
    let readyResolve!: () => void;
    let readyReject!: (e: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // A failure reaches whoever calls ready(). A pool torn down first has no one
    // to tell: terminating a worker that hasn't said ready exits it with code 1.
    ready.catch(() => undefined);
    if (!isReplacement) this.failStarts.push(readyReject);
    const pw: PoolWorker = { worker, ready, started, busy: 0, isReady: false, isReplacement, dead: false };
    worker.on('message', (msg: { type: string; id?: number; message?: string; edges?: Edge[]; ms?: number } & Partial<ChunkResult>) => {
      if (msg.type === 'ready') {
        pw.isReady = true;
        readyResolve();
      } else if (msg.type === 'result' && msg.id !== undefined) {
        pw.busy = Math.max(0, pw.busy - 1);
        const waiter = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        waiter?.resolve({
          resolved: msg.resolved!,
          unresolved: msg.unresolved!,
          deferredChain: msg.deferredChain!,
          deferredThisMember: msg.deferredThisMember!,
          byMethod: msg.byMethod!,
        });
      } else if (msg.type === 'synth-result' && msg.id !== undefined) {
        pw.busy = Math.max(0, pw.busy - 1);
        const waiter = this.synthWaiters.get(msg.id);
        this.synthWaiters.delete(msg.id);
        waiter?.resolve({ edges: msg.edges ?? [], ms: msg.ms ?? 0 });
      } else if (msg.type === 'recycled' && msg.id !== undefined) {
        const waiter = this.recycleWaiters.get(msg.id);
        this.recycleWaiters.delete(msg.id);
        waiter?.resolve();
      } else if (msg.type === 'error') {
        const err = new Error(`resolver worker: ${msg.message}`);
        if (msg.id !== undefined && this.waiters.has(msg.id)) {
          pw.busy = Math.max(0, pw.busy - 1);
          const waiter = this.waiters.get(msg.id)!;
          this.waiters.delete(msg.id);
          waiter.reject(err);
        } else if (msg.id !== undefined && this.synthWaiters.has(msg.id)) {
          pw.busy = Math.max(0, pw.busy - 1);
          const waiter = this.synthWaiters.get(msg.id)!;
          this.synthWaiters.delete(msg.id);
          waiter.reject(err);
        } else if (msg.id !== undefined && this.recycleWaiters.has(msg.id)) {
          const waiter = this.recycleWaiters.get(msg.id)!;
          this.recycleWaiters.delete(msg.id);
          waiter.reject(err);
        } else {
          this.onWorkerGone(pw, err);
          readyReject(err);
        }
      }
    });
    worker.on('error', (err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      this.onWorkerGone(pw, e);
      readyReject(e);
    });
    worker.on('exit', (code) => {
      if (code !== 0) {
        this.onWorkerGone(pw, new Error(`resolver worker exited with code ${code}`));
      } else if (!pw.isReady && !this.destroyed) {
        this.onWorkerGone(pw, new Error('resolver worker exited before it was ready'));
      }
      // (Gone before it said ready, it never will. Once it has, this does nothing.)
      readyReject(this.failed ?? new Error('resolver worker exited before it was ready'));
    });
    worker.postMessage({ type: 'open', dbPath: this.dbPath, projectRoot: this.projectRoot, frameworks: this.frameworks });
    if (isReplacement && this.lastScans) {
      worker.postMessage({ type: 'scans', scans: this.lastScans });
    }
    this.workers.push(pw);
  }

  private onWorkerGone(pw: PoolWorker, err: Error): void {
    if (this.destroyed || pw.dead) return;
    pw.dead = true;
    const idx = this.workers.indexOf(pw);
    if (idx !== -1) this.workers.splice(idx, 1);
    for (const [file, holder] of this.fileWorkers) {
      if (holder === pw) this.fileWorkers.delete(file);
    }
    void terminateOnceStarted(pw.worker, pw.started);

    // Startup failure, batch-resolution crash, or recycle crash fails the whole
    // pool so callers fall back to sequential immediately without respawning.
    if ((!pw.isReady && !pw.isReplacement) || this.waiters.size > 0 || this.recycleWaiters.size > 0) {
      this.fail(err);
      return;
    }

    // During synthesis (or while idle after ready), isolate the crash to this
    // worker so healthy siblings keep running and finishing their passes.
    for (const [id, waiter] of this.synthWaiters) {
      if (waiter.worker !== pw) continue;
      this.synthWaiters.delete(id);
      waiter.reject(err);
    }

    this.crashes++;
    if (pw.isReady && this.crashes <= this.maxCrashes && this.workers.length < this.targetSize) {
      try {
        this.spawnWorker(true);
      } catch {
        // Handled below if no live workers remain.
      }
    }

    if (this.workers.length === 0) {
      this.fail(err);
    }
  }

  private fail(err: Error): void {
    if (!this.failed) this.failed = err;
    for (const failStart of this.failStarts) failStart(this.failed);
    for (const [, waiter] of this.waiters) waiter.reject(this.failed);
    this.waiters.clear();
    for (const [, waiter] of this.synthWaiters) waiter.reject(this.failed);
    this.synthWaiters.clear();
    for (const [, waiter] of this.recycleWaiters) waiter.reject(this.failed);
    this.recycleWaiters.clear();
  }

  /** Give every worker what the main thread read from the whole project, ahead of any reference it is sent. */
  shareScans(scans: ProjectScans): void {
    this.lastScans = scans;
    for (const pw of this.workers) pw.worker.postMessage({ type: 'scans', scans });
  }

  /** Number of workers — how many passes the synthesis fan-out keeps in flight. */
  get size(): number {
    return this.workers.length;
  }

  /** Whether this batch is worth fanning out. */
  static worthParallel(batchLength: number): boolean {
    return batchLength >= MIN_PARALLEL_BATCH;
  }

  async ready(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.ready));
  }

  /**
   * Resolve `refs` across the pool. Chunks preserve input order; the returned
   * arrays are the in-order concatenation of the chunk results.
   */
  async resolveBatch(refs: UnresolvedReference[]): Promise<ChunkResult> {
    if (this.failed) throw this.failed;
    if (this.workers.length === 0) throw new Error('resolver pool has no live workers');
    const chunkPromises: Promise<ChunkResult>[] = [];
    for (let i = 0; i < refs.length; i += CHUNK_SIZE) {
      const chunk = refs.slice(i, i + CHUNK_SIZE);
      const id = this.nextId++;
      // Least-busy dispatch keeps workers evenly loaded regardless of chunk
      // cost variance; result order is fixed by the promise array, not by
      // completion order. A chunk that goes on with a file stays on the worker
      // that has that file's lines, nodes and scans in its caches, unless that
      // would leave it behind the others. References come file by file, so a
      // file of 2,000 used to be read and scanned by four workers.
      const least = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
      const holder = this.fileWorkers.get(chunk[0]!.filePath);
      const pw = holder && holder.busy <= least.busy + 1 ? holder : least;
      this.fileWorkers.set(chunk[chunk.length - 1]!.filePath, pw);
      pw.busy++;
      chunkPromises.push(
        new Promise<ChunkResult>((resolve, reject) => {
          this.waiters.set(id, { worker: pw, resolve, reject });
          pw.worker.postMessage({ type: 'resolve', id, refs: chunk });
        })
      );
    }
    const chunks = await Promise.all(chunkPromises);
    const out: ChunkResult = { resolved: [], unresolved: [], deferredChain: [], deferredThisMember: [], byMethod: {} };
    for (const c of chunks) {
      out.resolved.push(...c.resolved);
      out.unresolved.push(...c.unresolved);
      out.deferredChain.push(...c.deferredChain);
      out.deferredThisMember.push(...c.deferredThisMember);
      for (const [k, v] of Object.entries(c.byMethod)) out.byMethod[k] = (out.byMethod[k] || 0) + v;
    }
    return out;
  }

  /**
   * Run one synthesis pass (by SYNTH_PASSES name) on the least-busy worker.
   * The worker reads the committed graph on its own connection and returns
   * the pass's edge list; the caller merges in canonical order. Rejects on
   * worker failure — the caller retries on a replacement worker or falls back.
   */
  async runSynthPass(passName: string): Promise<SynthPassResult> {
    if (this.failed) throw this.failed;
    if (this.workers.length === 0) throw new Error('resolver pool has no live workers');
    const id = this.nextId++;
    const pw = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    pw.busy++;
    return new Promise<SynthPassResult>((resolve, reject) => {
      this.synthWaiters.set(id, { worker: pw, resolve, reject });
      pw.worker.postMessage({ type: 'synth', id, pass: passName });
    });
  }

  /**
   * Ask every worker to close and reopen its read-only connection, and wait
   * for all acks. MUST be called only at the pool-idle boundary (all fanned
   * chunks settled, next batch not yet dispatched) — the workers close their
   * connections in place. Why: a long-lived reader pins WAL checkpoint
   * progress, and the deep WAL behind it taxes every main-thread B-tree
   * page operation (writes-under-readers, plan §7a.6 — deletes 42.6→118.8s
   * from 0 to 4 attached readers). Releasing the read marks periodically
   * lets the existing checkpoints advance, keeping the WAL shallow WITHOUT
   * the full-park folds an aggressive valve pays (+129s measured at 64MB).
   * A recycle failure fails the pool — the caller's sequential fallback
   * covers the rest of the run.
   */
  async recycleWorkers(): Promise<void> {
    if (this.failed) throw this.failed;
    if (this.workers.length === 0) throw new Error('resolver pool has no live workers');
    await Promise.all(
      this.workers.map(
        (pw) =>
          new Promise<void>((resolve, reject) => {
            const id = this.nextId++;
            const t = setTimeout(() => {
              if (this.recycleWaiters.delete(id)) {
                const err = new Error('resolver worker recycle timed out');
                this.fail(err);
                reject(err);
              }
            }, 10_000);
            this.recycleWaiters.set(id, {
              worker: pw,
              resolve: () => {
                clearTimeout(t);
                resolve();
              },
              reject: (err) => {
                clearTimeout(t);
                reject(err);
              },
            });
            pw.worker.postMessage({ type: 'recycle', id });
          })
      )
    );
  }

  /**
   * Ask every worker to close; each collects garbage and exits by itself (see
   * worker-teardown.ts). One that hasn't by `closeTimeoutMs` is terminated —
   * but never while it is still starting up: a pool torn down soon after it
   * booted, on a busy machine, can have a worker still loading its modules.
   */
  async destroy(closeTimeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
    this.destroyed = true;
    const workers = [...this.workers];
    this.workers = [];
    this.fileWorkers.clear();
    await Promise.all(
      workers.map(
        (pw) =>
          new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              void terminateOnceStarted(pw.worker, pw.started).then(() => resolve());
            }, closeTimeoutMs);
            pw.worker.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
            try {
              pw.worker.postMessage({ type: 'close' });
            } catch {
              clearTimeout(t);
              void terminateOnceStarted(pw.worker, pw.started).then(() => resolve());
            }
          })
      )
    );
  }
}
