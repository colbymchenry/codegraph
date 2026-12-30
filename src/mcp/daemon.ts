/**
 * Shared MCP daemon — issue #411.
 *
 * One detached `codegraph serve --mcp` daemon process per project root,
 * accepting N concurrent MCP clients over a Unix-domain socket (or named pipe
 * on Windows). Each incoming connection gets its own {@link MCPSession}; all
 * sessions share a single {@link MCPEngine}, which means a single file watcher
 * (one inotify set), a single SQLite connection (one WAL writer), and a single
 * tree-sitter warm-up — paid once, amortized across every agent talking to the
 * project.
 *
 * Lifecycle (see also `./index.ts` and `./proxy.ts`):
 *   - The daemon is spawned **detached** (its own session/process group, stdio
 *     decoupled) by the first launcher that finds no daemon running. It is NOT
 *     a child of any MCP host, so closing one terminal / Ctrl-C'ing one session
 *     can't take it down and sever the others. That's why this process has no
 *     PPID watchdog: it deliberately outlives every individual client.
 *   - Every MCP host talks to the daemon through a thin `proxy` process (the
 *     thing the host actually spawned). The proxy keeps the #277 PPID watchdog,
 *     so a SIGKILL'd host still reaps its proxy promptly; the proxy's socket
 *     close then decrements the daemon's refcount.
 *   - When the last client disconnects the daemon lingers for
 *     `CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS` (default 300s) so back-to-back agent
 *     runs in the same project don't repay startup, then exits cleanly. This is
 *     what keeps a single-agent session from leaking a daemon forever (#277).
 *
 * What this file owns:
 *   - Listening on the daemon socket and spawning per-connection sessions.
 *   - The handshake "hello" line that lets a proxy verify it found a
 *     same-version daemon before piping any JSON-RPC through it.
 *   - The lockfile (`.codegraph/daemon.pid`) competing daemons arbitrate
 *     against — atomic `O_EXCL` create with the full record written in the same
 *     breath (no empty-file window) + cleanup on exit.
 *   - Reference counting + idle timeout.
 *   - Graceful shutdown on SIGTERM/SIGINT and idle exit.
 *
 * What this file does NOT own:
 *   - The proxy side (`./proxy.ts`).
 *   - The decision of *whether* to run as daemon at all — that's `MCPServer`.
 *   - The MCP protocol state machine — that's `./session.ts`.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { MCPEngine } from './engine';
import { MCPSession } from './session';
import { SocketTransport } from './transport';
import {
  DaemonLockInfo,
  decodeLockInfo,
  encodeLockInfo,
  getDaemonPidPath,
  getDaemonBindCandidates,
  getDaemonSocketCandidates,
  getDaemonSocketPath,
} from './daemon-paths';
import { CodeGraphPackageJsonPath, CodeGraphPackageVersion } from './version';
import { MAX_CHALLENGE_LENGTH, daemonKey, daemonProof } from './daemon-proof';
import {
  releaseWriterLockAt,
  swapWriterLock,
  tryAcquireWriterLock,
  assertNoRebuild,
  indexMovedTo,
  writerLockHeldMessage,
  type WriterLockInfo,
} from './writer-lock';
import { registerDaemon, deregisterDaemon } from './daemon-registry';

/** Default idle linger after the last client disconnects. */
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

/**
 * Hard ceiling on how long the daemon stays up with clients connected but no
 * inbound traffic. A backstop (#692): if a client's socket-close is never
 * delivered (a Windows named-pipe hazard) it stays counted forever and the
 * normal idle timer — which only arms at zero clients — never fires. A phantom
 * client sends no traffic, so bounding on inactivity reaps the daemon anyway.
 * Set generously so a real but momentarily-idle session isn't reaped mid-use.
 */
const DEFAULT_MAX_IDLE_MS = 1_800_000; // 30 min

/**
 * Windows-only shutdown backstop. On Windows, calling `process.exit()` while a
 * recursive `fs.watch` handle is still tearing down aborts the process with a
 * libuv `UV_HANDLE_CLOSING` assertion (`0xC0000409`) — reproducible whenever the
 * watched tree contains a nested repo (submodule / embedded clone), since that's
 * what keeps a watch active at shutdown. The fix is to let the event loop drain
 * so libuv finishes closing those handles, then exit naturally; this timer only
 * force-exits if some unexpected handle keeps the loop alive past the grace
 * window. Kept short so shutdown stays snappy in that fallback. See
 * `finalizeDaemonExit`.
 */
const DAEMON_SHUTDOWN_BACKSTOP_MS = 2_000;

/**
 * Finalize daemon shutdown. On POSIX, exit immediately — it's clean and fast.
 * On Windows, do NOT force an exit while watchers may still be closing (that
 * trips the libuv assertion above); instead mark success and let the loop drain
 * to a natural exit, with an UNREF'd backstop that force-exits only if a stray
 * handle would otherwise hang shutdown. Pure and platform-injected so both
 * branches are unit-testable off-Windows. Returns the backstop timer (Windows)
 * so callers/tests can clear it.
 */
export function finalizeDaemonExit(
  platform: NodeJS.Platform,
  exit: (code: number) => void,
): NodeJS.Timeout | null {
  if (platform === 'win32') {
    process.exitCode = 0;
    const backstop = setTimeout(() => exit(0), DAEMON_SHUTDOWN_BACKSTOP_MS);
    // Unref so it never keeps the loop alive: a natural drain (watchers closed,
    // nothing else pending) exits before it fires; it only fires when some other
    // handle is keeping the loop running, which is exactly when we need it.
    backstop.unref?.();
    return backstop;
  }
  exit(0);
  return null;
}

/** How often the daemon sweeps connected clients for a dead peer process (#692). */
const DEFAULT_CLIENT_SWEEP_MS = 30_000;

/** How often the daemon checks that the install it runs from is still in place (#2335). */
const DEFAULT_INSTALL_CHECK_MS = 30_000;

/** How often the daemon checks that the project it serves is still there (#3245). */
const DEFAULT_ROOT_CHECK_MS = 5_000;

/**
 * How long the project must stay gone before the daemon exits (#3245). A
 * folder on a network share or a removable drive can be out of reach for a
 * moment, and a healthy daemon that exited then would cost the next session
 * a cold start.
 */
const DEFAULT_ROOT_GONE_GRACE_MS = 30_000;

