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
  /** Files the worker could not read, for a sync to read again later (see trackSynthesisReads). */
  readFailures?: string[];
}

export interface ChunkResult {
  resolved: ResolvedRef[];
  unresolved: UnresolvedRef[];
  deferredChain: UnresolvedRef[];
  deferredThisMember: UnresolvedRef[];
  byMethod: Record<string, number>;
}

interface PoolWorker {
  worker: Worker;
  ready: Promise<void>;
  /** Settles on the worker's first message or its end — see worker-teardown.ts. */
  started: Promise<void>;
  busy: number;
  /** Its thread has ended, so no `exit` will come any more. */
  gone: boolean;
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
 * pool boots; null below, where the adaptive check decides mid-run. A sync's
 * sweep of what it re-opened never starts it near the gate: a sync large enough
 * has its pool running by then (see SyncResolverPool).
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
 * ms. The workers are up in a second or two. Past this the run goes on on its
 * own thread, as it would with no pool: a full index takes the pool up if it does
 * come, a sync closes it.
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
  private waiters = new Map<number, { resolve: (r: ChunkResult) => void; reject: (e: Error) => void }>();
  private synthWaiters = new Map<number, { resolve: (r: SynthPassResult) => void; reject: (e: Error) => void }>();
  private recycleWaiters = new Map<number, () => void>();
  private failed: Error | null = null;
  /** Fail the workers still starting: a failure is a pool that will never be ready. */
  private failStarts: Array<(err: Error) => void> = [];
  /** The one teardown, which every caller of destroy() waits for. */
  private closing: Promise<void> | null = null;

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
   * `moduleConfigFiles` collects paths read by workers across the run.
   */
  static tryCreate(
    dbPath: string,
    projectRoot: string,
    frameworks?: readonly string[],
    worth?: number,
    beforeStart?: () => void,
    moduleConfigFiles?: Set<string>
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
      return new ResolverPool(workerScript, dbPath, projectRoot, size, frameworks, moduleConfigFiles);
    } catch {
      return null;
    }
  }

  private constructor(
    workerScript: string,
    dbPath: string,
    projectRoot: string,
    size: number,
    frameworks?: readonly string[],
    moduleConfigFiles?: Set<string>
  ) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(workerScript, { resourceLimits: { maxYoungGenerationSizeMb: WORKER_YOUNG_GENERATION_MB } });
      const started = workerStarted(worker);
      let readyResolve!: () => void;
      let readyReject!: (e: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
      });
      // A failure reaches whoever calls ready(). A pool torn down first has no one
      // to tell: terminating a worker that hasn't said ready exits it with code 1.
      ready.catch(() => undefined);
      this.failStarts.push(readyReject);
      const pw: PoolWorker = { worker, ready, started, busy: 0, gone: false };
      worker.on('message', (msg: {
        type: string;
        id?: number;
        message?: string;
        edges?: Edge[];
        ms?: number;
        readFailures?: string[];
        moduleConfigFiles?: string[];
      } & Partial<ChunkResult>) => {
        // Config reads belong to the whole run. A speculative chunk can be
        // retried on warm workers, and synthesis passes can share their caches.
        if (moduleConfigFiles && msg.moduleConfigFiles) {
          for (const file of msg.moduleConfigFiles) moduleConfigFiles.add(file);
        }
        if (msg.type === 'ready') {
          readyResolve();
        } else if (msg.type === 'result' && msg.id !== undefined) {
          pw.busy--;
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
          pw.busy--;
          const waiter = this.synthWaiters.get(msg.id);
          this.synthWaiters.delete(msg.id);
          waiter?.resolve({ edges: msg.edges ?? [], ms: msg.ms ?? 0, readFailures: msg.readFailures });
        } else if (msg.type === 'recycled' && msg.id !== undefined) {
          const waiter = this.recycleWaiters.get(msg.id);
          this.recycleWaiters.delete(msg.id);
          waiter?.();
        } else if (msg.type === 'error') {
          pw.busy--;
          const err = new Error(`resolver worker: ${msg.message}`);
          if (msg.id !== undefined && this.waiters.has(msg.id)) {
            const waiter = this.waiters.get(msg.id)!;
            this.waiters.delete(msg.id);
            waiter.reject(err);
          } else if (msg.id !== undefined && this.synthWaiters.has(msg.id)) {
            const waiter = this.synthWaiters.get(msg.id)!;
            this.synthWaiters.delete(msg.id);
            waiter.reject(err);
          } else {
            this.fail(err);
          }
        }
      });
      worker.on('error', (err) => {
        this.fail(err instanceof Error ? err : new Error(String(err)));
        readyReject(this.failed!);
      });
      worker.on('exit', (code) => {
        pw.gone = true;
        if (code !== 0) this.fail(new Error(`resolver worker exited with code ${code}`));
        // (Gone before it said ready, it never will. Once it has, this does nothing.)
        readyReject(this.failed ?? new Error('resolver worker exited before it was ready'));
      });
      worker.postMessage({ type: 'open', dbPath, projectRoot, frameworks });
      this.workers.push(pw);
    }
  }

  private fail(err: Error): void {
    if (!this.failed) this.failed = err;
    for (const failStart of this.failStarts) failStart(this.failed);
    for (const [, waiter] of this.waiters) waiter.reject(this.failed);
    this.waiters.clear();
    for (const [, waiter] of this.synthWaiters) waiter.reject(this.failed);
    this.synthWaiters.clear();
    // Pending recycles resolve rather than reject: their per-call timeout
    // owns rejection, and the recycle caller checks this.failed next round.
    for (const [, done] of this.recycleWaiters) done();
    this.recycleWaiters.clear();
  }

  /** Give every worker what the main thread read from the whole project, ahead of any reference it is sent. */
  shareScans(scans: ProjectScans): void {
    for (const pw of this.workers) pw.worker.postMessage({ type: 'scans', scans });
  }

  /** Whether the pool can still take work: no worker failed, and nothing closed it. */
  get usable(): boolean {
    return this.failed === null && this.closing === null;
  }

  /**
   * Have every worker drop what it read of the graph. A worker handles its
   * messages in order, so whatever is sent next is answered from the graph as it
   * is now.
   */
  refresh(): void {
    for (const pw of this.workers) pw.worker.postMessage({ type: 'refresh' });
  }

  /**
   * Turn every worker to a sync's synthesis: it reads the graph as the main
   * thread's SynthesisStage does, the old synthesized edges hidden and `edges`,
   * what the stage holds so far, on top. `readRetries` are the files an earlier
   * synthesis could not read. The workers take synthesis passes only from here:
   * reopening their connection (recycleWorkers) would drop the overlay.
   */
  stageSynthesis(edges: Edge[], readRetries: string[]): void {
    for (const pw of this.workers) pw.worker.postMessage({ type: 'stage', edges, readRetries });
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
          this.waiters.set(id, { resolve, reject });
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
   * worker failure — the caller retries the pass on the main thread.
   */
  async runSynthPass(passName: string): Promise<SynthPassResult> {
    if (this.failed) throw this.failed;
    const id = this.nextId++;
    const pw = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    pw.busy++;
    return new Promise<SynthPassResult>((resolve, reject) => {
      this.synthWaiters.set(id, { resolve, reject });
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
            this.recycleWaiters.set(id, () => {
              clearTimeout(t);
              resolve();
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
   * A second call waits for the first.
   */
  destroy(closeTimeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
    return (this.closing ??= this.close(closeTimeoutMs));
  }

  private async close(closeTimeoutMs: number): Promise<void> {
    await Promise.all(
      this.workers.filter((pw) => !pw.gone).map(
        (pw) =>
          new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              void terminateOnceStarted(pw.worker, pw.started).then(() => resolve());
            }, closeTimeoutMs);
            pw.worker.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
            pw.worker.postMessage({ type: 'close' });
          })
      )
    );
  }
}

/**
 * Nodes from which a sync starts a pool for its synthesis. The passes read the
 * whole graph whatever the sync changed, so the graph's size is the work. At half
 * of this a one-file sync ended a second sooner on the pool, for half as much CPU
 * again.
 */
const SYNC_POOL_MIN_NODES = 100_000;

/** Whether a graph of this size is worth starting a pool to synthesize in a sync. */
export function syncPoolWorthStarting(nodes: number): boolean {
  return nodes >= SYNC_POOL_MIN_NODES || minRefsForPool() === 0;
}

/**
 * The resolver pool of one sync. Its phases (the changed files' references, the
 * failed ones, the sweep, synthesis) each fit a pool, and none pays for starting
 * its own: the first that needs one starts this, the others take it as it is. A
 * pool that failed stays down for the rest of the sync, which goes on on the
 * main thread.
 */
export class SyncResolverPool {
  /** Config files the workers read, for the index's module-config snapshot. */
  readonly moduleConfigFiles = new Set<string>();
  private pool: ResolverPool | null = null;
  private tried = false;
  private up = false;
  /** A list was resolved on it, so its workers hold what they read for that. */
  private used = false;

  /** `frameworks`: the ones this process detected, so no worker reads the project again to find them. */
  constructor(
    private readonly dbPath: string,
    private readonly projectRoot: string,
    private readonly frameworks: () => readonly string[]
  ) {}

  /** Started, and neither failed nor closed since. */
  get started(): boolean {
    return this.pool?.usable ?? false;
  }

  /** Whether the workers are up: work sent now starts now. */
  get booted(): boolean {
    return this.up && this.started;
  }

  /**
   * The pool, started now if nothing started it before; null when it can't be,
   * or has failed or been closed. `worth`: how many workers what it is started
   * for is worth, when that isn't all the machine can carry.
   */
  start(worth?: number): ResolverPool | null {
    if (!this.tried) {
      this.tried = true;
      this.pool = ResolverPool.tryCreate(this.dbPath, this.projectRoot, this.frameworks(), worth, undefined, this.moduleConfigFiles);
      this.pool?.ready().then(() => { this.up = true; }, () => { void this.close(); });
    }
    if (this.started) return this.pool;
    // One that failed with nothing running on it: the workers left hold their memory for no one.
    void this.close();
    return null;
  }

  /**
   * Before a list: the workers start it with empty caches, as those of a pool of
   * its own would. An answer kept from the list before can rest on a base class
   * that was missing then.
   */
  beginList(): void {
    if (this.used) this.pool?.refresh();
    this.used = true;
  }

  /**
   * Whether a list of `count` references is resolved on this pool, which it then
   * starts. The bar is the same while the pool is running: the workers begin a
   * list with empty caches, and the main thread, whose are warm, has a C++ list of
   * 10,000 done before they have filled theirs.
   */
  takesList(count: number): boolean {
    const enough = minRefsForPool() === 0 ? MIN_PARALLEL_BATCH : ADAPTIVE_ENGAGE_MIN_REFS;
    return count >= enough && this.start() !== null;
  }

  /** The pool once its workers are up, or null: it was not started, failed, or took longer than POOL_START_WAIT_MS, which closes it. */
  async settled(): Promise<ResolverPool | null> {
    const pool = this.tried ? this.start() : null;
    if (!pool) return null;
    if (!this.up) await poolStartSettled(pool.ready().then(() => { this.up = true; }));
    if (this.booted) return pool;
    void this.close();
    return null;
  }

  /** Close the pool for good. Idempotent. */
  async close(): Promise<void> {
    this.tried = true;
    await this.pool?.destroy();
  }
}
