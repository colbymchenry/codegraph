/** Exact CLI-parity change count, isolated from the MCP transport event loop. */
import { parentPort, workerData } from 'worker_threads';
import { collectBeforeExit } from '../worker-teardown';
import type { PendingChangeCounts } from './index-freshness';
import { rebuildBlocksFreshness } from './writer-lock';

if (parentPort) {
  const port = parentPort;
  let counts: PendingChangeCounts | null = null;
  try {
    const CodeGraph = (require('../index') as typeof import('../index')).default;
    // Loaded: from here on the owner may terminate this worker. Ending it while
    // it loads those modules can crash the process on Windows (worker-teardown.ts).
    port.postMessage({ type: 'loaded' });
    const { root } = workerData as { root: string };
    if (!rebuildBlocksFreshness(root)) {
      // A rebuild can start after the lease check. Leave SQLite and the index
      // directory alone even in that window. Never converted here: the owner
      // may terminate this thread at any moment, so an index of an earlier
      // release is read as it is.
      const cg = CodeGraph.openSync(root, { readOnly: true, readOldLayout: true, deferIndexRecovery: true, repairGitignore: false });
      try {
        const changes = cg.getChangedFiles();
        counts = {
          added: changes.added.length,
          modified: changes.modified.length,
          removed: changes.removed.length,
        };
      } finally {
        cg.close();
      }
      if (rebuildBlocksFreshness(root)) counts = null;
    }
  } catch {
    // A failed or timed-out measurement must never masquerade as zero changes.
    counts = null;
  }
  // The owner terminates this worker on the answer: no GC marking in flight then.
  collectBeforeExit();
  port.postMessage({ type: 'counts', counts });
}
