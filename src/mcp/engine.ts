/**
 * MCP shared engine — the heavyweight, *shared* state for an MCP server:
 * the project's {@link CodeGraph} instance, file watcher, and the
 * {@link ToolHandler} cache for cross-project queries.
 *
 * One engine, many sessions:
 * - direct mode (single stdio session) instantiates one engine + one session;
 * - daemon mode instantiates one engine and a new session per socket
 *   connection. Every session reads from the same SQLite WAL and the same
 *   inotify watch set — that's the entire point of issue #411.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type CodeGraph from '../index';
import { isInitialized, resolveServerRoot } from '../directory';
import { ToolHandler } from './tools';
import { WslSharedIndexError } from '../db/wsl-shared-index';
import { DatabaseOpenError, isDatabaseOpenFailure } from '../db/open-error';
import type { NodeSqliteUnavailableError } from '../db/node-sqlite';
import {
  RebuildInProgressError,
  assertNoRebuild,
  indexMovedTo,
  getWriterPidPath,
  isRebuildInProgressAt,
  isRebuildRunning,
  readWriterLockAt,
  releaseWriterLockAt,
  tryAcquireWriterLock,
  WriterLockTakenError,
} from './writer-lock';
import { QueryPool, resolvePoolSize } from './query-pool';
import { endFreshnessMeasurement, endFreshnessMeasurements, isMeasuringFreshness } from './index-freshness';
import { acquireProject, ProjectLease } from './project-lifecycle';

// Lazy-load the heavy CodeGraph chain (sqlite + query/graph/context layers) OFF
// the MCP startup path. It's only needed once a tool actually opens a project —
// not to answer initialize/tools-list — so deferring it lets `serve --mcp` (and
// the daemon it spawns) bind + register tools in ~Node-startup time instead of
// ~800ms, closing the "No such tool available" cold-start race that made headless
// agents flounder. require() is sync + cached on the CommonJS build.
const loadCodeGraph = (): typeof import('../index').default =>
  (require('../index') as typeof import('../index')).default;

/** How often the per-tool-call retry may re-run the sub-project down-scan. */
const RETRY_SUBSCAN_TTL_MS = 5_000;

/**
 * Why the default project failed to open, when a tool call should say so
 * rather than "no project loaded": the Windows/WSL shared index (#995), or an
 * index that exists but SQLite could not open, or no node:sqlite at all, or
 * one another process is building right now.
 */
function reportableOpenFailure(err: unknown): WslSharedIndexError | DatabaseOpenError | NodeSqliteUnavailableError | RebuildInProgressError | null {
  return err instanceof WslSharedIndexError || err instanceof RebuildInProgressError || isDatabaseOpenFailure(err) ? err : null;
}

export interface MCPEngineOptions {
  /** Serve existing index contents without syncing, watching, or claiming a writer slot. */
  readOnly?: boolean;
  /**
   * Whether to start the file watcher when initializing. Daemon and direct
   * modes both want this true; tests may set it false to keep the engine
   * cheap. Honors {@link watchDisabledReason} regardless.
   */
  watch?: boolean;
  /**
   * Whether to off-load read-tool dispatch to a worker-thread pool. Both daemon
   * and direct sessions can issue concurrent calls on one event loop.
   * `CODEGRAPH_QUERY_POOL_SIZE=0` disables it in either mode.
   */
  queryPool?: boolean;
  /**
   * Worker cap when `CODEGRAPH_QUERY_POOL_SIZE` is unset. A direct (single-client)
   * session sets a small cap so every session doesn't hold one worker per core;
   * the shared daemon leaves it unset and scales with the machine.
   */
  queryPoolDefaultMax?: number;
  /**
   * Project root whose writer slot must be claimed synchronously before this
   * engine can open the graph. Used by proxy fallback to fence catch-up sync,
   * not just the later file watcher.
   */
  writerLockRoot?: string;
  /**
   * Called once, the first time this engine starts work that can hold the
   * main thread: opening a project, or serving a tool call. A direct session
   * arms its liveness watchdog here rather than at startup, so a session that
   * only lists the tools never starts a watchdog process (#3250).
   */
  onWorkBegins?: () => void;
  /** Called before each use of the tool handler: the shared daemon's check that its index has not moved. */
  beforeToolCall?: () => void;
  /**
   * Step aside when `codegraph index` rebuilds this engine's project, and come
   * back when it is done. For a server that is the MCP host's own process — a
   * direct-mode session or a launcher serving in-process — which the rebuild
   * must not stop the way it stops the shared daemon. `root` is the project
   * the server started on, watched before the project is open: direct mode
   * claims its writer slot before the engine exists, unless a rebuild was
   * running by then. The default project is watched once it is open. Such a
   * server also steps aside, and back, when the default project's index has
   * changed place ({@link indexMovedTo}).
   */
  rebuildHandover?: { root: string | null };
}

/**
 * How often an idle engine looks for a `codegraph index` rebuild of a project
 * it holds, and for an index that changed place: two existence checks per
 * project, of `rebuild.pid` beside the open database and of the folder of
 * external index records, neither of which exists on the normal path. A
 * call that names a project checks at once, so this only sets how long a
 * rebuild waits, at most, before a server nobody is calling starts to step
 * aside: a second, against the rebuild's own minute. Five times a second bought
 * nothing a person would notice and woke an idle server five times as often.
 */
const REBUILD_MONITOR_MS = 1000;

/** How often an engine that stepped aside looks for the end of the rebuild. */
const REBUILD_POLL_MS = 200;