/** A missing path, as opposed to one that could not be read right now. */
function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Why the project a daemon serves is gone, or null while it is still there
 * (#3245). A git worktree removed, or a project folder deleted, under a running
 * daemon left it serving, watching and registered until its last client went
 * and the idle timeout passed. Gone means:
 * - the project folder, or its `.codegraph/` folder, no longer exists; or
 * - its lock file (`daemon.pid`) is gone or names another process. On Windows
 *   the daemon's own open database keeps `.codegraph/` from being deleted with
 *   the rest of the folder (`rd /s /q`, `git worktree remove`), but the lock
 *   file, which nothing holds open, goes; and a lock that names another
 *   process means another daemon has taken the project over.
 * Any other failure to read answers null: the next check looks again, as does
 * a lock file caught mid-write. Exported for testing.
 */
export function projectGoneReason(projectRoot: string, pidPath: string, pid: number): string | null {
  for (const dir of [projectRoot, path.dirname(pidPath)]) {
    try {
      if (!fs.statSync(dir).isDirectory()) return `${dir} is no longer a folder`;
    } catch (err) {
      return isMissing(err) ? `${dir} was removed` : null;
    }
  }
  let raw: string;
  try {
    raw = fs.readFileSync(pidPath, 'utf8');
  } catch (err) {
    return isMissing(err) ? `its lock file ${pidPath} was removed` : null;
  }
  const holder = decodeLockInfo(raw)?.pid;
  return holder === undefined || holder === pid ? null : `its lock file ${pidPath} now names pid ${holder}`;
}

/**
 * Why the install this daemon was started from no longer matches it, or null
 * while it still does. An upgrade replaces or deletes the package directory
 * under a running daemon (npm reinstalling the package, the launcher pruning
 * an old bundle), and everything the daemon loads lazily from there afterwards
 * fails — grammars among them, so every file its watcher re-indexed came out
 * empty (#2335). Such a daemon should make way for one started from the
 * current install. Any other read failure, or a package.json caught mid-write,
 * answers null: the next check looks again. Exported for testing.
 */
export function installChangedReason(packageJsonPath: string, runningVersion: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(packageJsonPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? `Install removed (${packageJsonPath} is gone)` : null;
  }
  let version: unknown;
  try {
    version = (JSON.parse(raw) as { version?: unknown } | null)?.version;
  } catch {
    return null;
  }
  return typeof version === 'string' && version !== runningVersion
    ? `Install replaced by v${version} (this daemon is v${runningVersion})`
    : null;
}

/** How long the daemon waits for the optional client-hello before proceeding without it. */
const CLIENT_HELLO_TIMEOUT_MS = 3_000;

/** Bytes/parse-window for an oversized hello line — bounded against a malicious peer. */
const MAX_HELLO_LINE_BYTES = 4096;

/**
 * Wire format for the one-shot hello line the daemon emits on every new
 * connection. Versioned with the package's own semver so a 0.9.x proxy never
 * pipes through a 0.10.x daemon (or vice-versa) — the proxy falls back to
 * direct mode on mismatch rather than risk subtle wire incompatibilities.
 */
export interface DaemonHello {
  codegraph: string; // package version (must match the proxy's own version)
  pid: number;       // daemon pid (informational; for `ps` debugging)
  socketPath: string; // echoed back so the proxy can log it
  protocol: 1;       // bump if the hello shape changes
}

/**
 * Optional reverse-handshake line a proxy sends right after it verifies the
 * daemon hello, carrying its own pids so the daemon can reap the client if its
 * process dies WITHOUT the socket ever signalling close (the Windows named-pipe
 * hazard behind #692). Entirely optional and fail-safe: a connection that never
 * sends it (a legacy/direct client) just falls back to the socket-close
 * lifecycle. The `codegraph_client` marker is what tells it apart from the
 * client's first JSON-RPC message.
 */
export interface DaemonClientHello {
  codegraph_client: 1;
  pid: number;             // the proxy process's own pid
  hostPid: number | null;  // the MCP host pid (past any launcher shim), if known
  /**
   * A fresh random string from a client that wants this user's daemon to prove
   * it is one before the client sends anything: the prompt hook and the MCP
   * proxy (#3284). The daemon answers with one `{"codegraph_proof": …}` line
   * before the session starts; a client-hello without it gets no such line.
   * See `./daemon-proof`.
   */
  challenge?: string;
}

/** What a client-hello tells the daemon about the client. */
interface ClientHelloPeers {
  pid: number | null;
  hostPid: number | null;
  challenge?: string;
}

export interface DaemonStartResult {
  /** Always-non-null for a successfully-started daemon. */
  socketPath: string;
  /** Lockfile contents as written. */
  lock: DaemonLockInfo;
}

/**
 * Run as the shared daemon for `projectRoot`. Resolves once the socket is
 * listening. The Daemon owns the socket, the engine, and the lockfile until
 * `stop()` is called or it exits on idle/signal.
 *
 * Race-safe: callers must first call `tryAcquireDaemonLock(projectRoot)` and
 * only construct a Daemon if they got the lock (`kind: 'acquired'`). The atomic
 * create/link inside the acquire helper elects one candidate. The project
 * writer lock then fences bind/ownership refresh against stale-artifact cleanup.
 */
export class Daemon {
  private server: net.Server | null = null;
  // Includes sockets waiting for the optional client hello, before a session
  // exists. server.close() waits for these too, so stop must destroy them.
  private acceptedSockets = new Set<net.Socket>();
  private clients = new Set<MCPSession>();
  /** Per-client peer pids from the optional client-hello, for the liveness sweep. */
  private clientPeers = new Map<MCPSession, { pid: number | null; hostPid: number | null }>();
  private idleTimer: NodeJS.Timeout | null = null;
  private idleTimeoutMs: number;
  private maxIdleMs: number;
  private lastActivityAt = Date.now();
  private maxIdleTimer: NodeJS.Timeout | null = null;
  private clientSweepTimer: NodeJS.Timeout | null = null;
  private installCheckTimer: NodeJS.Timeout | null = null;
  private rootCheckTimer: NodeJS.Timeout | null = null;
  /** When the project was first found gone, in the current run of checks (#3245). */
  private projectGoneSince: number | null = null;
  private rootGoneGraceMs: number;
  private engine: MCPEngine;
  private stopping = false;
  private socketPath: string;
  private pidPath: string;
  /** The `writer.pid` {@link start} took, released by this path wherever the index is by then. */
  private writerPidPath: string | null = null;
  /** The launcher holding the writer slot for this daemon, when it replaced an older one (#2335). */
  private handoverFrom: number | null;

  constructor(
    private projectRoot: string,
    opts: { idleTimeoutMs?: number; maxIdleMs?: number; handoverFrom?: number | null; rootGoneGraceMs?: number } = {},
  ) {
    this.socketPath = getDaemonSocketPath(projectRoot);
    this.pidPath = getDaemonPidPath(projectRoot);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? resolveIdleTimeoutMs();
    this.maxIdleMs = opts.maxIdleMs ?? resolveMaxIdleMs();
    this.handoverFrom = opts.handoverFrom ?? null;
    this.rootGoneGraceMs = opts.rootGoneGraceMs ?? resolveRootGoneGraceMs();
    // Daemon mode serves many concurrent clients on one event loop, so off-load
    // read-tool dispatch to a worker pool — otherwise concurrent explores
    // serialize and starve the MCP transport (clients time out). Direct mode
    // (one stdio client) leaves the pool off; `CODEGRAPH_QUERY_POOL_SIZE=0`
    // disables it here too.
    // A tool call can notice a moved index before the periodic check does, or
    // with that check off.
    this.engine = new MCPEngine({ queryPool: true, beforeToolCall: () => { this.exitIfIndexMoved(); } });
    this.engine.setProjectPathHint(projectRoot);
  }

  /**
   * Bind the socket, refresh the ownership record, kick off engine init, and
   * register signal handlers. The promise resolves once the server is listening
   * — the daemon then sticks around until idle/shutdown.
   */
  async start(): Promise<DaemonStartResult> {
    // #1740: claim the project writer lock before opening/watching so a
    // concurrent direct-mode serve --mcp cannot start a second watcher.
    try {
      assertNoRebuild(this.projectRoot);
    } catch (err) {
      this.cleanupLockfile();
      throw err;
    }
    let writer = tryAcquireWriterLock(this.projectRoot, 'daemon');
    // The launcher that stopped an older daemon has held the slot for us since
    // (#2335); take it over without letting it fall free.
    if (writer.kind === 'taken' && this.handoverFrom !== null &&
        writer.existing?.pid === this.handoverFrom && writer.existing.mode === 'handover') {
      const info: WriterLockInfo = { pid: process.pid, mode: 'daemon', startedAt: Date.now(), ready: false };
      if (swapWriterLock(this.projectRoot, this.handoverFrom, info)) {
        writer = { kind: 'acquired', pidPath: writer.pidPath, info };
        process.stderr.write(`[CodeGraph daemon] Took over the writer lock from launcher pid ${this.handoverFrom}, which stopped an older daemon.\n`);
      }
    }
    if (writer.kind === 'taken') {
      const msg = writerLockHeldMessage(writer.existing, writer.pidPath);
      process.stderr.write(`[CodeGraph daemon] ${msg}\n`);
      this.cleanupLockfile();
      throw new Error(msg);
    }
    this.writerPidPath = writer.pidPath;

    let initialLockContents: string;
    try {
      initialLockContents = fs.readFileSync(this.pidPath, 'utf8');
      if (decodeLockInfo(initialLockContents)?.pid !== process.pid) {
        throw new Error('daemon lock belongs to another process');
      }
    } catch {
      releaseWriterLockAt(writer.pidPath);
      throw new Error('Lost daemon lock ownership before startup.');
    }

    // Walk the ordered socket candidates and bind the first that works. The
    // in-project path comes first; the deterministic tmpdir path is the fallback
    // for a filesystem that can't host an AF_UNIX node at all (ExFAT/FAT external
    // volumes, some network mounts, WSL2 DrvFs → ENOTSUP/EACCES; #997, #974). The
    // `listen` closure clears a stale socket (left by a SIGKILL'd previous daemon)
    // before each attempt — safe because we hold the lockfile, so no live daemon
    // owns it; without it `listen` would wedge on EADDRINUSE.
    //
    // The in-project path is left out when other users can write to its folder
    // (#3417): the prompt hook refuses a socket there, so the daemon binds
    // where the hook accepts one. A socket an earlier daemon left in the
    // project is cleared all the same, so nobody connecting tries it first.
    const candidates = getDaemonBindCandidates(this.projectRoot);
    const every = getDaemonSocketCandidates(this.projectRoot);
    if (candidates.length < every.length) {
      try { fs.unlinkSync(every[0]!); } catch { /* not-exists is fine */ }
      process.stderr.write(
        `[CodeGraph daemon] Other users can write to ${path.dirname(every[0]!)}; binding ${candidates[0]!} instead.\n`
      );
    }
    const listen = (socketPath: string): Promise<net.Server> =>
      new Promise<net.Server>((resolve, reject) => {
        if (process.platform !== 'win32') {
          try { fs.unlinkSync(socketPath); } catch { /* not-exists is fine */ }
        }
        const server = net.createServer((socket) => this.handleConnection(socket));
        server.once('error', reject);
        server.listen(socketPath, () => {
          // POSIX: tighten permissions to user-only — the socket lives under
          // `.codegraph/` (git-ignored, maybe a shared FS) or tmpdir.
          if (process.platform !== 'win32') {
            try { fs.chmodSync(socketPath, 0o600); } catch { /* best-effort */ }
          }
          resolve(server);
        });
      });

    let bound: { server: net.Server; socketPath: string };
    try {
      bound = await bindFirstUsableSocket(candidates, listen, {
        onRelocate: (from, to, code) =>
          process.stderr.write(
            `[CodeGraph daemon] Socket ${from} unusable (${code}); relocating to ${to}.\n`
          ),
      });
    } catch (err) {
      // Every candidate failed (the last one, or a non-relocatable error like a
      // racing EADDRINUSE). We already hold the lockfile `tryAcquireDaemonLock`
      // wrote; release it and any partial sockets so the NEXT launcher doesn't
      // spin respawning us on a stale lock pointing at our now-dying pid. Then
      // re-throw so the caller (the bin's try/catch) exits this detached daemon
      // cleanly and every launcher falls back to direct mode (#974).
      this.cleanupLockfile();
      if (process.platform !== 'win32') {
        for (const candidate of candidates) {
          try { fs.unlinkSync(candidate); } catch { /* may not exist */ }
        }
      }
      throw err;
    }

    this.server = bound.server;
    // Adopt the path we ACTUALLY bound — it may be a tmpdir fallback past an
    // unusable in-project location. Everything downstream (lockfile, registry,
    // chmod, cleanup, status) keys off this real path, not the preferred guess.
    this.socketPath = bound.socketPath;

    const lock: DaemonLockInfo = {
      pid: process.pid,
      version: CodeGraphPackageVersion,
      socketPath: this.socketPath,
      startedAt: Date.now(),
    };

    // Refresh the lock on every successful bind, not only relocation. The
    // writer lock prevents stale-artifact cleanup from racing this ownership
    // check, and the exact snapshot prevents overwriting a replacement record.
    try {
      refreshDaemonLock(this.pidPath, initialLockContents, lock);
    } catch (err) {
      try { bound.server.close(); } catch { /* best-effort */ }
      this.cleanupLockfile();
      throw err;
    }

    // Engine init is deliberately backgrounded — see #172. It starts only
    // after bind and ownership refresh, so a delayed daemon that lost election
    // can never open a second watcher or writer.
    void this.engine.ensureInitialized(this.projectRoot);

    // Drop a discovery record so `codegraph list` / `stop --all` can find us.
    // Best-effort; a missing record only means list's liveness prune covers it.
    registerDaemon({ root: this.projectRoot, ...lock });

    process.stderr.write(
      `[CodeGraph daemon] Listening on ${this.socketPath} (pid ${process.pid}, v${CodeGraphPackageVersion}). Idle timeout ${this.idleTimeoutMs}ms.\n`
    );

    // No clients yet: arm the idle timer immediately so a daemon that nobody
    // ever connects to (e.g. spawned then abandoned because the launcher died)
    // doesn't pin resources forever.
    this.armIdleTimer();
    this.startLivenessTimers();

    process.on('SIGINT', () => this.stop('SIGINT'));
    process.on('SIGTERM', () => this.stop('SIGTERM'));

    return { socketPath: this.socketPath, lock };
  }

  /** Currently-connected client count. Exposed for tests / status output. */
  getClientCount(): number {
    return this.clients.size;
  }

  /** The socket path the daemon is (or will be) listening on. */
  getSocketPath(): string {
    return this.socketPath;
  }

  /** Graceful shutdown: close all sessions, the engine, and clean up the lock. */
  async stop(reason: string = 'stop'): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.maxIdleTimer) {
      clearInterval(this.maxIdleTimer);
      this.maxIdleTimer = null;
    }
    if (this.clientSweepTimer) {
      clearInterval(this.clientSweepTimer);
      this.clientSweepTimer = null;
    }
    if (this.installCheckTimer) {
      clearInterval(this.installCheckTimer);
      this.installCheckTimer = null;
    }
    if (this.rootCheckTimer) {
      clearInterval(this.rootCheckTimer);
      this.rootCheckTimer = null;
    }
    process.stderr.write(`[CodeGraph daemon] Shutting down (${reason}; clients=${this.clients.size}).\n`);
    for (const session of [...this.clients]) {
      try { session.stop(); } catch { /* best-effort */ }
    }
    this.clients.clear();
    for (const socket of this.acceptedSockets) socket.destroy();
    this.acceptedSockets.clear();
    if (this.server) {
      const closed = new Promise<void>((resolve) => this.server!.close(() => resolve()));
      // Unlinked at once, not after the engine: by then a successor may be
      // listening at this path (a temp-folder socket is the same for both).
      if (process.platform !== 'win32') {
        try { fs.unlinkSync(this.socketPath); } catch { /* may already be gone */ }
      }
      await closed;
      this.server = null;
    }
    await this.engine.stop();
    this.cleanupLockfile();
    // Only this daemon's record: one that found another daemon serving its
    // project leaves that one's record in place (#3245).
    deregisterDaemon(this.projectRoot, process.pid);
    // POSIX exits here; Windows drains first (engine.stop() above began closing
    // the file watcher, and exiting mid-teardown aborts the process). See
    // finalizeDaemonExit / DAEMON_SHUTDOWN_BACKSTOP_MS.
    finalizeDaemonExit(process.platform, (code) => process.exit(code));
  }

  private handleConnection(socket: net.Socket): void {
    if (this.stopping) { socket.destroy(); return; }
    this.acceptedSockets.add(socket);
    socket.once('close', () => this.acceptedSockets.delete(socket));
    // Hello first so the proxy can verify versions before piping any
    // application bytes. The proxy reads exactly one line, then forwards.
    const hello: DaemonHello = {
      codegraph: CodeGraphPackageVersion,
      pid: process.pid,
      socketPath: this.socketPath,
      protocol: 1,
    };
    socket.write(JSON.stringify(hello) + '\n');

    // Read the optional client-hello (proxy → daemon) to learn the client's
    // peer pids, then hand the socket to the session. Fail-safe: any problem —
    // timeout, a non-hello first line, an early close — yields null pids and we
    // fall back to the socket-close lifecycle exactly as before (#692).
    void readClientHello(socket).then(({ challenge, ...peers }) => {
      if (this.stopping || socket.destroyed) { socket.destroy(); return; }
      // A client that asked gets its proof before the session's first byte.
      if (challenge !== undefined) this.answerChallenge(socket, challenge);
      const transport = new SocketTransport(socket);
      const session = new MCPSession(transport, this.engine, {
        explicitProjectPath: this.projectRoot,
      });
      transport.onClose(() => this.dropClient(session));
      this.clients.add(session);
      this.clientPeers.set(session, peers);
      this.disarmIdleTimer();
      session.start();
      // Observe inbound bytes purely to feed the inactivity backstop — a second
      // 'data' listener that reads nothing, added AFTER the transport's so the
      // unshifted client-hello tail reaches the transport intact.
      socket.on('data', () => { this.lastActivityAt = Date.now(); });
    });
  }

  /**
   * Answer a client-hello's challenge with this user's proof (see
   * `./daemon-proof`), so the client can tell this daemon from a stand-in at
   * its socket before it sends anything. `null` when no key only this user can
   * read can be had: the client then treats this daemon as none.
   */
  private answerChallenge(socket: net.Socket, challenge: string): void {
    const key = daemonKey();
    const proof = key ? daemonProof(key, challenge, this.socketPath) : null;
    try { socket.write(JSON.stringify({ codegraph_proof: proof }) + '\n'); } catch { /* the client hung up */ }
  }

  private dropClient(session: MCPSession): void {
    if (!this.clients.delete(session)) return;
    this.clientPeers.delete(session);
    if (this.clients.size === 0) this.armIdleTimer();
  }

  private armIdleTimer(): void {
    if (this.idleTimer || this.stopping) return;
    if (this.idleTimeoutMs <= 0) return; // 0 = never idle-exit
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Last-second sanity check: if a connection landed between the timer
      // firing and now, don't exit. (setImmediate-ordering is the only way
      // this races; cheap to defend against.)
      if (this.clients.size > 0) {
        this.armIdleTimer();
        return;
      }
      void this.stop('idle timeout');
    }, this.idleTimeoutMs);
    // Don't keep the event loop alive just for this — the net.Server keeps the
    // loop alive while listening, so the timer still fires; once we stop() the
    // loop should drain naturally.
    this.idleTimer.unref?.();
  }

  private disarmIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * Defense-in-depth against a daemon that outlives its clients (#692), for the
   * cases the refcount + idle timer miss because a socket close never arrives:
   *   - **Inactivity backstop:** after `maxIdleMs` with no inbound traffic, reap
   *     the daemon — but ONLY if no connected client can be proven alive (see
   *     {@link backstopShouldExit}). This is the sole phantom class the sweep
   *     below can't catch: a client whose client-hello never arrived, so we have
   *     no pid to check.
   *   - **Liveness sweep:** drop any client whose peer process has died (per the
   *     client-hello pids), which re-arms the idle timer once the last real
   *     client is gone. Catches a dead peer within one sweep instead of waiting
   *     out the whole backstop.
   * Both timers are unref'd — the listening server keeps the loop alive, and
   * neither should hold it open on its own.
   */
  private startLivenessTimers(): void {
    if (this.maxIdleMs > 0) {
      const tick = Math.min(this.maxIdleMs, 60_000);
      this.maxIdleTimer = setInterval(() => {
        if (this.backstopShouldExit(isProcessAlive)) void this.stop('inactivity backstop');
      }, tick);
      this.maxIdleTimer.unref?.();
    }
    const sweepMs = resolveClientSweepMs();
    if (sweepMs > 0) {
      this.clientSweepTimer = setInterval(() => this.reapDeadClients(isProcessAlive), sweepMs);
      this.clientSweepTimer.unref?.();
    }
    // An install whose version could not be read at startup has nothing to
    // compare against; leave that daemon alone.
    const installMs = resolveInstallCheckMs();
    if (installMs > 0 && CodeGraphPackageVersion !== '0.0.0-unknown') {
      this.installCheckTimer = setInterval(() => { this.checkInstall(); }, installMs);
      this.installCheckTimer.unref?.();
    }
    const rootMs = resolveRootCheckMs();
    if (rootMs > 0) {
      this.rootCheckTimer = setInterval(() => { this.checkProject(); }, rootMs);
      this.rootCheckTimer.unref?.();
    }
  }

  /**
   * Exit once the index has left the folder this daemon keeps its lock and
   * socket in (see {@link indexMovedTo}), at once: the next session looks for a
   * daemon in the new folder and would start a second writer. Returns whether
   * the daemon is exiting. `CODEGRAPH_DAEMON_ROOT_CHECK_MS=0` turns off only
   * the periodic call; the one before a tool call stays.
   */
  private exitIfIndexMoved(): boolean {
    if (this.stopping) return true;
    const movedTo = indexMovedTo(this.projectRoot, path.dirname(this.pidPath));
    if (!movedTo) return false;
    process.stderr.write(`[CodeGraph daemon] The index of this project is now in ${movedTo}; exiting so the next session starts a daemon there.\n`);
    void this.stop('index relocated');
    return true;
  }

  /**
   * Exit if the index moved ({@link exitIfIndexMoved}).
   *
   * Otherwise, exit once the project this daemon serves has stayed gone for the grace
   * period (#3245; see {@link projectGoneReason}): the daemon stops watching,
   * closes the index and removes its registry record, instead of lingering
   * until its last client leaves and the idle timeout passes. A project back
   * within the grace period, like a network share that dropped out for a
   * moment, keeps it running. Returns whether the daemon is exiting. The
   * check and the clock are injected for tests; the timer passes the real ones.
   */
  checkProject(
    gone: () => string | null = () => projectGoneReason(this.projectRoot, this.pidPath, process.pid),
    now: number = Date.now(),
  ): boolean {
    if (this.stopping) return false;
    if (this.exitIfIndexMoved()) return true;
    const reason = gone();
    if (!reason) {
      this.projectGoneSince = null;
      return false;
    }
    if (this.projectGoneSince === null) {
      this.projectGoneSince = now;
      process.stderr.write(`[CodeGraph daemon] The project looks gone (${reason}); exiting if it is still gone in ${Math.round(this.rootGoneGraceMs / 1000)}s.\n`);
    }
    if (now - this.projectGoneSince < this.rootGoneGraceMs) return false;
    process.stderr.write(`[CodeGraph daemon] The project is gone (${reason}); exiting.\n`);
    void this.stop('project removed');
    return true;
  }

  /**
   * Exit once the install this daemon runs from has been upgraded or removed
   * (#2335; see {@link installChangedReason}). Its clients' proxies fall back
   * and reconnect, and the next launch starts a daemon from the current
   * install. Returns whether the daemon is exiting. The check is injected for
   * tests; the timer passes the real one.
   */
  checkInstall(
    changed: () => string | null = () => installChangedReason(CodeGraphPackageJsonPath, CodeGraphPackageVersion),
  ): boolean {
    if (this.stopping) return false;
    const reason = changed();
    if (!reason) return false;
    process.stderr.write(`[CodeGraph daemon] ${reason}; exiting so the next session starts a daemon from the current install.\n`);
    void this.stop('install changed');
    return true;
  }

  /**
   * Decide whether the inactivity backstop should reap the daemon right now.
   * Public + `isAlive`-injected for deterministic tests; the timer calls it each
   * tick with the real liveness probe.
   *
   * The backstop exists ONLY to catch a **phantom** client (#692) — one counted
   * but actually gone, whose socket-close was never delivered. It must never
   * reap a **live-but-quiet** session (connected, alive peer, just not querying):
   * doing so silently severed the shared daemon and degraded that session — and
   * any others sharing it — to an in-process engine. `lastActivityAt` only tracks
   * inbound query bytes, and MCP has no keepalive, so a genuinely-live session
   * trips the raw inactivity window after ~30 min of not being queried.
   *
   * So: once the inactivity window elapses, drop provably-dead peers (the same
   * check the periodic sweep runs), then reap the daemon only when NOT ONE
   * remaining client can be proven alive — i.e. every client left is an
   * unknown-pid connection the sweep can't verify. A single provably-alive
   * client keeps the daemon up. Has the sweep's side effect (drops dead peers).
   */
  backstopShouldExit(isAlive: (pid: number) => boolean): boolean {
    if (this.stopping || this.clients.size === 0) return false; // idle timer owns the no-client case
    if (Date.now() - this.lastActivityAt < this.maxIdleMs) return false; // still within the window
    this.reapDeadClients(isAlive);
    if (this.clients.size === 0) return false; // sweep cleared them — idle timer takes over
    const anyProvablyAlive = [...this.clients].some((session) => {
      const peers = this.clientPeers.get(session);
      return peers != null && peers.pid !== null && !peerIsDead(peers, isAlive);
    });
    return !anyProvablyAlive;
  }

  /**
   * Drop every connected client whose peer process is gone. Returns the count
   * reaped. `isAlive` is injected for testing. Clients with unknown pids (no
   * client-hello) are skipped — they rely on the socket-close path.
   */
  reapDeadClients(isAlive: (pid: number) => boolean): number {
    if (this.clients.size === 0) return 0;
    let reaped = 0;
    for (const session of [...this.clients]) {
      const peers = this.clientPeers.get(session);
      if (!peers || !peerIsDead(peers, isAlive)) continue;
      process.stderr.write(
        `[CodeGraph daemon] Reaping client with dead peer (pid ${peers.pid}); clients=${this.clients.size - 1}.\n`
      );
      try { session.stop(); } catch { /* best-effort */ }
      this.dropClient(session);
      reaped++;
    }
    return reaped;
  }

  private cleanupLockfile(): void {
    if (this.writerPidPath) releaseWriterLockAt(this.writerPidPath);
    try {
      if (fs.existsSync(this.pidPath)) {
        // Only remove if it still belongs to us — another daemon may have
        // already taken over while we were shutting down (extremely rare).
        const raw = fs.readFileSync(this.pidPath, 'utf8');
        const info = decodeLockInfo(raw);
        if (info && info.pid === process.pid) {
          fs.unlinkSync(this.pidPath);
        }
      }
    } catch { /* best-effort; we're exiting anyway */ }
  }
}

