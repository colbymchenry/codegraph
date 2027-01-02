/**
 * MCP proxy mode — issue #411.
 *
 * The proxy is a near-transparent stdio↔socket pipe. Once it has verified
 * the daemon's hello line (same major.minor.patch as ours), it does no
 * protocol parsing of its own: every byte the MCP host writes to the proxy's
 * stdin goes straight to the daemon socket, and every byte the daemon emits
 * goes straight to the host's stdout. Server-initiated JSON-RPC requests
 * (e.g. `roots/list`) flow through the same pipe transparently.
 *
 * Lifecycle expectations:
 *   - The proxy exits when *either* stream closes (host stdin closed →
 *     daemon socket end, or daemon-side socket close → host stdout end).
 *   - Closing the socket on the proxy side is what tells the daemon to
 *     decrement its connected-clients refcount.
 *   - On a parent-process death we can't detect via stdin close (e.g. SIGKILL
 *     of the MCP host), the proxy's PPID watchdog catches it — same logic
 *     the direct-mode server uses; see issue #277.
 */

import * as fs from 'fs';
import * as net from 'net';
import { pathToFileURL } from 'url';
import { findNearestCodeGraphRoot } from '../directory';
import { HOST_PPID_ENV } from '../extraction/wasm-runtime-flags';
import { DaemonClientHello, DaemonHello, MAX_HELLO_LINE_BYTES } from './daemon';
import { daemonKeyPath, daemonProofMatches, newDaemonChallenge, readDaemonKey } from './daemon-proof';
import { EARLY_PPID } from './early-ppid';
import { supervisionLostReason } from './ppid-watchdog';
import { armStartupHandshakeTimeout } from './startup-handshake';
import { treatStdinFailureAsShutdown } from './stdin-teardown';
import { treatStdoutFailureAsShutdown } from './stdout-teardown';
import { CodeGraphPackageVersion, isOlderRelease } from './version';
import {
  SERVER_INFO, LEGACY_PROTOCOL_VERSION, instructionsForClient, toolsForClient, toolCallArguments,
  TOOL_ARGUMENTS_NOT_OBJECT, discoverResult, classifyRequest, formatStatelessResult, resolveSessionProject,
} from './session';
import { SERVER_INSTRUCTIONS } from './server-instructions';
import { getStaticTools } from './tools';
import { ErrorCodes } from './transport';
import { ExploreSessionState } from './explore-session-state';
import {
  INDEX_VERSION_WARNING_PREFIX,
  IndexVersionWarningState,
} from './index-version-warning';
import { getTelemetry, ClientInfo } from '../telemetry';
import { installMainThreadWatchdog, WatchdogHandle } from './liveness-watchdog';
import type { MCPEngine } from './engine';
import { WORKER_START_SETTLE_MS } from '../worker-teardown';
import { RebuildInProgressError } from './writer-lock';

/** Default poll cadence for the PPID watchdog (same as the direct server). */
const DEFAULT_PPID_POLL_MS = 5000;

/**
 * How long a probe waits for a daemon's hello once connected. A healthy daemon
 * sends it the moment it accepts; one whose main thread is blocked accepts at
 * the OS level and never sends it.
 */
export const DAEMON_HELLO_TIMEOUT_MS = 3_000;

/**
 * How long a proxy serving in-process waits before trying the shared daemon
 * again, doubling after each miss up to the cap (#2277). Tunable through
 * `CODEGRAPH_DAEMON_RETRY_MS` (`0` turns retrying off) and
 * `CODEGRAPH_DAEMON_RETRY_MAX_MS`.
 */
const DEFAULT_DAEMON_RETRY_MS = 5_000;
const DEFAULT_DAEMON_RETRY_MAX_MS = 300_000;

/**
 * How often a daemon retry waiting for a running sync looks for its end: well
 * under the watcher's shortest debounce (100 ms), so it can't miss the gap
 * before the next one.
 */
const SYNC_END_POLL_MS = 25;

/**
 * Longest the proxy waits, once it is shutting down, for its in-process engines
 * to stop before exiting anyway. An engine's stop waits up to
 * {@link WORKER_START_SETTLE_MS} for a query worker still starting up (exiting
 * mid-start can crash the process on Windows); this bounds a stop that never
 * settles (#2311).
 */
const SHUTDOWN_BACKSTOP_MS = WORKER_START_SETTLE_MS + 5_000;

/**
 * Env var that opts INTO the "attached to shared daemon" log line. Off by
 * default: the line is benign INFO, but MCP hosts render any server stderr at
 * error level (and append an `undefined` data field), so on every session start
 * a healthy attach showed up as `[error] … undefined`. Set to `1` to surface it
 * when debugging daemon attach. (#618; approach from #640 by @mturac)
 */
const LOG_ATTACH_ENV = 'CODEGRAPH_MCP_LOG_ATTACH';

/**
 * Log a successful daemon attach — gated behind {@link LOG_ATTACH_ENV} so it is
 * silent by default (see #618). Exported for tests.
 */
export function logAttachedDaemon(socketPath: string, hello: DaemonHello): void {
  if (process.env[LOG_ATTACH_ENV] !== '1') return;
  process.stderr.write(
    `[CodeGraph MCP] Attached to shared daemon on ${socketPath} (pid ${hello.pid}, v${hello.codegraph}).\n`
  );
}