/** Where an engine is in stepping aside for a rebuild of `root` (see {@link MCPEngineOptions.rebuildHandover}). */
interface RebuildHandover {
  root: string;
  /** Where the index is now, when that is why, not a rebuild. */
  movedTo?: string;
  /** `closing` until every handle is closed, `away` while the rebuild runs, `returning` while the project reopens. */
  phase: 'closing' | 'away' | 'returning';
  /** Settles once every handle on the project is closed and the writer slot released. */
  closed: Promise<void>;
}

/**
 * Shared MCP engine. Thread-safe in the sense that multiple sessions can
 * call its methods concurrently — internally it serializes initialization
 * through a single promise so multiple sessions racing each other on first
 * connect never double-open the SQLite file.
 */
export class MCPEngine {
  private cg: CodeGraph | null = null;
  private toolHandler: ToolHandler;
  // Project root we resolved to. Null until `ensureInitialized` succeeds
  // (or null forever if no .codegraph/ ever turned up — that's a valid
  // state for the engine, since cross-project queries still work).
  private projectPath: string | null = null;
  // Set on first `ensureInitialized` so subsequent sessions don't redo work.
  private initPromise: Promise<void> | null = null;
  // Throttle for the retry path's sub-project down-scan (#1606) — the scan is
  // bounded but shouldn't run on every tool call in the no-default state.
  private lastRetrySubScanAt = 0;
  // The default-root refusal last written to stderr, so the retry on every
  // tool call doesn't repeat it.
  private loggedRootRefusal: string | null = null;
  private watcherStarted = false;
  /** Set when this engine holds writer.pid (#1740). */
  private writerLockRoot: string | null = null;
  /** The `writer.pid` taken for it; the index may change place while it is held. */
  private writerLockPath: string | null = null;
  // Retained synchronization ownership for each cached explicit project.
  private explicitProjects = new Map<CodeGraph, ProjectLease>();
  private defaultLease: ProjectLease | null = null;
  /** The default project's catch-up after it opened, while it runs. */
  private catchingUp: Promise<void> | null = null;
  private opts: Required<Omit<MCPEngineOptions, 'writerLockRoot' | 'queryPoolDefaultMax' | 'onWorkBegins' | 'rebuildHandover' | 'beforeToolCall'>> & Pick<MCPEngineOptions, 'queryPoolDefaultMax' | 'rebuildHandover' | 'beforeToolCall'>;
  private closed = false;
  /** Looks for a `codegraph index` rebuild of the project; see {@link MCPEngineOptions.rebuildHandover}. */
  private rebuildMonitor: NodeJS.Timeout | null = null;
  /** Set from the moment this engine steps aside for a rebuild until it is back. */
  private handover: RebuildHandover | null = null;
  /** The `writer.pid` this engine took again after a rebuild; released on stop. */
  private returnedWriterPath: string | null = null;
  /**
   * The default project, when opening it met a rebuild: opened once that is
   * over, without waiting for a call, from the path it was searched from.
   */
  private openAfterRebuild: { root: string; searchedFrom: string; tried?: boolean } | null = null;
  /**
   * Where the default project was last searched from. Coming back from a
   * rebuild must not replace it with the root: a session in a git worktree
   * that borrows the main checkout's index is told so by this path (#155).
   */
  private searchedFrom: string | null = null;
  /** The reopen failure last written to stderr, so trying again every second doesn't repeat it. */
  private loggedReopenFailure: string | null = null;
  private stopPromise: Promise<void> | null = null;
  // Off-loop read-tool pool. Workers each hold their own WAL read connections;
  // sessions without a default index open projects lazily via projectPath.
  private queryPool: QueryPool | null = null;
  /** {@link MCPEngineOptions.onWorkBegins}, cleared once it has been called. */
  private onWorkBegins: (() => void) | null;

  constructor(opts: MCPEngineOptions = {}) {
    this.opts = {
      readOnly: opts.readOnly ?? false, watch: opts.watch ?? true, queryPool: opts.queryPool ?? false,
      queryPoolDefaultMax: opts.queryPoolDefaultMax, rebuildHandover: opts.rebuildHandover, beforeToolCall: opts.beforeToolCall,
    };
    this.onWorkBegins = opts.onWorkBegins ?? null;
    this.toolHandler = this.makeToolHandler();
    if (opts.writerLockRoot && !this.opts.readOnly) {
      assertNoRebuild(opts.writerLockRoot);
      const writer = tryAcquireWriterLock(opts.writerLockRoot, 'fallback');
      if (writer.kind === 'taken') {
        throw new WriterLockTakenError(writer.existing, writer.pidPath);
      }
      this.writerLockRoot = opts.writerLockRoot;
      this.writerLockPath = writer.pidPath;
    }
    // Every engine, the shared daemon's included, steps aside for a rebuild of
    // a project it holds by `projectPath`; only a direct-mode or fallback one
    // for its default project (the rebuild stops a daemon instead).
    this.rebuildMonitor = setInterval(() => this.checkForRebuild(), REBUILD_MONITOR_MS);
    this.rebuildMonitor.unref();
  }

  /**
   * A ToolHandler wired to this engine. One serves until the engine steps
   * aside for a rebuild; the one that answers meanwhile serves after it.
   */
  private makeToolHandler(): ToolHandler {
    const handler = new ToolHandler(null);
    handler.setProjectLifecycle({
      open: (root, open) => {
        // Explicit projects and read-only fallbacks also hold SQLite handles.
        // Fence them before opening, just like the default daemon project.
        assertNoRebuild(root);
        if (this.opts.readOnly) return loadCodeGraph().openSync(root, { readOnly: true });
        if (!this.opts.watch) return open();
        const lease = acquireProject(root, open, this.watchOptions());
        this.explicitProjects.set(lease.cg, lease);
        return lease.cg;
      },
      activate: (cg) => this.explicitProjects.get(cg)?.ready() ?? Promise.resolve(),
      release: (cg) => this.releaseExplicitProject(cg),
    });
    // A tool call found the default project's database replaced on disk (a
    // `codegraph index` rebuild) and reopened it (#1902). Reconcile the new
    // file with the usual catch-up — `sync()` serializes on the index mutex,
    // so it never overlaps an in-flight watcher sync. Only when this engine is
    // watching, i.e. it is the project's writer: a read-only engine (writer
    // lock held elsewhere, watching disabled) must not start writing.
    handler.setOnDatabaseReopened((cg) => {
      if (cg === this.cg && cg.isWatching()) this.catchUpSync(true);
    });
    handler.setOnHeldProjectRebuild((root) => this.stepAsideProject(root));
    return handler;
  }