/**
 * Waits between retries of the pid-file replace on Windows, doubling to a cap:
 * eight attempts wait about 1.6s in all. Windows refuses to replace a file
 * while any handle to it is open, so an antivirus scan, an indexer, or another
 * session reading the lock can each hold it for a moment, and for longer on a
 * loaded machine (#1773). The total stays well inside a launcher's ~6s connect
 * window.
 */
const LOCK_REFRESH_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 400, 400];

/**
 * Publish the bound socket without abandoning a live daemon on a transient
 * Windows sharing violation. Keep this startup step synchronous: accepting a
 * client before ownership is refreshed could initialize an engine too early.
 * Retries wait per {@link LOCK_REFRESH_RETRY_DELAYS_MS}; permanent failures
 * still abort startup.
 */
export function refreshDaemonLock(
  pidPath: string,
  initialContents: string,
  lock: DaemonLockInfo,
  platform: NodeJS.Platform = process.platform,
): void {
  const tmpPid = `${pidPath}.${process.pid}.bound`;
  try {
    fs.writeFileSync(tmpPid, encodeLockInfo(lock), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      // A retry must never replace a record whose owner changed while waiting.
      if (fs.readFileSync(pidPath, 'utf8') !== initialContents) {
        throw new Error('Lost daemon lock ownership after binding.');
      }
      try {
        fs.renameSync(tmpPid, pidPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const delay = LOCK_REFRESH_RETRY_DELAYS_MS[attempt];
        if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || delay === undefined) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  } finally {
    try { fs.unlinkSync(tmpPid); } catch { /* renamed, or best-effort cleanup */ }
  }
}

/**
 * Result of `tryAcquireDaemonLock`. Either we got the lockfile (caller becomes
 * the daemon), or it already existed (caller should connect to the existing
 * daemon as a proxy, or — if the holder is dead — clear it and retry).
 */
export type AcquireResult =
  | { kind: 'acquired'; pidPath: string; info: DaemonLockInfo }
  | {
      kind: 'taken';
      existing: DaemonLockInfo | null;
      /** Exact record read after losing acquisition; null when it was unreadable. */
      lockContents: string | null;
      pidPath: string;
    };

/**
 * Atomically create the daemon pidfile with its full record already in place.
 * Returns either an `acquired` result (the caller is the daemon-elect and may
 * construct a {@link Daemon}) or a `taken` result.
 *
 * must-fix 1 (issue #411 review): the lockfile must appear in ONE atomic step,
 * already complete — never empty, even momentarily. The first attempt at this
 * (`O_EXCL` create then a separate `writeSync`) left a microsecond window where
 * the file existed but was empty; under concurrent daemon startup a third
 * candidate could read that empty file, decode it as `null`, and `unlink` the
 * winner's lock → two daemons (two watchers, two writers). The window was
 * normally too small to hit, but the file watcher's extra startup time made
 * concurrent daemons overlap enough to reproduce it reliably.
 *
 * The fix writes the complete record to a private temp file, then hard-links it
 * into place: `link()` is atomic AND exclusive (EEXIST if the target exists), so
 * the pidfile becomes visible in one step already containing a full record.
 * Whoever links first wins; everyone else gets EEXIST and reads a complete file.
 * There is no empty-file window at all.
 *
 * Filesystems without hard links (#997): ExFAT/FAT external volumes and some
 * network mounts can't `link()` at all — it throws ENOTSUP/EPERM, which would
 * otherwise kill the daemon before it ever reaches the socket bind. There we
 * fall back to an O_EXCL create (`acquireLockViaExclusiveOpen`): still exclusive
 * ("first writer wins"), but the full record is written through the fd in a
 * second step, so the empty-file window the link approach removed is reopened —
 * only on these filesystems, only for the microseconds between create and write
 * (far narrower than the original bug, which the file watcher's startup latency
 * widened). The race's worst case is two daemons briefly; on a single external
 * drive that's strictly better than the daemon never starting at all.
 */
export function tryAcquireDaemonLock(projectRoot: string): AcquireResult {
  const pidPath = getDaemonPidPath(projectRoot);
  // Make sure the .codegraph/ directory exists — the daemon may be the first
  // thing to touch it on a fresh-clone-but-already-initialized checkout.
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });

  const info: DaemonLockInfo = {
    pid: process.pid,
    version: CodeGraphPackageVersion,
    socketPath: getDaemonSocketPath(projectRoot),
    startedAt: Date.now(),
  };

  // Temp name is pid-scoped so racing candidates never collide on it.
  const tmp = `${pidPath}.${process.pid}.tmp`;
  let acquired = false;
  try {
    fs.writeFileSync(tmp, encodeLockInfo(info), { mode: 0o600 });
    try {
      fs.linkSync(tmp, pidPath); // atomic + exclusive (race-free; see must-fix 1)
      acquired = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        // Lost the race — another candidate already holds it. Fall through to read.
      } else {
        // link() failed for a non-conflict reason — nearly always "this filesystem
        // has no hard links" (ExFAT/FAT external volumes, some network mounts),
        // which surfaces as a DIFFERENT errno on every OS: ENOTSUP on macOS, EPERM
        // on Linux, EISDIR on Windows (#997). Enumerating them is whack-a-mole and
        // unnecessary: the `tmp` write above already proved this directory is
        // writable, so an O_EXCL create is a valid atomic+exclusive substitute. If
        // IT fails too, that's a genuine error and propagates. EEXIST ⇒ taken.
        acquired = acquireLockViaExclusiveOpen(pidPath, info);
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* temp already gone */ }
  }

  if (acquired) return { kind: 'acquired', pidPath, info };

  // Taken. Because the pidfile was link'd atomically it always holds a complete
  // record — `existing` is null only for a genuinely corrupt leftover, never a
  // mid-write race.
  let existing: DaemonLockInfo | null = null;
  let lockContents: string | null = null;
  try {
    lockContents = fs.readFileSync(pidPath, 'utf8');
    existing = decodeLockInfo(lockContents);
  } catch { /* unreadable lockfile — treat as malformed */ }
  return { kind: 'taken', existing, lockContents, pidPath };
}