export interface ProxyResult {
  /**
   * `proxied` — successfully attached to a same-version daemon and piped
   * stdio. The proxy stays alive until either end closes.
   * `fallback-needed` — the daemon rejected us (version mismatch / unreachable
   * socket) and the caller should run the server in direct mode.
   */
  outcome: 'proxied' | 'fallback-needed';
  reason?: string;
}

/**
 * Attempt to connect to the daemon at `socketPath` and pipe stdio through it.
 *
 * Returns a promise that resolves when either:
 *   - the connection succeeded and one of stdin/socket has now closed
 *     (after which the process should exit), or
 *   - the connection failed early enough that the caller can still fall
 *     back to direct mode.
 *
 * The `expectedVersion` param defaults to the package's own version — daemon
 * and proxy MUST match exactly. Mismatch resolves with
 * `outcome: 'fallback-needed'` so the caller can transparently start its own
 * server. (We accept the cost of two concurrent servers in this case as the
 * price of never silently running a stale daemon against newer client code.)
 */
export async function runProxy(
  socketPath: string,
  expectedVersion: string = CodeGraphPackageVersion,
): Promise<ProxyResult> {
  // The same connect as every session's: the hello, the version and the
  // daemon's proof that it runs as this user, before any byte is piped.
  const socket = await connectWithHello(socketPath, expectedVersion);
  if (!socket) return { outcome: 'fallback-needed', reason: 'no daemon answered' };
  if (typeof socket === 'string') {
    return { outcome: 'fallback-needed', reason: socket === 'unproven' ? 'daemon could not prove it runs as this user' : 'version mismatch' };
  }
  startPpidWatchdog(socket);
  await pipeUntilClose(socket);
  // Host disconnected (or the daemon went away). The proxy's only job is the
  // pipe; exit now so we don't linger — process.stdin's 'data' listener would
  // otherwise keep the event loop alive and leave a zombie launcher behind.
  process.exit(0);
}

/**
 * Connect to a daemon at `socketPath`, verify its hello (exact version match),
 * then have it prove it runs as this user (see `./daemon-proof`). Returns the
 * live socket (hello and proof already consumed), null if unreachable / stale,
 * or — for a daemon of another version — `'older-version'` when it runs an older
 * release ({@link isOlderRelease}; the launcher replaces it, #2335) and
 * `'version-mismatch'` for any other version, which is left alone. A daemon of
 * this version that can't prove it is `'unproven'`: a stand-in another user put
 * where the daemon listens (the shared temp folder's socket, or on Windows a
 * pipe name anyone can take first), or this user's daemon running with another
 * home folder. The caller serves that session in-process, as for a mismatch,
 * rather than send it tool calls and put its answers in front of the agent.
 * Unlike {@link runProxy} it does NOT pipe — the caller owns the socket. Used by
 * the local-handshake proxy's background connect. `helloTimeoutMs` bounds the
 * wait for the hello, and again for the proof, so a caller with a deadline can
 * spend no more than it has.
 */
export async function connectWithHello(
  socketPath: string,
  expectedVersion: string = CodeGraphPackageVersion,
  helloTimeoutMs: number = DAEMON_HELLO_TIMEOUT_MS,
): Promise<net.Socket | 'older-version' | 'version-mismatch' | 'unproven' | null> {
  if (process.platform !== 'win32' && !fs.existsSync(socketPath)) return null;
  const socket = net.createConnection(socketPath);
  socket.setEncoding('utf8');
  // Keep an 'error' listener attached for the socket's ENTIRE life. readHelloLine
  // attaches its own and then REMOVES it on success (its cleanup()), which left a
  // window — from here until the caller attaches its onDaemonLost handler — where
  // a socket 'error' had NO listener. In Node an unhandled socket 'error' is
  // re-thrown as an uncaughtException, which the global fatal handler turns into
  // process.exit(1); to an MCP client that surfaces as a bare "Transport closed"
  // (#974). The window is rarely hit on a healthy FS but is common on flaky
  // AF_UNIX-over-DrvFs (WSL2 /mnt drives). A no-op guard makes the error
  // recoverable: the follow-up 'close' drives the caller's normal fallback.
  socket.on('error', () => { /* absorbed — see #974; 'close' drives the fallback */ });
  const hello = await readHelloLine(socket, helloTimeoutMs).catch(() => null);
  if (!hello) {
    socket.destroy();
    return null; // no daemon yet — caller should keep polling
  }
  if (hello.codegraph !== expectedVersion) {
    // A daemon IS up but it's the wrong version — definitive, not a "not yet".
    socket.destroy();
    // An older release is the launcher's to replace (#2335); it says what it did.
    if (isOlderRelease(hello.codegraph, expectedVersion)) return 'older-version';
    // Any other: don't poll; the caller serves in-process so we never run stale-vs-new.
    process.stderr.write(
      `[CodeGraph MCP] Found a daemon on ${socketPath} but version (${hello.codegraph}) ` +
      `differs from ours (${expectedVersion}); serving this session in-process.\n`
    );
    return 'version-mismatch';
  }
  // Before any byte of the session, the daemon proves it holds this user's key.
  const challenge = newDaemonChallenge();
  sendClientHello(socket, challenge);
  const proof = await readProofLine(socket, helloTimeoutMs).catch(() => undefined);
  // Read once the proof is in: the daemon answering the first challenge makes the key.
  const key = proof === undefined ? null : readDaemonKey();
  if (!key || !daemonProofMatches(key, challenge, socketPath, proof)) {
    socket.destroy();
    process.stderr.write(
      `[CodeGraph MCP] The daemon on ${socketPath} could not prove it runs as this user ` +
      `(with the key in ${daemonKeyPath()}); serving this session in-process.\n`
    );
    return 'unproven';
  }
  logAttachedDaemon(socketPath, hello);
  return socket;
}