  /**
   * Start the worker-thread query pool after resolving the default project
   * (which may be absent). Honors `CODEGRAPH_QUERY_POOL_SIZE`; best-effort:
   * if workers can't spawn on this platform the ToolHandler keeps serving reads
   * in-process, so the pool can only help, never break, tool calls.
   */
  private maybeStartPool(root: string | null): void {
    if (this.opts.readOnly || !this.opts.queryPool || this.queryPool || this.closed) return;
    if (this.handover && this.handover.phase !== 'returning') return;
    const envSize = process.env.CODEGRAPH_QUERY_POOL_SIZE;
    let size = resolvePoolSize(envSize, os.cpus().length);
    if ((envSize === undefined || envSize === '') && this.opts.queryPoolDefaultMax !== undefined) {
      size = Math.min(size, this.opts.queryPoolDefaultMax);
    }
    if (size <= 0) {
      process.stderr.write('[CodeGraph MCP] Query pool disabled (CODEGRAPH_QUERY_POOL_SIZE=0); serving reads in-process.\n');
      return;
    }
    try {
      this.queryPool = new QueryPool({ root, size });
      this.toolHandler.setQueryPool(this.queryPool);
      process.stderr.write(`[CodeGraph MCP] Query pool: up to ${size} worker thread(s) for concurrent reads.\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] Query pool unavailable (${msg}); serving reads in-process.\n`);
      this.queryPool = null;
    }
  }

  /**
   * Convenience for {@link MCPServer} compatibility: pre-seed an explicit
   * project path (from the `--path` CLI flag) without yet opening it. This
   * keeps the synchronous constructor cheap; the actual open happens on the
   * first `ensureInitialized` call.
   */
  setProjectPathHint(projectPath: string): void {
    this.projectPath = projectPath;
    this.toolHandler.setDefaultProjectHint(projectPath);
  }

  /** Whether this engine only reads: no watcher, no sync, no writer slot. */
  isReadOnly(): boolean {
    return this.opts.readOnly;
  }

  /** Whether a catch-up or a sync is running, which {@link stop} would wait for. */
  isSyncing(): boolean {
    if (this.catchingUp || this.cg?.isIndexing()) return true;
    return [...this.explicitProjects.keys()].some((cg) => cg.isIndexing());
  }

  /** Project root that the engine resolved on first init (null if none). */
  getProjectPath(): string | null {
    return this.projectPath;
  }

  /**
   * Shared ToolHandler — sessions delegate tool dispatch through this, once per
   * call. A rebuild that started since the monitor last looked is noticed here,
   * so the call is answered by the handler that says so.
   */
  getToolHandler(): ToolHandler {
    this.opts.beforeToolCall?.();
    this.checkForRebuild();
    return this.toolHandler;
  }

  /** Whether this engine has stepped aside for a `codegraph index` rebuild and is not back yet. */
  isSteppedAside(): boolean {
    return this.handover !== null;
  }

  /** Whether the default project's CodeGraph is open. */
  hasDefaultCodeGraph(): boolean {
    return this.toolHandler.hasDefaultCodeGraph();
  }

  /**
   * A session is about to serve a tool call: work begins, whether or not a
   * project is open yet (#3250).
   */
  noteToolCall(): void {
    this.workBegins();
  }

  /** Call {@link MCPEngineOptions.onWorkBegins} the first time only. */
  private workBegins(): void {
    const begins = this.onWorkBegins;
    if (!begins || this.closed) return;
    this.onWorkBegins = null;
    begins();
  }

  /**
   * Walk up from `searchFrom` to find the nearest `.codegraph/` and open it.
   * Idempotent: concurrent callers share one in-flight init; subsequent
   * callers after success are no-ops.
   *
   * The original `MCPServer.tryInitializeDefault` carried the same retry-on-
   * subsequent-tool-call semantics; we preserve them by NOT throwing when the
   * search misses (just leaves `cg` null so the next call can retry).
   */
  async ensureInitialized(searchFrom: string): Promise<void> {
    // Stepped aside for a rebuild: the way back reopens the project.
    if (this.closed || this.handover) return;
    if (this.toolHandler.hasDefaultCodeGraph()) return;
    if (this.initPromise) {
      try { await this.initPromise; } catch { /* let caller retry */ }
      return;
    }

    this.initPromise = this.doInitialize(searchFrom).finally(() => {
      this.initPromise = null;
    });
    try {
      await this.initPromise;
    } catch {
      // Init errors are logged inside `doInitialize`; falling through here
      // matches MCPServer's previous "retry on next tool call" behavior.
    }
  }