/**
 * Exclusive-create the pidfile (O_CREAT|O_EXCL via the `wx` flag) and write the
 * full record through the same fd — the hard-link-free fallback used by
 * {@link tryAcquireDaemonLock} on filesystems without `link()`. Returns true if
 * we created it (acquired the lock), false on EEXIST (another candidate holds
 * it). Any other error propagates. Still exclusive, so "first writer wins" holds
 * exactly as the link path does; the only difference is the brief empty-file
 * window between create and write. Exported for testing.
 */
export function acquireLockViaExclusiveOpen(pidPath: string, info: DaemonLockInfo): boolean {
  let fd: number;
  try {
    fd = fs.openSync(pidPath, 'wx', 0o600); // O_CREAT | O_EXCL | O_WRONLY
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    fs.writeSync(fd, encodeLockInfo(info));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Remove a stale pidfile. Re-reads the file immediately before unlinking so a
 * different daemon that acquired the lock in the meantime is never disturbed.
 *
 * must-fix 1 (issue #411 review): the original unconditionally `unlink`'d,
 * which let a racing candidate delete a healthy daemon's lock. Passing
 * `expectedDeadPid` (the pid the caller believed was dead) makes the clear a
 * compare-and-delete: bail if the file now holds a different pid. By default a
 * live pid is also preserved; `allowLivePid` is reserved for callers that have
 * already disproved daemon identity with the socket hello (#1553). Returns true
 * when the stale lock is gone (or was already gone).
 */
export function clearStaleDaemonLock(
  pidPath: string,
  expectedDeadPid?: number,
  opts: { allowLivePid?: boolean; expectedLockContents?: string } = {}
): boolean {
  try {
    const raw = fs.readFileSync(pidPath, 'utf8');
    // The identity record changed after the caller inspected it. Even the same
    // PID may now advertise a newly-bound socket, so this snapshot was never
    // disproved and must not be deleted.
    if (opts.expectedLockContents !== undefined && raw !== opts.expectedLockContents) return false;
    const info = decodeLockInfo(raw);
    if (info) {
      // A different pid took over since we read it — not ours to clear.
      if (expectedDeadPid !== undefined && info.pid !== expectedDeadPid) return false;
      // PID liveness is normally sufficient. The takeover caller may override
      // it only after a failed identity handshake proves PID reuse.
      if (!opts.allowLivePid && info.pid > 0 && isProcessAlive(info.pid)) return false;
    }
    fs.unlinkSync(pidPath);
    return true;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return true; // already gone
    return false;
  }
}

/**
 * Probe whether `pid` is currently alive (signal-0). Treats EPERM as alive on
 * every platform (the process exists, it's just not ours to signal) so we never
 * mistake a live daemon for a dead one and clear its lock.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EPERM') return true; // exists, just not ours to signal
    return false;
  }
}

/**
 * The one `listen()` error we must NOT relocate past. EADDRINUSE means the path
 * is genuinely occupied — a racing daemon that legitimately owns it, or a
 * leftover node we couldn't clear (the #974 planted-dir case) — so relocating
 * would abandon a path another daemon owns; the caller instead releases its lock
 * and falls back to direct mode. EVERY OTHER bind error just means "this path
 * didn't work," almost always a filesystem that can't host an AF_UNIX node at all
 * (ExFAT/FAT, network mounts, WSL2 DrvFs), which reports a DIFFERENT errno per OS
 * (ENOTSUP macOS, EPERM Linux; #997). Enumerating the "unsupported" codes is
 * whack-a-mole, so we relocate on anything-but-conflict instead — robust and
 * self-correcting: if the deterministic tmpdir fallback ALSO fails, that error
 * propagates from the last candidate. (ENAMETOOLONG never reaches here — the
 * candidate list already routes over-long paths straight to tmpdir.)
 */
const SOCKET_BIND_CONFLICT_CODE = 'EADDRINUSE';

/**
 * Bind the first usable socket from an ordered candidate list, relocating past
 * any path that fails to bind for a non-conflict reason (see {@link
 * SOCKET_BIND_CONFLICT_CODE}). The injected `listen` does the real
 * `net.Server.listen` (and stale-socket clear); abstracted so the relocation
 * policy is unit-testable without a real unsupported filesystem. Returns the
 * server plus the path actually bound. An EADDRINUSE, or any error on the LAST
 * candidate, propagates — the caller releases the lockfile and falls back to
 * direct mode (#974). Exported for testing.
 */
export async function bindFirstUsableSocket(
  candidates: string[],
  listen: (socketPath: string) => Promise<net.Server>,
  opts: { onRelocate?: (from: string, to: string, code: string) => void } = {},
): Promise<{ server: net.Server; socketPath: string }> {
  let lastErr: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const socketPath = candidates[i]!; // i < length, so always defined
    const isLast = i === candidates.length - 1;
    try {
      const server = await listen(socketPath);
      return { server, socketPath };
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (!isLast && code !== SOCKET_BIND_CONFLICT_CODE) {
        opts.onRelocate?.(socketPath, candidates[i + 1]!, code ?? ''); // !isLast ⇒ i+1 in range
        continue;
      }
      throw err;
    }
  }
  // Only reachable with an empty candidate list — a programmer error.
  throw lastErr ?? new Error('no socket candidates to bind');
}

function resolveIdleTimeoutMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.floor(parsed);
}

function resolveMaxIdleMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_MAX_IDLE_MS;
  if (raw === undefined || raw === '') return DEFAULT_MAX_IDLE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_IDLE_MS;
  return Math.floor(parsed); // 0 disables the backstop
}

function resolveClientSweepMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_CLIENT_SWEEP_MS;
  if (raw === undefined || raw === '') return DEFAULT_CLIENT_SWEEP_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CLIENT_SWEEP_MS;
  return Math.floor(parsed); // 0 disables the sweep
}

function resolveInstallCheckMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_INSTALL_CHECK_MS;
  if (raw === undefined || raw === '') return DEFAULT_INSTALL_CHECK_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_INSTALL_CHECK_MS;
  return Math.floor(parsed); // 0 disables the check
}

/** `CODEGRAPH_DAEMON_ROOT_CHECK_MS`: how often the project's presence is checked (#3245); 0 disables it. */
function resolveRootCheckMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_ROOT_CHECK_MS;
  if (raw === undefined || raw === '') return DEFAULT_ROOT_CHECK_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ROOT_CHECK_MS;
  return Math.floor(parsed);
}

/** `CODEGRAPH_DAEMON_ROOT_GRACE_MS`: how long the project must stay gone before the daemon exits (#3245). */
function resolveRootGoneGraceMs(): number {
  const raw = process.env.CODEGRAPH_DAEMON_ROOT_GRACE_MS;
  if (raw === undefined || raw === '') return DEFAULT_ROOT_GONE_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ROOT_GONE_GRACE_MS;
  return Math.floor(parsed);
}

/**
 * Parse one client-hello line. Returns the peer pids if `line` is a well-formed
 * client-hello (carries the `codegraph_client` marker), or null otherwise — in
 * which case the caller treats the bytes as ordinary JSON-RPC.
 */