/**
 * Tell the daemon our pids right after we verify its hello, so its liveness
 * sweep can reap this client if our process dies without the socket ever
 * signalling close (the Windows named-pipe hazard behind #692). Best-effort:
 * sent before any piped bytes so it's always the daemon's first line from us,
 * and a write failure here is harmless (the daemon just falls back to the
 * socket-close lifecycle). `hostPid` mirrors the PPID watchdog: the threaded
 * host pid if set, else our own parent (the host, on a no-relaunch bundle).
 */
function sendClientHello(socket: net.Socket, challenge?: string): void {
  const clientHello: DaemonClientHello = {
    codegraph_client: 1,
    pid: process.pid,
    hostPid: parseHostPpid(process.env[HOST_PPID_ENV]) ?? EARLY_PPID,
    ...(challenge !== undefined ? { challenge } : {}),
  };
  try { socket.write(JSON.stringify(clientHello) + '\n'); } catch { /* best-effort */ }
}

type JsonRpc = Record<string, unknown>;

/** Dependencies the local-handshake proxy needs, injected by MCPServer (which
 *  owns the daemon-spawn machinery and the engine factory). */
export interface LocalHandshakeDeps {
  /** Probe (replacing a daemon of an older release, #2335) → spawn → retry →
   *  hello-verify; resolves a connected daemon socket, or null when the daemon
   *  path is genuinely unavailable (→ in-process fallback). */
  getDaemonSocket(): Promise<net.Socket | null>;
  /** Lazily create an in-process engine — used only while the daemon is
   *  unreachable, preserving the "a broken daemon never wedges a session"
   *  guarantee. Called again whenever the previous engine was retired (#2277). */
  makeEngine(): MCPEngine;
  /** Whether {@link makeEngine} would return an engine that writes. Asked while
   *  a read-only one serves: its writer may have left since. */
  canWrite?(): boolean;
  /** Project root for the fallback engine's lazy init. */
  root: string;
  /** This launcher's absolute --path, before resolving the shared index. */
  explicitProjectPath?: string;
}

/**
 * Local-handshake proxy (the cold-start fix).
 *
 * Answers `initialize` + `tools/list` from STATIC constants the instant the
 * client asks — tools register in ~process-startup time instead of waiting
 * ~600ms for the daemon to spawn+bind, which is what produced the "No such tool
 * available" race that made headless agents flail into grep/Read. Tool CALLS are
 * forwarded to the shared daemon (connected in the background); the daemon's
 * response to the forwarded `initialize` is suppressed (the client already got
 * the local one). If the daemon never comes up (version mismatch / spawn fail),
 * a lazily-created in-process engine serves the calls — so the handshake speedup
 * never costs the old fall-back-to-direct robustness.
 *
 * Serving in-process is not for the rest of the session (#2277): that engine
 * may own the project's writer lock, and no daemon can start while it does, so
 * every other session on the project would be stuck without auto-sync. The
 * proxy retries the daemon with backoff, handing the writer lock back first,
 * and proxies again once one answers.
 */