  /**
   * Synchronous last-resort init used by the per-session retry loop when the
   * background `ensureInitialized` already finished (or failed) and we need
   * to pick up a project that appeared *after* the engine started.
   */
  retryInitializeSync(searchFrom: string): void {
    if (this.closed || this.handover) return;
    if (this.toolHandler.hasDefaultCodeGraph()) return;
    this.noteSearchedFrom(searchFrom);
    // Same resolution `doInitialize` used: up-walk, then the bounded workspace
    // down-scan (#1606) — this retry is exactly the path that picks up a
    // project (root or child) `codegraph init`'d after the server started. The
    // down-scan is throttled so the persistent no-default state doesn't pay a
    // directory walk on every tool call; the up-walk always runs.
    const scanDue = Date.now() - this.lastRetrySubScanAt >= RETRY_SUBSCAN_TTL_MS;
    const res = resolveServerRoot(searchFrom, { subprojectScan: scanDue });
    if (scanDue) {
      this.lastRetrySubScanAt = Date.now();
      if (!res.root) this.toolHandler.setKnownSubprojects(res.candidates, searchFrom);
    }
    // An up-walk alone can't clear a refusal the throttled down-scan found.
    if (scanDue || res.refusal) this.noteRootRefusal(res.refusal);
    if (scanDue || res.missing) this.toolHandler.setDefaultMissingIndex(res.missing ?? null);
    const resolvedRoot = res.root;
    if (!resolvedRoot) return;
    if (res.viaSubScan) this.logSubprojectAdoption(searchFrom, resolvedRoot);
    // Opening a project, and the catch-up after it, is work (#3250).
    this.workBegins();
    try {
      // Close any previously failed instance to avoid leaking resources.
      if (this.cg) {
        try { this.cg.close(); } catch { /* ignore */ }
        this.cg = null;
      }
      this.openAfterRebuild = null;
      assertNoRebuild(resolvedRoot);
      // Indexes an interrupted bulk load dropped are rebuilt off this thread
      // (#1887); the catch-up and tool calls wait for them.
      this.cg = loadCodeGraph().openSync(resolvedRoot, { readOnly: this.opts.readOnly, deferIndexRecovery: true });
      this.projectPath = resolvedRoot;
      this.toolHandler.setDefaultCodeGraph(this.cg);
      this.startWatching();
      this.catchUpSync();
      // The pool's workers open the project themselves: start them on a
      // rebuilt one, not racing the rebuild for its write lock.
      const opened = this.cg;
      if (opened?.hasPendingIndexRecovery()) {
        void opened.recoverIndexes().catch(() => { /* reported by the tool call waiting on it */ }).then(() => {
          if (this.cg === opened) this.maybeStartPool(resolvedRoot);
        });
      } else {
        this.maybeStartPool(resolvedRoot);
      }
    } catch (err) {
      // Still failing — caller will try again on the next tool call.
      if (err instanceof RebuildInProgressError) this.openAfterRebuild = { root: resolvedRoot, searchedFrom: searchFrom };
      this.toolHandler.setDefaultOpenFailure(reportableOpenFailure(err));
    }
  }

