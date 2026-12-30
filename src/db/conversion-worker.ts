/** Converts an index off the opener's event loop; see conversion.ts. */
import { parentPort, workerData } from 'worker_threads';
import { convertDatabase } from './conversion';
import { collectBeforeExit } from '../worker-teardown';

if (parentPort) {
  const port = parentPort;
  // Loaded: from here the process may exit (worker-teardown.ts).
  port.postMessage({ ready: true });
  let failed: { message: string; errcode: number } | null = null;
  try {
    const { dbPath, stop } = workerData as { dbPath: string; stop: Int32Array };
    convertDatabase(dbPath, (step) => port.postMessage({ step }), stop);
  } catch (err) {
    const { message, errcode } = err as { message?: string; errcode?: number };
    failed = { message: message ?? String(err), errcode: errcode ?? 0 };
  }
  // No GC marking in flight when the thread ends (worker-teardown.ts).
  collectBeforeExit();
  port.postMessage({ failed });
}