export async function runLocalHandshakeProxy(deps: LocalHandshakeDeps): Promise<void> {
  // The proxy is long-lived and can serve fallback tool calls in-process. Match
  // direct/daemon mode by killing this launcher if its main thread wedges, so an
  // MCP host retry cannot accumulate abandoned `serve --mcp` wrapper processes.
  const livenessWatchdog: WatchdogHandle | null = installMainThreadWatchdog();
  let daemonStatus: 'connecting' | 'ready' | 'failed' = 'connecting';
  let daemonSocket: net.Socket | null = null;
  let worktreeStart: string | null | undefined = deps.explicitProjectPath;
  let pendingClientRootUri: string | undefined;
  let clientInitId: unknown = undefined;   // suppress the daemon's reply to the forwarded initialize
  let clientInitLine: string | undefined;  // replayed to a daemon that comes up mid-session (#2277)
  // The host's clientInfo from initialize, kept as MCPSession keeps it. It picks
  // the tool names the local handshake says (#1267), and attributes telemetry
  // for the in-process fallback only — calls routed to the daemon are counted
  // by the daemon's own session (which receives the forwarded initialize,
  // clientInfo included), never double-counted here.
  let clientInfo: ClientInfo | undefined;
  const pending: string[] = [];            // client lines buffered until the daemon resolves
  let engine: MCPEngine | null = null;
  let engineReady: Promise<void> | null = null;
  // A writing engine was stopped to let a daemon start, and none has come up:
  // the session starts one again by itself, or nothing watches the project
  // until the next tool call.
  let engineOwed = false;
  // Calls being served in-process; the engine is only ever stopped after they finish.
  const localCalls = new Set<Promise<void>>();
  // Engines retired but not yet stopped; shutdown() waits for them too.
  const retiring = new Set<MCPEngine>();
  let shuttingDown = false;
  const retryBaseMs = parseDelayMs(process.env.CODEGRAPH_DAEMON_RETRY_MS, DEFAULT_DAEMON_RETRY_MS);
  const retryMaxMs = Math.max(retryBaseMs, parseDelayMs(process.env.CODEGRAPH_DAEMON_RETRY_MAX_MS, DEFAULT_DAEMON_RETRY_MAX_MS));
  let retryDelayMs = retryBaseMs;
  let retryTimer: NodeJS.Timeout | null = null;
  let attachedAt = 0;
  // Requests forwarded to the daemon and not yet answered, keyed by JSON-RPC id.
  // If the daemon dies mid-session (#662 — e.g. an MCP host SIGTERM's it when a
  // new session starts), these would otherwise hang forever; we re-serve them
  // in-process so the host always gets a reply.
  const inflight = new Map<unknown, string>();
  // Explore call history for the ONE host connection this proxy serves (CG-17).
  // Only the daemon-unavailable fallback below uses it; when the daemon is up,
  // the tracking happens on the daemon's own MCPSession.
  const exploreSession = new ExploreSessionState();
  // The fallback is still one MCP client session. Keep its one-time warnings
  // local just as MCPSession does when the shared daemon is available.
  const indexVersionWarnings = new IndexVersionWarningState();
  const recordDaemonWarning = (requestLine: string | undefined, response: JsonRpc): void => {
    if (!requestLine) return;
    const result = response.result as { content?: Array<{ type?: unknown; text?: unknown }> } | undefined;
    const first = result?.content?.[0];
    if (first?.type !== 'text' || typeof first.text !== 'string') return;
    if (!first.text.startsWith(INDEX_VERSION_WARNING_PREFIX)) return;

    let request: JsonRpc;
    try { request = JSON.parse(requestLine) as JsonRpc; } catch { return; }
    const params = request.params as {
      arguments?: { projectPath?: unknown };
    } | undefined;
    const requestedPath = params?.arguments?.projectPath;
    let root = deps.root;
    if (typeof requestedPath === 'string') {
      const resolved = findNearestCodeGraphRoot(requestedPath);
      if (!resolved) return;
      root = resolved;
    }
    indexVersionWarnings.claim(root);
  };
  const trackInflight = (line: string): void => {
    try {
      const m = JSON.parse(line) as JsonRpc;
      if (m && m.id !== undefined && typeof m.method === 'string' && m.method !== 'initialize') {
        inflight.set(m.id, line);
      }
    } catch { /* unparseable — nothing we could re-serve anyway */ }
  };

  const writeClient = (obj: JsonRpc | string): void => {
    try { process.stdout.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'); } catch { /* host gone */ }
  };
  const shutdown = (): void => {
    if (shuttingDown) return; shuttingDown = true;
    try { livenessWatchdog?.stop(); } catch { /* ignore */ }
    if (retryTimer) clearTimeout(retryTimer);
    try { daemonSocket?.destroy(); } catch { /* ignore */ }
    // Exit once every engine has stopped, a retiring one included: exiting while
    // a query worker is still starting up can crash the process on Windows (see
    // QueryPool.destroy), and stopping releases the writer lock. The backstop
    // bounds a stop that never settles; it stays ref'd so the process lives
    // until one of the two exits it.
    setTimeout(() => {
      process.stderr.write(`[CodeGraph MCP] In-process engine did not stop within ${SHUTDOWN_BACKSTOP_MS}ms; exiting anyway.\n`);
      process.exit(0);
    }, SHUTDOWN_BACKSTOP_MS);
    const stopping = [engine, ...retiring].map((e) => Promise.resolve().then(() => e?.stop()));
    void Promise.allSettled(stopping).then(() => process.exit(0));
  };
  // Resolves the engine a call was started on, so a call in flight while the
  // engine is being retired still finishes on it.
  const ensureEngine = async (): Promise<MCPEngine> => {
    // shutdown() stops only the engines it can see; never start one after it.
    if (!engine && shuttingDown) throw new Error('codegraph is shutting down');
    // A read-only engine serves next to the process that keeps the index up to
    // date. Once that one is gone, nobody does: take its place.
    const writerLeft = engine !== null && !shuttingDown && deps.canWrite !== undefined && engine.isReadOnly() && deps.canWrite();
    if (!engine || writerLeft) {
      let made: MCPEngine | null = null;
      // The engine that reads can still answer when none can take its place.
      try { made = deps.makeEngine(); } catch (err) { if (!engine) throw err; }
      if (made) {
        if (engine) void retireEngine();
        engine = made;
        engineOwed = false;
        engineReady = made.ensureInitialized(deps.root).catch(() => { /* degraded */ });
      }
    }
    const current = engine!;
    await engineReady;
    return current;
  };
  // Stop the in-process engine once the calls it is serving have answered.
  // Stopping it releases the writer lock if it held one.
  const retireEngine = async (): Promise<void> => {
    const retired = engine;
    engine = null;
    engineReady = null;
    if (retired) retiring.add(retired);
    try {
      await Promise.allSettled([...localCalls]);
      try { await retired?.stop(); } catch { /* best-effort */ }
    } finally {
      if (retired) retiring.delete(retired);
    }
  };
  // Daemon-unavailable fallback: serve a client message in-process.
  const handleLocally = (line: string): Promise<void> => {
    const call = serveLocally(line);
    localCalls.add(call);
    const done = (): void => { localCalls.delete(call); };
    call.then(done, done);
    return call;
  };
  const serveLocally = async (line: string): Promise<void> => {
    let msg: JsonRpc; try { msg = JSON.parse(line) as JsonRpc; } catch { return; }
    const id = msg.id;
    if (msg.method === 'tools/call' && id !== undefined) {
      const params = (msg.params || {}) as { name: string; arguments?: unknown };
      const args = toolCallArguments(params);
      if (!args) {
        writeClient({ jsonrpc: '2.0', id, error: { code: ErrorCodes.InvalidParams, message: TOOL_ARGUMENTS_NOT_OBJECT } });
        return;
      }
      const classification = classifyRequest(msg.params);
      if ('error' in classification) {
        writeClient({ jsonrpc: '2.0', id, error: classification.error });
        return;
      }
      const modernRequest = classification.kind === 'modern' ? classification : null;
      try {
        const local = await ensureEngine();
        // Resolve the client's URI only if we actually serve a call locally.
        // It affects the warning alone. The fallback engine stays on deps.root.
        if (!modernRequest && args.projectPath == null && typeof pendingClientRootUri === 'string' && pendingClientRootUri) {
          worktreeStart = resolveSessionProject(pendingClientRootUri).worktreeStart;
          pendingClientRootUri = undefined;
        }
        const result = await local.getToolHandler().execute(
          params.name, args, modernRequest ? undefined : exploreSession, modernRequest ? undefined : indexVersionWarnings,
          { worktreeStart: modernRequest ? deps.explicitProjectPath : worktreeStart },
        );
        writeClient({ jsonrpc: '2.0', id, result: modernRequest ? formatStatelessResult(result) : result });
        getTelemetry().recordUsage('mcp_tool', params.name, !result.isError, modernRequest ? modernRequest.clientInfo : clientInfo);
      } catch (err) {
        // No engine can open the project while `codegraph index` rebuilds it.
        // Expected and brief: guidance, never a JSON-RPC error, which an agent
        // reads as the toolset being broken (#1325).
        if (err instanceof RebuildInProgressError) {
          const result = { content: [{ type: 'text', text: err.message }] };
          writeClient({ jsonrpc: '2.0', id, result: modernRequest ? formatStatelessResult(result) : result });
          return;
        }
        writeClient({ jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
      }
    } else if (msg.method === 'ping' && id !== undefined) {
      writeClient({ jsonrpc: '2.0', id, result: {} });
    } else if (id !== undefined && msg.method !== 'initialize') {
      // A request we can't serve in-process (and the daemon is gone) — answer
      // with an error rather than let the host hang on a reply that won't come.
      writeClient({ jsonrpc: '2.0', id, error: { code: -32603, message: 'CodeGraph daemon unavailable' } });
    }
    // initialize already answered locally; notifications (initialized) need no reply.
  };
  const routeToDaemon = (line: string): void => {
    if (daemonStatus === 'ready' && daemonSocket) {
      trackInflight(line);
      if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] proxy->daemon ${line.slice(0, 80)}\n`);
      try { daemonSocket.write(line.endsWith('\n') ? line : line + '\n'); } catch { /* close path */ }
    } else if (daemonStatus === 'failed') {
      void handleLocally(line);
    } else {
      if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] proxy-buffer(${daemonStatus}) ${line.slice(0, 80)}\n`);
      pending.push(line);
    }
  };

  // ---- client (stdin) ----
  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    // Nothing is served once shutdown starts: a call now could start an engine
    // shutdown() never sees, and the process exits as soon as the others stop.
    if (shuttingDown) return;
    stdinBuf += chunk;
    let idx: number;
    while ((idx = stdinBuf.indexOf('\n')) !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      if (!line) continue;
      let msg: JsonRpc; try { msg = JSON.parse(line) as JsonRpc; } catch { routeToDaemon(line); continue; }
      const classification = classifyRequest(msg.id !== undefined ? msg.params : undefined);
      if ('error' in classification) {
        writeClient({ jsonrpc: '2.0', id: msg.id, error: classification.error });
        continue;
      }
      const modernRequest = classification.kind === 'modern' ? classification : null;
      if (modernRequest && msg.method === 'initialize') {
        writeClient({ jsonrpc: '2.0', id: msg.id, error: { code: ErrorCodes.MethodNotFound, message: 'Method not found: initialize' } });
        continue;
      }
      const reply = (result: object, cacheable = false): void => {
        if (msg.id !== undefined) writeClient({ jsonrpc: '2.0', id: msg.id, result: modernRequest ? formatStatelessResult(result, cacheable) : result });
      };
      if (msg.method === 'initialize') {
        clientInitId = msg.id;
        const initParams = (msg.params ?? {}) as {
          clientInfo?: { name?: unknown; version?: unknown };
          rootUri?: string;
          workspaceFolders?: Array<{ uri: string }>;
        };
        // A client root takes precedence over --path. Otherwise forward the
        // launcher's directory to this daemon session, including on reconnect.
        pendingClientRootUri = initParams.rootUri || initParams.workspaceFolders?.[0]?.uri;
        worktreeStart = pendingClientRootUri ? undefined : deps.explicitProjectPath;
        clientInitLine = worktreeStart && worktreeStart !== deps.root
          ? JSON.stringify({ ...msg, params: { ...initParams, rootUri: pathToFileURL(worktreeStart).href } })
          : line;
        if (initParams.clientInfo) {
          clientInfo = {
            name: typeof initParams.clientInfo.name === 'string' ? initParams.clientInfo.name : undefined,
            version: typeof initParams.clientInfo.version === 'string' ? initParams.clientInfo.version : undefined,
          };
        }
        writeClient({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: LEGACY_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: instructionsForClient(SERVER_INSTRUCTIONS, clientInfo?.name) } });
        routeToDaemon(clientInitLine); // prime the daemon so it resolves the project (its reply is suppressed below)
      } else if (msg.method === 'tools/list') {
        reply({ tools: toolsForClient(getStaticTools(), (modernRequest ? modernRequest.clientInfo : clientInfo)?.name) }, true);
      } else if (msg.method === 'resources/list') {
        // Keep answering capability probes locally (#621).
        reply({ resources: [] }, true);
      } else if (msg.method === 'resources/templates/list') {
        reply({ resourceTemplates: [] }, true);
      } else if (msg.method === 'prompts/list') {
        reply({ prompts: [] }, true);
      } else if (msg.method === 'ping' && modernRequest) {
        reply({});
      } else if (msg.method === 'server/discover' && msg.id !== undefined) {
        // Reply without waiting for the daemon, including for legacy probes (#2084).
        if (modernRequest) {
          writeClient({ jsonrpc: '2.0', id: msg.id, result: discoverResult(instructionsForClient(SERVER_INSTRUCTIONS, modernRequest.clientInfo?.name)) });
        } else {
          writeClient({ jsonrpc: '2.0', id: msg.id, error: { code: ErrorCodes.MethodNotFound, message: 'Method not found: server/discover' } });
        }
      } else {
        routeToDaemon(line);
      }
    }
  });
  // Shut down when stdin ends/closes — and also on a stdin `'error'`, which a
  // socket-backed stdin (the VS Code stdio shape) can emit on client death
  // instead of a clean close; destroying the stream stops a hung fd from
  // busy-spinning the event loop (#799).
  treatStdinFailureAsShutdown(shutdown);
  // A host can also stop reading our output while it keeps stdin open and
  // stays alive: shut down the same way, which closes only this session's
  // daemon connection and stops its own engines (#2991).
  treatStdoutFailureAsShutdown(shutdown);
  startPpidWatchdogNoSocket(shutdown);
  // Backstop for a launch abandoned before any of the above can see it: killed
  // launcher + held-open pipes + reparent that beat the EARLY_PPID capture
  // (#1185). A server that never receives a single byte isn't serving anyone.
  // Armed after the stdin 'data' consumer above so no bytes are emitted while
  // only the backstop's listener exists.
  armStartupHandshakeTimeout(() => {
    process.stderr.write(
      '[CodeGraph MCP] No MCP traffic since startup; assuming an abandoned launch and shutting down (#1185). ' +
      'Tune with CODEGRAPH_STARTUP_HANDSHAKE_TIMEOUT_MS (0 disables).\n'
    );
    shutdown();
  });

  // ---- daemon connection (background) ----
  const connectDaemon = async (): Promise<net.Socket | null> => {
    let socket: net.Socket | null = null;
    try { socket = await deps.getDaemonSocket(); } catch { socket = null; }
    // `socket.destroyed`: the connect-window error guard above can absorb an
    // 'error' that already destroyed the socket before we got here (#974) — treat
    // a dead socket as "no daemon" so we cleanly fall back to the in-process engine.
    if (socket && (socket.destroyed || shuttingDown)) {
      try { socket.destroy(); } catch { /* ignore */ }
      socket = null;
    }
    return socket;
  };
  // Every buffered call binds to the engine now, so a later retirement waits for all of them.
  const serveBufferedLocally = (): void => {
    for (const line of pending.splice(0)) void handleLocally(line);
  };
  const scheduleDaemonRetry = (): void => {
    if (shuttingDown || retryTimer || retryBaseMs <= 0) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, retryMaxMs);
    retryTimer = setTimeout(() => { retryTimer = null; void retryDaemon(); }, delay);
    retryTimer.unref?.();
  };
  // A writing engine in the middle of a sync can't let go of the slot until that
  // sync ends, so retiring it then brings a daemon no sooner and only holds the
  // session's calls meanwhile. Let the sync that is running end first, for as
  // long as the longest wait between retries. The next sync is not waited for:
  // a file rewritten over and over must not keep a daemon away.
  const engineSyncEnds = async (): Promise<void> => {
    const deadline = Date.now() + retryMaxMs;
    while (!shuttingDown && Date.now() < deadline && engine && !engine.isReadOnly() && engine.isSyncing?.()) {
      await new Promise<void>((resolve) => { setTimeout(resolve, SYNC_END_POLL_MS); });
    }
  };
  const retryDaemon = async (): Promise<void> => {
    if (shuttingDown || daemonStatus !== 'failed') return;
    // While a writing engine owns writer.pid no daemon can start (#2277). Hand
    // the lock back first, once the calls it is serving have answered, and
    // buffer new calls until a daemon answers or we resume in-process. One
    // writer at a time: the engine is fully stopped before a daemon is spawned.
    await engineSyncEnds();
    if (shuttingDown) return;
    const handover = engine !== null && !engine.isReadOnly();
    if (handover) {
      daemonStatus = 'connecting';
      engineOwed = true;
      await retireEngine();
    }
    const socket = await connectDaemon();
    if (shuttingDown) return;
    if (socket) {
      process.stderr.write('[CodeGraph MCP] Shared daemon reachable; proxying this session to it instead of serving in-process.\n');
      attachDaemon(socket, true);
      engineOwed = false;
      // A read-only engine holds no lock: let its calls finish, then close it.
      if (!handover) void retireEngine();
      return;
    }
    daemonStatus = 'failed';
    serveBufferedLocally();
    // Watching resumes now, not at the next tool call. An engine that can't be
    // made at this moment (a rebuild is running) stays owed until the next retry.
    // So does a read-only engine whose writer has left (see ensureEngine).
    if (engineOwed || engine) void ensureEngine().catch(() => { /* still owed */ });
    scheduleDaemonRetry();
  };

  const attachDaemon = (socket: net.Socket, replayInitialize: boolean): void => {
    daemonSocket = socket;
    daemonStatus = 'ready';
    attachedAt = Date.now();
    let sockBuf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      sockBuf += chunk;
      let idx: number;
      while ((idx = sockBuf.indexOf('\n')) !== -1) {
        const line = sockBuf.slice(0, idx);
        sockBuf = sockBuf.slice(idx + 1);
        if (!line.trim()) continue;
        let resp: JsonRpc | null = null;
        try { resp = JSON.parse(line) as JsonRpc; } catch { /* not JSON — relay verbatim */ }
        if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] daemon->proxy ${line.slice(0, 80)}\n`);
        if (resp && resp.id !== undefined && ('result' in resp || 'error' in resp)) {
          recordDaemonWarning(inflight.get(resp.id), resp);
          inflight.delete(resp.id); // answered — no longer in flight
          // Suppress the daemon's reply to the initialize we forwarded to prime it
          // (the client already got the local handshake response).
          if (clientInitId !== undefined && resp.id === clientInitId) continue;
        }
        writeClient(line);
      }
    });
    // The daemon going away does NOT end the session (#662). An MCP host can
    // SIGTERM the shared daemon when another session starts; if we exited here,
    // this host would silently lose CodeGraph and any in-flight request would
    // hang. Instead, fall back to the in-process engine until a daemon answers
    // again, and re-serve whatever the dead daemon never answered.
    const onDaemonLost = (): void => {
      if (shuttingDown || daemonSocket !== socket) return; // host teardown, or already handled
      daemonStatus = 'failed';
      daemonSocket = null;
      try { socket.destroy(); } catch { /* ignore */ }
      process.stderr.write(
        `[CodeGraph MCP] Shared daemon connection lost; serving this session in-process (degraded), re-serving ${inflight.size} in-flight request(s).\n`
      );
      const orphaned = [...inflight.values()];
      inflight.clear();
      for (const line of orphaned) void handleLocally(line);
      // A link that stayed up past the longest wait starts the backoff over; one
      // that keeps dropping right after it attaches keeps backing off.
      if (Date.now() - attachedAt >= retryMaxMs) retryDelayMs = retryBaseMs;
      scheduleDaemonRetry();
    };
    socket.on('close', onDaemonLost);
    socket.on('error', onDaemonLost);
    // A daemon that came up mid-session has never seen this client: prime its
    // session with the client's own initialize, whose reply is suppressed
    // above like the first one.
    if (replayInitialize && clientInitLine !== undefined) {
      try { socket.write(clientInitLine + '\n'); } catch { /* close path */ }
    }
    for (const line of pending) {
      trackInflight(line);
      if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] proxy-flush ${line.slice(0, 80)}\n`);
      try { socket.write(line + '\n'); } catch { /* ignore */ }
    }
    pending.length = 0;
  };

  const socket = await connectDaemon();
  if (socket) {
    attachDaemon(socket, false);
  } else if (!shuttingDown) {
    daemonStatus = 'failed';
    process.stderr.write('[CodeGraph MCP] Shared daemon unavailable; serving this session in-process (degraded).\n');
    serveBufferedLocally();
    scheduleDaemonRetry();
  }

  await new Promise<void>(() => { /* stdin keeps the loop alive; exit via shutdown() */ });
}

