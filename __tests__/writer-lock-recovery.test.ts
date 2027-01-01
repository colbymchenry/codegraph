import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireWriterLockForDirect,
  acquireWriterLockForRebuild,
  getWriterPidPath,
  holdIndexForRemoval,
  markWriterReady,
  readWriterLock,
  releaseWriterLock,
  swapWriterLock,
  tryAcquireWriterLock,
  type WriterAcquireResult,
} from '../src/mcp/writer-lock';
import * as processBirth from '../src/mcp/process-birth';
import { FileLock } from '../src/utils';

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

  it.runIf(process.platform === 'linux' || process.platform === 'darwin').each(
    ['stale', 'replaced', 'unknown'] as const,
  )('rechecks a reused process ID after a busy unlink (%s)', async (state) => {
    const domain = process.platform === 'linux'
      ? 'linux:12345678-abcd-1234-9abc-123456789abc:4026531836:4026531834'
      : 'darwin:12345678-abcd-1234-9abc-123456789abc';
    const birth = domain + ':2';
    const record = { pid: process.pid, mode: 'direct', startedAt: 1, processBirth: domain + ':1' };
    const stale = JSON.stringify(record);
    const live = JSON.stringify({ ...record, processBirth: birth });
    fs.writeFileSync(pidPath, stale);
    fs.writeFileSync(path.join(path.dirname(pidPath), 'codegraph.db'), '');
    const observed = vi.spyOn(processBirth, 'readProcessBirth').mockReturnValue(birth);
    const unlink = fs.unlinkSync;
    let attempts = 0;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === pidPath && ++attempts === 1) throw fsError('EBUSY');
      return unlink(file);
    });
    const sleep = vi.fn(async () => {
      if (state === 'replaced') fs.writeFileSync(pidPath, live);
      if (state === 'unknown') observed.mockReturnValue(undefined);
    });
    const result = await acquireWriterLockForRebuild(root, 5000, undefined, { sleep });
    expect(sleep).toHaveBeenCalledTimes(1);
    if (state === 'stale') {
      expect(result.kind).toBe('acquired');
      expect(readWriterLock(root)).toMatchObject({ mode: 'rebuild', processBirth: birth });
      expect(attempts).toBe(2);
    } else {
      expect(result.kind).toBe('taken');
      expect(fs.readFileSync(pidPath, 'utf8')).toBe(state === 'replaced' ? live : stale);
      expect(attempts).toBe(1);
    }
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin').each(
    ['writer.pid', 'rebuild.pid'] as const,
  )('keeps a newer %s when ownership changes during verification', (name) => {
    const domain = process.platform === 'linux'
      ? 'linux:12345678-abcd-1234-9abc-123456789abc:4026531836:4026531834'
      : 'darwin:12345678-abcd-1234-9abc-123456789abc';
    const file = getWriterPidPath(root, name);
    const stale = { pid: process.pid, mode: 'rebuild', startedAt: 1, processBirth: domain + ':1' };
    const live = { ...stale, startedAt: 2, processBirth: domain + ':2' };
    fs.writeFileSync(file, JSON.stringify(stale));
    let observations = 0;
    vi.spyOn(processBirth, 'readProcessBirth').mockImplementation(() => {
      if (++observations === 2) {
        fs.writeFileSync(file + '.new', JSON.stringify(live));
        fs.renameSync(file + '.new', file);
      }
      return live.processBirth;
    });
    const result = tryAcquireWriterLock(root, 'rebuild', name);
    expect(observations).toBeGreaterThanOrEqual(2);
    expect(result.kind).toBe('taken');
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(live));
  });

  describe('busy writer takeover', () => {
    // A Windows reader without delete sharing can outlive the server whose
    // record it holds open. Only the unlink fails, the dead PID is readable.
    function refuseDeadWriterUnlink(count: number, code = 'EBUSY') {
      writeDeadRecord(DEAD_PID);
      const unlinkSync = fs.unlinkSync;
      let attempts = 0;
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === pidPath && ++attempts <= count) throw fsError(code);
        return unlinkSync(file);
      });
      return () => attempts;
    }

    it('waits outside the guard for a dead writer on direct startup without changing one-shot claims', async () => {
      const attempts = refuseDeadWriterUnlink(3);
      expect(tryAcquireWriterLock(root, 'direct').kind).toBe('taken');
      expect(attempts()).toBe(1);

      vi.useFakeTimers();
      try {
        const pending = acquireWriterLockForDirect(root);
        expect(attempts()).toBe(2);
        expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect((await pending).kind).toBe('acquired');
        expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'direct' });
        expect(attempts()).toBe(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('bounds direct startup when a dead writer stays busy', async () => {
      const attempts = refuseDeadWriterUnlink(Infinity);
      vi.useFakeTimers();
      try {
        const pending = acquireWriterLockForDirect(root);
        await vi.advanceTimersByTimeAsync(1000);
        expect(vi.getTimerCount()).toBe(0);
        expect((await pending).kind).toBe('taken');
        expect(attempts()).toBeGreaterThan(1);
        expect(attempts()).toBeLessThan(10);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not recreate the index directory if removal finishes during the wait', async () => {
      const attempts = refuseDeadWriterUnlink(1);
      const directory = path.dirname(pidPath);
      const pending = acquireWriterLockForDirect(root);
      fs.rmSync(directory, { recursive: true });
      expect((await pending).kind).toBe('taken');
      expect(attempts()).toBe(1);
      expect(fs.existsSync(directory)).toBe(false);
    });

    describe.each(['direct', 'rebuild'] as const)('%s startup during a stale writer retry', (mode) => {
      const acquire = () => mode === 'direct' ? acquireWriterLockForDirect(root) : acquireWriterLockForRebuild(root, 5000);

      it.each(['removed', 'replaced', 'unreadable'] as const)(
        'refuses the slot if the original database was %s', async (change) => {
          const database = path.join(path.dirname(pidPath), 'codegraph.db');
          fs.writeFileSync(database, 'original');
          const attempts = refuseDeadWriterUnlink(1);
          if (change === 'unreadable') {
            const statSync = fs.statSync;
            let refused = false;
            vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
              if (file === database && !refused) {
                refused = true;
                throw fsError('EACCES');
              }
              return statSync(file, options);
            });
          }
          const pending = acquire();
          expect(attempts()).toBe(1);
          expect(fs.existsSync(pidPath + '.break')).toBe(false);
          fs.unlinkSync(pidPath);
          if (change !== 'unreadable') fs.renameSync(database, database + '.old');
          if (change === 'replaced') fs.writeFileSync(database, 'replacement');

          expect((await pending).kind).toBe('taken');
          expect(fs.existsSync(pidPath)).toBe(false);
          if (change === 'removed') expect(fs.existsSync(database)).toBe(false);
          else expect(fs.readFileSync(database, 'utf8')).toBe(change === 'replaced' ? 'replacement' : 'original');
        },
      );

      it('can still take the slot with the original database in place', async () => {
        const database = path.join(path.dirname(pidPath), 'codegraph.db');
        fs.writeFileSync(database, 'original');
        const attempts = refuseDeadWriterUnlink(2);

        expect((await acquire()).kind).toBe('acquired');
        expect(attempts()).toBe(3);
        expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode });
        expect(fs.readFileSync(database, 'utf8')).toBe('original');
      });
    });

    it('takes the dead writer on the first rebuild once the sharing refusal clears', async () => {
      const attempts = refuseDeadWriterUnlink(3);
      const waits: number[] = [];
      const result = await acquireWriterLockForRebuild(root, 5000, undefined, {
        sleep: async (ms) => {
          expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
          waits.push(ms);
        },
      });

      expect(result.kind).toBe('acquired');
      expect(readWriterLock(root)).toMatchObject({ pid: process.pid, mode: 'rebuild' });
      expect(attempts()).toBe(4);
      expect(waits).toHaveLength(3);
      expect(waits.every(ms => ms > 0)).toBe(true);
    });

    it.each(['live owner', 'changed lease', 'identical new file', 'incomplete'] as const)(
      'keeps a replacement after a busy stale unlink (%s)', async (replacement) => {
        const attempts = refuseDeadWriterUnlink(1);
        const old = fs.readFileSync(pidPath, 'utf8');
        const next = replacement === 'live owner' ? JSON.stringify({ pid: process.ppid, mode: 'daemon', startedAt: 1 })
          : replacement === 'changed lease' ? JSON.stringify({ pid: DEAD_PID, mode: 'fallback', startedAt: 1 })
          : replacement === 'incomplete' ? '' : old;
        const sleep = vi.fn(async () => {
          if (replacement === 'identical new file') {
            fs.writeFileSync(pidPath + '.new', old);
            fs.renameSync(pidPath + '.new', pidPath);
          } else {
            fs.writeFileSync(pidPath, next);
          }
        });
        const result = await acquireWriterLockForRebuild(root, 5000, undefined, { sleep });

        expect(result.kind).toBe('taken');
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(attempts()).toBe(1);
        expect(fs.readFileSync(pidPath, 'utf8')).toBe(next);
      },
    );

    it.each(['EPERM', 'EACCES', 'EIO'])('does not wait for a stale unlink refused with %s', async code => {
      const attempts = refuseDeadWriterUnlink(1, code);
      const sleep = vi.fn(async () => {});
      expect((await acquireWriterLockForRebuild(root, 5000, undefined, { sleep })).kind).toBe('taken');
      expect(attempts()).toBe(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('respects the rebuild deadline when a dead writer stays busy', async () => {
      const attempts = refuseDeadWriterUnlink(Infinity);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = Date.now();
        const result = await acquireWriterLockForRebuild(root, 17, undefined, {
          sleep: async ms => { vi.setSystemTime(Date.now() + ms); },
        });
        expect(result.kind).toBe('taken');
        expect(Date.now() - start).toBe(17);
        expect(attempts()).toBeGreaterThan(1);
        expect(readWriterLock(root)?.pid).toBe(DEAD_PID);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('claims the rebuild marker after a transient stale unlink refusal', () => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    fs.writeFileSync(marker, JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 }));
    const denied = denyOneUnlink(marker);

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({
      kind: 'acquired',
      info: { pid: process.pid, mode: 'rebuild' },
    });
    expect(denied()).toBe(true);
    expect(readWriterLock(root, 'rebuild.pid')).toMatchObject({ pid: process.pid, mode: 'rebuild' });
  });

  describe('publishing the rebuild marker after a retried stale unlink', () => {
    function refuseCreate(code: string, refusals = 1, duringWait?: () => void) {
      const marker = getWriterPidPath(root, 'rebuild.pid');
      const directory = path.dirname(marker);
      const database = path.join(directory, 'codegraph.db');
      fs.writeFileSync(marker, JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 }));
      fs.writeFileSync(database, 'original');
      const denied = denyOneUnlink(marker);
      const open = fs.openSync;
      let creates = 0;
      let unreadable = false;
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === marker && unreadable && flags !== 'wx') throw fsError('EACCES');
        if (file === marker && flags === 'wx' && ++creates <= refusals) throw fsError(code);
        return open(file, flags, mode);
      });
      const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
        expect(denied()).toBe(true);
        expect(fs.existsSync(`${marker}.break`)).toBe(false);
        if (creates === 1) {
          expect(fs.existsSync(marker)).toBe(false);
          duringWait?.();
        }
        return 'timed-out';
      });
      return { marker, directory, database, creates: () => creates, wait, refuseReads: () => { unreadable = true; } };
    }

    it.each(['EPERM', 'EACCES', 'EBUSY', 'EINTR', 'EAGAIN'])('recovers from one exclusive create refusal with %s', code => {
      const { creates, wait } = refuseCreate(code);
      const result = tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid');
      expect(result.kind).toBe('acquired');
      expect(creates()).toBe(2);
      expect(wait).toHaveBeenCalledTimes(2);
      expect(readWriterLock(root, 'rebuild.pid')).toMatchObject({ pid: process.pid, mode: 'rebuild' });
    });

    it.each(['live', 'stale', 'unreadable'])('preserves a competing %s marker during the create retry', state => {
      const raw = JSON.stringify({ pid: state === 'live' ? process.ppid : DEAD_PID, mode: 'rebuild', startedAt: 20 });
      const { marker, wait, refuseReads } = refuseCreate('EPERM', 1, () => {
        fs.writeFileSync(marker, raw);
        if (state === 'unreadable') refuseReads();
      });
      expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
      expect(wait).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(marker, 'utf8')).toBe(raw);
    });

    it.each(['directory', 'database', 'uncertain database'])('stops if the %s changes during the create retry', target => {
      const { marker, directory, database, wait, creates } = refuseCreate('EBUSY', 1, () => {
        if (target === 'uncertain database') {
          const stat = fs.statSync;
          vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
            if (file === database) throw fsError('EACCES');
            return stat(file, options);
          });
        } else if (target === 'directory') {
          fs.renameSync(directory, path.join(root, 'retired'));
          fs.mkdirSync(directory);
          fs.renameSync(path.join(root, 'retired', 'codegraph.db'), database);
        } else {
          fs.renameSync(database, path.join(root, 'retired'));
          fs.writeFileSync(database, 'replacement');
        }
      });
      expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
      expect(wait).toHaveBeenCalledTimes(2);
      expect(creates()).toBe(1);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readFileSync(database, 'utf8')).toBe(target === 'database' ? 'replacement' : 'original');
    });

    it.each([['EPERM', 6], ['EIO', 1], ['EEXIST', 1]] as const)('bounds repeated %s create failures', (code, attempts) => {
      const { marker, creates, wait } = refuseCreate(code, 10);
      expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
      expect(creates()).toBe(attempts);
      expect(wait).toHaveBeenCalledTimes(attempts);
      expect(fs.existsSync(marker)).toBe(false);
    });

    it('does not retry a transient failure after the exclusive open succeeded', () => {
      const { creates, wait } = refuseCreate('EPERM', 0);
      const stat = fs.fstatSync;
      let failed = false;
      vi.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
        if (!failed && creates() && options?.bigint) {
          failed = true;
          throw fsError('EPERM');
        }
        return stat(fd, options);
      });
      expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
      expect(failed).toBe(true);
      expect(creates()).toBe(1);
      expect(wait).toHaveBeenCalledTimes(1);
      expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(process.pid);
    });
  });

  it.each(['briefly busy', 'still busy', 'replaced by the same PID', 'replaced by another PID'])(
    'retries a stale rebuild only after releasing its own guard (%s)', (state) => {
      const marker = getWriterPidPath(root, 'rebuild.pid');
      const guard = `${marker}.break`;
      const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
      fs.writeFileSync(marker, JSON.stringify(stale));
      fs.writeFileSync(path.join(path.dirname(marker), 'codegraph.db'), 'original');
      const replacement = state === 'replaced by the same PID' ? `${process.pid}:other`
        : state === 'replaced by another PID' ? `${process.ppid}:other` : undefined;
      const unlink = fs.unlinkSync;
      let markerAttempts = 0;
      const guards: string[] = [];
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === marker && ++markerAttempts === 1) throw fsError('EPERM');
        if (file === guard) {
          guards.push(fs.readFileSync(guard, 'utf8'));
          if (replacement && guards.length === 1) {
            fs.writeFileSync(guard, replacement);
            throw fsError('EBUSY');
          }
          if (state === 'still busy' || guards.length <= 2) throw fsError('EBUSY');
        }
        return unlink(file);
      });

      const result = tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid');
      if (state === 'briefly busy') {
        expect(result.kind).toBe('acquired');
        expect(markerAttempts).toBe(2);
        expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(process.pid);
        expect(fs.existsSync(guard)).toBe(false);
        expect(new Set(guards).size).toBeGreaterThan(1);
      } else {
        expect(result).toMatchObject({ kind: 'taken', existing: stale });
        expect(markerAttempts).toBe(1);
        expect(guards).toHaveLength(replacement ? 1 : 3);
        expect(fs.readFileSync(guard, 'utf8')).toBe(replacement ?? guards[0]);
      }
    },
  );

  it.each(['no database', 'the original database'])('rebuild makes progress through a publication gap with %s', (state) => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const database = path.join(path.dirname(marker), 'codegraph.db');
    fs.writeFileSync(marker, JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 }));
    if (state === 'the original database') fs.writeFileSync(database, 'original');
    const denied = denyOneUnlink(marker);
    const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      expect(denied()).toBe(true);
      expect(fs.existsSync(`${marker}.break`)).toBe(false);
      fs.unlinkSync(marker);
      return 'timed-out';
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
    expect(wait).toHaveBeenCalledTimes(1);
    expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(process.pid);
    expect(fs.existsSync(database)).toBe(state === 'the original database');
  });

  it.each(['project index directory replaced', 'database replaced', 'database removed', 'database created'])('rebuild leaves a %s during retry', (change) => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const directory = path.dirname(marker);
    const database = path.join(directory, 'codegraph.db');
    const retired = path.join(root, 'retired');
    const incoming = path.join(root, 'incoming');
    const raw = JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 });
    fs.writeFileSync(marker, raw);
    if (change === 'database replaced' || change === 'database removed') fs.writeFileSync(database, 'original');
    fs.writeFileSync(incoming, 'replacement');
    const denied = denyOneUnlink(marker);
    const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      expect(denied()).toBe(true);
      expect(fs.existsSync(`${marker}.break`)).toBe(false);
      if (change === 'project index directory replaced') {
        fs.renameSync(directory, retired);
        fs.mkdirSync(directory);
      } else {
        fs.unlinkSync(marker);
        if (change !== 'database created') fs.renameSync(database, retired);
        if (change !== 'database removed') fs.renameSync(incoming, database);
      }
      return 'timed-out';
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
    expect(wait).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(`${marker}.break`)).toBe(false);
    if (change === 'project index directory replaced') {
      expect(fs.readFileSync(path.join(retired, 'rebuild.pid'), 'utf8')).toBe(raw);
      expect(fs.existsSync(database)).toBe(false);
    } else {
      if (change !== 'database created') expect(fs.readFileSync(retired, 'utf8')).toBe('original');
      if (change === 'database removed') expect(fs.existsSync(database)).toBe(false);
      else expect(fs.readFileSync(database, 'utf8')).toBe('replacement');
    }
  });

  it.each(['before the first unlink', 'after a refused unlink'])('rebuild leaves the stale marker when the database stat fails %s', (phase) => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const database = path.join(path.dirname(marker), 'codegraph.db');
    const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
    fs.writeFileSync(marker, JSON.stringify(stale));
    const denied = denyOneUnlink(marker);
    const failStat = (file: fs.PathLike) => file === database && (phase === 'before the first unlink' || denied());
    const statSync = fs.statSync;
    const lstatSync = fs.lstatSync;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (failStat(file)) throw fsError('EACCES');
      return statSync(file, options);
    });
    vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      if (failStat(file)) throw fsError('EACCES');
      return lstatSync(file, options);
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: stale });
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(stale);
    expect(fs.existsSync(`${marker}.break`)).toBe(false);
  });

  it.each([false, true])('rebuild leaves a changed database after publishing its marker (replacement marker %s)', (replaceMarker) => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const database = path.join(path.dirname(marker), 'codegraph.db');
    fs.writeFileSync(marker, JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 }));
    fs.writeFileSync(database, 'original');
    const unlinkSync = fs.unlinkSync;
    let refused = false;
    let replacementEntry: fs.BigIntStats | undefined;
    let changed = false;
    const afterPublish = () => {
      if (changed) return;
      changed = true;
      fs.renameSync(database, path.join(root, 'retired'));
      fs.writeFileSync(database, 'replacement');
      if (replaceMarker) {
        const next = path.join(root, 'replacement.pid');
        fs.copyFileSync(marker, next);
        replacementEntry = fs.statSync(next, { bigint: true });
        fs.renameSync(next, marker);
      }
    };
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === marker && !refused) {
        refused = true;
        throw fsError('EPERM');
      }
      unlinkSync(file);
      if (file === `${marker}.break` && readWriterLock(root, 'rebuild.pid')?.pid === process.pid) afterPublish();
    });
    const linkSync = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((source, dest) => {
      linkSync(source, dest);
      if (dest === marker) afterPublish();
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
    expect(refused).toBe(true);
    expect(changed).toBe(true);
    expect(fs.readFileSync(database, 'utf8')).toBe('replacement');
    if (replaceMarker) {
      expect(fs.statSync(marker, { bigint: true }).ino).toBe(replacementEntry?.ino);
      expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(process.pid);
    } else {
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it('preserves a byte-identical replacement rebuild marker published between unlink attempts', () => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
    const raw = JSON.stringify(stale);
    fs.writeFileSync(marker, raw);
    const replacement = path.join(path.dirname(marker), 'replacement.pid');
    fs.writeFileSync(replacement, raw);
    const replacementEntry = fs.statSync(replacement, { bigint: true });
    expect(replacementEntry.ino).not.toBe(fs.statSync(marker, { bigint: true }).ino);
    const denied = denyOneUnlink(marker);
    let guardReleased = false;
    vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      guardReleased = denied() && !fs.existsSync(`${marker}.break`);
      fs.renameSync(replacement, marker);
      return 'timed-out';
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: stale });
    expect(guardReleased).toBe(true);
    expect(fs.statSync(marker, { bigint: true }).ino).toBe(replacementEntry.ino);
    expect(fs.readFileSync(marker, 'utf8')).toBe(raw);
  });

  it('preserves a replacement rebuild lease with the same PID', () => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    fs.writeFileSync(marker, JSON.stringify({ pid: DEAD_PID, mode: 'rebuild', startedAt: 10 }));
    const replacement = { pid: DEAD_PID, mode: 'rebuild', startedAt: 20 };
    const denied = denyOneUnlink(marker, () => fs.writeFileSync(marker, JSON.stringify(replacement)));

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: replacement });
    expect(denied()).toBe(true);
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(replacement);
  });

  it('preserves a rebuild marker if its PID becomes live before the next unlink attempt', () => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
    fs.writeFileSync(marker, JSON.stringify(stale));
    const denied = denyOneUnlink(marker);
    const kill = process.kill;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === DEAD_PID && signal === 0 && denied()) return true;
      return kill(pid, signal);
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: stale });
    expect(denied()).toBe(true);
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(stale);
  });

  describe.each(['EACCES', 'EAGAIN', 'EIO'])('uncertain rebuild PID liveness with %s', (code) => {
    it.each([
      { phase: 'the initial check', priorChecks: 0, unlinkAttempts: 0 },
      { phase: 'the first guarded check', priorChecks: 1, unlinkAttempts: 0 },
      { phase: 'the guarded check after an unlink refusal', priorChecks: 2, unlinkAttempts: 1 },
    ])('preserves the marker at $phase', ({ priorChecks, unlinkAttempts }) => {
      const marker = getWriterPidPath(root, 'rebuild.pid');
      const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
      fs.writeFileSync(marker, JSON.stringify(stale));
      const unlinkSync = fs.unlinkSync;
      let unlinks = 0;
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === marker && ++unlinks === 1 && unlinkAttempts === 1) throw fsError('EPERM');
        return unlinkSync(file);
      });
      const kill = process.kill;
      let checks = 0;
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid !== DEAD_PID || signal !== 0) return kill(pid, signal);
        throw fsError(++checks <= priorChecks ? 'ESRCH' : code);
      });

      expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: stale });
      expect(checks).toBe(priorChecks + 1);
      expect(unlinks).toBe(unlinkAttempts);
      expect(readWriterLock(root, 'rebuild.pid')).toEqual(stale);
    });
  });

  it.each(['EPERM', 'EIO'])('leaves a dead rebuild marker when unlink keeps failing with %s', (code) => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
    fs.writeFileSync(marker, JSON.stringify(stale));
    const unlinkSync = fs.unlinkSync;
    let attempts = 0;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === marker && ++attempts < 10) throw fsError(code);
      return unlinkSync(file);
    });

    expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid')).toMatchObject({ kind: 'taken', existing: stale });
    if (code === 'EPERM') {
      expect(attempts).toBeGreaterThan(1);
      expect(attempts).toBeLessThan(10);
    } else {
      expect(attempts).toBe(1);
    }
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(stale);
  });

  it('does not retry a refused stale rebuild marker unlink when reserving the index for removal', () => {
    const marker = getWriterPidPath(root, 'rebuild.pid');
    const stale = { pid: DEAD_PID, mode: 'rebuild', startedAt: 10 };
    fs.writeFileSync(marker, JSON.stringify(stale));
    let guard: string | undefined;
    const denied = denyOneUnlink(marker, () => { guard = fs.readFileSync(`${marker}.break`, 'utf8'); });

    expect(() => holdIndexForRemoval(path.dirname(marker))).toThrow('The CodeGraph index is already in use');
    expect(guard).toBe(String(process.pid));
    expect(denied()).toBe(true);
    expect(readWriterLock(root, 'rebuild.pid')).toEqual(stale);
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

  it('does not let a daemon take a writer slot while its launcher is releasing it', () => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const successor = { pid: process.ppid, mode: 'daemon', startedAt: 1, ready: false };
    const unlinkSync = fs.unlinkSync;
    let swapped: boolean | undefined;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === pidPath && swapped === undefined) {
        swapped = swapWriterLock(root, process.pid, successor);
      }
      return unlinkSync(file);
    });

    releaseWriterLock(root);

    expect(readWriterLock(root)).toEqual(swapped ? successor : null);
    expect(swapped).toBe(false);
  });

  it('releases its own record after a writer guard becomes free', () => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    const guard = new FileLock(guardPath);
    guard.acquire();
    const linkSync = fs.linkSync;
    let attempts = 0;
    vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
      if (target === guardPath && ++attempts === 2) guard.release();
      return linkSync(source, target);
    });

    try {
      releaseWriterLock(root);
      expect(attempts).toBe(2);
      expect(readWriterLock(root)).toBeNull();
      expect(fs.existsSync(guardPath)).toBe(false);
    } finally {
      guard.release();
    }
  });

  it('releases the writer after a busy guard clears beyond the immediate retries', async () => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const guard = new FileLock(`${pidPath}.break`);
    guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      expect(readWriterLock(root)?.pid).toBe(process.pid);
      guard.release();
      await vi.runAllTimersAsync();
      expect(readWriterLock(root)).toBeNull();
    } finally {
      vi.useRealTimers();
      guard.release();
    }
  });

  it.each(['reentry', 'different PID', 'same lease on a new inode'] as const)(
    'keeps the writer after a deferred release is superseded by %s', async (replacement) => {
      const first = tryAcquireWriterLock(root, 'handover');
      expect(first.kind).toBe('acquired');
      if (first.kind !== 'acquired') return;
      const guard = new FileLock(`${pidPath}.break`);
      guard.acquire();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        releaseWriterLock(root);
        const next = replacement === 'different PID' ? { ...first.info, pid: process.ppid } : first.info;
        if (replacement === 'reentry') {
          expect(tryAcquireWriterLock(root, 'handover')).toEqual(first);
        } else {
          const staged = path.join(root, 'replacement');
          fs.writeFileSync(staged, JSON.stringify(next));
          fs.renameSync(staged, pidPath);
        }
        guard.release();
        await vi.runAllTimersAsync();
        expect(readWriterLock(root)).toEqual(next);
      } finally {
        vi.useRealTimers();
        guard.release();
      }
    },
  );

  function refuseGuardUnlink() {
    const unlinkSync = fs.unlinkSync;
    return vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === `${pidPath}.break`) throw fsError('EBUSY');
      return unlinkSync(file);
    });
  }

  it.each([[850, 450], [5_000, 1_000]])(
    'clears the released writer’s guard after %i ms of unlink refusals', async (busy, recovery) => {
      // An independent writer has a different guard tag, even with the same PID.
      vi.resetModules();
      const next = await import('../src/mcp/writer-lock');
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const refused = refuseGuardUnlink();
        releaseWriterLock(root);
        expect(fs.existsSync(pidPath)).toBe(false);
        await vi.advanceTimersByTimeAsync(busy);
        expect(fs.existsSync(`${pidPath}.break`)).toBe(true);
        refused.mockRestore();
        await vi.advanceTimersByTimeAsync(recovery);
        expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
        expect(next.tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
        expect(next.markWriterReady(root)).toBe(true);
        next.releaseWriterLock(root);
        expect(fs.existsSync(pidPath)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('releases a hard-linked writer that closed while the preceding writer guard was busy', async () => {
    vi.resetModules();
    const next = await import('../src/mcp/writer-lock');
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    const unlinkSync = fs.unlinkSync;
    const link = vi.spyOn(fs, 'linkSync');
    let claim: WriterAcquireResult | undefined;
    let writerWasGone = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === guardPath) {
          if (!claim) {
            writerWasGone = !fs.existsSync(pidPath);
            // Start the successor's release timer before the guard cleanup timer.
            claim = next.tryAcquireWriterLock(root, 'fallback');
            next.releaseWriterLock(root);
          }
          throw fsError('EBUSY');
        }
        return unlinkSync(file);
      });

      releaseWriterLock(root);

      expect(writerWasGone).toBe(true);
      expect(claim?.kind).toBe('acquired');
      expect(link).toHaveBeenCalledWith(expect.any(String), pidPath);
      expect(vi.getTimerCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(11_100);
      expect(fs.existsSync(guardPath)).toBe(true);
      expect(fs.existsSync(pidPath)).toBe(true);
      refused.mockRestore();
      await vi.advanceTimersByTimeAsync(1_900);

      expect(fs.existsSync(guardPath)).toBe(false);
      expect(fs.existsSync(pidPath)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(next.tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      next.releaseWriterLock(root);
      expect(fs.existsSync(pidPath)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a new release guard its own cleanup window after a long readiness cleanup', async () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    const unlinkSync = fs.unlinkSync;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = refuseGuardUnlink();
      expect(markWriterReady(root)).toBe(true);
      await vi.advanceTimersByTimeAsync(11_100);
      expect(fs.existsSync(guardPath)).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      refused.mockRestore();

      // Release can remove the readiness guard, then its own guard gets busy.
      const busy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === guardPath && !fs.existsSync(pidPath)) throw fsError('EBUSY');
        return unlinkSync(file);
      });
      releaseWriterLock(root);
      expect(fs.existsSync(pidPath)).toBe(false);
      await vi.advanceTimersByTimeAsync(850);
      expect(fs.existsSync(guardPath)).toBe(true);
      busy.mockRestore();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fs.existsSync(guardPath)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a replacement guard alone during delayed release cleanup', async () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = refuseGuardUnlink();
      releaseWriterLock(root);
      await vi.advanceTimersByTimeAsync(850);
      expect(vi.getTimerCount()).toBe(1);
      refused.mockRestore();
      const foreign = `${process.pid}:another-thread`;
      fs.writeFileSync(guardPath, foreign);
      await vi.runAllTimersAsync();
      expect(fs.readFileSync(guardPath, 'utf8')).toBe(foreign);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans a released writer guard that stays busy until the last millisecond of the retry window', async () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = refuseGuardUnlink();
      releaseWriterLock(root);
      expect(fs.existsSync(pidPath)).toBe(false);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(fs.existsSync(guardPath)).toBe(true);

      refused.mockRestore();
      await vi.advanceTimersByTimeAsync(1);

      expect(fs.existsSync(guardPath)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      releaseWriterLock(root);
      expect(fs.readdirSync(path.dirname(pidPath))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds guard cleanup and retries again when readiness finds the same busy guard', async () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = refuseGuardUnlink();
      expect(markWriterReady(root)).toBe(true);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(markWriterReady(root)).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      refused.mockRestore();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['own tagged guard', 'another guard'] as const)(
    'checks ownership when retrying cleanup of %s after readiness', async (replacement) => {
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      const guardPath = `${pidPath}.break`;
      const unlinkSync = fs.unlinkSync;
      let attempts = 0;
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === guardPath && ++attempts <= 3) throw fsError('EBUSY');
        return unlinkSync(file);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        expect(markWriterReady(root)).toBe(true);
        expect(fs.existsSync(guardPath)).toBe(true);
        const foreign = `${process.pid}:another-thread`;
        if (replacement === 'another guard') {
          unlinkSync(guardPath);
          fs.writeFileSync(guardPath, foreign, { flag: 'wx' });
        }
        await vi.runAllTimersAsync();
        if (replacement === 'another guard') expect(fs.readFileSync(guardPath, 'utf8')).toBe(foreign);
        else expect(fs.existsSync(guardPath)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['openSync', 1],
    ['unlinkSync', 2],
  ] as const)('can release after readiness faces %s guard refusals (%s)', (operation, refusals) => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const guardPath = `${pidPath}.break`;
    let attempts = 0;
    const openSync = fs.openSync;
    const unlinkSync = fs.unlinkSync;
    const refuse = (file: fs.PathLike) => {
      if (file === guardPath && ++attempts <= refusals) throw fsError('EBUSY');
    };
    if (operation === 'openSync') {
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        refuse(file);
        return openSync(file, flags, mode);
      });
    } else {
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        refuse(file);
        return unlinkSync(file);
      });
    }

    expect(markWriterReady(root)).toBe(true);
    expect.soft(fs.existsSync(guardPath)).toBe(false);
    releaseWriterLock(root);
    releaseWriterLock(root);
    expect(readWriterLock(root)).toBeNull();
    expect(fs.existsSync(guardPath)).toBe(false);
  });

  it.for(['case', 'Unicode'] as const)('cancels a deferred release after re-entry through a %s alias', async (kind, context) => {
    const project = path.join(root, 'Project-é');
    const alias = kind === 'case' ? path.join(root, 'project-é') : project.normalize('NFD');
    fs.mkdirSync(project);
    if (!fs.existsSync(alias)) context.skip();
    const first = tryAcquireWriterLock(project, 'handover');
    expect(first.kind).toBe('acquired');
    const guard = new FileLock(`${getWriterPidPath(project)}.break`);
    guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(project);
      expect(tryAcquireWriterLock(alias, 'handover').kind).toBe('acquired');
      guard.release();
      await vi.runAllTimersAsync();
      expect(readWriterLock(project)?.pid).toBe(process.pid);
    } finally {
      guard.release();
      vi.useRealTimers();
    }
  });

  it.each(['release', 'reentry'] as const)('preserves a reentered lease when a directory stat fails during %s', async (phase) => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const guard = new FileLock(`${pidPath}.break`);
    const statSync = fs.statSync;
    const directory = path.dirname(pidPath);
    let refused = false;
    let releasing = true;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (file === directory && options?.bigint && releasing === (phase === 'release') &&
          (phase === 'release' || !refused)) {
        refused = true;
        throw fsError('EBUSY');
      }
      return statSync(file, options);
    });
    guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      releasing = false;
      expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
      guard.release();
      await vi.runAllTimersAsync();
      expect(readWriterLock(root)?.pid).toBe(process.pid);
    } finally {
      guard.release();
      vi.useRealTimers();
    }
  });

  it.each([1, 4])('handles %i transient writer identity refusals while reentering', async (refusals) => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const guard = new FileLock(`${pidPath}.break`);
    guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      const lstatSync = fs.lstatSync;
      let attempts = 0;
      const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
        if (file === pidPath && options?.bigint && ++attempts <= refusals) throw fsError('EBUSY');
        return lstatSync(file, options);
      });
      expect(tryAcquireWriterLock(root, 'handover').kind).toBe(refusals === 1 ? 'acquired' : 'taken');
      expect(attempts).toBeGreaterThanOrEqual(refusals);
      lstat.mockRestore();
      guard.release();
      await vi.runAllTimersAsync();
      expect(readWriterLock(root)?.pid ?? null).toBe(refusals === 1 ? process.pid : null);
    } finally {
      guard.release();
      vi.useRealTimers();
    }
  });

  it('reports the new owner if another writer takes the slot during reentry', () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const replacement = { pid: process.ppid, mode: 'direct', startedAt: 2, ready: false };
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination === pidPath) {
        fs.writeFileSync(pidPath + '.next', JSON.stringify(replacement));
        fs.renameSync(pidPath + '.next', pidPath);
      }
      link(source, destination);
    });

    expect(tryAcquireWriterLock(root, 'fallback')).toEqual({ kind: 'taken', existing: replacement, pidPath });
    expect(readWriterLock(root)).toEqual(replacement);
  });

  it.each(['direct', 'rebuild'] as const)('rechecks a legacy lease without a birth lookup during %s reentry', async (mode) => {
    const existing = { pid: process.pid, mode: 'fallback', startedAt: 1, ready: true };
    fs.writeFileSync(pidPath, JSON.stringify(existing));
    const lookup = vi.spyOn(processBirth, 'readProcessBirth');

    const claim = mode === 'direct' ? await acquireWriterLockForDirect(root) : await acquireWriterLockForRebuild(root, 0);
    expect(claim).toEqual({ kind: 'acquired', pidPath, info: existing });
    expect(readWriterLock(root)).toEqual(existing);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['direct', 'rebuild'] as const)('respects a handover during %s reentry', async (mode) => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const next = { pid: process.ppid, mode: 'daemon', startedAt: 2, ready: true };
    const kill = process.kill.bind(process);
    let handedOver = false;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      const result = kill(pid, signal);
      if (!handedOver && pid === process.pid && signal === 0) {
        handedOver = true;
        expect(swapWriterLock(root, process.pid, next)).toBe(true);
      }
      return result;
    });

    const claim = mode === 'direct' ? await acquireWriterLockForDirect(root) : await acquireWriterLockForRebuild(root, 0);
    expect(handedOver).toBe(true);
    expect(readWriterLock(root)).toEqual(next);
    expect(claim).toEqual({ kind: 'taken', existing: next, pidPath });
  });

  it('cancels the reentered writer release without canceling another writer release', async () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    expect(tryAcquireWriterLock(other, 'handover').kind).toBe('acquired');
    const guards = [root, other].map(project => new FileLock(`${getWriterPidPath(project)}.break`));
    for (const guard of guards) guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      releaseWriterLock(other);
      expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
      for (const guard of guards) guard.release();
      await vi.runAllTimersAsync();
      expect(readWriterLock(root)?.pid).toBe(process.pid);
      expect(readWriterLock(other)).toBeNull();
    } finally {
      for (const guard of guards) guard.release();
      vi.useRealTimers();
    }
  });

  it('releases the original lease after a guard stays busy through the fast retries', async () => {
    expect(tryAcquireWriterLock(root, 'handover').kind).toBe('acquired');
    const guard = new FileLock(`${pidPath}.break`);
    guard.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      await vi.advanceTimersByTimeAsync(750);
      guard.release();
      await vi.advanceTimersByTimeAsync(500);
      expect(readWriterLock(root)).toBeNull();
    } finally {
      guard.release();
      vi.useRealTimers();
    }
  });

  it.runIf(!!fs.constants.O_NOFOLLOW && !!fs.constants.O_NONBLOCK)(
    'releases its writer after the initial identity reads are temporarily refused', () => {
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      const lstatSync = fs.lstatSync;
      let refusals = 0;
      vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
        if (file === pidPath && options?.bigint && refusals < 4) {
          refusals++;
          throw fsError('EBUSY');
        }
        return lstatSync(file, options);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        releaseWriterLock(root);
        expect(refusals).toBe(4);
        expect(readWriterLock(root)).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.runIf(!!fs.constants.O_NOFOLLOW && !!fs.constants.O_NONBLOCK)(
    'retains the opened writer identity while pathname stats remain temporarily refused', async () => {
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      const lstatSync = fs.lstatSync;
      let refusals = 0;
      vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
        if (file === pidPath && options?.bigint && refusals < 9) {
          refusals++;
          throw fsError('EBUSY');
        }
        return lstatSync(file, options);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        releaseWriterLock(root);
        expect(readWriterLock(root)?.pid).toBe(process.pid);
        await vi.runAllTimersAsync();
        expect(refusals).toBe(9);
        expect(readWriterLock(root)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.runIf(!!fs.constants.O_NOFOLLOW && !!fs.constants.O_NONBLOCK)(
    'leaves a replacement with identical contents in place after opening the original', () => {
      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      const replacement = path.join(root, 'replacement');
      fs.copyFileSync(pidPath, replacement);
      const replacementEntry = fs.lstatSync(replacement, { bigint: true });
      const { lstatSync, openSync, closeSync } = fs;
      let refusals = 0;
      let opened: number | undefined;
      let flagsUsed: number | undefined;
      vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
        if (file === pidPath && options?.bigint && refusals < 4) {
          refusals++;
          throw fsError('EBUSY');
        }
        return lstatSync(file, options);
      });
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const fd = openSync(file, flags, mode);
        if (file === pidPath && typeof flags === 'number') {
          flagsUsed = flags;
          opened = fd;
        }
        return fd;
      });
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        closeSync(fd);
        if (fd === opened) {
          opened = undefined;
          fs.renameSync(replacement, pidPath);
        }
      });

      releaseWriterLock(root);

      expect(flagsUsed).toBe(fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      expect(fs.lstatSync(pidPath, { bigint: true }).ino).toBe(replacementEntry.ino);
    },
  );

  it('retries a transient refusal on the second writer-record read during release', () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const openSync = fs.openSync;
    let reads = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === pidPath && ++reads === 2) throw fsError('EBUSY');
      return openSync(file, flags, mode);
    });

    releaseWriterLock(root);

    expect(reads).toBeGreaterThan(2);
    expect(readWriterLock(root)).toBeNull();
  });

  describe.each(['stale takeover', 'exclusive creation'] as const)('%s guard cleanup', (operation) => {
    it.each(['read', 'unlink'] as const)('clears the guard despite a transient %s refusal', (refusal) => {
      if (operation === 'stale takeover') writeDeadRecord(DEAD_PID);
      else disableHardLinks();
      const guardPath = `${pidPath}.break`;
      let attempts = 0;
      if (refusal === 'read') {
        const openSync = fs.openSync;
        vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
          if (file === guardPath && ++attempts === 1) throw fsError('EBUSY');
          return openSync(file, flags, mode);
        });
      } else {
        const unlinkSync = fs.unlinkSync;
        vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
          if (file === guardPath && ++attempts <= 2) throw fsError('EBUSY');
          return unlinkSync(file);
        });
      }

      expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
      expect(attempts).toBeGreaterThan(refusal === 'read' ? 1 : 2);
      expect(fs.existsSync(guardPath)).toBe(false);
    });
  });

  it('still throws actual writer-record errors from exclusive creation', () => {
    disableHardLinks();
    const openSync = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === pidPath && flags === 'wx') throw fsError('ENOSPC');
      return openSync(file, flags, mode);
    });

    expect(() => tryAcquireWriterLock(root, 'fallback')).toThrow('ENOSPC');
    expect(fs.existsSync(`${pidPath}.break`)).toBe(false);
  });

  it('stops trying to release a record after a permanent read error', () => {
    expect(tryAcquireWriterLock(root, 'fallback').kind).toBe('acquired');
    const openSync = fs.openSync;
    let reads = 0;
    const read = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === pidPath && ++reads === 2) throw fsError('EIO');
      return openSync(file, flags, mode);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      releaseWriterLock(root);
      expect(reads).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      read.mockRestore();
      expect(readWriterLock(root)?.pid).toBe(process.pid);
    } finally {
      vi.useRealTimers();
    }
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
