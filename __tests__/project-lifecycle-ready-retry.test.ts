import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import * as processBirth from '../src/mcp/process-birth';
import { acquireProject, type ProjectLease } from '../src/mcp/project-lifecycle';
import { getWriterPidPath, readWriterLock, type WriterLockInfo } from '../src/mcp/writer-lock';

const ownerPid = 2_147_483_646;
const ownerBirth = 'local-boot:1';
const reusedBirth = 'local-boot:2';
const ownBirth = 'local-boot:3';

describe('waiting for a direct writer to catch up', () => {
  let root: string;
  let lease: ProjectLease | undefined;
  let observedBirth: string | undefined;
  let settled: boolean;
  const sync = vi.fn(async () => {});
  const graph = {
    sync,
    watch: () => false,
    isIndexing: () => false,
    hasPendingIndexRecovery: () => false,
    close: () => {},
  };

  function writeOwner(overrides: Partial<WriterLockInfo> = {}): WriterLockInfo {
    const record = { pid: ownerPid, mode: 'direct', startedAt: 1, processBirth: ownerBirth, ready: false, ...overrides };
    fs.writeFileSync(getWriterPidPath(root), JSON.stringify(record));
    return record;
  }

  function waitForOwner(): Promise<void> {
    lease = acquireProject(root, () => graph as unknown as CodeGraph, {});
    return lease.ready().then(() => { settled = true; });
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ready-retry-')));
    (await CodeGraph.init(root)).close();
    lease = undefined;
    settled = false;
    sync.mockClear();
    observedBirth = ownerBirth;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal !== 0 || (pid !== ownerPid && pid !== process.pid)) {
        throw new Error('Unexpected signal in writer readiness fixture');
      }
      return true;
    });
    // Simulate births from comparable and foreign process domains on every
    // platform. Lock acquisition and the readiness loop use the real files.
    vi.spyOn(processBirth, 'processBirthDomain').mockImplementation((birth) => {
      if (typeof birth !== 'string') return undefined;
      return /^(local-boot|other-boot):[1-9]$/.exec(birth)?.[1];
    });
    vi.spyOn(processBirth, 'readProcessBirth').mockImplementation((pid) =>
      pid === ownerPid ? observedBirth : ownBirth);
  });

  afterEach(async () => {
    try {
      const released = lease?.release();
      await vi.advanceTimersByTimeAsync(50);
      await released;
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes over promptly if the owner exits and its PID is reused during the wait', async () => {
    const record = writeOwner();
    const ready = waitForOwner();
    expect(processBirth.readProcessBirth).toHaveBeenCalledWith(ownerPid);
    expect(readWriterLock(root)).toEqual(record);
    expect(sync).not.toHaveBeenCalled();

    // Signal 0 still succeeds, but now it finds a different process.
    observedBirth = reusedBirth;
    await vi.advanceTimersByTimeAsync(500);

    expect(settled).toBe(true);
    await ready;
    expect(sync).toHaveBeenCalledTimes(1);
    expect(readWriterLock(root)).toMatchObject({ pid: process.pid, ready: true });
  });
  it.each([
    { kind: 'matching', stored: ownerBirth, observed: ownerBirth },
    { kind: 'unavailable', stored: ownerBirth, observed: undefined },
    { kind: 'unrecognized', stored: 'unsupported:1', observed: reusedBirth },
    { kind: 'different-domain', stored: ownerBirth, observed: 'other-boot:2' },
    { kind: 'legacy', stored: undefined, observed: reusedBirth },
  ])('waits for a live writer with $kind birth information to publish readiness', async ({ stored, observed }) => {
    observedBirth = observed;
    const record = writeOwner({ processBirth: stored });
    const ready = waitForOwner();
    await vi.advanceTimersByTimeAsync(750);

    expect(settled).toBe(false);
    expect(sync).not.toHaveBeenCalled();
    expect(readWriterLock(root)).toEqual(record);
    expect(processBirth.readProcessBirth).toHaveBeenCalledTimes(stored === ownerBirth ? 4 : 0);

    writeOwner({ ...record, ready: true });
    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toBe(true);
    await ready;
    expect(sync).not.toHaveBeenCalled();
  });

  it('does not wait for a legacy writer with no readiness flag', async () => {
    const record = writeOwner({ processBirth: undefined, ready: undefined });
    await waitForOwner();

    expect(readWriterLock(root)).toEqual(record);
    expect(processBirth.readProcessBirth).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it('retries on the next poll when signal 0 reports that the owner has exited', async () => {
    writeOwner();
    const ready = waitForOwner();
    const kill = vi.mocked(process.kill);
    const signalZero = kill.getMockImplementation()!;
    kill.mockImplementation((pid, signal) => {
      if (pid === ownerPid && signal === 0) throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
      return signalZero(pid, signal);
    });

    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toBe(true);
    await ready;
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('re-reads a replacement lease before retrying acquisition', async () => {
    const record = writeOwner();
    const ready = waitForOwner();
    const replacement = { ...record, startedAt: 2, processBirth: reusedBirth };
    const birth = vi.mocked(processBirth.readProcessBirth);
    birth.mockImplementationOnce(() => {
      // The reader is checking the old record while the new writer publishes
      // its own lease under the same PID.
      writeOwner(replacement);
      return reusedBirth;
    });
    observedBirth = reusedBirth;
    await vi.advanceTimersByTimeAsync(500);

    expect(readWriterLock(root)).toEqual(replacement);
    expect(settled).toBe(false);
    expect(sync).not.toHaveBeenCalled();

    writeOwner({ ...replacement, ready: true });
    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toBe(true);
    await ready;
    expect(sync).not.toHaveBeenCalled();
  });

  it('ends the original wait when retries cannot clear a stale lease', async () => {
    const record = writeOwner();
    const ready = waitForOwner();
    const guard = `${getWriterPidPath(root)}.break`;
    fs.writeFileSync(guard, `${ownerPid}:foreign`);
    observedBirth = reusedBirth;

    await vi.advanceTimersByTimeAsync(29_975);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(true);
    await ready;
    // One lookup at the start and at most two per 250 ms probe and retry.
    const probes = vi.mocked(processBirth.readProcessBirth).mock.calls.length;
    expect(probes).toBeGreaterThan(1);
    expect(probes).toBeLessThanOrEqual(241);
    expect(sync).not.toHaveBeenCalled();
    expect(readWriterLock(root)).toEqual(record);
  });

  it('retires without acquiring when the last lease is released during a poll', async () => {
    const record = writeOwner();
    const ready = waitForOwner();
    observedBirth = reusedBirth;
    await vi.advanceTimersByTimeAsync(240);
    const released = lease?.release();

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    await ready;
    await released;
    expect(processBirth.readProcessBirth).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
    expect(readWriterLock(root)).toEqual(record);
  });
});