export function parseClientHelloLine(
  line: string,
): { pid: number; hostPid: number | null; challenge?: string } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const o = parsed as Record<string, unknown>;
  if (o.codegraph_client !== 1 || typeof o.pid !== 'number') return null;
  const peers: { pid: number; hostPid: number | null; challenge?: string } = {
    pid: o.pid,
    hostPid: typeof o.hostPid === 'number' ? o.hostPid : null,
  };
  if (typeof o.challenge === 'string' && o.challenge.length > 0 && o.challenge.length <= MAX_CHALLENGE_LENGTH) {
    peers.challenge = o.challenge;
  }
  return peers;
}

/**
 * A client's peer is dead when its proxy process is gone, or when its known
 * host process is gone. Unknown pid (no client-hello) is never "dead" on this
 * basis — those clients rely on the socket-close path. Exported for testing.
 */
export function peerIsDead(
  peers: { pid: number | null; hostPid: number | null },
  isAlive: (pid: number) => boolean,
): boolean {
  if (peers.pid === null) return false;
  if (!isAlive(peers.pid)) return true;
  if (peers.hostPid !== null && !isAlive(peers.hostPid)) return true;
  return false;
}

/**
 * Read the optional client-hello line a proxy sends after the daemon hello.
 * Always resolves (never rejects) — fail-safe by design, since every connection
 * funnels through here. Resolves with the peer pids when the first line is a
 * client-hello; otherwise resolves with null pids and unshifts the already-read
 * bytes so the transport parses them as the client's first JSON-RPC message(s).
 * Accumulates as Buffers and splits on the newline byte so a UTF-8 sequence
 * straddling a chunk boundary in the unshifted tail is never corrupted.
 */
