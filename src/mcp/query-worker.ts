/**
 * Query worker thread — issue: concurrent MCP tool calls starve the daemon.
 *
 * The shared daemon serves every session on ONE event loop with synchronous
 * `node:sqlite`. `codegraph_explore` is CPU-heavy (FTS + RWR/personalized-
 * PageRank + impact + output building) stitched together by microtask `await`s,
 * so N concurrent explores keep the microtask queue continuously full and
 * starve the macrotask phases — timers AND socket I/O. The transport freezes:
 * no response flushes, no request is read, until the whole batch drains. With
 * ~10 subagents that routinely exceeds the MCP client's request timeout.
 *
 * This worker moves the heavy read-tool dispatch OFF the daemon's main loop.
 * Each worker owns its OWN read connection (node:sqlite WAL allows N concurrent
 * readers across connections — verified: a worker reader sees the main writer's
 * committed catch-up/watcher writes), so {@link QueryPool} runs N tool calls in
 * true parallel up to core count while the main loop stays free for the MCP
 * transport. The worker runs {@link ToolHandler.executeReadTool} — validation +
 * dispatch + error classification — and returns the raw {@link ToolResult}; the
 * MAIN thread keeps the catch-up gate, the watcher-state notices (staleness /
 * worktree), `codegraph_status`, and telemetry, none of which a watcher-less
 * read connection can answer.
 */

import { parentPort, workerData } from 'worker_threads';
import type { ToolResult } from './tools';
import { collectBeforeExit } from '../worker-teardown';
import { assertInstallUnchangedBeforeLoad } from './version';

interface WorkerInit {
  root: string | null;
}

interface CallMessage {
  type: 'call';
  id: number;
  toolName: string;
  args: Record<string, unknown>;
}

/** The pool retiring this idle worker: close everything and exit. */
interface CloseMessage {
  type: 'close';
}

/** The pool keeping this idle worker: give back what it can, and say what is left. */
interface TrimMessage {
  type: 'trim';
}

/**
 * The pool letting a `projectPath` project go (the main thread released it, or
 * `codegraph index` is rebuilding it): close this worker's connection to it,
 * then say so.
 */
interface ReleaseMessage {
  type: 'release';
  id: number;
  root: string;
}

// Mirror the engine's lazy-require of the heavy CodeGraph + tools chain. This
// module is only ever loaded as a Worker, so the require runs once on spawn.
const loadCodeGraph = (): typeof import('../index').default => {
  const resolved = require.resolve('../index');
  assertInstallUnchangedBeforeLoad(resolved);
  return (require(resolved) as typeof import('../index')).default;
};
const loadToolHandler = (): typeof import('./tools').ToolHandler =>
  (require('./tools') as typeof import('./tools')).ToolHandler;

if (parentPort) {
  const port = parentPort;
  const { root } = workerData as WorkerInit;

  // Open the default project's READ connection once, if present. Other repos are
  // opened lazily on first cross-project (projectPath) call by the ToolHandler's
  // own per-handler cache. openSync does not start a watcher — workers are pure
  // readers; the single watcher/writer stays on the daemon's main thread.
  //
  // Read-only, both of them (#3286). A writable open migrates the schema,
  // rebuilds the search table and the indexes an interrupted bulk load left
  // out, and truncates an oversized WAL: the writer's work, which a concurrent
  // reader must leave to it (#1963). The main thread is that writer. It opens
  // every project before it sends a call here, the default one and each
  // `projectPath`, so by now the repairs are done, or under way on the thread
  // that owns them. A worker that started in the middle of the writer's bulk
  // load used to find the search triggers gone and "repair" them itself.
  const openToRead = (projectRoot: string): import('../index').default =>
    loadCodeGraph().openSync(projectRoot, { readOnly: true });
  let cg: import('../index').default | null = null;
  let handler: InstanceType<typeof import('./tools').ToolHandler> | null = null;
  let initError: string | null = null;
  try {
    cg = root ? openToRead(root) : null;
    handler = new (loadToolHandler())(cg);
    handler.setProjectLifecycle({
      open: (projectRoot) => openToRead(projectRoot),
      // No watcher and no catch-up here: the main thread ran both before the call.
      activate: async () => {},
      release: (project) => { project.close(); },
    });
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }

  // Tell the pool we're up. `ok:false` lets the pool count a hard open failure
  // against its crash budget (→ fall back to in-process) without hanging.
  port.postMessage({ type: 'ready', ok: initError === null, error: initError });

  port.on('message', (msg: CallMessage | CloseMessage | TrimMessage | ReleaseMessage) => {
    if (msg?.type === 'release') {
      const done = (): void => { port.postMessage({ type: 'released', id: msg.id }); };
      if (!handler) done();
      else void handler.releaseProject(msg.root).then(done, done);
      return;
    }
    if (msg?.type === 'close') {
      try {
        void handler?.closeAll(); // projects opened through projectPath
      } catch { /* already closed */ }
      try {
        cg?.close();
      } catch { /* already closed */ }
      // No GC marking in flight when the thread ends (worker-teardown.ts).
      collectBeforeExit();
      process.exit(0);
    }
    if (msg?.type === 'trim') {
      try {
        handler?.releaseIdleMemory();
      } catch { /* a worker that can't let go still serves */ }
      // This thread's own heap and buffers: `rss` is the whole process's.
      const { heapUsed, external } = process.memoryUsage();
      port.postMessage({ type: 'trimmed', heldBytes: heapUsed + external });
      return;
    }
    if (!msg || msg.type !== 'call') return;
    void serve(msg);
  });

  const serve = async (msg: CallMessage): Promise<void> => {
    // Test-only crash hook so the pool's worker-recovery path is exercisable
    // deterministically. Gated behind an env flag only the suite sets — inert in
    // normal operation (and `__test_crash__` isn't a real tool name anyway).
    if (msg.toolName === '__test_crash__' && process.env.CODEGRAPH_QUERY_WORKER_ALLOW_TEST_CRASH === '1') {
      process.exit(13);
    }
    if (!handler) {
      port.postMessage({
        type: 'result',
        id: msg.id,
        result: errorResult(`codegraph worker could not open the project: ${initError}`),
      });
      return;
    }
    try {
      // executeReadTool already classifies NotIndexed/PathRefusal/internal errors
      // into a ToolResult and never throws — the catch is belt-and-suspenders.
      const result: ToolResult = await handler.executeReadTool(msg.toolName, msg.args);
      port.postMessage({ type: 'result', id: msg.id, result });
    } catch (err) {
      port.postMessage({
        type: 'result',
        id: msg.id,
        result: errorResult(err instanceof Error ? err.message : String(err)),
      });
    }
  };
}

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
