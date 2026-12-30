/**
 * A server that has caught up publishes `ready: true` in `writer.pid`, and a
 * publish that did not go through is tried again.
 *
 * On Windows the rename that publishes it is refused while another process has
 * `writer.pid` open, which is what anything waiting for this server does every
 * 25 ms. The refusal used to escape as a failed catch-up, and with the
 * catch-up marked done the publish was never tried again: a second session
 * waited its whole 30 s deadline for a `ready` that never came. Here the
 * publish is made to fail the same way on every platform (a directory where it
 * writes its temporary file), then the obstacle is removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { acquireProject } from '../src/mcp/project-lifecycle';
import { getWriterPidPath, readWriterLock } from '../src/mcp/writer-lock';

/** The parts of a CodeGraph the lifecycle drives, counting catch-up syncs. */
/** The data folder of the project under test, which the graph has open. */
let dataDir = '';

function fakeGraph() {
  let calls = 0;
  return {
    get syncCalls() { return calls; },
    getDataDir: () => dataDir,
    watch: () => false,
    isWatching: () => false,
    isIndexing: () => false,
    hasPendingIndexRecovery: () => false,
    close: () => {},
    sync: async () => {
      calls++;
      return { filesAdded: 0, filesModified: 0, filesRemoved: 0, durationMs: 1 };
    },
  };
}

describe('publishing that a server has caught up', () => {
  let root: string;
  let stderr: string[];
  let obstacle: string;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ready-publish-')));
    dataDir = path.join(root, '.codegraph');
    const cg = await CodeGraph.init(root);
    cg.close();
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    // markWriterReady's own temporary file name, taken by a directory.
    obstacle = `${getWriterPidPath(root)}.${process.pid}.ready.tmp`;
    fs.mkdirSync(obstacle);
    fs.writeFileSync(path.join(obstacle, 'keep'), 'x');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('publishes on the next access when the first publish failed, without a second catch-up', async () => {
    const graph = fakeGraph();
    const lease = acquireProject(root, () => graph as unknown as CodeGraph, {});
    try {
      await lease.ready();
      expect(graph.syncCalls).toBe(1);
      expect(readWriterLock(root)).toMatchObject({ pid: process.pid, ready: false });
      // The catch-up did not fail, so nothing says it did.
      expect(stderr.join('')).not.toContain('Catch-up sync failed');

      // Still refused: still not published, still no second catch-up.
      await lease.ready();
      expect(readWriterLock(root)?.ready).toBe(false);
      expect(graph.syncCalls).toBe(1);

      fs.rmSync(obstacle, { recursive: true, force: true });
      await lease.ready();
      expect(readWriterLock(root)).toMatchObject({ pid: process.pid, ready: true });
      expect(graph.syncCalls).toBe(1);
      expect(stderr.join('')).not.toContain('Catch-up sync failed');
    } finally {
      await lease.release();
    }
  });

  it("publishes on the project's once-a-second timer, and stops trying once it has", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const graph = fakeGraph();
    const lease = acquireProject(root, () => graph as unknown as CodeGraph, {});
    try {
      await lease.ready();
      expect(readWriterLock(root)?.ready).toBe(false);

      fs.rmSync(obstacle, { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1100);
      expect(readWriterLock(root)).toMatchObject({ pid: process.pid, ready: true });
      expect(graph.syncCalls).toBe(1);

      // Published: later ticks and accesses leave the record alone. A record
      // rewritten under it stays as it is.
      const record = getWriterPidPath(root);
      const marked = fs.readFileSync(record, 'utf8').replace('"ready":true', '"ready":true,"x":1');
      fs.writeFileSync(record, marked);
      await vi.advanceTimersByTimeAsync(3000);
      await lease.ready();
      expect(fs.readFileSync(record, 'utf8')).toBe(marked);
      expect(graph.syncCalls).toBe(1);
      expect(stderr.join('')).not.toContain('Catch-up sync failed');
    } finally {
      await lease.release();
    }
  });
});