/** PPID watchdog for the local-handshake proxy — same #277 logic as
 *  {@link startPpidWatchdog} but with no socket to close (the caller's shutdown
 *  handles teardown). */
function startPpidWatchdogNoSocket(onDeath: () => void): void {
  const pollMs = parsePollMs(process.env.CODEGRAPH_PPID_POLL_MS);
  if (pollMs <= 0) return;
  // Baseline from the CLI entry's earliest capture, not process.ppid here —
  // a launcher killed during our first ~100ms would otherwise leave the
  // baseline at 1 and blind the divergence check forever (#1185).
  const originalPpid = EARLY_PPID;
  const hostPpid = parseHostPpid(process.env[HOST_PPID_ENV]);
  const timer = setInterval(() => {
    const reason = supervisionLostReason({
      originalPpid,
      currentPpid: process.ppid,
      hostPpid,
      isAlive: isProcessAliveLocal,
    });
    if (reason) {
      process.stderr.write(`[CodeGraph MCP] Parent process exited (${reason}); shutting down.\n`);
      onDeath();
    }
  }, pollMs);
  timer.unref?.();
}

/**
 * Read one CRLF/LF-terminated JSON line from the socket, parse it as the
 * daemon hello, and return it. Bounded to {@link MAX_HELLO_LINE_BYTES} so a
 * malicious or broken peer can't OOM us. Times out after `timeoutMs` (3s by
 * default) — a healthy daemon sends hello immediately on accept.
 */