function readClientHello(
  socket: net.Socket,
): Promise<ClientHelloPeers> {
  return new Promise((resolve) => {
    let chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      peers: ClientHelloPeers,
      putBack?: Buffer,
    ) => {
      if (settled) return;
      settled = true;
      // PAUSE before detaching: removing the last 'data' listener does NOT
      // stop a flowing stream, so bytes arriving (or unshifted) in the gap
      // between this handler and the session transport attaching were emitted
      // to zero listeners and silently DISCARDED — and the listener swap left
      // the socket's flow state wedged, never delivering to the new listener.
      // A proxy whose client-hello arrived glued to the initialize hit this
      // ~1-in-5 under load: the daemon answered nothing for the whole session
      // (the #662 test flake, and real dead sessions behind it). Paused, the
      // unshifted tail and any new bytes buffer; SocketTransport.start()
      // resumes explicitly.
      try { socket.pause(); } catch { /* stream already gone */ }
      socket.removeListener('data', onData);
      socket.removeListener('error', onEnd);
      socket.removeListener('close', onEnd);
      clearTimeout(timer);
      if (process.env.CODEGRAPH_MCP_DEBUG) {
        process.stderr.write(`[mcp-debug] clientHello finish pid=${String(peers.pid)} putBack=${putBack ? putBack.length : 0} flowing=${String(socket.readableFlowing)}\n`);
      }
      if (putBack && putBack.length > 0 && !socket.destroyed) {
        try { socket.unshift(putBack); } catch { /* stream already gone */ }
      }
      resolve(peers);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      chunks.push(buf);
      total += buf.length;
      const all = chunks.length === 1 ? buf : Buffer.concat(chunks, total);
      const nl = all.indexOf(0x0a); // '\n'
      if (nl === -1) {
        // No newline yet. If it's already too long to be a hello, it isn't one —
        // hand the bytes back as data; otherwise keep accumulating.
        if (total > MAX_HELLO_LINE_BYTES) finish({ pid: null, hostPid: null }, all);
        else chunks = [all];
        return;
      }
      const peers = parseClientHelloLine(all.subarray(0, nl).toString('utf8'));
      if (peers) {
        const tail = all.subarray(nl + 1);
        finish(peers, tail.length > 0 ? tail : undefined);
      } else {
        // First line is not a client-hello (legacy/direct client) — hand the
        // whole buffer back so the transport sees the message verbatim.
        finish({ pid: null, hostPid: null }, all);
      }
    };
    const onEnd = () => finish({ pid: null, hostPid: null });
    // On timeout, hand back whatever partial bytes accumulated — discarding
    // them would tear the first message the transport parses.
    const timer = setTimeout(() => {
      const partial = chunks.length === 0 ? undefined : (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total));
      finish({ pid: null, hostPid: null }, partial);
    }, CLIENT_HELLO_TIMEOUT_MS);
    timer.unref?.();
    socket.on('data', onData);
    socket.on('error', onEnd);
    socket.on('close', onEnd);
  });
}

/** Exported for test stubs that need to bound the hello-line read. */
export { MAX_HELLO_LINE_BYTES };
