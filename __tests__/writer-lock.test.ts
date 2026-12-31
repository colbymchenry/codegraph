/**
 * Project writer lock (#1740) — unit coverage for acquire / re-entrant /
 * stale-dead-pid / live-holder refusal.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { MCPEngine } from '../src/mcp/engine';
import * as processBirth from '../src/mcp/process-birth';
import {
  decodeWriterLockInfo,
  getWriterPidPath,
  isRebuildInProgress,
  isRebuildRunning,
  markWriterReady,
  readWriterLock,
  rebuildBlocksFreshness,
  releaseWriterLock,
  tryAcquireWriterLock,
  writerBlockingRebuild,
  writerLockHeldMessage,
} from '../src/mcp/writer-lock';

describe('writer lock (#1740)', () => {
  let dir: string;
  let holder: ChildProcess | null = null;
  const birthAvailable = processBirth.readProcessBirth(process.pid) !== undefined;
  const exampleBirth = process.platform === 'linux' ? 'linux:12345678-abcd-1234-9abc-123456789abc:4026531836:4026531834:1'
    : process.platform === 'darwin' ? 'darwin:12345678-abcd-1234-9abc-123456789abc:1'
    : 'win32:1';

  afterEach(() => {
    try { holder?.kill('SIGKILL'); } catch { /* already gone */ }
    holder = null;
    if (dir) {
      releaseWriterLock(dir);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function makeProject(): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg1740-lock-'));
    fs.mkdirSync(path.join(dir, '.codegraph'), { recursive: true });
    return dir;
  }

  function observedBirth(pid: number): string {
    const birth = processBirth.readProcessBirth(pid);
    if (!birth) throw new Error(`Birth identity unavailable for fixture PID ${pid}`);
    return birth;
  }

  async function withParkedChild<T>(check: (pid: number) => T): Promise<T> {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const closed = once(child, 'close');
    try {
      await once(child, 'spawn');
      if (!child.pid) throw new Error('Failed to spawn an unrelated process');
      return check(child.pid);
    } finally {
      child.stdin.end();
      await closed;
    }
  }

  it.runIf(birthAvailable)(
    'clears a stale birth identity while its reused PID remains alive',
    async () => {
      const root = makeProject();
      const earlierBirth = await withParkedChild(observedBirth);
      // Leave a tick between the processes even on systems reporting coarse
      // times. Model reuse by pairing the departed child's birth with the live PID.
      await delay(30);
      await withParkedChild((pid) => {
        expect(observedBirth(pid)).not.toBe(earlierBirth);
        const stale = JSON.stringify({ pid, mode: 'rebuild', startedAt: Date.now(), processBirth: earlierBirth });
        const rebuild = getWriterPidPath(root, 'rebuild.pid');
        fs.writeFileSync(rebuild, stale);
        fs.writeFileSync(getWriterPidPath(root), stale);

        expect.soft(isRebuildInProgress(root)).toBe(false);
        expect.soft(rebuildBlocksFreshness(root)).toBe(false);
        expect.soft(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
        fs.unlinkSync(rebuild);
        expect.soft(isRebuildRunning(root)).toBe(false);
        expect.soft(tryAcquireWriterLock(root, 'rebuild').kind).toBe('acquired');
        expect(() => process.kill(pid, 0)).not.toThrow();
      });
    },
  );

  it.each([
    birthAvailable ? 'matching' : 'unavailable installation',
    'inaccessible', 'unavailable', 'unknown', 'malformed', 'legacy',
  ] as const)(
    'preserves a live rebuild with a %s birth identity',
    async (identity) => {
      const root = makeProject();
      let departedBirth = exampleBirth;
      if (birthAvailable && (identity === 'inaccessible' || identity === 'unavailable')) {
        departedBirth = await withParkedChild(observedBirth);
        await delay(30);
      }
      await withParkedChild((pid) => {
        const liveBirth = birthAvailable ? observedBirth(pid) : exampleBirth;
        if (birthAvailable && (identity === 'inaccessible' || identity === 'unavailable')) {
          expect(liveBirth).not.toBe(departedBirth);
        }
        const birth = {
          matching: liveBirth,
          'unavailable installation': exampleBirth,
          inaccessible: departedBirth,
          unavailable: departedBirth,
          unknown: 'unsupported-provider:123',
          malformed: 123,
          legacy: undefined,
        }[identity];
        const record = JSON.stringify({ pid, mode: 'rebuild', startedAt: 1, processBirth: birth });
        const lock = getWriterPidPath(root, 'rebuild.pid');
        fs.writeFileSync(lock, record);

        const realKill = process.kill.bind(process);
        const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
          if (identity === 'inaccessible' && target === pid && signal === 0) {
            throw Object.assign(new Error('Process access denied'), { code: 'EPERM' });
          }
          return realKill(target, signal);
        });
        const readBirth = processBirth.readProcessBirth;
        const verify = vi.spyOn(processBirth, 'readProcessBirth').mockImplementation((target) =>
          identity === 'unavailable' && target === pid ? undefined : readBirth(target));
        try {
          expect(isRebuildInProgress(root)).toBe(true);
          expect(isRebuildRunning(root)).toBe(true);
          expect(rebuildBlocksFreshness(root)).toBe(true);
          expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
          expect(fs.readFileSync(lock, 'utf8')).toBe(record);
          if (identity === 'inaccessible') expect(verify).not.toHaveBeenCalledWith(pid);
        } finally {
          verify.mockRestore();
          kill.mockRestore();
        }
      });
    },
  );

  const foreignDomains = process.platform === 'linux'
    ? ['boot', 'PID namespace', 'time namespace'] as const : ['boot'] as const;
  it.runIf(birthAvailable).each(foreignDomains)(
    'preserves a live PID with a birth identity from a different %s',
    async (domain) => {
      const root = makeProject();
      const lock = getWriterPidPath(root, 'rebuild.pid');
      await withParkedChild((pid) => {
        const fields = observedBirth(pid).split(':');
        if (domain === 'boot') {
          fields[1] = (fields[1].startsWith('a') ? 'b' : 'a') + fields[1].slice(1);
        } else {
          const index = domain === 'PID namespace' ? 2 : 3;
          fields[index] = fields[index] === '1' ? '2' : '1';
        }
        const record = JSON.stringify({ pid, mode: 'rebuild', startedAt: 1, processBirth: fields.join(':') });
        fs.writeFileSync(lock, record);

        expect(isRebuildInProgress(root)).toBe(true);
        expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('taken');
        expect(fs.readFileSync(lock, 'utf8')).toBe(record);
      });
    },
  );

  it.runIf(process.platform === 'win32')('uses PID-only liveness when Windows has no birth provider', async () => {
    const root = makeProject();
    const acquired = tryAcquireWriterLock(root, 'direct');
    expect(acquired).toMatchObject({ kind: 'acquired' });
    expect(readWriterLock(root)?.processBirth).toBeUndefined();
    releaseWriterLock(root);

    await withParkedChild((pid) => {
      const record = JSON.stringify({ pid, mode: 'direct', startedAt: 1 });
      const lock = getWriterPidPath(root);
      fs.writeFileSync(lock, record);
      expect(tryAcquireWriterLock(root, 'rebuild').kind).toBe('taken');
      expect(fs.readFileSync(lock, 'utf8')).toBe(record);
    });
  });

  it.runIf(birthAvailable).each(['replaced record', 'unavailable verification'] as const)(
    'preserves a writer when stale cleanup sees a %s under the guard',
    async (change) => {
      const root = makeProject();
      const lock = getWriterPidPath(root);
      const earlierBirth = await withParkedChild(observedBirth);
      await delay(30);
      await withParkedChild((pid) => {
        const birth = observedBirth(pid);
        expect(birth).not.toBe(earlierBirth);
        const record = { pid, mode: 'direct', startedAt: 1 };
        const stale = JSON.stringify({ ...record, processBirth: earlierBirth });
        const live = JSON.stringify({ ...record, processBirth: birth });
        fs.writeFileSync(lock, stale);
        expect(writerBlockingRebuild(root)).toBeNull();
        const readBirth = processBirth.readProcessBirth;
        let probes = 0;
        const verify = vi.spyOn(processBirth, 'readProcessBirth').mockImplementation((target) => {
          if (target !== pid) return readBirth(target);
          if (++probes === 1) {
            if (change === 'replaced record') fs.writeFileSync(lock, live);
            return birth;
          }
          return change === 'replaced record' ? birth : undefined;
        });
        try {
          expect(tryAcquireWriterLock(root, 'rebuild').kind).toBe('taken');
          expect(probes).toBeGreaterThanOrEqual(change === 'replaced record' ? 1 : 2);
          expect(fs.readFileSync(lock, 'utf8')).toBe(change === 'replaced record' ? live : stale);
        } finally {
          verify.mockRestore();
        }
      });
    },
  );

  it.runIf(birthAvailable)('replaces a stale lease even when it names the calling PID', async () => {
    const root = makeProject();
    const lock = getWriterPidPath(root);
    const birth = observedBirth(process.pid);
    await delay(30);
    const foreignBirth = await withParkedChild(observedBirth);
    expect(foreignBirth).not.toBe(birth);
    const record = { pid: process.pid, mode: 'direct', startedAt: 1, processBirth: foreignBirth };
    fs.writeFileSync(lock, JSON.stringify(record));

    expect(tryAcquireWriterLock(root, 'rebuild')).toMatchObject({
      kind: 'acquired',
      info: { pid: process.pid, processBirth: birth, mode: 'rebuild' },
    });
  });

  it('preserves an unverified record even when it names the calling PID', () => {
    const root = makeProject();
    const lock = getWriterPidPath(root);
    const record = JSON.stringify({ pid: process.pid, mode: 'direct', startedAt: 1, processBirth: 123 });
    fs.writeFileSync(lock, record);

    expect(tryAcquireWriterLock(root, 'rebuild').kind).toBe('taken');
    expect(markWriterReady(root)).toBe(false);
    releaseWriterLock(root);
    expect(fs.readFileSync(lock, 'utf8')).toBe(record);
  });

  it('acquires and releases writer.pid', () => {
    const root = makeProject();
    const r = tryAcquireWriterLock(root, 'direct');
    expect(r.kind).toBe('acquired');
    expect(fs.existsSync(getWriterPidPath(root))).toBe(true);
    const info = decodeWriterLockInfo(fs.readFileSync(getWriterPidPath(root), 'utf8'));
    expect(info?.pid).toBe(process.pid);
    expect(info?.mode).toBe('direct');
    expect(info?.processBirth).toBe(processBirth.readProcessBirth(process.pid));
    releaseWriterLock(root);
    expect(fs.existsSync(getWriterPidPath(root))).toBe(false);
  });

  it('is re-entrant for the same pid', () => {
    const root = makeProject();
    expect(tryAcquireWriterLock(root, 'daemon').kind).toBe('acquired');
    const again = tryAcquireWriterLock(root, 'fallback');
    expect(again.kind).toBe('acquired');
    releaseWriterLock(root);
  });

  it('reports taken when a live foreign pid holds the lock', () => {
    const root = makeProject();
    // A foreign process that is genuinely alive, rather than a pid assumed to
    // be: PID 1 is init on Linux but does not exist on Windows, where the lock
    // then reads the holder as dead and correctly acquires — the assertion was
    // failing on the fixture, not on the lock. A parked child is alive
    // everywhere, and it is what the lock actually promises not to steal from.
    // Uses the shared holder so afterEach reaps it (same as the fallback-
    // engine case below).
    holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    if (!holder.pid) throw new Error('Failed to spawn writer-lock holder');
    fs.writeFileSync(
      getWriterPidPath(root),
      JSON.stringify({ pid: holder.pid, mode: 'direct', startedAt: Date.now() }) + '\n',
      { flag: 'wx' },
    );
    const r = tryAcquireWriterLock(root, 'direct');
    expect(r.kind).toBe('taken');
    if (r.kind === 'taken') {
      expect(r.existing?.pid).toBe(holder.pid);
      const msg = writerLockHeldMessage(r.existing, r.pidPath);
      expect(msg).toMatch(/writer lock held/i);
      expect(msg).toMatch(/CODEGRAPH_NO_DAEMON/);
      // `codegraph daemon` is the picker that stops the shared daemon; the CLI
      // rejects `codegraph daemon stop` (#2770).
      expect(msg).toContain('pick it in `codegraph daemon`');
      expect(msg).not.toMatch(/daemon stop/);
    }
  });

  it('clears a stale dead-pid lock and acquires', () => {
    const root = makeProject();
    // Pick a pid that is extremely unlikely to be alive.
    const deadPid = 2147483646;
    fs.writeFileSync(
      getWriterPidPath(root),
      JSON.stringify({ pid: deadPid, mode: 'direct', startedAt: Date.now() }) + '\n',
    );
    const r = tryAcquireWriterLock(root, 'direct');
    expect(r.kind).toBe('acquired');
    releaseWriterLock(root);
  });

  it('publishes catch-up completion for readers without changing writer identity', () => {
    const root = makeProject();
    const acquired = tryAcquireWriterLock(root, 'direct');
    expect(acquired.kind).toBe('acquired');
    const before = readWriterLock(root);
    expect(before?.ready).toBe(false);
    markWriterReady(root);
    expect(readWriterLock(root)).toEqual({ ...before, ready: true });
    tryAcquireWriterLock(root, 'fallback');
    expect(readWriterLock(root)).toEqual({ ...before, ready: true });
  });

  /** Entries of the project's `.codegraph/` that are temporary files. */
  function tempFiles(root: string): string[] {
    return fs.readdirSync(path.dirname(getWriterPidPath(root))).filter((name) => name.endsWith('.tmp'));
  }

  it('does not throw when the publish cannot be written, and publishes on a later call once it can', () => {
    const root = makeProject();
    expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
    const before = readWriterLock(root);
    // A directory where the publish writes its temporary file fails on every
    // platform (the name is markWriterReady's own).
    const obstacle = `${getWriterPidPath(root)}.${process.pid}.ready.tmp`;
    fs.mkdirSync(obstacle);
    fs.writeFileSync(path.join(obstacle, 'keep'), 'x');

    let published: unknown;
    expect(() => { published = markWriterReady(root); }).not.toThrow();
    expect(published).toBe(false);
    expect(readWriterLock(root)).toEqual(before);

    fs.rmSync(obstacle, { recursive: true, force: true });
    expect(markWriterReady(root)).toBe(true);
    expect(readWriterLock(root)).toEqual({ ...before, ready: true });
    expect(tempFiles(root)).toEqual([]);
  });

  it('reports a record that is not its own as not published, and leaves it alone', () => {
    const root = makeProject();
    holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (!holder.pid) throw new Error('Failed to spawn writer-lock holder');
    const foreign = JSON.stringify({ pid: holder.pid, mode: 'direct', startedAt: 1, ready: false }) + '\n';
    fs.writeFileSync(getWriterPidPath(root), foreign);
    expect(markWriterReady(root)).toBe(false);
    expect(fs.readFileSync(getWriterPidPath(root), 'utf8')).toBe(foreign);
    expect(tempFiles(root)).toEqual([]);
  });

  /**
   * Another process with `writer.pid` open to read it, as anything waiting for
   * this server's catch-up has it every 25 ms. Windows refuses a rename onto a
   * file another process has open. Resolves once the process has the file
   * open, with the time it opened it; it closes the file `holdMs` after that
   * and exits.
   */
  async function readerHolding(file: string, holdMs: number): Promise<{ child: ChildProcess; openedAt: number; gone: Promise<void> }> {
    const script = [
      "const fs = require('fs');",
      "const fd = fs.openSync(process.argv[1], 'r');",
      'const openedAt = Date.now();',
      "process.stdout.write('holding ' + openedAt + '\\n');",
      'setTimeout(() => fs.closeSync(fd), Number(process.argv[2]));',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script, file, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const gone = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    const openedAt = await new Promise<number>((resolve, reject) => {
      let said = '';
      let errors = '';
      child.stdout!.on('data', (chunk) => {
        said += chunk;
        const m = /holding (\d+)\n/.exec(said);
        if (m) resolve(Number(m[1]));
      });
      child.stderr!.on('data', (chunk) => { errors += chunk; });
      child.on('exit', (code) => reject(new Error(`the reader exited (${code}) before it held writer.pid: ${errors}`)));
    });
    return { child, openedAt, gone };
  }

  it.runIf(process.platform === 'win32')(
    'on Windows, publishes once another process that has writer.pid open closes it within the retries',
    async () => {
      const root = makeProject();
      expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
      const before = readWriterLock(root);
      // Well inside the retries' 175 ms at the least, so a reader's timer that
      // fires late on a loaded machine still closes the file before they end.
      const holdMs = 40;
      const { child, openedAt, gone } = await readerHolding(getWriterPidPath(root), holdMs);
      try {
        const published = markWriterReady(root);
        const doneAt = Date.now();
        expect(published).toBe(true);
        expect(readWriterLock(root)).toEqual({ ...before, ready: true });
        // The rename went through only after the reader closed the file (a
        // lower bound only: the reader's timer cannot fire early).
        expect(doneAt).toBeGreaterThanOrEqual(openedAt + holdMs - 5);
        expect(tempFiles(root)).toEqual([]);
      } finally {
        child.kill();
        await gone;
      }
    },
    60_000,
  );

  it.runIf(process.platform === 'win32')(
    'on Windows, a reader that outlasts the retries leaves it unpublished without throwing, and a later call publishes',
    async () => {
      const root = makeProject();
      expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
      const before = readWriterLock(root);
      const { child, gone } = await readerHolding(getWriterPidPath(root), 60_000);
      try {
        const started = Date.now();
        let published: unknown;
        expect(() => { published = markWriterReady(root); }).not.toThrow();
        expect(published).toBe(false);
        // It did retry first (at least 10 + 15 + 25 + 45 + 80 ms of waits).
        expect(Date.now() - started).toBeGreaterThanOrEqual(170);
        // Generous on purpose: this only guards against a retry loop that
        // does not end, not how long the retries take on a loaded machine.
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(readWriterLock(root)).toEqual(before);
        expect(tempFiles(root)).toEqual([]);
      } finally {
        child.kill();
        await gone;
      }
      expect(markWriterReady(root)).toBe(true);
      expect(readWriterLock(root)).toEqual({ ...before, ready: true });
    },
    60_000,
  );

  it('lets a fallback engine atomically claim and release writer ownership', () => {
    const root = makeProject();
    const engine = new MCPEngine({ writerLockRoot: root });

    expect(decodeWriterLockInfo(fs.readFileSync(getWriterPidPath(root), 'utf8'))).toMatchObject({
      pid: process.pid,
      mode: 'fallback',
    });

    engine.stop();
    expect(fs.existsSync(getWriterPidPath(root))).toBe(false);
  });

  it('rejects a fallback engine before opening when another process owns writer.pid', () => {
    const root = makeProject();
    holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (!holder.pid) throw new Error('Failed to spawn writer-lock holder');
    fs.writeFileSync(
      getWriterPidPath(root),
      JSON.stringify({ pid: holder.pid, mode: 'daemon', startedAt: Date.now() }) + '\n',
    );

    expect(() => new MCPEngine({ writerLockRoot: root })).toThrow(/writer lock held/i);
  });
});