  /**
   * Close everything. Used on graceful daemon shutdown (SIGTERM/idle timeout)
   * and on direct-mode stop. Idempotent.
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.closed = true;
    if (this.rebuildMonitor) {
      clearInterval(this.rebuildMonitor);
      this.rebuildMonitor = null;
    }
    // Stepping aside for a rebuild: let it finish closing what it closes, so
    // nothing is closed twice. The way back sees `closed` and stops.
    const steppedAside = this.handover?.closed ?? Promise.resolve();
    if (!this.cg && !this.initPromise && this.explicitProjects.size === 0 && this.writerLockRoot) {
      this.releaseOwnWriterLock();
    }

    // Detach + terminate the worker pool first so no tool call routes to a
    // worker mid-teardown; outstanding pool calls resolve with graceful guidance.
    // Stopping waits for the workers to end — the pool's, and any
    // `codegraph_status` change count still measuring: the daemon exits right
    // after, and exiting while a worker is still starting up can crash the
    // process.
    this.toolHandler.setQueryPool(null);
    const poolDown = this.queryPool ? this.queryPool.destroy() : Promise.resolve();
    this.queryPool = null;
    const measurementsDown = endFreshnessMeasurements();
    const drained = this.toolHandler.closeAll();
    this.stopPromise = Promise.all([drained, poolDown, measurementsDown, steppedAside]).then(async () => {
      if (this.initPromise) await this.initPromise;
      if (this.defaultLease) {
        await this.defaultLease.release();
        this.defaultLease = null;
        // The lease released it, or still holds it for another holder.
        this.writerLockRoot = this.writerLockPath = null;
      } else if (this.cg) {
        this.cg.unwatch();
        while (this.cg.isIndexing()) await new Promise((resolve) => setTimeout(resolve, 25));
        this.cg.close();
      }
      this.cg = null;
      this.releaseOwnWriterLock();
      this.releaseReturnedWriterLock();
    });
    return this.stopPromise;
  }

  /**
   * Step aside if `codegraph index` has started rebuilding this engine's
   * project. Run by the monitor's timer and on every tool call, so neither an
   * idle server nor a busy one keeps the rebuild waiting.
   */
  private checkForRebuild(): void {
    // While the whole engine is aside it holds no project at all.
    if (this.closed || this.handover) return;
    // Started during a rebuild, so the project never opened: open it now if
    // that is over, or stop saying it runs if it left no index to open.
    const waiting = this.openAfterRebuild;
    if (waiting && !this.initPromise && !isRebuildRunning(waiting.root)) {
      this.openAfterRebuild = null;
      this.toolHandler.setDefaultOpenFailure(null);
      // The search below an unindexed folder is throttled. The first try after
      // the rebuild is due; the ones after a failure wait their turn.
      if (!waiting.tried) this.lastRetrySubScanAt = 0;
      waiting.tried = true;
      const scanDue = Date.now() - this.lastRetrySubScanAt >= RETRY_SUBSCAN_TTL_MS;
      try {
        this.retryInitializeSync(waiting.searchedFrom);
        this.loggedReopenFailure = null;
      } catch (err) {
        // On a timer an exception would end the server. The folder can go or
        // change under the search; the next tick or call tries again.
        this.openAfterRebuild = waiting;
        // A search that throws never gets to note that it ran.
        if (scanDue) this.lastRetrySubScanAt = Date.now();
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== this.loggedReopenFailure) {
          this.loggedReopenFailure = msg;
          process.stderr.write(`[CodeGraph MCP] Could not open ${waiting.root} after its rebuild yet: ${msg}\n`);
        }
      }
    }
    // The default project of a direct-mode or fallback engine.
    if (this.opts.rebuildHandover) {
      const cg = this.cg;
      const root = cg?.getProjectRoot() ?? this.opts.rebuildHandover.root ?? this.writerLockRoot;
      if (root) {
        const rebuilding = this.rebuildStarted(root, cg);
        const movedTo = !rebuilding && cg ? indexMovedTo(root, cg.getDataDir()) : null;
        if (rebuilding || movedTo) {
          this.stepAside(root, movedTo ?? undefined);
          return;
        }
      }
    }
    // Every project held by `projectPath`, in any engine. One released (idle,
    // LRU, stop) is no longer in the list, so it is no longer looked at.
    const handler = this.toolHandler;
    handler.liftFinishedProjectFences();
    for (const [root, cg] of handler.heldProjects()) {
      if (this.rebuildStarted(root, cg)) {
        this.stepAsideProject(root);
        continue;
      }
      const movedTo = indexMovedTo(root, cg.getDataDir());
      if (movedTo) this.stepAsideProject(root, movedTo);
    }
  }

  /**
   * Whether `codegraph index` or `codegraph move` has taken `root`. An open
   * project is asked by the folder of its database, which takes no lookup: one
   * existence check. A move away from it is caught by {@link indexMovedTo}.
   */
  private rebuildStarted(root: string, cg: CodeGraph | null): boolean {
    try {
      const lock = cg ? path.join(cg.getDataDir(), 'rebuild.pid') : getWriterPidPath(root, 'rebuild.pid');
      return fs.existsSync(lock) && isRebuildInProgressAt(lock);
    } catch {
      return false;
    }
  }

  /** Projects held by `projectPath` this engine is closing for a rebuild of them. */
  private projectsAside = new Set<string>();

  /**
   * Step aside for a rebuild of `root`, a project held by `projectPath`: close
   * that project only (its lease, watcher and writer lock, the pool workers'
   * connections to it, a status change count on it) once the calls reading it
   * have finished, and answer the calls that name it with the guidance. The
   * default project and every other project go on being served, and the
   * handler keeps all it knows. It is not reopened eagerly: a project opened by
   * `projectPath` is held only while it is being asked about (it is released
   * after ten idle minutes anyway), so the first call that names it after the
   * rebuild opens it again the usual way, with its catch-up sync and watcher.
   */
  private stepAsideProject(root: string, movedTo?: string): void {
    if (this.closed || this.projectsAside.has(root)) return;
    this.projectsAside.add(root);
    process.stderr.write(movedTo
      ? `[CodeGraph MCP] The index of ${root} is now in ${movedTo}: closing the one that is open; ` +
        'the next call that names the project opens it there.\n'
      : `[CodeGraph MCP] \`codegraph index\` is rebuilding ${root}, a project this server opened by projectPath: ` +
        'closing it until the rebuild finishes; other projects are still served.\n'
    );
    void this.toolHandler.releaseProjectForRebuild(root, movedTo !== undefined)
      .then(() => endFreshnessMeasurement(root))
      .then(() => {
        if (movedTo) return;
        process.stderr.write(
          `[CodeGraph MCP] Stepped aside for the rebuild of ${root}: no index handle or writer lock held; calls ` +
          'that name it answer that the index is being rebuilt, and the first one after the rebuild reopens it.\n'
        );
      }, (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[CodeGraph MCP] Closing ${root} for its rebuild did not finish cleanly: ${msg}\n`);
      })
      .finally(() => { this.projectsAside.delete(root); });
  }

  /**
   * Step aside for a rebuild of `root`. A handler that answers every call for
   * the project with "the index is being rebuilt" takes over at once; calls
   * already running finish on the old one, against the old index. Then every
   * SQLite handle on the project closes — the default project, the projects
   * opened by `projectPath`, the query pool's read connections, the change
   * count of `codegraph_status` — and the writer slot is released, which is
   * what `codegraph index` waits for: on Windows one handle left open makes
   * its delete of the database fail. The engine comes back once the rebuild
   * is over ({@link returnAfterRebuild}).
   */
  private stepAside(root: string, movedTo?: string): void {
    const previous = this.toolHandler;
    const fenced = this.makeToolHandler();
    fenced.setRebuildFence(root, movedTo !== undefined);
    this.toolHandler = fenced;
    // Read before anything is released: the slot to take again on the way
    // back, in the mode this process held it (`direct` or `fallback`).
    // By the open database's folder: the project may resolve to another by now.
    const slot = this.cg ? path.join(this.cg.getDataDir(), 'writer.pid') : getWriterPidPath(root);
    let writerMode: string | null = null;
    try {
      const held = readWriterLockAt(slot);
      if (held && held.pid === process.pid) writerMode = held.mode;
    } catch { /* unreadable: hold none */ }
    const wasOpen = this.cg !== null || this.initPromise !== null;
    process.stderr.write(movedTo
      ? `[CodeGraph MCP] The index of ${root} is now in ${movedTo}: closing the one that is open and opening that one.\n`
      : `[CodeGraph MCP] \`codegraph index\` is rebuilding ${root}: stepping aside (closing the index` +
        `${writerMode ? ' and releasing the writer lock' : ''}) until it finishes.\n`
    );
    const handover: RebuildHandover = { root, movedTo, phase: 'closing', closed: Promise.resolve() };
    this.handover = handover;
    handover.closed = this.closeForRebuild(previous, root, slot).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] Stepping aside for the rebuild of ${root} did not close everything cleanly: ${msg}\n`);
    });
    void handover.closed
      .then(() => this.returnAfterRebuild(handover, writerMode, wasOpen))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[CodeGraph MCP] Coming back after the rebuild of ${root} failed: ${msg}\n`);
        // Never stay fenced: the next call opens the project the usual way.
        if (this.handover === handover) {
          this.toolHandler.setRebuildFence(null);
          this.handover = null;
        }
      });
  }

  private releaseOwnWriterLock(): void {
    if (this.writerLockPath) releaseWriterLockAt(this.writerLockPath);
    this.writerLockPath = null;
    this.writerLockRoot = null;
  }

  private releaseReturnedWriterLock(): void {
    if (this.returnedWriterPath) releaseWriterLockAt(this.returnedWriterPath);
    this.returnedWriterPath = null;
  }

  /** Close every handle this engine holds on `root`'s index and release its writer slot. */
  private async closeForRebuild(previous: ToolHandler, root: string, slot: string): Promise<void> {
    // An open still in flight finishes first (it closes what it opened if it
    // sees this step aside), so nothing opens behind the closing below.
    if (this.initPromise) await this.initPromise.catch(() => { /* logged by doInitialize */ });
    // No new syncs: the watcher stops first. One already running finishes
    // before its project closes (the lease waits for it).
    this.cg?.unwatch();
    // Calls already running finish on the old handler, against the old index;
    // then it releases every project it opened by `projectPath`.
    await previous.closeAll();
    // No call is on the pool any more, so stopping it cuts none off (it
    // answers what it still has in flight with an error).
    previous.setQueryPool(null);
    const pool = this.queryPool;
    this.queryPool = null;
    await Promise.all([pool ? pool.destroy() : Promise.resolve(), endFreshnessMeasurements()]);
    if (this.defaultLease) {
      await this.defaultLease.release();
    } else if (this.cg) {
      const cg = this.cg;
      cg.unwatch();
      while (cg.isIndexing()) await new Promise((resolve) => setTimeout(resolve, 25));
      cg.close();
    }
    this.defaultLease = null;
    this.cg = null;
    this.watcherStarted = false;
    // The lease released a slot it owned; this covers the one a direct-mode
    // server or a fallback engine took for itself. Only ever this process's.
    releaseWriterLockAt(slot);
    if (this.writerLockRoot === root && this.writerLockPath) releaseWriterLockAt(this.writerLockPath);
    this.releaseReturnedWriterLock();
  }

  /**
   * Come back once the rebuild of `root` is over: when neither its rebuild
   * lock nor the writer lock it holds while indexing names a live process. A
   * rebuild killed halfway leaves both naming a dead one, which counts as over
   * (the next `codegraph index` clears the files; this never deletes them, so
   * it can never delete a new rebuild's lock). The writer slot is taken back in
   * the mode it was held and the rebuild checked for once more — a second
   * rebuild that started meanwhile gets the slot back — then the project
   * reopens through the usual open: the catch-up sync and the watcher, the
   * query pool, and the fence lifted. What the rebuild left is what reopens: a
   * finished index, or what a failed or killed one wrote, which the catch-up
   * then reconciles with the files on disk; stderr says which.
   */
  private async returnAfterRebuild(handover: RebuildHandover, writerMode: string | null, wasOpen: boolean): Promise<void> {
    const { root } = handover;
    const sleep = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, REBUILD_POLL_MS).unref(); });
    if (this.closed || this.handover !== handover) return;
    handover.phase = 'away';
    if (!handover.movedTo) {
      process.stderr.write(
        `[CodeGraph MCP] Stepped aside for the rebuild of ${root}: no index handle or writer lock held; ` +
        'calls for it answer that the index is being rebuilt.\n'
      );
    }
    for (;;) {
      if (this.closed || this.handover !== handover) return;
      if (isRebuildRunning(root)) {
        await sleep();
        continue;
      }
      // An index `uninit` removed leaves no writer to be: taking the lock
      // would make the data folder again.
      if (writerMode && isInitialized(root)) {
        const writer = tryAcquireWriterLock(root, writerMode);
        if (writer.kind === 'acquired') {
          this.returnedWriterPath = writer.pidPath;
          // A rebuild that started between the check above and this claim
          // must not find its writer coming back: let the slot go again.
          if (isRebuildRunning(root)) {
            this.releaseReturnedWriterLock();
            await sleep();
            continue;
          }
        } else if (writer.existing && writer.existing.mode !== 'rebuild') {
          process.stderr.write(
            `[CodeGraph MCP] After the rebuild of ${root} its writer lock is held by PID ${writer.existing.pid} ` +
            `(${writer.existing.mode} mode); serving the rebuilt index from here without auto-sync until it is released.\n`
          );
        }
      }
      handover.phase = 'returning';
      if (wasOpen) {
        const searchedFrom = this.searchedFrom ?? root;
        this.initPromise = this.doInitialize(root).finally(() => { this.initPromise = null; });
        await this.initPromise;
        this.noteSearchedFrom(searchedFrom);
        if (this.openAfterRebuild) {
          // A second rebuild met on the way back: still from the same path.
          this.openAfterRebuild.searchedFrom = searchedFrom;
          this.projectPath = searchedFrom;
        }
      }
      if (this.closed || this.handover !== handover) return;
      // A second rebuild that began before the reopen fenced it out: step
      // aside again for that one, still meaning to reopen.
      if (wasOpen && !this.cg && isRebuildRunning(root)) {
        handover.phase = 'away';
        this.releaseReturnedWriterLock();
        await sleep();
        continue;
      }
      break;
    }
    this.toolHandler.setRebuildFence(null);
    this.handover = null;
    let state: string | null = null;
    try { state = this.cg?.getIndexState() ?? null; } catch { state = null; }
    if (handover.movedTo) {
      process.stderr.write(this.cg
        ? `[CodeGraph MCP] Reopened the index of ${root} in ${this.cg.getDataDir()}.\n`
        : `[CodeGraph MCP] The index of ${root} did not reopen; the next call tries again.\n`);
    } else if (!wasOpen) {
      process.stderr.write(`[CodeGraph MCP] The rebuild of ${root} is over; serving it again.\n`);
    } else if (!this.cg) {
      process.stderr.write(`[CodeGraph MCP] The rebuild of ${root} is over, but its index did not reopen; the next call tries again.\n`);
    } else if (state === 'complete') {
      process.stderr.write(
        `[CodeGraph MCP] The rebuild of ${root} is over; reopened the rebuilt index` +
        `${this.opts.readOnly ? ' (to read, as before)' : ' and resumed auto-sync'}.\n`
      );
    } else {
      process.stderr.write(
        `[CodeGraph MCP] The rebuild of ${root} did not finish (index state: ${state ?? 'unknown'}); reopened what it ` +
        'left, and the catch-up sync indexes what it did not reach. Run `codegraph index` again for a full rebuild.\n'
      );
    }
  }

  /**
   * Release a project opened by `projectPath`. The pool workers' connections
   * to it, and a status change count on it, close first, before the lease lets
   * its writer slot go: no worker holds a project the main thread let go of,
   * and a rebuild waiting for that slot finds no handle left on its database
   * (on Windows one makes the rebuild's delete fail).
   */
  private releaseExplicitProject(cg: CodeGraph): void | Promise<void> {
    const lease = this.explicitProjects.get(cg);
    this.explicitProjects.delete(cg);
    let root: string | null = null;
    try { root = cg.getProjectRoot(); } catch { root = null; }
    const first: Promise<void>[] = [];
    if (root && this.queryPool) first.push(this.queryPool.releaseRoot(root).catch(() => { /* its timeout logs */ }));
    if (root && isMeasuringFreshness(root)) first.push(endFreshnessMeasurement(root).catch(() => { /* already ended */ }));
    const release = (): void | Promise<void> => (lease ? lease.release() : cg.close());
    // Nothing else holds it: released now, as before.
    if (first.length === 0) return release();
    return Promise.all(first).then(release);
  }

  /** Watch options shared by the default project and explicit projects. */
  private watchOptions(): Parameters<CodeGraph['watch']>[0] {
    // Optional override for the debounce window via env var (issue #403).
    // Useful for workspaces with bursty writes (formatter-on-save chains,
    // large generated outputs) where the 2s default fires too often. Clamped
    // to [100ms, 60s]; out-of-range / non-numeric values fall back to the
    // FileWatcher default. We log the active value so it's discoverable.
    const debounceMs = parseDebounceEnv(process.env.CODEGRAPH_WATCH_DEBOUNCE_MS);
    if (debounceMs !== undefined) {
      process.stderr.write(`[CodeGraph MCP] File watcher debounce: ${debounceMs}ms (CODEGRAPH_WATCH_DEBOUNCE_MS)\n`);
    }
    return {
      debounceMs,
      onSyncComplete: (result) => {
        if (result.filesChanged > 0) {
          process.stderr.write(
            `[CodeGraph MCP] Auto-synced ${result.filesChanged} file(s) in ${result.durationMs}ms\n`
          );
        }
      },
      onSyncError: (err) => {
        process.stderr.write(`[CodeGraph MCP] Auto-sync error: ${err.message}\n`);
      },
      onDegraded: (reason) => {
        // Live watching gave up permanently (watch-resource exhaustion or a
        // write lock held past the retry budget). Say so loudly and ONCE — the
        // graph will no longer auto-update, so a long-running MCP session must
        // not keep assuming it's fresh. The reason already names the remedy
        // (`codegraph sync` / git sync hooks).
        process.stderr.write(`[CodeGraph MCP] File watcher degraded — ${reason}\n`);
      },
    };
  }

  private noteSearchedFrom(searchFrom: string): void {
    this.searchedFrom = searchFrom;
    this.toolHandler.setDefaultProjectHint(searchFrom);
  }

  private async doInitialize(searchFrom: string): Promise<void> {
    this.noteSearchedFrom(searchFrom);

    // Up-walk first; when nothing is indexed at or above searchFrom, a bounded
    // down-scan may adopt a SINGLE indexed sub-project as the default (#1606 —
    // the workspace-container shape where only children are indexed). Zero or
    // several candidates → no default project, but SAY so (#1607): the silent
    // variant of this state read as "CodeGraph is broken" and was diagnosable
    // only by knowing to look for a missing ~/.codegraph/daemons/ entry.
    const res = resolveServerRoot(searchFrom);
    const resolvedRoot = res.root;
    this.noteRootRefusal(res.refusal);
    this.toolHandler.setDefaultMissingIndex(res.missing ?? null);
    if (!resolvedRoot) {
      // Sessions may still discover a project later via roots/list, and the
      // per-call retry re-resolves — this state is recoverable, hence stderr
      // (not a failure) + candidates surfaced through the tool-call error.
      this.projectPath = searchFrom;
      this.toolHandler.setKnownSubprojects(res.candidates, searchFrom);
      if (!res.refusal) {
        const why = res.missing ? `${res.missing} So there is` : `No index at or above ${searchFrom}:`;
        process.stderr.write(
          `[CodeGraph MCP] ${why} no default project, live sync disabled until an indexed project is accessed via projectPath.\n`
        );
      }
      if (res.candidates.length > 0) {
        const rels = res.candidates.map((c) => path.relative(searchFrom, c) || '.');
        process.stderr.write(
          `[CodeGraph MCP] Indexed sub-projects found: ${rels.join(', ')}. Pass \`projectPath\` per call, or launch with --path.\n`
        );
      }
      this.maybeStartPool(null);
      return;
    }
    if (res.viaSubScan) this.logSubprojectAdoption(searchFrom, resolvedRoot);

    this.projectPath = resolvedRoot;
    // Opening a project, and the catch-up after it, is work (#3250).
    this.workBegins();
    try {
      this.openAfterRebuild = null;
      assertNoRebuild(resolvedRoot);
      const opened = await loadCodeGraph().open(resolvedRoot, { readOnly: this.opts.readOnly });
      // Stepping aside for a rebuild that started while this opened: close it
      // here, since the step aside closes only what it finds open.
      if (this.closed || (this.handover && this.handover.phase !== 'returning')) { opened.close(); return; }
      this.cg = opened;
      this.toolHandler.setDefaultCodeGraph(this.cg);
      this.startWatching();
      this.catchUpSync();
      this.maybeStartPool(resolvedRoot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] Failed to open project at ${resolvedRoot}: ${msg}\n`);
      if (err instanceof RebuildInProgressError) {
        this.openAfterRebuild = { root: resolvedRoot, searchedFrom: searchFrom };
        // What a session without a path of its own retries from.
        this.projectPath = searchFrom;
      }
      // The agent otherwise hears only "no project loaded" (#995).
      this.toolHandler.setDefaultOpenFailure(reportableOpenFailure(err));
    }
  }

  /**
   * Record why the default project is refused (a sensitive folder, #2929's
   * guard), or clear that. Tool calls without a projectPath say why there is
   * no default project, and stderr says it once per reason, since every such
   * call re-resolves.
   */
  private noteRootRefusal(refusal: string | null): void {
    this.toolHandler.setDefaultRootRefusal(refusal);
    if (!refusal || refusal === this.loggedRootRefusal) return;
    this.loggedRootRefusal = refusal;
    process.stderr.write(
      `[CodeGraph MCP] ${refusal} — no default project, live sync disabled. Tool calls can still pass projectPath for a project elsewhere.\n`
    );
  }

  /** One stderr line when the default project came from the down-scan (#1606). */
  private logSubprojectAdoption(searchFrom: string, root: string): void {
    const rel = path.relative(searchFrom, root) || root;
    process.stderr.write(
      `[CodeGraph MCP] No .codegraph/ at ${searchFrom}; adopted the single indexed sub-project ${rel} as the default project.\n`
    );
  }

  /**
   * Start file watching on the active CodeGraph instance. Idempotent — the
   * watcher is per-engine, not per-session, which is why the daemon path
   * collapses N inotify sets to one. The wording of the disabled-reason log
   * exactly matches the prior in-tree implementation so log-driven dashboards
   * keep working.
   */
  private startWatching(): void {
    if (this.opts.readOnly || !this.cg || this.watcherStarted || !this.opts.watch) return;

    const opened = this.cg;
    this.defaultLease = acquireProject(opened.getProjectRoot(), () => opened, this.watchOptions());
    this.cg = this.defaultLease.cg;
    if (this.cg !== opened) opened.close();
    this.toolHandler.setDefaultCodeGraph(this.cg);
    this.watcherStarted = true;
  }

  /**
   * Reconcile the index with the current filesystem once, right after open —
   * catches edits, adds, deletes, and `git pull`/`checkout` changes made while
   * no watcher was running. Runs in the background, but the returned promise
   * is pushed into the ToolHandler as a one-shot gate so the *first* tool
   * call awaits completion before serving (without this, a tool call that
   * races past sync returns rows for files that no longer exist on disk —
   * and the per-file staleness banner can't help because `getPendingFiles()`
   * is populated by the watcher, not by catch-up).
   */
  private catchUpSync(afterReopen = false): void {
    const cg = this.cg;
    if (!cg || this.opts.readOnly) return;
    // The lease's gate is the startup reconcile and stays settled once caught
    // up; a database reopened after a rebuild (#1902) needs a sync of its own.
    if (this.defaultLease && !afterReopen) {
      const gate = this.defaultLease.ready();
      this.catchingUp = gate;
      void gate.finally(() => { if (this.catchingUp === gate) this.catchingUp = null; });
      this.toolHandler.setCatchUpGate(gate);
      return;
    }
    const p = cg
      .sync()
      .then((result) => {
        const changed = result.filesAdded + result.filesModified + result.filesRemoved;
        if (changed > 0) {
          process.stderr.write(`[CodeGraph MCP] Caught up ${changed} file(s) changed since last run\n`);
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[CodeGraph MCP] Catch-up sync failed: ${msg}\n`);
      });
    this.toolHandler.setCatchUpGate(p);
  }
}

/**
 * Parse and clamp the CODEGRAPH_WATCH_DEBOUNCE_MS env override.
 *
 * Issue #403: workspaces with bursty writes (formatter-on-save, multi-file
 * refactors) sometimes want a longer quiet window before sync. Returns
 * `undefined` for unset / empty / non-numeric / out-of-range values so the
 * FileWatcher default (2000ms) takes over — never throws.
 *
 * Clamp range: 100ms (faster would mean a sync per keystroke) to 60s (longer
 * and the watcher feels broken). Out-of-range values are treated as "ignore
 * this misconfiguration" rather than capped, since silently capping a 0 or
 * a typoed value would mask a real config bug.
 */
export function parseDebounceEnv(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return undefined;
  if (n < 100 || n > 60000) return undefined;
  return n;
}
