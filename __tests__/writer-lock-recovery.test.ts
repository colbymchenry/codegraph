import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import {
  getWriterPidPath,
  readWriterLock,
  releaseWriterLock,
  tryAcquireWriterLock,
  type WriterAcquireResult,
} from '../src/mcp/writer-lock';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const DEAD_PID = 2147483646;
const EMPTY_FILE_AGE_MS = 10_200;

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('writer lock recovery', () => {
  let root: string;
  let pidPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-writer-recovery-'));
    pidPath = getWriterPidPath(root);
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeDeadRecord(pid: number) {
    fs.writeFileSync(pidPath, JSON.stringify({ pid, mode: 'fallback', startedAt: 0 }));
  }

  function denyOneUnlink(target: string, onRefusal?: () => void) {
    const unlinkSync = fs.unlinkSync;
    let denied = false;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === target && !denied) {
        denied = true;
        onRefusal?.();
        throw fsError('EPERM');
      }
      return unlinkSync(file);
    });
    return () => denied;
  }

  function disableHardLinks() {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw fsError('ENOTSUP'); });
  }

  it('retries stale writer takeover on the next claim after one unlink refusal', () => {
    writeDeadRecord(DEAD_PID);
    const denied = denyOneUnlink(pidPath);

    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('taken');
    expect(denied()).toBe(true);
    expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    expect(readWriterLock(root)?.pid).toBe(process.pid);
  });

  it('takes over the next dead writer immediately after one breaker unlink refusal', () => {
    writeDeadRecord(DEAD_PID);
    denyOneUnlink(`${pidPath}.break`);

    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    writeDeadRecord(DEAD_PID - 1);

    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    expect(readWriterLock(root)?.pid).toBe(process.pid);
  });

  it('removes its writer record despite one unlink refusal during release', () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const denied = denyOneUnlink(pidPath);

    releaseWriterLock(root);

    expect(denied()).toBe(true);
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it('leaves a replacement writer alone when retrying a refused release', () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    denyOneUnlink(pidPath, () => {
      fs.writeFileSync(pidPath, JSON.stringify({ pid: process.ppid, mode: 'daemon' }));
    });
    releaseWriterLock(root);
    expect(readWriterLock(root)?.pid).toBe(process.ppid);
  });

  it('immediately recovers an abandoned empty exclusive-create record without hard links', () => {
    disableHardLinks();
    fs.writeFileSync(`${pidPath}.break`, String(DEAD_PID));
    fs.writeFileSync(pidPath, '', { flag: 'wx' });
    vi.spyOn(Date, 'now').mockReturnValue(fs.statSync(pidPath).mtimeMs);

    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    expect(readWriterLock(root)?.pid).toBe(process.pid);
  });

  it('keeps a paused exclusive creator as sole writer past the old grace period', () => {
    disableHardLinks();
    const openSync = fs.openSync;
    const now = vi.spyOn(Date, 'now');
    let paused = false;
    let contender: WriterAcquireResult | undefined;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = openSync(file, flags, mode);
      if (file === pidPath && flags === 'wx' && !paused) {
        paused = true;
        expect(fs.readFileSync(pidPath, 'utf8')).toBe('');
        now.mockReturnValue(fs.statSync(pidPath).mtimeMs + EMPTY_FILE_AGE_MS);
        contender = tryAcquireWriterLock(root, 'contender');
      }
      return fd;
    });

    const creator = tryAcquireWriterLock(root, 'creator');
    expect(contender).toMatchObject({ kind: 'taken', existing: null });
    expect(creator.kind).toBe('acquired');
    expect(readWriterLock(root)?.mode).toBe('creator');
  });
});