function readHelloLine(socket: net.Socket, timeoutMs: number = DAEMON_HELLO_TIMEOUT_MS): Promise<DaemonHello> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
    };
    const onData = (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) {
        if (buffer.length > MAX_HELLO_LINE_BYTES) {
          cleanup();
          reject(new Error('daemon hello line exceeded size limit'));
        }
        return;
      }
      const line = buffer.slice(0, idx);
      // Re-emit anything past the newline so the pipe-stage sees it.
      const tail = buffer.slice(idx + 1);
      cleanup();
      if (tail.length > 0) {
        // Push back via unshift — Node's net.Socket supports it on readable streams.
        socket.unshift(tail);
      }
      try {
        const parsed = JSON.parse(line) as DaemonHello;
        if (typeof parsed.codegraph !== 'string' || typeof parsed.pid !== 'number') {
          reject(new Error('daemon hello missing required fields'));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(new Error(`daemon hello not JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('daemon closed connection before hello')); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timed out waiting for daemon hello'));
    }, timeoutMs);
    timer.unref?.();
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/**
 * Read the daemon's answer to our client-hello's challenge: one
 * `{"codegraph_proof": …}` line (see `./daemon-proof`), the line a daemon sends
 * before the session's first byte. Resolves the proof (null from a daemon that
 * holds no key); rejects on anything else, a close, or no line within
 * `timeoutMs`. Bounded like the hello, and bytes past the line go back to the
 * stream, so the pipe that follows sees the session intact.
 */
function readProofLine(socket: net.Socket, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
    };
    const onData = (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) {
        if (buffer.length > MAX_HELLO_LINE_BYTES) {
          cleanup();
          reject(new Error('daemon proof line exceeded size limit'));
        }
        return;
      }
      const line = buffer.slice(0, idx);
      const tail = buffer.slice(idx + 1);
      cleanup();
      if (tail.length > 0) socket.unshift(tail);
      try {
        const parsed = JSON.parse(line) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object' || !('codegraph_proof' in parsed)) {
          reject(new Error('daemon sent no proof'));
          return;
        }
        resolve(parsed.codegraph_proof);
      } catch (err) {
        reject(new Error(`daemon proof not JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('daemon closed connection before its proof')); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timed out waiting for the daemon proof'));
    }, timeoutMs);
    timer.unref?.();
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/**
 * Pipe stdin → socket and socket → stdout. Resolves once either end closes
 * so the process can exit. Note: we deliberately do NOT use
 * `process.stdin.pipe(socket)` because pipe propagates 'end' onto the
 * downstream, which would close the socket prematurely if stdin happens to
 * end early — the MCP spec allows it to stay open across reconnects.
 */
function pipeUntilClose(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    let resolved = false;
    const done = () => { if (!resolved) { resolved = true; resolve(); } };

    process.stdin.on('data', (chunk) => {
      try { socket.write(chunk); } catch { /* socket may have errored — close path catches it */ }
    });
    process.stdin.on('end', () => {
      try { socket.end(); } catch { /* ignore */ }
      done();
    });
    // 'close' and 'error' both tear down: a socket-backed stdin can fail with
    // an 'error' (ECONNRESET/hangup) rather than a clean close; destroying it
    // stops a hung fd from busy-spinning the event loop (#799).
    const teardown = () => {
      try { process.stdin.destroy(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      done();
    };
    process.stdin.on('close', teardown);
    process.stdin.on('error', teardown);

    socket.on('data', (chunk) => {
      try { process.stdout.write(chunk); } catch { /* ignore */ }
    });
    socket.on('end', () => done());
    socket.on('close', () => done());
    socket.on('error', (err) => {
      process.stderr.write(`[CodeGraph MCP] daemon socket error: ${err.message}\n`);
      done();
    });
  });
}

/**
 * PPID watchdog mirroring the one in `MCPServer.start` — kills the proxy if
 * the MCP host (or its proxy of a host, see HOST_PPID_ENV) goes away without
 * closing stdin. Issue #277 documents why we can't rely on stdin EOF on
 * Linux: the parent may be SIGKILL'd and reparenting doesn't close pipes.
 *
 * The proxy's "kill" is just a socket close + process.exit — no SQLite or
 * watchers to clean up, so this is cheap.
 */
function startPpidWatchdog(socket: net.Socket): void {
  const pollMs = parsePollMs(process.env.CODEGRAPH_PPID_POLL_MS);
  if (pollMs <= 0) return;
  // Baseline from the CLI entry's earliest capture, not process.ppid here —
  // a launcher killed during our first ~100ms would otherwise leave the
  // baseline at 1 and blind the divergence check forever (#1185).
  const originalPpid = EARLY_PPID;
  const hostPpid = parseHostPpid(process.env[HOST_PPID_ENV]);
  const timer = setInterval(() => {
    const reason = supervisionLostReason({
      originalPpid,
      currentPpid: process.ppid,
      hostPpid,
      isAlive: isProcessAliveLocal,
    });
    if (reason) {
      process.stderr.write(`[CodeGraph MCP] Parent process exited (${reason}); shutting down.\n`);
      try { socket.destroy(); } catch { /* ignore */ }
      process.exit(0);
    }
  }, pollMs);
  timer.unref?.();
}

function parsePollMs(raw: string | undefined): number {
  return parseDelayMs(raw, DEFAULT_PPID_POLL_MS);
}

/** A non-negative millisecond env value; unset or malformed gives `fallback`. */
function parseDelayMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 0) return fallback;
  return Math.floor(parsed);
}

function parseHostPpid(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 1) return null;
  return parsed;
}

function isProcessAliveLocal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EPERM') return true;
    return false;
  }
}
